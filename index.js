/**
 * dsh-model-failover — when a model request dies with an exhausted quota or
 * balance, switch this Session to the next configured model and keep the same
 * objective running instead of stopping the turn for good.
 *
 * Wire facts this plugin relies on (installed Harness, `@deepseek-ai/dsh-agent-loop`):
 * - `agent/request-error` is a waterfall over one failed model-request attempt; a
 *   listener that returns `{ kind: 'retry' }` retries, anything else lets the
 *   failure stay terminal.
 * - A step fixes its route during `agent/pre-step`, and `prepareRequest()` rejects
 *   a route proposed later for the same step, so the switch cannot apply inside
 *   the failed step. `agent.model.select()` durably records the next route for the
 *   following step, and `agent.followup()` queues a waking message that starts the
 *   next turn (the loop replays the latch at driver convergence).
 *
 * @module @local/model-failover
 */
import { randomUUID } from 'node:crypto'

export const name = 'model-failover'

/** Canonical quota codes the Harness assigns, plus provider-neutral aliases. */
const DEFAULT_TRIGGER_CODES = Object.freeze([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'INSUFFICIENT_QUOTA',
  'INSUFFICIENT_BALANCE',
  'INSUFFICIENT_CREDITS',
  'BALANCE_EXHAUSTED',
  'CREDITS_EXHAUSTED',
  'OUT_OF_CREDITS',
])

/**
 * Provider wording for a terminal quota/balance rejection as opposed to a
 * transient rate limit. Chinese providers phrase this as 额度/余额 + 用尽/不足.
 */
