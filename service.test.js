import test from 'node:test'
import assert from 'node:assert/strict'
import { service } from './service.js'

function fixture() {
  const tables = { rules: new Map(), runs: new Map() }
  const domain = {
    table(name) {
      const t = tables[name]
      return { get: (id) => t.get(id), put: async (id, row) => t.set(id, row) }
    },
  }
  const llm = {
    listProviders: () => [{ id: 'broken' }, { id: 'p' }],
    listModels(id) {
      if (id === 'broken') throw Error('offline')
      return [{ id: 'm' }]
    },
    resolveModelInfo: (provider, id) => ({ provider, id, reasoning: { efforts: [{ id: 'low' }] } }),
  }
  const target = { kind: 'new' }
  const schedule = {
    catalog: async () => [
      { id: 't', kind: 'weekly', target, title: 'Test', status: 'active', prompt: 'hidden' },
    ],
  }
  return { api: service({ schedule, llm }, domain), llm, target, schedule }
}
const rule = { provider: 'p', model: 'm', effort: 'low' }
const input = { id: 't', rule, revision: '' }
test('isolates provider failure and never returns prompt', async () => {
  const { api } = fixture()
  const { tasks, models } = await api.list()
  assert.equal('prompt' in tasks[0], false)
  assert.deepEqual(models, [{ provider: 'p', model: 'm', efforts: ['low'] }])
  assert.equal(await api.getRule('t'), null)
})
test('concurrent edits conflict; clear works offline; run history separate', async () => {
  const { api, llm } = fixture()
  const results = await Promise.allSettled([api.save(input), api.save(input)])
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected'],
  )
  assert.deepEqual(await api.getRule('t'), rule)
  const { revision } = (await api.list()).tasks[0]
  llm.listProviders = () => []
  await Promise.all([
    api.record('t', { ...rule, status: 'blocked' }),
    api.save({ ...input, revision, rule: null }),
  ])
  assert.equal(await api.getRule('t'), null)
  assert.equal((await api.list()).tasks[0].last.status, 'blocked')
})
test('rejects unknown tasks, models, providers and efforts', async () => {
  const { api } = fixture()
  for (const key of Object.keys(rule))
    await assert.rejects(api.save({ ...input, rule: { ...rule, [key]: 'invalid' } }))
  await assert.rejects(api.save({ ...input, id: 'missing' }))
  assert.equal(await api.getRule('t'), null)
})

test('an interrupted storage write releases callers but never allows an overlapping commit', { timeout: 1500 }, async () => {
  const { llm, schedule } = fixture()
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  let count = 0
  const domain = { table: () => ({ get() {}, put() { count++; started.resolve(); return pending.promise } }) }
  const api = service({ schedule, llm }, domain)
  const a = new AbortController(), b = new AbortController()
  const first = api.save(input, a.signal)
  await started.promise
  const second = api.save(input, b.signal)
  b.abort()
  await assert.rejects(second, { name: 'AbortError' })
  a.abort()
  await assert.rejects(first, { name: 'AbortError' })
  await assert.rejects(api.save(input), /写入/)
  assert.equal(count, 1)
  pending.resolve()
  await api.save(input)
  assert.equal(count, 2)
})

test('cancellation also interrupts opening the storage domain', { timeout: 1500 }, async () => {
  const api = service(fixture(), new Promise(() => {}))
  const a = new AbortController()
  const list = api.list(a.signal), save = api.save(input, a.signal)
  await new Promise(resolve => setImmediate(resolve))
  a.abort()
  await assert.rejects(list, { name: 'AbortError' })
  await assert.rejects(save, { name: 'AbortError' })
})

import { register } from './service.js'
test('RPC is local owner only; routing internals cannot be called', async () => {
  const connection = { rpc: { handle: (_, fn) => fn } }
  const { api } = fixture()
  const handler = register(connection, api)
  const call = (kind, method = 'save') =>
    handler(method, input, new AbortController().signal, { principal: { kind } })
  assert.equal((await call('guest')).ok, false)
  assert.equal((await call('owner', 'record')).ok, false)
  connection.allowsRemoteAuthorities = true
  assert.equal((await call('owner')).ok, false)
  assert.equal(await api.getRule('t'), null)
  connection.allowsRemoteAuthorities = false
  assert.equal((await call('owner')).ok, true)
  assert.equal((await call('owner')).error.code, 'conflict')
  assert.deepEqual((await call('owner', 'list')).value.tasks[0].rule, rule)
})
test('existing session targets can only clear a previous selection', async () => {
  const { api, target } = fixture()
  await api.save(input)
  target.kind = 'session'
  const { supported, revision } = (await api.list()).tasks[0]
  assert.equal(supported, false)
  await assert.rejects(api.save({ ...input, revision }), /新建会话/)
  await api.save({ ...input, revision, rule: null })
  assert.equal(await api.getRule('t'), null)
})

