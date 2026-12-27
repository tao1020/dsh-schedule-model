import { activeRecurring } from './service.js'

/**
 * Per-schedule model routing for DeepSeek Harness.
 *
 * DSH freezes an Agent step's model selection at the top of its first
 * `preStep` (`dsh-agent-loop/src/agent.ts:296`), before `agent/pre-step`
 * listeners run. The supported way to change that selection is therefore
 * `agent.model.select()` before step preparation. A schedule delivery activates
 * its Agent through `schedule/resolve-agent` and then queues the reminder with
 * `agent.followup()`. We use the first hook to await and validate the rule, and
 * the synchronous `agent/inbox/inserted` notification (which runs before
 * `followup()` wakes the driver) to install it. If the rule is non-null but
 * cannot be installed, `agent/pre-step` rejects the step so the default model
 * is never called.
 *
 * Scope: only rules whose `target.kind === 'new'` may affect routing.
 * `[SCHEDULE CHANGE]` notices also use `source.kind === 'schedule'` and must be
 * ignored, so identity is read only from the exact reminder framing lines:
 * `schedule_id_json: "<id>"` for one reminder, or `reminders_json: [...]` for a
 * batch. Only a pristine, non-subagent Session receiving such a reminder is
 * eligible; ordinary Sessions and subagents are never touched.
 */

const EMPTY_ROUTE = Object.freeze({ provider: '', model: '', effort: '' })
const SCHEDULED_MESSAGE_FRAMING = 'This is a scheduled message from the user'
const PRELOAD_TIMEOUT_MS = 10_000

function warn(ctx, message) {
  try {
    const logger = ctx?.logger
    // Never log raw thrown values or provider text: they may include prompts,
    // credentials, or arbitrary third-party content.
    if (typeof logger?.warn === 'function') logger.warn(`schedule-model routing: ${message}`)
  } catch {
    // Logging must never change routing or fail a Session.
  }
}

function getService(ctx, name) {
  if (ctx && typeof ctx.get === 'function') {
    try {
      const service = ctx.get(name)
      if (service !== undefined && service !== null) return service
    } catch {
      // Fall back to the directly injected service property below.
    }
  }
  return ctx?.[name]
}

function toDshSelection(route) {
  return {
    provider: route.provider,
    model: route.model,
    ...(route.effort === '' ? {} : { reasoningEffort: route.effort }),
  }
}

/** Validate the public rule shape without silently coercing missing identifiers. */
function normalizeRule(raw) {
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('rule must be null or an object with provider/model/effort')
  }
  const { provider, model, effort } = raw
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('rule.provider must be a non-empty string')
  }
  if (typeof model !== 'string' || model.trim() === '') {
    throw new TypeError('rule.model must be a non-empty string')
  }
  if (effort !== undefined && effort !== null && typeof effort !== 'string') {
    throw new TypeError('rule.effort must be a string when present')
  }
  const normalizedEffort = typeof effort === 'string' ? effort : ''
  if (normalizedEffort.trim() !== normalizedEffort) {
    throw new TypeError('rule.effort must not contain surrounding whitespace')
  }
  return { provider, model, effort: normalizedEffort }
}

/** Best-effort route fields for recording a rejected malformed rule. */
function rawRoute(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_ROUTE }
  return {
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    effort: typeof raw.effort === 'string' ? raw.effort : '',
  }
}

/**
 * Read schedule identities only from the exact, line-addressed reminder
 * framing. Later prompt text is a JSON string and cannot supply a line; a
 * `[SCHEDULE CHANGE]` notice or a user-authored message is rejected as
 * non-reminder framing and ignored.
 */
