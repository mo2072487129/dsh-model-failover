# Changelog

## 1.2.0 — 2026-12-11

三个在 2026-12-11 跑飞事故里暴露的缺陷，逐个修掉。

### 熔断器（新增，默认开）

`maxConsecutiveFailures`（默认 5）：连续这么多次切换都没换来一个成功轮次，会话自动 `paused` 并打 warn，
**触发那一次不再代投续跑**——队列当场停住，不需要人守着。任何非 `error` 的轮次结束（completed / aborted /
blocked / max-tokens）都会把计数清零；`0` 表示关闭熔断（仅限有人盯着的场景）。

### busy 时的 `/failover` 终于可达

跑飞时 composer 处于 busy，回车被 `ui-conversation` 当成 steer，`/failover stop all` 变成一条排队消息，
根本没到 `commands.execute`。现在 `agent/pre-step` 会检查待处理批次：**来自真实用户**（`source.kind === 'user'`）
且文本是 `/failover …` 的消息被执行并从批次里摘掉，模型看不到它；批次被摘空时该步不会发起模型调用。
`plugin:*` 注入即使文本相同也照常通过。

- 命令逻辑抽成 `runVerb()`，命令与救急路径共用同一份实现。
- `/failover status` 增加 `streak`（当前连续失败 / 熔断阈值）。

### 已知限制（冻结在事故报告里）

`composer` 的 busy 语义属于宿主，插件只是绕开它；真正的修法应由 `ui-conversation` 在 busy 时把 `/` 开头的
内容交给 `commands.execute`。

## 1.1.2 — 2026-12-11

跑飞事故复盘（`docs/INCIDENT-2026-12-11.md`）后的收口。

- **`startPaused: true`** 现在是推荐配置：装载即暂停，必须 `/failover resume` 才轮转。
- 文档写清「pause 只挡未来投递、stop 才清队列」，并给出有效止损顺序：禁用插件 → 杀工具子进程 → 完全退出 app（Host 收尾时 `inbox` 会以 `outcome: "canceled"` 清空）。
- 已知限制：composer 在 busy 时把 `/failover stop` 也当 steer 入队，命令到不了 `commands.execute`；这是宿主 `ui-conversation` 行为，插件层无法绕过，此时只能用 UI 停止按钮或退出 app。

## 1.1.1 — 2026-12-11

轮转跑飞之后真正能止住。

- **`/failover stop`**：`agent.cancel({kind:'user'})` + `agent.inbox.clear()`——中止正在跑的那一轮**并**清空已排队的消息。只 `pause` 挡不住已经在宿主队列里的续跑消息。
- **`/failover stop all`**：遍历 `ctx.agents.list()`，把所有 live agent 一起停掉并置为 paused。
- **`startPaused: true`**：装载即暂停，要用 `/failover resume` 显式开。给被跑飞烧过一次的 profile 用。
- 单测 23 → **24** 条。

### 为什么 `pause` 不够

`pause` 只拦住插件**未来**的投递。一旦续跑消息已经 `splice` 进 `next-turn`，宿主会照常 claim 并起新轮；
只有 `cancel()`（内部 `inbox.clear()` + abort 当前 turn）能同时把它清掉。

## 1.1.0 — 2026-12-11

把「用户的决定」接进续跑判定，修掉自动续跑压过用户操作的问题。

- **按停止即停**：`turn/end` 为 `aborted` 时丢弃排队中的续跑，不再在你背后起新轮。
- **你的消息优先**：失败之后你若先发了消息（`user/message` 且 `source.kind === 'user'`，seq 晚于失败的 `turn/end`），续跑被丢弃，旧目标不会顶掉新目标。
- **不插队**：driver 回到 idle 时若 `agent.inbox.hasPending`，跳过投递，避免两条指令混进同一轮。
- **`/failover` 命令**：`status` 打印状态/当前路由/下一个候选/已切换次数，`pause` 停止本会话的切换与续跑，`resume` 恢复。
- 只有 `reason.kind === 'error'` 的 turn 保留续跑；`completed`、`blocked`、`max-tokens`、`aborted` 一律丢弃。
- 插件注入（`source.kind` 为 `plugin:*`）不视为用户输入，不打断续跑；两类新判据各带单测。
- 单元检查从 17 条增加到 22 条。

### 已知行为（非插件缺陷）

自动续跑的那一轮正在跑时，输入框仍按「忙碌」处理——这是宿主 `ui-conversation` 的 composer 行为。
要立即接管：先按停止，或 `/failover pause`；两种情况下插件都不会再自行起轮。

## 1.0.0 — 2026-12-11

首个可用版本。

- 在 `agent/request-error` 上接管额度类失败：`QUOTA`、`ACCOUNT_QUOTA` 等失败码，以及「额度/余额/配额 + 用尽/不足」这类提供商原话。
- 候选池与会话模型选择器同序（provider 注册顺序 + 组内模型顺序），不重排；默认排除 `deepseek-account` 与 `deepseek-official`，只切自定义 provider；`onlyConfigurable` 再收一层。
- 「下一个」= 列表里当前模型的下一行，末尾环状回第一条；当前模型不在池里（例如账号模型）时取池首。
- 整池扫完一遍后从头再来（`cycle`），下一个模型也额度用尽会继续切，`maxSwitchesPerSession: 0` 表示不限次。
- 续跑消息在 driver 收敛到 `idle` 时投递：错误结束的 turn 不会自己 claim 队列，晚一拍才能起新轮。
- 整池第二遍起续跑文案自动缩短，避免长时间轮转塞满 transcript。
- `cooldownMs` 默认 0（额度失败毫秒级返回，空档会挡掉第二次切换）。
- 17 条决策路径单元检查，零运行时依赖（仅 `node:crypto`）。
