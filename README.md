# Model failover · 模型额度故障转移

[![ci](https://github.com/mo2072487129/dsh-model-failover/actions/workflows/ci.yml/badge.svg)](https://github.com/mo2072487129/dsh-model-failover/actions/workflows/ci.yml)

**Language:** [English](#english) · [简体中文](#简体中文)

---

<a id="english"></a>

## English

A DeepSeek Harness Host bundle. When a model request fails because the **quota or balance is exhausted**
(the session shows「本轮运行失败 · 当前请求的额度已用尽」), it switches the session to the next model
route and wakes a follow-up turn that continues the same objective, instead of leaving the turn dead.

### Install

1. **Plugins** → **Add plugin** → pick this directory, or let the agent run
   `plugin_manager` `install_bundle` with this absolute directory.
2. The new row is `Model failover` (row id `model-failover`).
3. Open a **new** session: the listener is installed with the profile, not with a running turn.

### Configure

Everything is optional; an empty config auto-discovers routes from the mounted adapters.

```yaml
- id: model-failover
  name: '@local/model-failover'
  config:
    chain:                                   # explicit order wins over discovery
      - vendor-a/chat-large
      - vendor-b/chat-large
      - provider: vendor-c                   # object form also carries a reasoning effort
        model: chat-large
        reasoningEffort: high
    onlyConfigurable: true                   # only providers added in Settings → Models
    excludeProviders: ['deepseek-account', 'deepseek-official']
    cycle: true                              # after one full pass, start over instead of stopping
    autoContinue: true                       # queue the continuation message and wake the next turn
    cooldownMs: 0                            # no gap: a dead quota rejects in milliseconds
    maxSwitchesPerSession: 60                # 0 = keep rotating without a cap
```

`chain` entries may also be strings: `provider/model`, or `provider::model` when the model id
contains `/`. With `chain: []` (the shipped default) the plugin uses the same catalog its model
selector shows — provider registration order, then each provider's own model order, no reordering —
and takes **the row below the failed model**, wrapping at the end. The signed-in account route
(`deepseek-account`) and the official API-key route (`deepseek-official`) are excluded, so a failure
on the account model lands on the first custom model instead of another account model.

When the next model is exhausted too, the rotation continues: once every route has been tried, the
pass restarts from the row after the current one (`cycle: true`). `maxSwitchesPerSession` is the only
brake — set it to `0` to rotate indefinitely.

### Behaviour

| Failure | Handled here |
|---|---|
| `QUOTA`, `ACCOUNT_QUOTA`, aliases, or 额度/余额/配额 wording in the message | switch route + continue |
| `RATE_LIMIT`, `TIMEOUT`, `TRANSPORT`, `5xx`, bad credentials | untouched — provider `retryPolicy` (`dsh-llm-retry`) still owns it |

The failed step keeps the route it already prepared (the loop rejects a mid-step route change), so the
error line for that turn stays visible. The continuation is delivered **on the driver's idle transition**,
not during the failed turn: a turn that ends by throwing never claims a queued follow-up, so the message
would otherwise sit in the inbox until you typed something. The next turn then runs on the newly selected
model and carries a built-in `[model changed: A → B]` notice.

### Taking back control

The rotation only lives while you let it, and it yields the moment you decide something else:

- **`/failover stop`** — the one that actually stops a runaway rotation: aborts the running turn *and* clears the messages already queued in the host inbox. `/failover stop all` does it for every live session.
- **While the composer is busy** the slash line is steered into the queue instead of executed; the plugin's `agent/pre-step` listener recognises a `/failover` line from a real user, runs it, and drops it from the batch, so the command still works when you most need it.
- **Stop button** ends the turn as `aborted`, and the queued continuation is discarded — nothing restarts behind your back.
- **Typing your own message first** discards the continuation: your objective wins, not the borrowed one.
- **Input you already queued** makes the plugin skip its insertion instead of racing yours into the same turn.
- `/failover pause` stops switching and resuming for this session, `/failover resume` turns it back on, and `/failover status` prints the state, the current route, the next candidate, the switch count and the breaker streak.
- `startPaused: true` loads the plugin already paused, so nothing rotates until you explicitly resume.
- **Circuit breaker** (`maxConsecutiveFailures`, default 5): a rotation that keeps dying pauses itself and stops queueing continuations, instead of burning every credential in the pool unattended.

`pause` alone cannot rescue a rotation that is already running: it only blocks *future* deliveries, while a
continuation already spliced into `next-turn` will be claimed by the host. Only `stop` (or `cancel()`)
clears that queue.

While an automatically resumed turn is running the composer still treats input as busy — that is the host's
`ui-conversation` behaviour, not this plugin's. Press **Stop** (or `/failover pause`) first when you want to
take over immediately.

### Limits

- Per-session accounting: the tried set and the counter reset on a `completed` turn.
- Nothing is written outside the session log — no custom event types, no profile file edits.
- Route names come only from `chain` or the live `llm` adapter catalog; the plugin invents none.

See `docs/DETAIL.md` for the harness wiring references and the verification checklist.

### Development

```sh
node --check index.js        # syntax
node tools/test-failover.mjs # 17 decision-path checks, no Harness needed
```

CI runs the same two commands on Node 22 and 24.

### Publish

Create an **empty** public repository on GitHub (no README, no .gitignore, no license — this checkout
already has them), then from the checkout:

```powershell
./scripts/publish.ps1 -Account YOUR_ACCOUNT
# optional: -Author "Your Name" -Email "you@example.com"   (also fixes the commit author)
```

The script rewrites the `OWNER` placeholder in `package.json`, sets the remote, and pushes `main`;
`-SkipPush` stops after the rewrite. Prefer doing it by hand? Edit the three `OWNER` URLs, then:

```sh
git remote add origin https://github.com/YOUR_ACCOUNT/dsh-model-failover.git
git push -u origin main
```

Replace the copyright holder in `LICENSE` if you publish under your own name.

---

<a id="简体中文"></a>

## 简体中文

DeepSeek Harness 的 Host 插件。当一次模型请求因为**额度或余额用尽**失败（会话里显示「本轮运行失败 · 当前请求的额度已用尽」）时，
把当前会话切到下一个模型路由，并唤醒下一轮接着同一个目标继续，而不是让这一轮就此终止。

### 安装

1. **Plugins** → **Add plugin** → 选中本目录；或者让 agent 用 `plugin_manager` `install_bundle` 传本目录的绝对路径。
2. 新增的行叫 `Model failover`（行 id `model-failover`）。
3. **新开**一个会话：监听器随 profile 装载，不随正在运行的那一轮。

### 配置

全部可选；留空配置时，插件自动从已挂载的适配器枚举路由。

```yaml
- id: model-failover
  name: '@local/model-failover'
  config:
    chain:                                   # 显式顺序优先于自动枚举
      - vendor-a/chat-large
      - vendor-b/chat-large
      - provider: vendor-c                   # 对象写法可带 reasoning effort
        model: chat-large
        reasoningEffort: high
    onlyConfigurable: true                   # 只保留「设置 → 模型」里添加的 provider
    excludeProviders: ['deepseek-account', 'deepseek-official']
    cycle: true                              # 整池试完一遍后从头再来，而不是停下
    autoContinue: true                       # 写入续跑消息并唤醒下一轮
    cooldownMs: 0                            # 不留空档：额度失败是毫秒级返回
    maxSwitchesPerSession: 60                # 0 = 不限次，一直轮转
```

`chain` 的元素也可以直接写字符串：`provider/model`；当模型 id 本身含 `/` 时用 `provider::model`。
`chain: []`（默认）时，插件使用与会话模型选择器**同一份目录**——provider 注册顺序，再是每个 provider
自己的模型顺序，不做任何重排——取**失败模型的下一行**，走到末尾环状回第一条。已登录的账号路由
（`deepseek-account`）与官方 API key 路由（`deepseek-official`）被排除，所以账号模型失败时会落到第一个
自定义模型，而不是账号组里的另一个模型。

下一个模型也额度用尽时，轮转继续：整池试完一遍后，从当前模型的下一行重新开始（`cycle: true`）。
`maxSwitchesPerSession` 是唯一的闸门，设成 `0` 就是无限轮转。

### 行为

| 失败类型 | 是否接管 |
|---|---|
| `QUOTA`、`ACCOUNT_QUOTA` 及别名，或消息文本里的 额度/余额/配额 用尽、不足 | 切换路由并续跑 |
| `RATE_LIMIT`、`TIMEOUT`、`TRANSPORT`、`5xx`、凭据错误 | 不接管——仍由 provider 的 `retryPolicy`（`dsh-llm-retry`）处理 |

失败的那一步保留它已经准备好的路由（循环会拒绝 step 中途改路由），所以那一轮的报错行照常显示。
续跑消息是在 **driver 收敛到 idle 的那一刻**投递的，不在失败的轮次内：错误结束的 turn 永远不会自己
claim 排队中的 follow-up，消息否则会一直躺在收件箱里，直到你手动再发一句话。随后的新一轮跑在新模型上，
并带一条内置的 `[model changed: A → B]` 提示。

### 拿回控制权

轮转只在你允许的范围内存在，你一表态它就让位：

- **`/failover stop`**：真正能止住跑飞轮转的那一条——中止正在跑的这一轮，**并且**清空已经排进宿主队列的消息。`/failover stop all` 一次停掉所有 live 会话。
- **输入框忙碌时**，斜杠命令会被当成 steer 排进队列；插件的 `agent/pre-step` 监听会认出**真实用户**发出的 `/failover` 行，就地执行并把它从批次里摘掉，所以最需要它的时候仍然可用。
- **按停止**：这一轮以 `aborted` 收尾，排队中的续跑消息被丢弃——不会再在你背后起新轮。
- **你先发自己的消息**：续跑被丢弃，你的目标优先，旧目标不会顶上来。
- **你已经排队了输入**：插件直接跳过投递，而不是把它和你的指令塞进同一轮。
- `/failover pause` 让本会话停止切换与续跑，`/failover resume` 恢复，`/failover status` 打印状态、当前路由、下一个候选、已切换次数与熔断计数。
- `startPaused: true` 装载即暂停，除非你显式 `resume`，否则不轮转。
- **熔断器**（`maxConsecutiveFailures`，默认 5）：连续这么多次切换都失败，会话自动暂停且不再投递续跑，不会在无人看管时把整池凭据烧光。

单靠 `pause` 救不回已经在跑的轮转：它只拦**未来**的投递，而已经 splice 进 `next-turn` 的续跑消息
照样会被宿主 claim。只有 `stop`（也就是 `cancel()`）能把那条队列清掉。

自动续跑的那一轮正在跑时，输入框仍然按「忙碌」处理——那是宿主 `ui-conversation` 的行为，不是本插件。
想立刻接管，先按**停止**（或 `/failover pause`）。

### 限制

- 按会话记账：已试集合与计数器在某一轮 `completed` 时重置。
- 除会话日志外不写任何东西——不写自定义事件类型，不改 profile 文件。
- 路由名只来自 `chain` 或运行中的 `llm` 适配器目录，插件不自己编。

harness 挂点证据与验收清单见 `docs/DETAIL.md`。

### 开发

```sh
node --check index.js        # 语法
node tools/test-failover.mjs # 17 条决策路径，不需要启动 Harness
```

CI 在 Node 22 与 24 上跑同样两条命令。

### 发布

在 GitHub 上建一个**空的** public 仓库（不要勾 README、.gitignore、license——本仓库已有），然后在仓库里：

```powershell
./scripts/publish.ps1 -Account YOUR_ACCOUNT
# 可选：-Author "你的名字" -Email "you@example.com"（同时修正提交作者）
```

脚本会改掉 `package.json` 里的 `OWNER` 占位、设置 remote、推送 `main`；`-SkipPush` 只做到改写为止。
想手动来？把三处 `OWNER` URL 改掉，然后：

```sh
git remote add origin https://github.com/YOUR_ACCOUNT/dsh-model-failover.git
git push -u origin main
```

如果要署自己的名字，把 `LICENSE` 里的版权人一并改掉。
