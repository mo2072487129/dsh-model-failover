/**
 * Unit checks for @local/model-failover.
 *
 * The plugin touches three harness surfaces — the `agent/request-error`
 * waterfall, the `agent/status` feed, and `session/event` — so a fake context
 * plus a fake agent exercises every decision path without booting a Harness.
 *
 * The wake-up path matters: a turn that ends by throwing parks the driver at
 * idle without claiming the inbox, so the continuation is delivered on the
 * idle transition (`agent/status`), never during the running turn.
 *
 * Run: node tools/test-failover.mjs
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function harness(config, services = {}) {
  const listeners = new Map()
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    effect(callback) {
      callback()
      return () => {}
    },
    get(service) {
      return ctx.services?.[service]
    },
    logger: { info() {}, warn() {} },
    services: { ...services },
  }
  apply(ctx, config)
  const requestError = listeners.get('agent/request-error')
  const status = listeners.get('agent/status')
  assert.equal(typeof requestError, 'function', 'agent/request-error listener must be installed')
  assert.equal(typeof status, 'function', 'agent/status listener must be installed')
  return { ctx, requestError, status, listeners }
}

function fakeAgent(current, id = 'session-1') {
  const selected = []
  const followups = []
  const cancels = []
  const cleared = []
  const agent = {
    id,
    session: { id },
    model: {
      current: () => current,
      select(route) { selected.push(route) },
    },
    inbox: {
      hasPending: false,
      clear() { cleared.push(true); agent.inbox.hasPending = false },
    },
    followup(message) { followups.push(message) },
    cancel(cause, options) { cancels.push({ cause, options }) },
    selected,
    followups,
    cancels,
    cleared,
  }
  return agent
}

/** Simulate the driver converging: the turn threw, the loop parks at idle. */
function converge(status, agent, state = 'idle') {
  status({ agent, status: state })
}

const quotaFailure = { code: 'QUOTA', message: 'insufficient quota for this account' }
const chineseQuotaFailure = { code: 'UNKNOWN', message: '当前请求的额度已用尽' }
const signal = () => new AbortController().signal

async function fail(requestError, agent, failure, position = {}) {
  return requestError(
    { agent, turn: position.turn ?? 1, step: position.step ?? 1, provider: position.provider ?? 'x', failure, signal: signal() },
    async () => undefined,
  )
}

async function caseSwitchOnCode() {
  const { requestError, status } = harness({
    chain: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }],
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  let nextCalls = 0
  const action = await requestError(
    { agent, turn: 1, step: 1, provider: 'a', failure: quotaFailure, signal: signal() },
    async () => { nextCalls += 1; return { kind: 'retry' } },
  )
  assert.equal(action, undefined, 'terminal so the failed step keeps its route')
  assert.equal(nextCalls, 0, 'downstream retry must not run after a switch')
  assert.deepEqual(agent.selected, [{ provider: 'b', model: 'm2' }])
  assert.equal(agent.followups.length, 0, 'nothing may enter the inbox while the turn is still running')

  converge(status, agent, 'running')
  assert.equal(agent.followups.length, 0, 'a running status is not a wake point')

  converge(status, agent)
  assert.equal(agent.followups.length, 1, 'the idle transition delivers exactly one continuation')
  const message = agent.followups[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'user')
  assert.match(message.content[0].text, /\[model failover\] a\/m1 → b\/m2/)
  assert.ok(Object.isFrozen(message), 'queued message stays immutable')

  converge(status, agent)
  assert.equal(agent.followups.length, 1, 'a second idle transition must not duplicate it')
}

async function caseChineseWording() {
  const { requestError, status } = harness({
    chain: [{ provider: 'x', model: 'main' }, { provider: 'y', model: 'backup' }],
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'x', model: 'main' })
  await fail(requestError, agent, chineseQuotaFailure, { provider: 'x' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'y', model: 'backup' }], '中文额度文案同样触发')
  assert.equal(agent.followups.length, 1)
}

async function caseNonQuotaUntouched() {
  const { requestError, status } = harness({
    chain: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }],
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  let nextCalls = 0
  const action = await requestError(
    { agent, turn: 1, step: 1, provider: 'a', failure: { code: 'RATE_LIMIT', message: 'slow down' }, signal: signal() },
    async () => { nextCalls += 1; return { kind: 'retry' } },
  )
  converge(status, agent)
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(nextCalls, 1)
  assert.equal(agent.selected.length, 0)
  assert.equal(agent.followups.length, 0)
}