function parseReminderFraming(message) {
  const content = message?.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .map(block => typeof block === 'string' ? block : block?.type === 'text' && typeof block.text === 'string' ? block.text : '')
      .join('\n')
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const marker = lines[0]
  if (marker !== '[SCHEDULE REMINDER]' && marker !== '[SCHEDULE REMINDER BATCH]') {
    return { kind: 'ignore' }
  }
  if (lines[1] !== SCHEDULED_MESSAGE_FRAMING) return { kind: 'invalid' }

  if (marker === '[SCHEDULE REMINDER]') {
    if (typeof lines[2] !== 'string' || !lines[2].startsWith('schedule_id_json:')) return { kind: 'invalid' }
    let value
    try {
      value = JSON.parse(lines[2].slice('schedule_id_json:'.length).trim())
    } catch {
      return { kind: 'invalid' }
    }
    if (typeof value !== 'string' || value === '') return { kind: 'invalid' }
    return { kind: 'ok', ids: [value] }
  }

  if (typeof lines[2] !== 'string' || !lines[2].startsWith('reminders_json:')) return { kind: 'invalid' }
  let batch
  try {
    batch = JSON.parse(lines[2].slice('reminders_json:'.length).trim())
  } catch {
    return { kind: 'invalid' }
  }
  if (!Array.isArray(batch) || batch.length === 0) return { kind: 'invalid' }
  const ids = []
  for (const item of batch) {
    if (typeof item?.schedule_id !== 'string' || item.schedule_id === '') {
      return { kind: 'invalid' }
    }
    ids.push(item.schedule_id)
  }
  return { kind: 'ok', ids: [...new Set(ids)] }
}

/**
 * Whether this Agent is still a pristine schedule-owned new Session. Returning
 * false leaves its default route and normal lifecycle completely untouched.
 */
function isFreshEligibleSession(agent, currentMessageId, unopened = false) {
  const session = agent?.session
  if (session === null || typeof session !== 'object') return false
  const header = session.header
  if (header === null || typeof header !== 'object') return false
  if (header.origin !== undefined) return false
  if (header.parentSession !== undefined) return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  if (header.isSeeded === true) return false
  if (typeof session.requestHeader === 'function' && session.requestHeader() != null) return false

  let events = []
  try {
    if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
    else if (Array.isArray(session.events)) events = session.events
  } catch {
    return false
  }
  if (Array.isArray(events)) {
    for (const event of events) {
      const type = event?.type
      if (type === 'request/header' || type === 'step/start' || (type === 'turn/start' && !unopened)
        || type === 'user/message' || type === 'assistant/message') return false
    }
  }

  const pending = [
    ...(Array.isArray(agent?.inbox?.nextTurn) ? agent.inbox.nextTurn : []),
    ...(Array.isArray(agent?.inbox?.nextStep) ? agent.inbox.nextStep : []),
  ]
  if (pending.some(message => message?.id !== currentMessageId && message?.source?.kind !== 'schedule')) {
    return false
  }
  return true
}

// Restart can restore the queued reminder before or after turn/start.
// Never infer a recovery from turn/start alone: bind the queued identity to its receipt.
function queuedReminder(agent) {
  const pending = [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]
  if (pending.length !== 1 || pending[0].source?.kind !== 'schedule' || !pending[0].id) return
  const framing = parseReminderFraming(pending[0])
  if (framing.kind === 'ok' && framing.ids.length === 1) return { messageId: pending[0].id, id: framing.ids[0] }
}

/** Resolve and validate one rule against the live LLM runtime. Never throws. */
async function evaluateRule(ctx, getRule, id, signal, checks) {
  let raw
  try {
    raw = await getRule(id)
  } catch {
    return { status: 'rejected', ...EMPTY_ROUTE }
  }

  if (raw === null) return { status: 'none', ...EMPTY_ROUTE }

  let route
  try {
    route = normalizeRule(raw)
  } catch {
    return { status: 'rejected', ...rawRoute(raw) }
  }
  if (route === null) return { status: 'none', ...EMPTY_ROUTE }

  // Share only identical routes in this delivery, never across agents or later runs.
  const key = JSON.stringify([route.provider, route.model, route.effort])
  if (!checks.routes.has(key)) checks.routes.set(key, validateRoute(ctx, route, signal, checks.providers))
  return checks.routes.get(key)
}

