import { randomUUID } from 'node:crypto'

async function bounded(run) {
  const signal = AbortSignal.timeout(10000)
  return Promise.race([
    run(signal),
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  ])
}

async function describe(llm, provider, model) {
  const info = await bounded((signal) => llm.resolveModelInfo(provider, model, signal))
  if (info.provider !== provider || info.id !== model) throw Error('模型与请求不一致')
  return { provider, model, efforts: info.reasoning?.efforts.map((e) => e.id) ?? [] }
}

async function catalog(llm) {
  const rows = await Promise.allSettled(
    llm.listProviders().map(async ({ id }) => {
      const models = await bounded(() => llm.listModels(id))
      const entries = await Promise.allSettled(models.map((m) => describe(llm, id, m.id)))
      return entries.flatMap((e) => (e.status === 'fulfilled' ? [e.value] : []))
    }),
  )
  return rows.flatMap((row) => (row.status === 'fulfilled' ? row.value : []))
}

// Real schedule IDs are prefixed with schedule-. This key never reaches the scheduler.
const GLOBAL = '@global'
// DSH also encodes one-shot reminders as RRULE:FREQ=DAILY;COUNT=1.
export function activeRecurring(task) {
  if (task?.status !== 'active') return false
  if (task.kind !== 'rrule') return ['every', 'daily', 'weekly', 'cron'].includes(task.kind)
  const rule = typeof task.rrule === 'string' && /^RRULE:(.+)$/im.exec(task.rrule)?.[1]
  return Boolean(rule && !/(?:^|;)COUNT=0*1(?:;|$)/i.test(rule.trim()))
}

class RevisionConflict extends Error {}

export function service({ schedule, llm }, domain) {
  let queue = Promise.resolve()
  const table = async (name) => (await domain).table(name)
  async function save({ id, rule, revision }) {
    const rules = await table('rules')
    if (id !== GLOBAL) {
      const task = (await schedule.catalog()).find((t) => t.id === id)
      if (!activeRecurring(task)) throw Error('仅支持启用中的周期任务')
      if (rule !== null && task.target?.kind !== 'new') throw Error('仅支持每次新建会话')
    }
    if ((rules.get(id)?.revision ?? '') !== revision) throw new RevisionConflict('设置已变更，请刷新后重试')
    let selected = null
    if (rule !== null) {
      const { provider, model, effort } = rule
      if (
        typeof provider !== 'string' ||
        typeof model !== 'string' ||
        typeof effort !== 'string' ||
        !llm.listProviders().some((p) => p.id === provider) ||
        !(await bounded(() => llm.listModels(provider))).some((m) => m.id === model)
      )
        throw Error('模型不可用')
      const entry = await describe(llm, provider, model)
      if (effort && !entry.efforts.includes(effort)) throw Error('不支持该推理强度')
      selected = { provider, model, effort }
    }
    await rules.put(id, { revision: randomUUID(), rule: selected })
  }
  return {
    async list() {
      const [tasks, models, rules, runs] = await Promise.all([
        schedule.catalog(),
        catalog(llm),
        table('rules'),
        table('runs'),
      ])
      const defaults = rules.get(GLOBAL)
      return {
        models,
        global: {
          id: GLOBAL,
          title: '全局默认',
          supported: true,
          status: 'active',
          revision: defaults?.revision ?? '',
          rule: defaults?.rule ?? null,
          last: null,
        },
        tasks: tasks.filter(activeRecurring).map(({ id, title, status, target }) => {
          const row = rules.get(id)
          return {
            id,
            title,
            status,
            supported: target?.kind === 'new',
            revision: row?.revision ?? '',
            rule: row?.rule ?? null,
            last: runs.get(id) ?? null,
          }
        }),
      }
    },
    save(input) {
      const pending = queue.then(() => save(input))
      queue = pending.catch(() => {})
      return pending
    },
    async getRule(id) {
      // Only new-session deliveries reach here. Inherit the whole route, never mix efforts.
      const rules = await table('rules')
      return rules.get(id)?.rule ?? rules.get(GLOBAL)?.rule ?? null
    },
    async record(id, { provider = '', model = '', effort = '', status }) {
      await (await table('runs')).put(id, { provider, model, effort, status, at: new Date().toISOString() })
    },
  }
}

export function register(connection, api) {
  return connection.rpc.handle('/dsh-schedule-model', async (method, payload, signal, peer) => {
    const fail = (code, message) => ({ ok: false, error: { code, message, details: {} } })
    if (peer?.principal?.kind !== 'owner' || connection.allowsRemoteAuthorities) {
      return fail('forbidden', '仅本机所有者可用')
    }
    if (signal.aborted || !['list', 'save'].includes(method)) return fail('invalid', '请求无效')
    try {
      if (method === 'list') return { ok: true, value: await api.list() }
      if (!payload || Buffer.byteLength(JSON.stringify(payload)) > 4096) return fail('invalid', '设置无效')
      await api.save(payload)
      return { ok: true, value: null }
    } catch (e) {
      if (e instanceof RevisionConflict) return fail('conflict', e.message)
      const safe = ['仅支持每次新建会话', '仅支持启用中的周期任务', '模型不可用', '不支持该推理强度', '模型与请求不一致']
      return fail('failed', safe.includes(e?.message) ? e.message : '无法读取或保存设置，请刷新后重试')
    }
  })
}