async function caseNoCandidate() {
  const { requestError, status } = harness({
    chain: [{ provider: 'a', model: 'm1' }],
    autoDiscover: false,
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  let nextCalls = 0
  await requestError(
    { agent, turn: 1, step: 1, provider: 'a', failure: quotaFailure, signal: signal() },
    async () => { nextCalls += 1; return undefined },
  )
  converge(status, agent)
  assert.equal(nextCalls, 1, 'without a candidate the failure stays owned by the loop')
  assert.equal(agent.selected.length, 0)
  assert.equal(agent.followups.length, 0)
}

/** A catalog shaped like the real profile: account route first, then custom providers. */
function catalogLlm({ configurable = ['customA', 'customB'], models = {} } = {}) {
  return {
    async listProviders() {
      return [{ id: 'deepseek-account' }, { id: 'deepseek-official' }, { id: 'customA' }, { id: 'customB' }]
    },
    async listConfigurableProviders() {
      return configurable.map(provider => ({ provider }))
    },
    async listModels(provider) {
      if (models[provider] !== undefined) return models[provider]
      throw new Error(`provider "${provider}" is unavailable`)
    },
  }
}

async function caseSkipsAccountRoutes() {
  const { ctx, requestError, status } = harness({ cooldownMs: 0 })
  ctx.services.llm = catalogLlm({
    models: {
      'deepseek-account': [{ id: 'account-large' }, { id: 'account-small' }],
      'deepseek-official': [{ id: 'official-chat' }],
      customA: [{ id: 'a-1' }, { id: 'a-2' }],
      customB: [{ id: 'b-1' }],
    },
  })
  const agent = fakeAgent({ provider: 'deepseek-account', model: 'account-large' })
  await fail(requestError, agent, quotaFailure, { provider: 'deepseek-account' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'customA', model: 'a-1' }],
    '账号模型额度用尽时落到第一个自定义模型，不是账号组里的下一个，也不是官方路由')
}

async function caseNextRowInSelectorOrder() {
  const { ctx, requestError, status } = harness({ cooldownMs: 0 })
  ctx.services.llm = catalogLlm({
    models: {
      'deepseek-account': [{ id: 'account-large' }],
      'deepseek-official': [{ id: 'official-chat' }],
      customA: [{ id: 'a-1' }, { id: 'a-2' }, { id: 'a-3' }],
      customB: [{ id: 'b-1' }],
    },
  })
  const agent = fakeAgent({ provider: 'customA', model: 'a-2' })
  await fail(requestError, agent, quotaFailure, { provider: 'customA' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'customA', model: 'a-3' }],
    '就是模型列表里当前项下面的那一行，不跨到别的 provider')
}

async function caseWrapsAtPoolEnd() {
  const { ctx, requestError, status } = harness({ cooldownMs: 0 })
  ctx.services.llm = catalogLlm({
    models: {
      'deepseek-account': [{ id: 'account-large' }],
      'deepseek-official': [{ id: 'official-chat' }],
      customA: [{ id: 'a-1' }],
      customB: [{ id: 'b-1' }],
    },
  })
  const agent = fakeAgent({ provider: 'customB', model: 'b-1' })
  await fail(requestError, agent, quotaFailure, { provider: 'customB' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'customA', model: 'a-1' }],
    '走到列表末尾后环状回到第一个自定义模型')
}

async function caseOnlyConfigurable() {
  const { ctx, requestError, status } = harness({ cooldownMs: 0 })
  ctx.services.llm = catalogLlm({
    configurable: ['customB'],
    models: {
      'deepseek-account': [{ id: 'account-large' }],
      'deepseek-official': [{ id: 'official-chat' }],
      customA: [{ id: 'a-1' }],
      customB: [{ id: 'b-1' }],
    },
  })
  const agent = fakeAgent({ provider: 'customA', model: 'a-1' })
  await fail(requestError, agent, quotaFailure, { provider: 'customA' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'customB', model: 'b-1' }],
    'onlyConfigurable 只保留设置里添加的 provider')
}