test('inherit a live global route without copying it; clearing restores the next level', async () => {
  const { api } = fixture()
  const global = { ...input, id: '@global' }
  assert.equal((await api.list()).global.rule, null)
  await api.save(global)
  assert.deepEqual(await api.getRule('t'), rule)
  assert.deepEqual(await api.getRule('future-task'), rule)
  assert.equal((await api.list()).tasks[0].rule, null)
  const override = { ...rule, effort: '' }
  await api.save({ ...input, rule: override })
  assert.deepEqual(await api.getRule('t'), override)
  const { tasks, global: saved } = await api.list()
  await assert.rejects(api.save(global), /刷新/)
  await api.save({ ...input, rule: null, revision: tasks[0].revision })
  assert.deepEqual(await api.getRule('t'), rule)
  await api.save({ ...global, revision: saved.revision, rule: null })
  assert.equal(await api.getRule('t'), null)
})
test('task model wins over an unavailable global and is not overwritten by a global edit', async () => {
  const { api, llm } = fixture()
  llm.listModels = () => [{ id: 'm' }, { id: 'other' }]
  await api.save(input)
  const global = { ...input, id: '@global', rule: { ...rule, model: 'other' } }
  await api.save(global)
  llm.listModels = () => [{ id: 'm' }]
  assert.deepEqual(await api.getRule('t'), rule)
  assert.deepEqual(await api.getRule('other-task'), global.rule)
  await assert.rejects(api.save({ ...global, revision: (await api.list()).global.revision }), /不可用/)
})

test('only active repeating schedules appear; stale saves cannot configure hidden rows', async () => {
  const { api, schedule } = fixture()
  const [base] = await schedule.catalog()
  const rows = ['every', 'daily', 'weekly', 'cron'].map((kind) => ({ ...base, id: kind, kind }))
  const rrule = 'DTSTART:20261201T000000Z\r\nRRULE:FREQ=DAILY;'
  rows.push({ ...base, id: 'repeat', kind: 'rrule', rrule: rrule + 'COUNT=10', lastDelivery: {} })
  const hidden = [
    { kind: 'at' },
    { kind: 'after' },
    { kind: 'unknown' },
    { status: 'ended' },
    { status: 'paused' },
    { kind: 'rrule', rrule: rrule + 'COUNT=1' },
    { kind: 'rrule', rrule: rrule + 'count=01;INTERVAL=3' },
  ].map((item, i) => ({ ...base, ...item, id: 'skip' + i }))
  schedule.catalog = async () => [...hidden, ...rows]
  assert.deepEqual(
    (await api.list()).tasks.map((t) => t.id),
    rows.map((t) => t.id),
  )
  for (const { id } of hidden) await assert.rejects(api.save({ ...input, id }), /周期任务/)
})

test('catalog bounds parallel lookups, deduplicates, retains order and reports omissions without error text', async () => {
  const { api, llm } = fixture()
  llm.listProviders = () => [{ id: 'p' }, { id: 'p' }]
  llm.listModels = () => Array.from({ length: 24 }, (_, i) => ({ id: String(i % 12) }))
  let active = 0, peak = 0, calls = 0
  llm.resolveModelInfo = async (provider, id) => {
    calls++
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    if (id === '1') throw Error('do not expose')
    return { provider, id, reasoning: { efforts: [{ id: 'x' }, { id: 'x' }] } }
  }
  const result = await api.list()
  assert.equal(result.catalogFailures, 1)
  assert.equal(peak, 6)
  assert.equal(calls, 12)
  assert.equal(result.models.length, 11)
  assert.deepEqual(result.models[1], { provider: 'p', model: '2', efforts: ['x'] })
  assert.doesNotMatch(JSON.stringify(result), /do not expose/)
})

test('cancelled active and queued writes and switched targets never mutate stored rules', async () => {
  const { api, llm, target } = fixture()
  const started = Promise.withResolvers()
  const a = new AbortController(), b = new AbortController()
  llm.resolveModelInfo = (_provider, _id, signal) => { started.resolve(signal); return new Promise(() => {}) }
  const first = api.save(input, a.signal), second = api.save(input, b.signal)
  const signal = await started.promise
  b.abort()
  a.abort()
  assert.equal(signal.aborted, true)
  assert.deepEqual((await Promise.allSettled([first, second])).map(r => r.reason.name), ['AbortError', 'AbortError'])
  llm.resolveModelInfo = (provider, id) => {
    target.kind = 'session'
    return { provider, id, reasoning: { efforts: [{ id: 'low' }] } }
  }
  await assert.rejects(api.save(input), /新建会话/)
  assert.equal(await api.getRule('t'), null)
})