async function validateRoute(ctx, route, signal, providers) {
  try {
    const llm = getService(ctx, 'llm')
    if (llm === undefined || typeof llm.listModels !== 'function' || typeof llm.resolveCallConfig !== 'function') {
      throw new Error('LLM service is unavailable')
    }
    // `resolveCallConfig` consults the adapter's exact-model resolver and does
    // not require catalog membership (`dsh-llm/src/index.ts:749-769,901-948`).
    // Re-check the live catalog on every delivery so a removed/disabled model is
    // rejected instead of falling back to the default route.
    signal.throwIfAborted()
    if (!providers.has(route.provider)) {
      providers.set(route.provider, Promise.resolve().then(() => llm.listModels(route.provider)))
    }
    const models = await providers.get(route.provider)
    signal.throwIfAborted()
    if (!Array.isArray(models) || !models.some(model => model?.id === route.model)) {
      throw new Error(`model "${route.provider}/${route.model}" is not in the provider catalog`)
    }
    const requested = toDshSelection(route)
    const resolved = await llm.resolveCallConfig(requested, signal)
    if (
      resolved === null || typeof resolved !== 'object'
      || resolved.provider !== route.provider
      || resolved.model !== route.model
      || (route.effort !== '' && resolved.reasoningEffort !== route.effort)
    ) {
      throw new Error('resolveCallConfig substituted the requested provider/model/effort')
    }
    return { status: 'applied', ...route }
  } catch {
    return { status: 'rejected', ...route }
  }
}

/**
 * Install schedule-aware model routing on a DSH Host context.
 *
 * Required Host services: `llm` and `schedule`.
 *
 * @param {object} ctx - DSH Cordis context.
 * @param {object} callbacks - Rule and outcome callbacks.
 * @param {(id: string) => Promise<null | {provider: string, model: string, effort?: string}>} callbacks.getRule
 * @param {(id: string, outcome: {provider: string, model: string, effort: string, status: 'applied' | 'rejected'}) => Promise<void>} callbacks.record
 * @returns {() => void} Idempotent disposer for all installed listeners.
 */