async function caseIncludeProvidersWins() {
  const { ctx, requestError, status } = harness({ chain: [], includeProviders: ['customB'], cooldownMs: 0 })
  ctx.services.llm = catalogLlm({
    models: {
      'deepseek-account': [{ id: 'account-large' }],
      'deepseek-official': [{ id: 'official-chat' }],
      customA: [{ id: 'a-1' }],
      customB: [{ id: 'b-1' }],
    },
  })
  const agent = fakeAgent({ provider: 'customA', model: 'a-1' })
  await fail(requestError, agent, quotaFailure, { provider: 'customA' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'customB', model: 'b-1' }], 'includeProviders 作为白名单')
}

async function caseChainKeepsItsOwnOrder() {
  const { requestError, status } = harness({
    chain: ['vendor-b/chat-large', 'vendor-c/chat-large'],
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'vendor-a', model: 'chat-large' })
  await fail(requestError, agent, quotaFailure, { provider: 'vendor-a' })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'vendor-b', model: 'chat-large' }],
    '显式 chain 按书写顺序取第一个未试过的')
}

async function caseCyclesAfterPoolExhausted() {
  const { requestError, status } = harness({
    chain: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }],
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  converge(status, agent)
  // The second model is exhausted too: the rotation must wrap, not stop.
  agent.model.current = () => ({ provider: 'b', model: 'm2' })
  await fail(requestError, agent, quotaFailure, { turn: 2 })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'b', model: 'm2' }, { provider: 'a', model: 'm1' }],
    '第二名也空时回到第一名，继续循环')
  assert.equal(agent.followups.length, 2, '每次切换都投一条续跑')
}

