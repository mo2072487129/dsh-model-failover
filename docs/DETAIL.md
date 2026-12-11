# 模型额度故障转移（@local/model-failover）

当一次模型请求因为**额度 / 余额用尽**失败（会话里显示「本轮运行失败 · 当前请求的额度已用尽」）时，不把本轮当成终点：
把当前 Session 的模型切到候补路由，写入一条续跑消息，并唤醒下一轮接着同一个目标往下做。

## 它挂在哪

| 事实 | 位置（本机安装版） |
|---|---|
| 一次失败尝试的 waterfall，返回 `{ kind: 'retry' }` 才会重试 | `@deepseek-ai/dsh-agent-loop/src/agent.ts:554`（`agent/request-error`） |
| 每个 step 在 `agent/pre-step` 固定路由，之后 `agent/request` 改路由会被硬拒 | `agent.ts:641-646` |
| 路由切换的持久入口 | `@deepseek-ai/dsh-agent/src/model-selection.ts:112`（`AgentModel.select` → 追加 `model/selection`） |
| 唤醒下一轮 | `agent.ts:180`（`followup` → `send(msg,'next-turn',true)`） |

因此插件的行为链是固定的三步：

1. `agent/request-error` 收到失败，判定为额度类（`failure.code` 命中 `QUOTA` / `ACCOUNT_QUOTA` / 别名，或 `failure.message` 命中额度文案）。监听器以 `prepend` 注册，排在 `dsh-llm-retry` 的退避策略之前——额度耗尽重试也回不来，先切再说；非额度失败照常 `next()` 交回给重试策略。
2. `agent.model.select(nextRoute)` 把下一路由写进 Session 日志（下一次 `preStep` 生效），并把续跑消息按该路由构造好、挂在插件的 session 状态里（**此时不入队**）。
3. handler 返回 `undefined`（不 retry）——失败的那一步保留它自己已准备的路由，本轮以 error 收尾。等该 Session 的 driver 收敛到 `idle`（`agent/status`），插件才 `agent.followup(续跑消息)`：这一步走 `wakeDriver` 的 idle 分支，立即 kick 下一轮，新一轮在 `preStep` 读到的就是新路由。

### 为什么必须等到 idle 才投递

`agent.followup()` 在 turn 还 running 时只做两件事：把消息 splice 进 `next-turn`，然后调 `wakeDriver(false)`。对 running 阶段，`wakeDriver` 只在 `maintenance` 或「abort 后唤醒」时才置 `wakeRequested`，注释里的前提是「活着的 driver 会自己 claim 队列」。

但那个 claim 只发生在 `turn()` 的正常返回路径上（`if (!this.inbox.hasPending) return false` 之后回到循环）。**错误结束的 turn 是 `throw` 出去的**：`turn()` 的 catch 记 `turn/end` 再抛，`kick()` 的 finally 把 phase 置 `idle`，此时 `wakeRequested` 仍是 false —— 没有 `turn/start`，消息就烂在队列里，直到用户手动发一句话才被 claim。

实测证据（某个出问题的会话日志 `<session>/session.v4.jsonl.zstd`）：`seq 55 model/selection vendor-b/chat-large`、`seq 56 agent/inbox/spliced inserted=1`、`seq 58 turn/end error QUOTA` —— 之后没有任何 `turn/start`，续跑消息从未进入过模型请求。改成 idle 时刻投递后，`followup` 命中 `wakeDriver` 的 idle 分支，driver 当场起新轮。

切换本身会触发内置的 `[model changed: ...]` 提示（`installModelSelection`），历史里能看出哪一段是哪个模型生成的。

## 候补从哪来

候选池就是要切换的那份「模型列表」，其顺序与会话模型选择器一致——`llm.listProviders()` 的注册顺序，加上每个 provider 自己 `listModels()` 的模型顺序，插件**不做任何重排**。

- `chain` 非空：严格按你写的顺序，跳过本 Session 已试过的路由，环状取下一条。
- `chain` 为空（默认）：用目录池。默认排除 `deepseek-account`（账号登录）与 `deepseek-official`（官方 API key）——这两个不是「自定义模型」；`onlyConfigurable: true`（默认）再收一层，只保留在「设置 → 模型」里添加的、会出现在 `listConfigurableProviders()` 里的 provider。
- 「下一个」= 当前模型在池中的**下一行**；走到末尾环状回到第一条。当前模型不在池里时（典型情况：当前跑的就是 dsh 账号模型），取池里的第一条。
- **整池扫完一遍后从头再来**（`cycle: true`，默认）：下一个模型也额度用尽时继续切下一个，不停。`maxSwitchesPerSession`（默认 60，`0` = 不限）是唯一的闸门；`cycle: false` 则退回「试完即停」。
- `includeProviders` 非空时作为白名单，覆盖 `excludeProviders` 与 `onlyConfigurable`。

两种来源都不含插件自己编的模型名，全部来自已挂载的适配器。

## 用户意图优先
续跑消息只在「这是插件该做的事」时才投递，四条判据全部来自会话日志与会话状态：

| 场景 | 判据 | 结果 |
|---|---|---|
| 用户按停止 | `turn/end` 的 `reason.kind === 'aborted'` | 丢弃 pending，不再起新轮 |
| 用户自己先发了话 | `user/message` 且 `source.kind === 'user'` 且 `seq > pendingSince` | 丢弃 pending，用户目标优先 |
| 用户已排队输入 | `agent.inbox.hasPending === true`（idle 时） | 不插队，交给用户消息 |
| 用户显式暂停 | `/failover pause` → per-session `paused` | 既不切也不续，`/failover resume` 恢复 |

`plugin:*` 注入（例如 work-reminder、runtime-context）**不**算用户决定：它们的 `source.kind` 不是 `user`，不会打断续跑。

