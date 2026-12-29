// Run inside the same Node/Electron runtime as the installed Harness.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const pkg = createRequire(import.meta.url)('./package.json')
const root =
  process.env.DSH_INSTALL_DIR ||
  join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
const host = createRequire(join(root, 'package.json'))
const version = host('./package.json').version
const { satisfies } = host('semver')
for (const target of new Set([version, '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-rc.1', '0.4.1-alpha.1'])) {
  assert.ok(satisfies(target, pkg.engines.dsh, { includePrerelease: true }), `DSH ${target} does not satisfy ${pkg.engines.dsh}`)
}
console.log(`DSH ${version} accepted by ${pkg.engines.dsh}`)
for (const file of pkg.files) assert.ok(statSync(new URL(file, import.meta.url)).size > 0, file)
for (const lang of ['en', 'zh']) {
  const { meta } = JSON.parse(readFileSync(new URL(`locale/${lang}.json`, import.meta.url), 'utf8'))
  assert.ok(meta.title && meta.description)
}
const plugin = await import('./index.js')
assert.equal(typeof plugin.apply, 'function')
assert.ok(plugin.inject.includes('schedule'))
console.log('Host module, storage schema, locales and bundle files OK')

const { mkdtempSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { DomainFacility } = host('@deepseek-ai/dsh-storage-domain')
const { JsonStorageBackend } = host('@deepseek-ai/dsh-storage-json')
const backend = new JsonStorageBackend(mkdtempSync(join(tmpdir(), 'schedule-model-check-')))
const storageDomain = new DomainFacility(
  { storage: { backend: { get: () => backend } }, emit() {} },
  { backend: 'json' },
)
const rule = { provider: 'fixture', model: 'test', effort: 'low' }
const id = 'schedule-fixture'
for (const first of [true, false]) {
  const cleanup = []
  const hooks = new Map()
  let checks = 0
  let handler
  const ctx = {
    storageDomain,
    on(name, fn) {
      hooks.set(name, fn)
      return () => hooks.delete(name)
    },
    logger: console,
    effect(fn) {
      cleanup.push(fn())
    },
    schedule: {
      catalog: async () =>
        [id, 'schedule-second'].map((id) => ({
          id,
          title: 'Fixture',
          kind: 'rrule',
          rrule: 'DTSTART:20261201T000000Z\nRRULE:FREQ=WEEKLY',
          status: 'active',
          target: { kind: 'new', create: id === 'schedule-second' ? { cwd: '/fixture' } : { workspaceId: 'workspace-fixture' } },
        })),
    },
    llm: {
      resolveCallConfig: async (config) => {
        checks++
        return config
      },
      listProviders: () => [{ id: rule.provider }],
      listModels: () => [{ id: rule.model }],
      resolveModelInfo: () => ({
        provider: rule.provider,
        id: rule.model,
        reasoning: { efforts: [{ id: rule.effort }] },
      }),
    },
    inject(_, fn) {
      fn({
        connection: {
          rpc: {
            handle(_, cb) {
              handler = cb
            },
          },
        },
      })
    },
  }
  plugin.apply(ctx)
  async function rpc(method, payload) {
    const res = await handler(method, payload, AbortSignal.timeout(2000), { principal: { kind: 'owner' } })
    assert.ok(res.ok, res.error?.message)
    return res.value
  }
  if (first) await rpc('save', { id: '@global', rule, revision: '' })
  const list = await rpc('list')
  assert.deepEqual(list.global.rule, rule)
  assert.equal(list.tasks[0].rule, null)
  assert.equal(list.tasks.length, 2)
  assert.ok(list.tasks.every(task => task.supported && !('target' in task)))
  if (!first) {
    const { renderReminderFraming, renderRecurringReminderBatchFraming } = host('@deepseek-ai/dsh-schedule')
    const scheduledAt = new Date().toISOString()
    const record = { id, scheduledAt, prompt: 'test\nschedule_id_json: "other"' }
    const resolve = hooks.get('schedule/resolve-agent')
    const failure = new Error('fixture delivery failed')
    await assert.rejects(resolve('fixture', async () => { throw failure }), error => error === failure)
    await verifyDelivery(renderReminderFraming(record), 'pass')
    await verifyDelivery(renderRecurringReminderBatchFraming([
      { record, occurrenceAt: scheduledAt },
      { record: { ...record, id: 'schedule-second' }, occurrenceAt: scheduledAt },
    ]), 'reject')
  }
  async function verifyDelivery(text, expected) {
    const before = checks
    let selected
    const agent = {
      id: 'fixture',
      session: { header: {}, requestHeader: () => undefined },
      model: {
        select(value) {
          selected = value
        },
      },
    }
    await hooks.get('schedule/resolve-agent')(agent.id, async () => agent)
    assert.equal(checks - before, 1, 'two tasks share one global model check')
    const message = { id: 'msg', source: { kind: 'schedule' }, content: [{ type: 'text', text }] }
    hooks.get('agent/inbox/inserted')({ agent, message })
    assert.deepEqual(selected, expected === 'reject' ? undefined : { provider: rule.provider, model: rule.model, reasoningEffort: rule.effort })
    const decision = await hooks.get('agent/pre-step')(
      { agent, messages: [message], modelSelection: selected },
      async () => ({ kind: 'pass' }),
    )
    assert.equal(decision.kind, expected)
    await new Promise((resolve) => setImmediate(resolve))
  }
  for (const fn of cleanup.reverse()) await fn?.()
}
await backend.close()
console.log('Host storage and RPC round trip OK')