async function caseCycleRepeatsAcrossPasses() {
  const { requestError, status } = harness({
    chain: ['a/m1', 'b/m2'],
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  const order = [
    { provider: 'b', model: 'm2' },
    { provider: 'a', model: 'm1' },
    { provider: 'b', model: 'm2' },
  ]
  for (let index = 0; index < order.length; index += 1) {
    await fail(requestError, agent, quotaFailure, { turn: index + 1 })
    converge(status, agent)
    agent.model.current = () => order[index]
  }
  assert.deepEqual(agent.selected, order, 'a→b→a→b 连续循环')
  assert.equal(agent.followups.length, 3)
}

async function caseSingleRouteDoesNotSpin() {
  const { requestError, status } = harness({ chain: [{ provider: 'a', model: 'm1' }], cooldownMs: 0 })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  let nextCalls = 0
  await requestError(
    { agent, turn: 1, step: 1, provider: 'a', failure: quotaFailure, signal: signal() },
    async () => { nextCalls += 1; return undefined },
  )
  converge(status, agent)
  assert.equal(nextCalls, 1, '只有一个候选且就是当前模型时不能原地打转')
  assert.equal(agent.followups.length, 0)
}

async function caseCycleDisabledStops() {
  const { requestError, status } = harness({
    chain: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }],
    cycle: false,
    cooldownMs: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  converge(status, agent)
  agent.model.current = () => ({ provider: 'b', model: 'm2' })
  let nextCalls = 0
  await requestError(
    { agent, turn: 2, step: 1, provider: 'b', failure: quotaFailure, signal: signal() },
    async () => { nextCalls += 1; return undefined },
  )
  converge(status, agent)
  assert.equal(nextCalls, 1, 'cycle: false 时试完即停')
  assert.deepEqual(agent.selected, [{ provider: 'b', model: 'm2' }])
}

async function caseUnlimitedSwitches() {
  const { requestError, status } = harness({
    chain: ['a/m1', 'b/m2'],
    cooldownMs: 0,
    maxSwitchesPerSession: 0,
    maxConsecutiveFailures: 0,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  for (let index = 0; index < 6; index += 1) {
    await fail(requestError, agent, quotaFailure, { turn: index + 1 })
    converge(status, agent)
    agent.model.current = () => agent.selected[agent.selected.length - 1]
  }
  assert.equal(agent.selected.length, 6, 'maxSwitchesPerSession: 0 表示不限次')
}

async function caseCircuitBreakerPauses() {
  const { requestError, status } = harness({
    chain: ['a/m1', 'b/m2'],
    cooldownMs: 0,
    maxConsecutiveFailures: 3,
  })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  for (let index = 0; index < 3; index += 1) {
    await fail(requestError, agent, quotaFailure, { turn: index + 1 })
    converge(status, agent)
    agent.model.current = () => agent.selected[agent.selected.length - 1]
  }
  assert.equal(agent.selected.length, 3, '连续 3 次切换后到顶')
  await fail(requestError, agent, quotaFailure, { turn: 4 })
  converge(status, agent)
  assert.equal(agent.selected.length, 3, '熔断后不再切换')
  assert.equal(agent.followups.length, 2, '触发熔断的那一次不再代投续跑，队列就此停住')
}

async function caseBreakerResetsOnResume() {
  const registered = []
  const { requestError, status } = harness(
    { chain: ['a/m1', 'b/m2'], cooldownMs: 0, maxConsecutiveFailures: 3 },
    { commands: { register(definition) { registered.push(definition); return () => {} } } },
  )
  const command = registered.find(definition => definition.name === 'failover')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  for (let index = 0; index < 3; index += 1) {
    await fail(requestError, agent, quotaFailure, { turn: index + 1 })
    converge(status, agent)
    agent.model.current = () => agent.selected[agent.selected.length - 1]
  }
  await command.handler({ agent, rawInput: 'resume' })
  await fail(requestError, agent, quotaFailure, { turn: 9 })
  converge(status, agent)
  assert.equal(agent.selected.length, 4, 'resume 会清零 streak，允许重新开始')
}

async function caseQueuedCommandIsRescued() {
  const registered = []
  const { requestError, status, listeners } = harness(
    { chain: ['a/m1', 'b/m2'], cooldownMs: 0 },
    { commands: { register(definition) { registered.push(definition); return () => {} } } },
  )
  const preStep = listeners.get('agent/pre-step')
  assert.equal(typeof preStep, 'function', 'agent/pre-step 救急监听已注册')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  agent.inbox.hasPending = true

  const queued = {
    id: 'm-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '/failover stop' }],
  }
  const out = await preStep(
    { agent, messages: [queued], turn: 2, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [queued], toolSet: { dispose() {} } }),
  )
  assert.equal(out.messages.length, 0, '命令被吃掉，不会送进模型')
  assert.equal(agent.cancels.length, 1, '排队里的命令确实执行了 stop')
  assert.equal(agent.cleared.length, 1, '并清空了队列')

  const plain = { id: 'm-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续做别的' }] }
  const kept = await preStep(
    { agent, messages: [plain], turn: 3, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [plain], toolSet: { dispose() {} } }),
  )
  assert.equal(kept.messages.length, 1, '普通消息原样通过')

  const injected = {
    id: 'm-3',
    role: 'user',
    source: { kind: 'plugin:other' },
    content: [{ type: 'text', text: '/failover stop' }],
  }
  const untouched = await preStep(
    { agent, messages: [injected], turn: 4, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [injected], toolSet: { dispose() {} } }),
  )
  assert.equal(untouched.messages.length, 1, '插件注入不算用户命令')
}

async function caseCompletedTurnResets() {
  const { requestError, status, listeners } = harness({
    chain: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }],
    cooldownMs: 0,
  })
  const sessionEvent = listeners.get('session/event')
  assert.equal(typeof sessionEvent, 'function')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  converge(status, agent)
  sessionEvent({ id: 'session-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  agent.model.current = () => ({ provider: 'b', model: 'm2' })
  await fail(requestError, agent, quotaFailure, { turn: 2 })
  converge(status, agent)
  assert.deepEqual(agent.selected, [{ provider: 'b', model: 'm2' }, { provider: 'a', model: 'm1' }], '重置后可以再切回 A')
  assert.equal(agent.followups.length, 2, '两轮失败各投一条续跑')
}

async function caseTwoSessionsIndependent() {
  const { requestError, status } = harness({
    chain: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }],
    cooldownMs: 0,
  })
  const first = fakeAgent({ provider: 'a', model: 'm1' }, 'session-A')
  const second = fakeAgent({ provider: 'a', model: 'm1' }, 'session-B')
  await fail(requestError, first, quotaFailure)
  converge(status, first)
  assert.equal(first.followups.length, 1, 'A 拿到自己的续跑')
  assert.equal(second.followups.length, 0, 'B 不会被 A 的切换牵连')
  converge(status, second)
  assert.equal(second.followups.length, 0, 'B 没有等待投递的消息')
}

