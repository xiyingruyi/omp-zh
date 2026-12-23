# 术语表（omp 简体中文）

统一译法，翻译 `catalog/` 时照此执行。**不译**的列必须原样保留。

| 英文 | 中文 | 备注 |
|---|---|---|
| setting / settings | 设置项 / 设置 | `settings` 指面板时译“设置” |
| tool | 工具 | 工具名（`bash`、`read`）不译 |
| session | 会话 | |
| agent | Agent | 不译，保留原文 |
| subagent | Subagent | 不译，保留原文 |
| model | 模型 | 模型 id 不译 |
| provider | 提供方 | |
| role | 角色 | |
| turn | 轮次 | “this turn” = “本轮” |
| prompt | 提示词 | |
| context | 上下文 | 窗口 = context window |
| compaction / compact | 压缩 | `/compact` 命令名不译 |
| transcript | 对话记录 | |
| message | 消息 | |
| token | token | 不译 |
| reasoning / thinking | 推理 / 思考 | 设置项标题里 thinking 译“思考” |
| effort | 推理强度 | `/effort` 命令名不译 |
| approval | 审批 | |
| permission | 权限 | |
| skill | 技能 | |
| extension | 扩展 | |
| plugin | 插件 | |
| marketplace | 插件市场 | |
| worktree | 工作树 | |
| branch | 分支 | |
| commit | 提交 | |
| diff | 差异 | |
| patch | 补丁 | |
| payload | 载荷 | 编辑/请求载荷 |
| workspace | 工作区 | |
| directory / dir | 目录 | |
| path | 路径 | 路径值不译 |
| file | 文件 | |
| output | 输出 | |
| input | 输入 | |
| warning | 告警 | 设置项 `ui.warning` |
| option | 选项 | `ui.options[].value` 不译 |
| group | 分组 | 设置面板分组标题 |
| tab | 标签页 | 设置面板标签页（`web page` 译“网页”） |
| browser relay | 浏览器中继 | 浏览器名（Chrome / Chromium / Brave / Helium）不译 |
| Spotlight / Shake / Smolscan / Snapcompact | 原样 | 压缩方法名不译 |
| overlay | 浮层 | |
| notification / notify | 通知 | |
| shortcut / hotkey | 快捷键 | |
| job | 任务 | 后台任务 |
| background | 后台 | |
| queue | 队列 | |
| steer | 引导 | |
| follow-up | 后续消息 | |
| aside | 旁注 | |
| plan mode | 计划模式 | 模式名不译时保留原词 |
| vibe mode | 随性模式 | |
| precise mode | 精确模式 | |
| goal mode | 目标模式 | |
| loop mode | 循环模式 | |
| MCP server | MCP 服务器 | |
| OAuth | OAuth | 不译 |
| SSE | SSE | 不译 |
| LSP | LSP | 不译 |
| AST | AST | 不译 |
| grep / glob | grep / glob | 不译 |
| sandbox | 沙箱 | |
| secret | 密钥 | |
| credential | 凭据 | |
| login / logout | 登录 / 退出登录 | |
| usage | 用量 | |
| quota | 配额 | |
| status line | 状态行 | |
| composer | 输入区 | |
| HUD | HUD | 不译 |
| widget | 组件 | |
| artifact | 产物 | |
| spill | 溢出 | 大输出落盘 |
| capture | 收集 | 本插件 capture 模式 |
| scope | 范围 | |

## 标点与格式

- 句末不加句号（原文有则保留）。
- 中英文之间留一个半角空格：`启用 bash 工具`。
- 列表分隔用中文顿号 `、`，并列短语之间用 `；`。
- 引号用中文引号 `“”`，代码/标识符仍用反引号或原样。
- 命令名（`/compact`）、配置键（`bash.enabled`）、路径、URL、模型 id、枚举值一律原样。

## 不译的参数词

设置项选项标签若本身是参数值/枚举词，原样保留英文，不译；白名单在 `scripts/proper-nouns.json`：

- 思考强度：`auto`、`min`、`low`、`medium`、`high`、`xhigh`、`max`、`persistent`
- 文本冗长度：`Low`、`Medium`、`High`
- TTSR 中断模式：`always`、`prose-only`、`tool-only`、`never`
