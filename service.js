import { randomUUID } from 'node:crypto'

async function untilAborted(run, signal) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([cancelled, run(signal)])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function bounded(run, parent) {
  const timeout = AbortSignal.timeout(10000)
  return untilAborted(run, parent ? AbortSignal.any([parent, timeout]) : timeout)
}

async function describe(llm, provider, model, parent) {
  const info = await bounded((signal) => llm.resolveModelInfo(provider, model, signal), parent)
  if (info.provider !== provider || info.id !== model) throw Error('模型与请求不一致')
  const efforts = info.reasoning?.efforts?.map((e) => e.id).filter(validId) ?? []
  return { provider, model, efforts: [...new Set(efforts)] }
}

const validId = (id) => typeof id === 'string' && id.trim() === id && !!id && !/[\x00-\x1f]/.test(id)
const uniqueIds = (items) => [...new Set(items.map((item) => item?.id).filter(validId))]

// One shared deadline and a small worker pool, not a separate fan-out per provider.
async function catalog(llm, parent) {
  const timeout = AbortSignal.timeout(15000)
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
  let failures = 0
  async function collect(items, load) {
    const rows = new Array(items.length)
    let next = 0
    const worker = async () => {
      while (next < items.length && !signal.aborted) {
        const i = next++
        try {
          rows[i] = await load(items[i])
        } catch {
          failures++ // Do not surface raw provider errors or credentials.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker))
    failures += items.length - next
    return rows.flat()
  }
  const pairs = await collect(uniqueIds(llm.listProviders()), async (provider) => {
    const models = await bounded(() => llm.listModels(provider), signal)
    return uniqueIds(models).map((model) => ({ provider, model }))
  })
  const models = await collect(pairs, ({ provider, model }) => describe(llm, provider, model, signal))
  parent?.throwIfAborted()
  return { models, catalogFailures: failures }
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
  let writing = false
  const table = (name, signal) => bounded(async () => (await domain).table(name), signal)
  async function save({ id, rule, revision }, signal) {
    signal?.throwIfAborted()
    if (writing) throw Error('上次写入尚未确认，请稍后刷新')
    if (!validId(id) || typeof revision !== 'string' || (rule !== null && (!rule || Array.isArray(rule)))) {
      throw Error('设置无效')
    }
    const rules = await table('rules', signal)
    async function checkTarget() {
      if (id === GLOBAL) return
      const task = (await bounded(() => schedule.catalog(), signal)).find((t) => t.id === id)
      if (!activeRecurring(task)) throw Error('仅支持启用中的周期任务')
      if (rule !== null && task.target?.kind !== 'new') throw Error('仅支持每次新建会话')
    }
    await checkTarget()
    if ((rules.get(id)?.revision ?? '') !== revision) throw new RevisionConflict('设置已变更，请刷新后重试')
    let selected = null
    if (rule !== null) {
      const { provider, model, effort } = rule
      if (
        !validId(provider) || !validId(model) || (effort !== '' && !validId(effort)) ||
        !llm.listProviders().some((p) => p.id === provider) ||
        !(await bounded(() => llm.listModels(provider), signal)).some((m) => m.id === model)
      )
        throw Error('模型不可用')
      const entry = await describe(llm, provider, model, signal)
      if (effort && !entry.efforts.includes(effort)) throw Error('不支持该推理强度')
      selected = { provider, model, effort }
      // A task can be paused or switched to a reused session during a slow provider lookup.
      await checkTarget()
    }
    signal?.throwIfAborted()
    // Storage has no cancellation API. Release the caller on timeout, but keep the
    // write fence until the real operation settles, even if the caller has gone.
    await untilAborted(async () => {
      writing = true
      try {
        await rules.put(id, { revision: randomUUID(), rule: selected })
      } finally {
        writing = false
      }
    }, signal)
  }
  return {
    async list(signal) {
      const [tasks, directory, rules, runs] = await Promise.all([
        bounded(() => schedule.catalog(), signal),
        catalog(llm, signal),
        table('rules', signal),
        table('runs', signal),
      ])
      const defaults = rules.get(GLOBAL)
      return {
        ...directory,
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
    save(input, parent) {
      const timeout = AbortSignal.timeout(25000)
      const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
      const pending = queue.then(() => save(input, signal))
      queue = pending.catch(() => {})
      return untilAborted(() => pending, signal)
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
      if (method === 'list') return { ok: true, value: await api.list(signal) }
      if (!payload || Buffer.byteLength(JSON.stringify(payload)) > 4096) return fail('invalid', '设置无效')
      await api.save(payload, signal)
      return { ok: true, value: null }
    } catch (e) {
      if (e instanceof RevisionConflict) return fail('conflict', e.message)
      if (signal.aborted) return fail('cancelled', '请求已取消')
      if (e?.name === 'TimeoutError') return fail('timeout', '请求超时，请刷新确认设置')
      const safe = ['仅支持每次新建会话', '仅支持启用中的周期任务', '模型不可用', '不支持该推理强度', '模型与请求不一致', '上次写入尚未确认，请稍后刷新']
      return fail('failed', safe.includes(e?.message) ? e.message : '无法读取或保存设置，请刷新后重试')
    }
  })
}