const DEFAULT_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:额度|余额|配额)[^。\n]{0,12}?(?:用尽|耗尽|不足|超限)`
  + String.raw`|(?:用尽|耗尽)[^。\n]{0,12}?(?:额度|余额|配额)`
  + String.raw`|insufficient[\s_-]+(?:quota|balance|credits?)`
  + String.raw`|(?:quota|balance|credits?|budget)[^.\n]{0,40}?(?:exceeded|exhausted|reached|depleted)`
  + String.raw`|out[\s_-]+of[\s_-]+(?:credits?|budget)`,
  'i',
)

const DEFAULT_CONTINUE_TEXT = [
  '（自动续跑）上一轮模型请求因额度或余额用尽而中断。',
  '请从断点继续同一个目标：不要复述已完成的部分，直接执行下一步；',
  '需要落盘或验证的动作照原计划做完。',
].join('')

/**
 * Routes that are not the user's own model configuration: the signed-in
 * DeepSeek account (`deepseek-account`) and the official API-key route
 * (`deepseek-official`). Failover is about "switch to my next custom model",
 * so these are skipped unless `includeProviders` names them explicitly.
 */
const DEFAULT_EXCLUDE_PROVIDERS = Object.freeze(['deepseek-account', 'deepseek-official'])

const MAX_TRACKED_SESSIONS = 500

/** A queued line a busy composer steered into the inbox instead of executing. */
const COMMAND_LINE = /^\/failover(?:\s+([\s\S]*))?$/i

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function routeKey(route) {
  return `${route.provider}\u0000${route.model}`
}

function routeLabel(route) {
  return `${route.provider}/${route.model}`
}

function asArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

/**
 * Accept `"provider/model"` (first separator), `"provider::model"`, or an object
 * route. Model ids may themselves contain `/`, which is why `::` wins first.
 * @param {unknown} entry - raw chain entry from config.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 */
function parseRoute(entry) {
  if (typeof entry === 'string') {
    const text = entry.trim()
    if (text.length === 0) return undefined
    const boundary = text.includes('::') ? text.indexOf('::') : text.indexOf('/')
    const width = text.includes('::') ? 2 : 1
    if (boundary <= 0 || boundary + width >= text.length) return undefined
    const provider = text.slice(0, boundary).trim()
    const model = text.slice(boundary + width).trim()
    return provider.length > 0 && model.length > 0 ? { provider, model } : undefined
  }
  if (entry !== null && typeof entry === 'object') {
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
    const model = typeof entry.model === 'string' ? entry.model.trim() : ''
    if (provider.length === 0 || model.length === 0) return undefined
    const route = { provider, model }
    if (typeof entry.reasoningEffort === 'string' && entry.reasoningEffort.trim().length > 0) {
      route.reasoningEffort = entry.reasoningEffort.trim()
    }
    return route
  }
  return undefined
}

function finiteOr(value, fallback, minimum = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(minimum, value) : fallback
}

/**
 * Resolve the plugin row's config. Every field is optional; an empty config runs
 * in discovery mode and walks the routes the mounted adapters advertise.
 * @param {unknown} raw - row config from `cordis.patch.yml`.
 * @returns {object} resolved config.
 */
function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const chain = []
  for (const entry of asArray(input.chain ?? input.models)) {
    const route = parseRoute(entry)
    if (route === undefined) continue
    if (chain.some(candidate => routeKey(candidate) === routeKey(route))) continue
    chain.push(route)
  }

  const codes = asArray(input.triggerCodes)
    .map(code => String(code).trim().toUpperCase())
    .filter(code => code.length > 0)

  let triggerPattern = DEFAULT_TRIGGER_PATTERN
  if (input.triggerPattern === false) {
    triggerPattern = undefined
  } else if (typeof input.triggerPattern === 'string' && input.triggerPattern.trim().length > 0) {
    try {
      triggerPattern = new RegExp(input.triggerPattern, 'i')
    } catch {
      triggerPattern = DEFAULT_TRIGGER_PATTERN
    }
  }

  const excludeProviders = asArray(input.excludeProviders)
    .map(provider => String(provider).trim())
    .filter(provider => provider.length > 0)
  const includeProviders = asArray(input.includeProviders)
    .map(provider => String(provider).trim())
    .filter(provider => provider.length > 0)

  return {
    chain,
    autoDiscover: input.autoDiscover !== false,
    onlyConfigurable: input.onlyConfigurable !== false,
    excludeProviders: excludeProviders.length > 0 ? excludeProviders : [...DEFAULT_EXCLUDE_PROVIDERS],
    includeProviders,
    triggerCodes: codes.length > 0 ? codes : [...DEFAULT_TRIGGER_CODES],
    triggerPattern,
    continueText: typeof input.continueText === 'string' && input.continueText.trim().length > 0
      ? input.continueText
      : DEFAULT_CONTINUE_TEXT,
    autoContinue: input.autoContinue !== false,
    // Load the brake first: a profile that has been burned by a runaway
    // rotation can start paused and opt in with /failover resume.
    startPaused: input.startPaused === true,
    // A dead quota rejects in milliseconds, so any default gap silently blocks the
    // second switch. Rotation is the point; keep the gap opt-in.
    cooldownMs: finiteOr(input.cooldownMs, 0),
    // 0 means "no cap": keep rotating for as long as the account list allows.
    maxSwitchesPerSession: finiteOr(input.maxSwitchesPerSession, 60),
    // A rotation that keeps dying is a rotation nobody is watching. After this
    // many switches without a single completed turn the session pauses itself.
    // 0 disables the breaker (not recommended outside a supervised run).
    maxConsecutiveFailures: finiteOr(input.maxConsecutiveFailures, 5, 0),
    cycle: input.cycle !== false,
    discoverTimeoutMs: finiteOr(input.discoverTimeoutMs, 2500, 100),
    discoveryCacheMs: finiteOr(input.discoveryCacheMs, 60_000),
  }
}

function describeFailure(failure) {
  if (failure === null || typeof failure !== 'object') return 'unknown failure'
  const code = typeof failure.code === 'string' ? failure.code : 'UNKNOWN'
  const message = typeof failure.message === 'string' ? failure.message : ''
  const status = typeof failure.status === 'number' ? ` HTTP ${failure.status}` : ''
  return `${code}${status}${message.length > 0 ? `: ${message}` : ''}`
}

/**
 * Decide whether one failed attempt means "this account has no quota left"
 * rather than "retry later".
 * @param {unknown} failure - `LlmFailure` carried by the event.
 * @param {object} config - resolved config.
 * @returns {boolean} whether failover should take over.
 */
function isQuotaFailure(failure, config) {
  if (failure === null || typeof failure !== 'object') return false
  const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : ''
  if (code.length > 0 && config.triggerCodes.includes(code)) return true
  const message = typeof failure.message === 'string' ? failure.message : ''
  return config.triggerPattern !== undefined && message.length > 0 && config.triggerPattern.test(message)
}

function withTimeout(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(promise)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`discovery timed out after ${ms}ms`)), ms)
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * Resolve the ordered failover pool for this Session.
 *
 * The order is the order the Session's model selector shows: live provider
 * registration order, then each provider's own model order. Nothing is
 * reordered — "the next model" means the row directly below the failed one in
 * that list. Providers that are not the user's own model configuration (the
 * signed-in account and the official API-key route) are dropped by default.
 *
 * @param {object} config - resolved config.
 * @param {{ llm: unknown, discovery: { at: number, routes: object[]|undefined } }} runtime - host access and cache.
 * @returns {Promise<object[]>} candidate routes in selector order.
 */
async function resolvePool(config, runtime) {
  if (config.chain.length > 0) return config.chain
  if (!config.autoDiscover) return []

  const llm = runtime.llm
  if (llm === null || typeof llm !== 'object' || typeof llm.listProviders !== 'function') return []

  const now = Date.now()
  if (runtime.discovery.routes !== undefined && now - runtime.discovery.at <= config.discoveryCacheMs) {
    return runtime.discovery.routes
  }

  const routes = []
  try {
    const providers = asArray(await withTimeout(llm.listProviders(), config.discoverTimeoutMs))
    const registered = providers
      .map(provider => (provider !== null && typeof provider === 'object' && typeof provider.id === 'string' ? provider.id : undefined))
      .filter(id => id !== undefined)

    // Providers a user adds through Settings declare themselves here; the
    // account and official routes do not, which is the difference this plugin
    // cares about.
    const configurable = new Set()
    if (config.onlyConfigurable && typeof llm.listConfigurableProviders === 'function') {
      try {
        const entries = asArray(await withTimeout(llm.listConfigurableProviders(), config.discoverTimeoutMs))
        for (const entry of entries) {
          if (entry !== null && typeof entry === 'object' && typeof entry.provider === 'string') {
            configurable.add(entry.provider)
          }
        }
      } catch {
        // No directory on this profile: keep every registered route below.
      }
    }

    const selected = registered.filter((id) => {
      if (config.includeProviders.length > 0) return config.includeProviders.includes(id)
      if (config.excludeProviders.includes(id)) return false
      return !config.onlyConfigurable || configurable.size === 0 || configurable.has(id)
    })

    // One parallel pass keeps the whole recovery inside discoverTimeoutMs
    // instead of multiplying it by the number of mounted providers.
    const catalogues = await Promise.all(selected.map(async (id) => {
      try {
        return { id, models: asArray(await withTimeout(llm.listModels(id), config.discoverTimeoutMs)) }
      } catch {
        return { id, models: [] }
      }
    }))
    for (const { id, models } of catalogues) {
      for (const model of models) {
        if (model === null || typeof model !== 'object' || typeof model.id !== 'string') continue
        const route = { provider: id, model: model.id }
        if (routes.some(candidate => routeKey(candidate) === routeKey(route))) continue
        routes.push(route)
      }
    }
  } catch {
    // Discovery failed: keep whatever was collected so a chain still works.
  }

  runtime.discovery = { at: now, routes }
  return routes
}

/**
 * Pick the row directly below the failed route in the pool, wrapping once and
 * skipping routes this Session already tried. When the failed route is not in
 * the pool at all (for example the signed-in account model, which is excluded),
 * the pool's first row is used.
 * @param {object[]} pool - candidate routes in selector order.
 * @param {object|undefined} current - the route that just failed.
 * @param {Set<string>} attempted - routes already tried in this Session.
 * @returns {object|undefined} the next route, or undefined when none is left.
 */
function pickNext(pool, current, attempted) {
  if (pool.length === 0) return undefined
  const currentKey = current === undefined ? '' : routeKey(current)
  const index = currentKey.length === 0 ? -1 : pool.findIndex(route => routeKey(route) === currentKey)
  const start = index >= 0 ? index + 1 : 0
  const ordered = [...pool.slice(start), ...pool.slice(0, start)]
  return ordered.find(route => routeKey(route) !== currentKey && !attempted.has(routeKey(route)))
}

function continuationMessage(route, previous, text, repeat) {
  const from = previous === undefined ? '上一个模型' : routeLabel(previous)
  // After the first full pass every route has already seen the long instruction;
  // keep later wake-ups short so a long rotation does not flood the transcript.
  const body = repeat === true
    ? `[model failover] ${from} → ${routeLabel(route)}，继续原目标。`
    : `${text}\n\n[model failover] ${from} → ${routeLabel(route)}`
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind: 'user' },
  })
}

/**
 * Install quota-driven model failover on the agent loop's request-recovery hook.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context owning the listeners.
 * @param {unknown} rawConfig - row config from the bundle patch.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  /** @type {Map<string, { attempted: Set<string>, switches: number, lastAt: number, pending: { message: object } | undefined, pendingSince: number, paused: boolean }>} */
  const sessions = new Map()
  const runtime = { llm: undefined, discovery: { at: 0, routes: undefined } }
  let disposed = false

  const logger = ctx.logger ?? console
  const warn = (message, error) => {
    if (error === undefined) logger.warn(`model-failover: ${message}`)
    else logger.warn(`model-failover: ${message}: %o`, error)
  }

  function stateOf(sessionId) {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = {
        attempted: new Set(),
        switches: 0,
        lastAt: 0,
        pending: undefined,
        pendingSince: 0,
        paused: config.startPaused,
        streak: 0,
      }
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next()
        if (oldest.done === false) sessions.delete(oldest.value)
      }
      sessions.set(sessionId, state)
    }
    return state
  }

  /**
   * Deliver the queued continuation once the driver is idle.
   *
   * `agent.followup()` while the turn is still running only splices the message
   * into the inbox: `wakeDriver(false)` deliberately leaves `wakeRequested`
   * unset for a live driver ("the live driver claims queued work itself"). A
   * turn that ends by throwing never reaches that claim — `turn()` propagates,
   * `kick()` parks the phase at idle, and `wakeRequested` is false — so the
   * message would sit in `next-turn` until the user typed something. Sending it
   * after the idle transition takes `wakeDriver`'s idle branch, which starts a
   * driver immediately.
   * @param {object} agent - the agent whose driver just went idle.
   */
  function flushPending(agent) {
    const sessionId = typeof agent?.id === 'string' ? agent.id : undefined
    if (sessionId === undefined) return
    const state = sessions.get(sessionId)
    const pending = state?.pending
    if (pending === undefined) return
    state.pending = undefined

    if (state.paused) {
      logger.info?.(`model-failover: session ${sessionId} is paused; dropped the continuation`)
      return
    }

    // Anything the user already queued owns the next turn; inserting now would
    // put "continue the old objective" in the same batch as their new one.
    const inbox = agent.inbox
    if (inbox !== null && typeof inbox === 'object' && inbox.hasPending === true) {
      logger.info?.(`model-failover: session ${sessionId} already has pending user input; dropped the continuation`)
      return
    }

    try {
      if (typeof agent.followup !== 'function') throw new Error('agent.followup is unavailable')
      agent.followup(pending.message)
    } catch (error) {
      warn(`could not queue the continuation for session ${sessionId}`, error)
    }
  }

  async function handleFailover(payload, next) {
    const { agent, failure, signal } = payload
    if (disposed || signal?.aborted === true) return next()
    if (agent === null || typeof agent !== 'object') return next()
    if (!isQuotaFailure(failure, config)) return next()

    const model = agent.model
    if (model === null || typeof model !== 'object' || typeof model.select !== 'function') return next()

    const sessionId = typeof agent.id === 'string'
      ? agent.id
      : (agent.session !== null && typeof agent.session === 'object' && typeof agent.session.id === 'string' ? agent.session.id : undefined)
    if (sessionId === undefined) return next()

    const state = stateOf(sessionId)
    if (state.paused) return next()
    if (config.maxSwitchesPerSession > 0 && state.switches >= config.maxSwitchesPerSession) {
      warn(`session ${sessionId} reached maxSwitchesPerSession=${config.maxSwitchesPerSession}; leaving the failure terminal`)
      return next()
    }
    const now = Date.now()
    if (config.cooldownMs > 0 && now - state.lastAt < config.cooldownMs) {
      warn(`session ${sessionId} failover suppressed by cooldownMs=${config.cooldownMs}`)
      return next()
    }

    let current
    try {
      current = typeof model.current === 'function' ? model.current() : undefined
    } catch {
      current = undefined
    }
    if (current !== null && typeof current === 'object' && typeof current.provider === 'string' && typeof current.model === 'string') {
      state.attempted.add(routeKey(current))
    } else {
      current = undefined
    }

    try {
      runtime.llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    } catch {
      runtime.llm = undefined
    }

    let pool = []
    try {
      pool = await resolvePool(config, runtime)
    } catch (error) {
      warn('candidate discovery failed', error)
      pool = []
    }
    if (disposed) return next()

    let route = pickNext(pool, current, state.attempted)
    if (route === undefined && config.cycle && pool.length > 1) {
      // Every route has been tried once: start the rotation over instead of
      // stopping. This is the "next one is dead too, go to the one after it"
      // loop; `maxSwitchesPerSession` is the only brake.
      state.attempted.clear()
      if (current !== undefined) state.attempted.add(routeKey(current))
      state.sweeps += 1
      route = pickNext(pool, current, state.attempted)
      if (route !== undefined) {
        logger.info?.(`model-failover: session ${sessionId} completed pass ${state.sweeps} of ${pool.length} routes; cycling`)
      }
    }
    if (route === undefined) {
      warn(`no other model route to try for session ${sessionId} after ${describeFailure(failure)}`
        + (pool.length === 0 ? ' (empty candidate pool)' : ''))
      return next()
    }

    try {
      model.select(route)
      // The message is built now (it names the route that was just recorded) but
      // delivered by flushPending() after this turn converges to idle.
      if (config.autoContinue) {
        state.pending = { message: continuationMessage(route, current, config.continueText, state.sweeps > 0) }
      }
    } catch (error) {
      warn(`could not switch session ${sessionId} to ${routeLabel(route)}`, error)
      return next()
    }

    state.attempted.add(routeKey(route))
    state.switches += 1
    state.streak += 1
    state.lastAt = now
    logger.info?.(
      `model-failover: session ${sessionId} hit ${describeFailure(failure)}; continuing on ${routeLabel(route)}`,
    )
    // Circuit breaker: an unwatched rotation burns every credential in the pool
    // and floods the inbox with continuations. Once the streak reaches the cap,
    // stop switching and say why, instead of carrying on silently.
    if (config.maxConsecutiveFailures > 0 && state.streak >= config.maxConsecutiveFailures) {
      state.paused = true
      state.pending = undefined
      logger.warn?.(
        `model-failover: session ${sessionId} paused after ${state.streak} consecutive failed switches`
        + ` (maxConsecutiveFailures=${config.maxConsecutiveFailures}); /failover resume restarts it`,
      )
      return undefined
    }
    // The failed step keeps its prepared route, so no retry is requested here:
    // the queued followup opens the next turn on the newly recorded route.
    return undefined
  }

  // An exhausted quota cannot be retried into existence, so this listener runs
  // ahead of the provider retry policy (`dsh-llm-retry`) instead of letting a
  // backoff schedule spend the same dead credential a few more times.
  const disposeRequestError = ctx.on('agent/request-error', (payload, next) => {
    if (disposed) return next()
    return handleFailover(payload, next).catch((error) => {
      warn('failover handler failed', error)
      return next()
    })
  }, { prepend: true })

  const disposeSessionEvent = ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return
    const state = sessions.get(sessionId)
    if (state === undefined) return

    if (event?.type === 'turn/end') {
      const kind = event.data?.reason?.kind
      if (state.pending !== undefined) {
        if (kind === 'error') {
          // The provider killed the turn: this is the case the continuation exists for.
          state.pendingSince = event.seq
        } else {
          // The user stopped the turn, or it finished/blocked/max-tokens. Resuming
          // the borrowed objective afterwards would override that decision.
          state.pending = undefined
          logger.info?.(`model-failover: dropped the continuation for session ${sessionId} (turn ended ${kind ?? 'unknown'})`)
        }
      }
      if (kind === 'completed') {
        sessions.delete(sessionId)
        return
      }
      // Any non-error ending means the rotation is not dying on its own: a
      // user stop or a recovered turn restarts the breaker count.
      if (kind !== 'error') state.streak = 0
      if (sessions.size > MAX_TRACKED_SESSIONS) sessions.delete(sessionId)
      return
    }

    if (event?.type === 'user/message' && state.pending !== undefined) {
      const source = event.data?.source
      // `plugin:*` injections (reminders, context) are not the user deciding
      // anything; only a real user turn takes priority over the continuation.
      if (source?.kind === 'user' && event.seq > state.pendingSince) {
        state.pending = undefined
        logger.info?.(`model-failover: user input arrived before the continuation; dropped it for session ${sessionId}`)
      }
    }
  })

  // A turn that ended by throwing parks the driver at idle without claiming the
  // inbox, so the continuation is delivered exactly on this transition.
  const disposeStatus = ctx.on('agent/status', (payload) => {
    const agent = payload?.agent
    if (payload?.status !== 'idle') return
    if (agent === null || typeof agent !== 'object') return
    flushPending(agent)
  })

  /**
   * Abort one agent and drop everything queued for it. Pausing alone is not
   * enough once a continuation is already inside the host inbox: only cancel()
   * aborts the running turn AND clears the queue, so nothing can wake it again.
   * @param {object} agent - live agent to stop.
   * @param {string} sessionId - its session id, for state bookkeeping.
   * @returns {string[]} what was actually stopped.
   */
  function stopAgent(agent, sessionId) {
    const state = stateOf(sessionId)
    state.paused = true
    state.pending = undefined
    const stopped = []
    try {
      const inbox = agent?.inbox
      if (inbox !== null && typeof inbox === 'object' && typeof inbox.clear === 'function') {
        const queued = inbox.hasPending === true
        inbox.clear()
        if (queued) stopped.push('queued messages')
      }
    } catch (error) {
      warn(`could not clear the inbox for session ${sessionId}`, error)
    }
    try {
      if (typeof agent?.cancel === 'function') {
        agent.cancel({ kind: 'user' })
        stopped.push('running turn')
      }
    } catch (error) {
      warn(`could not cancel session ${sessionId}`, error)
    }
    return stopped
  }

  /** Every live agent this Host knows about, or an empty list without the service. */
  function liveAgents() {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      if (agents === null || typeof agents !== 'object' || typeof agents.list !== 'function') return []
      const list = agents.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }
  /**
   * Execute one `/failover` verb against a live agent.
   *
   * Shared by the registered command and the pre-step rescue path: a busy
   * composer steers a slash line into the inbox instead of handing it to
   * `commands.execute`, so the same verb has to be reachable from the queue.
   * @param {object} agent - receiving agent.
   * @param {string} rawVerbatim - text after the command name.
   * @returns {Promise<{kind: 'success'|'error', text: string}>} the outcome to show.
   */
  async function runVerb(agent, rawVerbatim) {
    const sessionId = typeof agent?.id === 'string' ? agent.id : undefined
    if (sessionId === undefined) return { kind: 'error', text: 'model-failover: this agent has no session id' }
    const state = stateOf(sessionId)
    const verb = String(rawVerbatim ?? '').trim().toLowerCase()

    if (verb === 'stop' || verb === 'kill' || verb === 'abort' || verb === 'stop all' || verb === 'stopall' || verb === 'kill all') {
      const every = verb === 'stop all' || verb === 'stopall' || verb === 'kill all'
      const targets = every ? liveAgents().filter(candidate => typeof candidate?.id === 'string') : [agent]
      const stopped = []
      for (const target of targets) {
        const targetId = typeof target?.id === 'string' ? target.id : undefined
        if (targetId === undefined) continue
        const what = stopAgent(target, targetId)
        stopped.push(`${targetId.slice(0, 12)}: ${what.length === 0 ? 'idle' : what.join(' + ')}`)
      }
      return {
        kind: 'success',
        text: stopped.length === 0
          ? 'model-failover: stopped (nothing was running or queued)'
          : `model-failover: stopped and paused\n${stopped.join('\n')}\n/failover resume turns it back on`,
      }
    }

    if (verb === 'pause' || verb === 'off') {
      state.paused = true
      state.pending = undefined
      state.streak = 0
      return { kind: 'success', text: 'model-failover: paused — this session will not switch models or resume on its own' }
    }
    if (verb === 'resume' || verb === 'on' || verb === 'start') {
      state.paused = false
      state.streak = 0
      return { kind: 'success', text: 'model-failover: active again' }
    }
    if (verb.length > 0 && verb !== 'status') {
      return { kind: 'error', text: 'usage: /failover [status|pause|resume|stop|stop all]' }
    }

    let current
    try {
      current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
    } catch {
      current = undefined
    }
    try {
      runtime.llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    } catch {
      runtime.llm = undefined
    }
    let pool = []
    try {
      pool = await resolvePool(config, runtime)
    } catch {
      pool = []
    }
    const next = pickNext(pool, current, state.attempted)
    const cap = config.maxSwitchesPerSession > 0 ? `${state.switches} / ${config.maxSwitchesPerSession}` : `${state.switches} (unlimited)`
    return {
      kind: 'success',
      text: [
        `model-failover: ${state.paused ? 'paused' : 'active'}`,
        `switches: ${cap}`,
        `streak: ${state.streak} / ${config.maxConsecutiveFailures}`,
        `current: ${current === undefined ? 'unknown' : routeLabel(current)}`,
        `next: ${next === undefined ? 'none' : routeLabel(next)}`,
        `candidates: ${pool.length}`,
      ].join('\n'),
    }
  }

  function installCommand() {
    let commands
    try {
      commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
    } catch {
      commands = undefined
    }
    if (commands === null || typeof commands !== 'object' || typeof commands.register !== 'function') {
      return () => {}
    }
    return commands.register({
      name: 'failover',
      description: 'Quota failover for this session: /failover [status|pause|resume|stop|stop all]',
      handler: ({ agent, rawInput }) => runVerb(agent, rawInput),
    })
  }

  const disposeCommand = installCommand()

  /** Text a queued message carries, ignoring non-text blocks. */
  function messageText(message) {
    const content = message?.content
    if (!Array.isArray(content)) return ''
    const parts = []
    for (const block of content) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('\n').trim()
  }

  /**
   * Rescue a `/failover` line the composer queued instead of executing.
   *
   * While a turn is running, `ui-conversation` submits Enter as a steer, so the
   * slash line lands in `next-step` and would otherwise reach the model — which
   * is exactly when the user needs the brake (a runaway rotation keeps the
   * composer busy). Consuming the message here makes the command reachable from
   * the queue; an emptied batch then ends the step without a model call.
   */
  const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (disposed) return decision
    if (decision === null || typeof decision !== 'object' || decision.kind !== 'enter') return decision
    if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision

    const keep = []
    const verbs = []
    for (const message of decision.messages) {
      // Only a real user message can be a command; runtime context and
      // `plugin:*` injections must keep flowing into the step.
      if (message?.source?.kind !== 'user') { keep.push(message); continue }
      const match = COMMAND_LINE.exec(messageText(message))
      if (match === null) { keep.push(message); continue }
      verbs.push(match[1] ?? 'status')
    }
    if (verbs.length === 0) return decision

    for (const verb of verbs) {
      try {
        const result = await runVerb(payload.agent, verb)
        logger.info?.(`model-failover: ran "/failover ${verb}" from the queue: ${result.text}`)
      } catch (error) {
        warn(`could not run "/failover ${verb}" from the queue`, error)
      }
    }
    return { ...decision, messages: keep }
  })

  ctx.effect(() => () => {
    disposed = true
    disposeRequestError()
    disposeSessionEvent()
    disposeStatus()
    disposeCommand()
    disposePreStep()
    sessions.clear()
  }, 'model-failover: release failover listeners')
}
