# Changelog

## Unreleased

- README 改为中英双语：单文件，顶部语言切换（English / 简体中文），两段内容等价。
- README 与发布流程里的占位符改为 `YOUR_ACCOUNT`，不再使用尖括号写法（尖括号会被 Markdown 当成 HTML 标签，也会被 PowerShell 当成重定向运算符）。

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