async function caseUserStopCancelsContinuation() {
  const { requestError, status, listeners } = harness({
    chain: ['a/m1', 'b/m2'],
    cooldownMs: 0,
  })
  const sessionEvent = listeners.get('session/event')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  // The user pressed stop: the turn ends aborted, not error.
  sessionEvent({ id: 'session-1' }, { type: 'turn/end', seq: 10, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  converge(status, agent)
  assert.equal(agent.selected.length, 1, '模型切换照旧发生')
  assert.equal(agent.followups.length, 0, '用户已停止，就绝不能再自动起一轮')
}

async function caseUserInputWinsOverContinuation() {
  const { requestError, status, listeners } = harness({
    chain: ['a/m1', 'b/m2'],
    cooldownMs: 0,
  })
  const sessionEvent = listeners.get('session/event')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  sessionEvent({ id: 'session-1' }, { type: 'turn/end', seq: 10, data: { reason: { kind: 'error', error: { code: 'QUOTA' } } } })
  // The user typed their own instruction before the driver went idle.
  sessionEvent({ id: 'session-1' }, { type: 'user/message', seq: 11, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '换个目标' }] } })
  converge(status, agent)
  assert.equal(agent.followups.length, 0, '用户自己发了话，旧目标的续跑必须让位')
}

async function casePluginInjectionDoesNotCancel() {
  const { requestError, status, listeners } = harness({
    chain: ['a/m1', 'b/m2'],
    cooldownMs: 0,
  })
  const sessionEvent = listeners.get('session/event')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  sessionEvent({ id: 'session-1' }, { type: 'turn/end', seq: 10, data: { reason: { kind: 'error', error: { code: 'QUOTA' } } } })
  sessionEvent({ id: 'session-1' }, { type: 'user/message', seq: 11, data: { source: { kind: 'plugin:xiaochuan-armor' }, content: [{ type: 'text', text: '[work-reminder]' }] } })
  converge(status, agent)
  assert.equal(agent.followups.length, 1, '插件注入（提醒/上下文）不算用户决定，不打断续跑')
}

async function caseQueuedInputSkipsContinuation() {
  const { requestError, status } = harness({ chain: ['a/m1', 'b/m2'], cooldownMs: 0 })
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  agent.inbox.hasPending = true
  await fail(requestError, agent, quotaFailure)
  converge(status, agent)
  assert.equal(agent.followups.length, 0, '用户已排队消息时不再插队，避免两条指令混进同一轮')
}

async function casePausedSessionDoesNothing() {
  const registered = []
  const { requestError, status } = harness(
    { chain: ['a/m1', 'b/m2'], cooldownMs: 0 },
    { commands: { register(definition) { registered.push(definition); return () => {} } } },
  )
  const command = registered.find(definition => definition.name === 'failover')
  assert.ok(command, '/failover 命令已注册')
  const agent = fakeAgent({ provider: 'a', model: 'm1' })

  const pause = await command.handler({ agent, rawInput: ' pause' })
  assert.equal(pause.kind, 'success')
  await fail(requestError, agent, quotaFailure)
  converge(status, agent)
  assert.equal(agent.selected.length, 0, '暂停后不再切换模型')
  assert.equal(agent.followups.length, 0, '暂停后不再自动续跑')

  const view = await command.handler({ agent, rawInput: 'status' })
  assert.match(view.text, /paused/)

  const resume = await command.handler({ agent, rawInput: 'resume' })
  assert.equal(resume.kind, 'success')
  await fail(requestError, agent, quotaFailure, { turn: 2 })
  converge(status, agent)
  assert.equal(agent.selected.length, 1, '恢复后重新开始切换')
}