export function installRouting(ctx, { getRule, record } = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('installRouting requires a Cordis context with ctx.on()')
  }
  if (typeof getRule !== 'function') throw new TypeError('installRouting requires getRule(id)')
  if (typeof record !== 'function') throw new TypeError('installRouting requires record(id, outcome)')

  let disposed = false
  /** Per-Agent catalog target kinds and prepared rules from `schedule/resolve-agent`. */
  const preloadByAgent = new WeakMap()
  /** Per-Agent first-delivery routing state; isolates ordinary/subagent Sessions. */
  const stateByAgent = new WeakMap()

  function emitRecord(id, outcome) {
    if (disposed || typeof id !== 'string' || id === '') return
    try {
      Promise.resolve(record(id, {
        provider: outcome.provider ?? '',
        model: outcome.model ?? '',
        effort: outcome.effort ?? '',
        status: outcome.status,
      })).catch(() => warn(ctx, 'recording a schedule routing outcome failed'))
    } catch {
      warn(ctx, 'recording a schedule routing outcome failed')
    }
  }

  async function preloadForAgent(agent) {
    if (disposed) return
    const recovery = queuedReminder(agent)
    const eligible = () => isFreshEligibleSession(agent, undefined, !!recovery)
    if (!eligible()) return
    const failed = { targetKinds: new Map(), prepared: new Map(), failed: true, recovery }
    preloadByAgent.delete(agent)
    const schedule = getService(ctx, 'schedule')
    if (schedule === undefined || typeof schedule.catalog !== 'function') {
      preloadByAgent.set(agent, failed)
      return
    }

    const controller = new AbortController()
    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('schedule routing preload timed out'))
      }, PRELOAD_TIMEOUT_MS)
    })
    // Valid until the timer fires; clearing in finally avoids a later rejection.
    deadline.catch(() => {})

    let prepared
    let ids
    let entries
    try {
      entries = await Promise.race([Promise.resolve().then(() => schedule.catalog()), deadline])
      if (disposed || !eligible()) return

      const targetKinds = new Map()
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (typeof entry?.id !== 'string' || entry.id === '') continue
        if (!activeRecurring(entry)) continue
        if (recovery && entry.id !== recovery.id) continue
        const kind = entry.target?.kind
        if (recovery && kind === 'new' && (entry.lastDelivery?.messageId !== recovery.messageId
          || entry.lastDelivery.targetSessionId !== agent.id)) {
          preloadByAgent.set(agent, failed)
          warn(ctx, 'cannot verify the delivery receipt for a recovered reminder')
          return
        }
        if (typeof kind === 'string') targetKinds.set(entry.id, kind)
      }
      const checks = { routes: new Map(), providers: new Map() }
      prepared = new Map()
      preloadByAgent.set(agent, { targetKinds, prepared, recovery })
      // Only target.kind === 'new' tasks may use the scheduled model rule.
      ids = [...targetKinds].filter(([, kind]) => kind === 'new').map(([id]) => id)
      await Promise.race([
        Promise.all(ids.map(async id => {
          let result
          try {
            result = await evaluateRule(ctx, getRule, id, controller.signal, checks)
          } catch {
            result = { status: 'rejected', ...EMPTY_ROUTE }
          }
          // A timed-out preload must remain rejected even if a late promise resolves.
          if (!controller.signal.aborted && !prepared.has(id)) prepared.set(id, result)
        })),
        deadline,
      ])
    } catch {
      warn(ctx, 'schedule routing preload failed or timed out')
      if (prepared === undefined && !disposed && eligible()) {
        preloadByAgent.set(agent, failed)
      }
    } finally {
      clearTimeout(timer)
      if (prepared !== undefined) {
        for (const id of ids ?? []) {
          if (!prepared.has(id)) prepared.set(id, { status: 'rejected', ...EMPTY_ROUTE })
        }
      }
    }
  }

  function rejectFirstStep(agent, message, id, outcome) {
    stateByAgent.set(agent, {
      handled: true,
      pendingReject: {
        id,
        messageId: message.id,
        route: {
          provider: outcome?.provider ?? '',
          model: outcome?.model ?? '',
          effort: outcome?.effort ?? '',
        },
        recorded: false,
      },
    })
  }

  const listeners = []
  const listen = (name, handler, options) => {
    const off = options === undefined ? ctx.on(name, handler) : ctx.on(name, handler, options)
    listeners.push(off)
  }

  // Called on every schedule delivery activation, before `send()`/`followup()`.
  listen('schedule/resolve-agent', async (_sessionId, next) => {
    const agent = await next()
    try {
      await preloadForAgent(agent)
    } catch {
      warn(ctx, 'schedule routing preload failed')
    }
    return agent
  })

  // Synchronous notification from followup/splice, before the driver is woken.
  listen('agent/inbox/inserted', ({ agent, message }) => {
    if (disposed) return
    if (message?.source?.kind !== 'schedule') return
    const framing = parseReminderFraming(message)
    // `[SCHEDULE CHANGE]` notices and ordinary text are not deliveries.
    if (framing.kind === 'ignore') return
    if (stateByAgent.has(agent)) return
    const preload = preloadByAgent.get(agent)
    const recovery = preload?.recovery
    if (recovery && (recovery.messageId !== message.id || framing.kind !== 'ok'
      || framing.ids.length !== 1 || framing.ids[0] !== recovery.id)) return
    if (!isFreshEligibleSession(agent, message.id, !!recovery)) return

    if (framing.kind === 'invalid') {
      rejectFirstStep(agent, message, '', { ...EMPTY_ROUTE })
      warn(ctx, 'rejected a schedule reminder with invalid framing')
      return
    }
    if (preload === undefined) return
    if (preload.failed === true) {
      const id = framing.ids.length === 1 ? framing.ids[0] : ''
      rejectFirstStep(agent, message, recovery ? '' : id, { ...EMPTY_ROUTE })
      warn(ctx, 'rejected a schedule reminder because rule preload failed')
      return
    }
    // Do not intervene for target kinds other than `new` (or tasks unknown to
    // the catalog snapshot taken for this delivery).
    if (framing.ids.some(id => preload.targetKinds.get(id) !== 'new')) return
    if (framing.ids.length !== 1) {
      rejectFirstStep(agent, message, '', { ...EMPTY_ROUTE })
      warn(ctx, 'rejected an ambiguous batch reminder for new-session targets')
      return
    }
    const id = framing.ids[0]
    let prepared = preload.prepared.get(id)
    if (prepared === undefined) {
      rejectFirstStep(agent, message, id, { ...EMPTY_ROUTE })
      warn(ctx, 'rejected a new-session schedule because its rule was not resolved before step preparation')
      return
    }
    const restoreDefault = !!recovery && prepared.status === 'none'
    if (restoreDefault) {
      // AgentModel.current() prefers the durable pending selection. Only the
      // Agent options describe the fallback without that previous override.
      try {
        const { provider, model, reasoningEffort } = agent.options
        prepared = normalizeRule({ provider, model, effort: reasoningEffort })
      } catch {
        rejectFirstStep(agent, message, id, prepared)
        warn(ctx, 'cannot determine the host default for a recovered reminder')
        return
      }
    } else if (prepared.status === 'none') {
      stateByAgent.set(agent, { handled: true })
      return
    } else if (prepared.status !== 'applied') {
      rejectFirstStep(agent, message, id, prepared)
      return
    }

    try {
      const selection = toDshSelection(prepared)
      const current = restoreDefault && agent.model.current()
      if (!current || current.provider !== selection.provider || current.model !== selection.model
        || current.reasoningEffort !== selection.reasoningEffort) {
        agent.model.select(selection)
      }
    } catch {
      rejectFirstStep(agent, message, id, prepared)
      warn(ctx, 'selecting the scheduled model failed')
      return
    }
    stateByAgent.set(agent, {
      handled: true,
      scheduleId: id,
      restoreDefault,
      appliedRoute: {
        provider: prepared.provider,
        model: prepared.model,
        effort: prepared.effort,
      },
      pendingVerify: true,
      appliedRecorded: false,
    })
  }, { prepend: true })

  // Verify the frozen pre-step selection and record applied only after it
  // matches; fail closed for a rejected rule or a substituted selection.
  listen('agent/pre-step', async (payload, next) => {
    const { agent, messages, modelSelection } = payload ?? {}
    const state = stateByAgent.get(agent)
    const rejection = state?.pendingReject
    if (rejection !== undefined && Array.isArray(messages)
      && messages.some(message => message?.id === rejection.messageId)) {
      if (!rejection.recorded) {
        rejection.recorded = true
        emitRecord(rejection.id, { ...rejection.route, status: 'rejected' })
      }
      return { kind: 'reject' }
    }
    if (state?.pendingVerify === true && state.appliedRoute !== undefined) {
      const expected = state.appliedRoute
      const actual = modelSelection
      const matches = actual !== null && typeof actual === 'object'
        && actual.provider === expected.provider
        && actual.model === expected.model
        && ((!state.restoreDefault && expected.effort === '') || actual.reasoningEffort === (expected.effort || undefined))
      if (!matches) {
        if (!state.mismatchRecorded) {
          state.mismatchRecorded = true
          emitRecord(state.scheduleId, { ...expected, status: 'rejected' })
          warn(ctx, 'rejected a schedule step because its prepared model selection did not match')
        }
        return { kind: 'reject' }
      }
      const decision = await next()
      if (decision?.kind !== 'reject' && !state.appliedRecorded) {
        state.pendingVerify = false
        state.appliedRecorded = true
        if (!state.restoreDefault) emitRecord(state.scheduleId, { ...expected, status: 'applied' })
      }
      return decision
    }
    return next()
  }, { prepend: true })

  return function dispose() {
    if (disposed) return
    disposed = true
    for (const off of listeners) {
      try {
        if (typeof off === 'function') off()
        else if (typeof off?.dispose === 'function') off.dispose()
      } catch {
        // Idempotent teardown must continue removing the remaining listeners.
      }
    }
    listeners.length = 0
  }
}