只有 `reason.kind === 'error'` 的 turn 才保留 pending——这正是续跑存在的理由；`completed`、`blocked`、`max-tokens`、`aborted` 一律丢弃。

## 熔断器与忙碌态救急

两条都是事故后的补强，默认启用：

| 机制 | 触发 | 行为 |
|---|---|---|
| 熔断（`maxConsecutiveFailures`，默认 5） | 连续 N 次切换都没有成功轮次 | 会话置 `paused`、清 `pending`，触发那一次不投续跑，`logger.warn` 说明原因 |
| 忙碌态救急（`agent/pre-step`） | 待处理批次里有**真实用户**发的 `/failover …` | 就地执行并从批次摘除；批次摘空则该步不发起模型调用 |

熔断计数在任何非 `error` 的轮次结束（`completed` / `aborted` / `blocked` / `max-tokens`）清零；
`/failover pause` 与 `/failover resume` 也会清零，避免旧计数把刚恢复的会话立刻又掐掉。

救急路径存在的理由：composer 在 busy 时把回车当 `steer`，`/failover stop all` 会变成排队消息，到不了
`commands.execute`——而这正是用户最需要刹车的时候。判据只认 `source.kind === 'user'`，`plugin:*` 注入即使
文本相同也照常进模型。

## 配置项

写在 `cordis.patch.yml` 的这一行 `config` 下（见包内 `cordis.patch.yml` 注释示例）：

| 键 | 默认 | 含义 |
|---|---|---|
| `chain` | `[]` | 候补路由数组。元素是 `{ provider, model, reasoningEffort? }`，或字符串 `provider/model`、`provider::model`（model 自带 `/` 时用 `::`） |
| `autoDiscover` | `true` | `chain` 为空时枚举目录 |
| `onlyConfigurable` | `true` | 只保留 `listConfigurableProviders()` 里的 provider（设置页添加的自定义 provider） |
| `excludeProviders` | `['deepseek-account','deepseek-official']` | 永不作为候补的 provider |
| `includeProviders` | `[]` | 非空时作为白名单，覆盖上两项 |
| `cycle` | `true` | 整池试完一遍后从头再来；`false` = 试完即停 |
| `autoContinue` | `true` | 切换后自动续跑；`false` 只换模型等人手动继续 |
| `triggerCodes` | 内置 8 个额度码 | 覆盖判定码（大写，精确匹配） |
| `triggerPattern` | 内置中文/英文额度正则 | 覆盖文案判定；`false` = 只按码判定 |
| `continueText` | 内置续跑文案 | 续跑消息正文（第一遍用完整文案，整池第二遍起自动换成短文案，避免轮转把 transcript 塞满） |
| `cooldownMs` | `0` | 两次切换的最小间隔。额度失败是毫秒级返回，留空档会把第二次切换挡掉，所以默认 0；想限速再调大 |
| `maxSwitchesPerSession` | `60` | 单 Session 切换上限，`0` = 不限（一直轮转） |
| `maxConsecutiveFailures` | `5` | 熔断阈值：连续这么多次切换都没有一个成功轮次，会话自动暂停且触发那一次不再投续跑；`0` = 关闭熔断 |
| `discoverTimeoutMs` | `2500` | 单次 `listModels` 超时（并行） |
| `discoveryCacheMs` | `60000` | 枚举缓存时长 |

## 边界与已知限制

- **本轮仍会显示一次失败**：切路由不能在失败的那一步内生效（`agent/request-error` 之前 step 已锁定路由，`prepareRequest` 会拒绝不一致的路由），所以「本轮运行失败」这条消息照常出现，紧随其后的新轮才用新模型继续。这是 harness 的结构决定，不是插件漏做。
- 只处理额度类失败。`RATE_LIMIT` / `TIMEOUT` / `TRANSPORT` 仍交给 provider 的 `retryPolicy`（`dsh-llm-retry`）做退避重试。
- 按 Session 记账：`turn/end` 且 `reason.kind === 'completed'` 时清空该 Session 的已试集合与计数，所以「成功一轮之后再遇到额度用尽」会从头开始切换。
- 插件不写自定义 Session 事件类型，不碰 profile 的 `package.json` / `cordis.patch.yml`；安装由 Plugin Manager 的 bundle 流程完成。
- 只对能拿到 `agent.model.select` 与 `agent.followup` 的 Agent 生效（主 Agent 与 in-process subagent 都是 `ReactLoopAgent`）；拿不到时原样交给下游，不改变失败语义。

## 验证

1. 安装后在 **Plugins** 里能看到 `Model failover` 一行，配置显示 `chain / autoDiscover / autoContinue ...`。
2. 新会话里把当前模型换成一个额度已用尽的账号，或直接把 `chain` 指向一个必然失败的 provider：第一轮显示失败，**紧接自动出现新一轮**（会话日志里 `turn/end … error` 之后应紧跟新的 `turn/start`，其 `request/header` 的 provider 就是新路由）。
3. 会话日志核对：`model/selection`（新路由）→ `turn/end error` → `turn/start` → `request/header`（新 provider）。缺了最后两条就说明没唤醒，属于故障。
4. 反向检查：非额度失败（例如断网、401）不触发切换，`agent/request-error` 回到下游策略。
5. 单元层面：`node tools/test-failover.mjs` 用假 agent 跑完 13 条决策路径——额度失败切换并在 idle 时投递一次、running 状态不投递、中文文案命中、非额度失败不动、无候补放弃、不落到 dsh 账号路由、切到列表下一行、末尾环状、onlyConfigurable 过滤、includeProviders 白名单、显式 chain 保持书写顺序、单 session 不重复、completed 轮重置、多 session 互不牵连。