async function caseStopCommandAbortsAndClears() {
  const registered = []
  const { requestError, status } = harness(
    { chain: ['a/m1', 'b/m2'], cooldownMs: 0 },
    { commands: { register(definition) { registered.push(definition); return () => {} } } },
  )
  const command = registered.find(definition => definition.name === 'failover')
  assert.ok(command)
  const agent = fakeAgent({ provider: 'a', model: 'm1' })

  await fail(requestError, agent, quotaFailure)
  agent.inbox.hasPending = true
  const result = await command.handler({ agent, rawInput: ' stop' })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /queued messages/)
  assert.match(result.text, /running turn/)
  assert.equal(agent.cleared.length, 1, '队列必须被清空')
  assert.equal(agent.cancels.length, 1, '运行中的轮必须被中止')
  assert.deepEqual(agent.cancels[0].cause, { kind: 'user' })

  converge(status, agent)
  assert.equal(agent.followups.length, 0, 'stop 之后绝不能再自动起轮')

  await fail(requestError, agent, quotaFailure, { turn: 2 })
  converge(status, agent)
  assert.equal(agent.selected.length, 1, 'stop 等于 pause，不再切换')

  const resumed = await command.handler({ agent, rawInput: 'resume' })
  assert.equal(resumed.kind, 'success')
  await fail(requestError, agent, quotaFailure, { turn: 3 })
  converge(status, agent)
  assert.equal(agent.selected.length, 2, 'resume 后恢复切换')
}

async function caseStartPaused() {
  const registered = []
  const { requestError, status } = harness(
    { chain: ['a/m1', 'b/m2'], cooldownMs: 0, startPaused: true },
    { commands: { register(definition) { registered.push(definition); return () => {} } } },
  )
  const agent = fakeAgent({ provider: 'a', model: 'm1' })
  await fail(requestError, agent, quotaFailure)
  converge(status, agent)
  assert.equal(agent.selected.length, 0, 'startPaused 装载后默认不切换')
  const command = registered.find(definition => definition.name === 'failover')
  const view = await command.handler({ agent, rawInput: 'status' })
  assert.match(view.text, /paused/)
  await command.handler({ agent, rawInput: 'resume' })
  await fail(requestError, agent, quotaFailure, { turn: 2 })
  converge(status, agent)
  assert.equal(agent.selected.length, 1, 'resume 后开始切换')
}

const cases = [
  ['switch on QUOTA, deliver on idle, once', caseSwitchOnCode],  ['match Chinese 额度 wording', caseChineseWording],
  ['leave non-quota failures to the retry policy', caseNonQuotaUntouched],
  ['give up when no candidate remains', caseNoCandidate],
  ['never land on the dsh account route', caseSkipsAccountRoutes],
  ['switch to the row below the failed model', caseNextRowInSelectorOrder],
  ['wrap to the first custom model at the end', caseWrapsAtPoolEnd],
  ['onlyConfigurable keeps configured providers', caseOnlyConfigurable],
  ['includeProviders acts as an allowlist', caseIncludeProvidersWins],
  ['explicit chain keeps its own order', caseChainKeepsItsOwnOrder],
  ['cycle back after the pool is exhausted', caseCyclesAfterPoolExhausted],
  ['keep cycling across passes', caseCycleRepeatsAcrossPasses],
  ['a single candidate does not spin', caseSingleRouteDoesNotSpin],
  ['cycle: false stops once everything is tried', caseCycleDisabledStops],
  ['maxSwitchesPerSession: 0 is unlimited', caseUnlimitedSwitches],
  ['the circuit breaker pauses a dying rotation', caseCircuitBreakerPauses],
  ['resume clears the breaker streak', caseBreakerResetsOnResume],
  ['a completed turn resets the accounting', caseCompletedTurnResets],
  ['two sessions keep independent accounting', caseTwoSessionsIndependent],
  ['a user stop cancels the continuation', caseUserStopCancelsContinuation],
  ['user input wins over the continuation', caseUserInputWinsOverContinuation],
  ['plugin injections do not count as user input', casePluginInjectionDoesNotCancel],
  ['queued input skips the continuation', caseQueuedInputSkipsContinuation],
  ['/failover pause stops switching and resuming', casePausedSessionDoesNothing],
  ['/failover stop aborts and clears the queue', caseStopCommandAbortsAndClears],
  ['startPaused loads the brake first', caseStartPaused],
  ['a queued /failover line is rescued from the inbox', caseQueuedCommandIsRescued],
]

let failed = 0
for (const [label, run] of cases) {
  try {
    await run()
    console.log(`ok   ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${label}`)
    console.log(error)
  }
}
console.log(failed === 0 ? `\nall ${cases.length} checks passed` : `\n${failed} of ${cases.length} checks failed`)
process.exitCode = failed === 0 ? 0 : 1
