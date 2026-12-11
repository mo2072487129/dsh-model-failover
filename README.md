# Model failover

[![ci](https://github.com/mo2072487129/dsh-model-failover/actions/workflows/ci.yml/badge.svg)](https://github.com/mo2072487129/dsh-model-failover/actions/workflows/ci.yml)

A DeepSeek Harness Host bundle. When a model request fails because the **quota or balance is exhausted**
(the session shows「本轮运行失败 · 当前请求的额度已用尽」), it switches the session to the next model
route and wakes a follow-up turn that continues the same objective, instead of leaving the turn dead.

## Install

1. **Plugins** → **Add plugin** → pick this directory, or let the agent run
   `plugin_manager` `install_bundle` with this absolute directory.
2. The new row is `Model failover` (row id `model-failover`).
3. Open a **new** session: the listener is installed with the profile, not with a running turn.

## Configure

Everything is optional; an empty config auto-discovers routes from the mounted adapters.

```yaml
- id: model-failover
  name: '@local/model-failover'
  config:
    chain:                                   # explicit order wins over discovery
      - vendor-a/chat-large
      - vendor-b/chat-large
      - provider: vendor-c                # object form also carries a reasoning effort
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

## Behaviour

| Failure | Handled here |
|---|---|
| `QUOTA`, `ACCOUNT_QUOTA`, aliases, or 额度/余额/配额 wording in the message | switch route + continue |
| `RATE_LIMIT`, `TIMEOUT`, `TRANSPORT`, `5xx`, bad credentials | untouched — provider `retryPolicy` (`dsh-llm-retry`) still owns it |

The failed step keeps the route it already prepared (the loop rejects a mid-step route change), so the
error line for that turn stays visible. The continuation is delivered **on the driver's idle transition**,
not during the failed turn: a turn that ends by throwing never claims a queued follow-up, so the message
would otherwise sit in the inbox until you typed something. The next turn then runs on the newly selected
model and carries a built-in `[model changed: A → B]` notice.

## Limits

- Per-session accounting: the tried set and the counter reset on a `completed` turn.
- Nothing is written outside the session log — no custom event types, no profile file edits.
- Route names come only from `chain` or the live `llm` adapter catalog; the plugin invents none.

See `docs/DETAIL.md` for the harness wiring references and the verification checklist.

## Development

```sh
node --check index.js        # syntax
node tools/test-failover.mjs # 17 decision-path checks, no Harness needed
```

CI runs the same two commands on Node 22 and 24.

## Publish

Create an **empty** public repository on GitHub (no README, no .gitignore, no license — this checkout
already has them), then from the checkout:

```powershell
./scripts/publish.ps1 -Account <your-github-account>
# optional: -Author "Your Name" -Email "you@example.com"   (also fixes the commit author)
```

The script rewrites the `OWNER` placeholder in `package.json`, sets the remote, and pushes `main`;
`-SkipPush` stops after the rewrite. Prefer doing it by hand? Edit the three `OWNER` URLs, then:

```sh
git remote add origin https://github.com/<account>/dsh-model-failover.git
git push -u origin main
```

Replace the copyright holder in `LICENSE` if you publish under your own name.

