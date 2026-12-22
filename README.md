# omp-zh

`oh-my-pi`（omp）**19.8.9** 的简体中文汉化扩展。通过 `omp plugin` 安装，入口为仓库内的单文件 `dist/omp-zh.extension.ts`。

> 只针对 omp 19.8.9 实测过。扩展依赖宿主的内部子路径（`config/registry` 等），升级 omp 后：
> `/zh-cn doctor` 会按新版本自动重检（没有该版本快照时按“上游有、词表没有”判缺词，并在会话结束时
> 把新快照写到 `<agentDir>/omp-zh-pending/`），再跑 `bun scripts/coverage.ts` 补词表即可。

## 覆盖范围

| 注入面 | 内容 | 入口 |
|---|---|---|
| settings | 设置项名称、说明、告警、选项标签、分组标题 | `config/registry` 的 `all()` + `config/settings-defs` 的 `TAB_GROUPS`（装 getter，见下） |
| commands | 斜杠命令与子命令说明（`/help`、补全、ACP），含 `getTuiAutocompleteDescription` 动态描述 | `slash-commands/builtin-registry` 的 `BUILTIN_SLASH_COMMANDS_INTERNAL` |
| completion | 补全列表里的 `description` / `nativeDetail` / `hint` / `state`（**只覆盖命令名层**） | `ctx.ui.addAutocompleteProvider` |
| chrome | 本扩展发出的提示、经本扩展调用 `ctx.ui.*` 的文案 | 包装 `ctx.ui.notify/confirm/select/input` |
| 扩展自身 | `/zh-cn`、`/zhcn` 的全部提示 | 本扩展 |

**只译“界面元数据”，不译内容**：命令名、配置键名、`ui.options[].value`、`ui.tab`、`ui.condition`、
代码标识符、文件路径、模型输出、工具原始输出、助手正文一律保持原样。

### 已知边界

- **标签页名 / 导语：不支持。** 19.8.6 里它们硬编码在未导出的 `SETTINGS_PAGES` 里，扩展侧没有公共注入面；
  `/zh-cn status` 会如实标注“不支持”。
- **omp 自发的中文范围外界面文案**（状态栏、dialog 内部文案等）不在 chrome 面覆盖内：19.8.6 已无 `Text` 类可包，
  扩展只能翻译“自己经手”的消息。用 `/zh-cn capture on` 可以把遗漏文案收集到日志。
- **`/命令 参数` 那一层不在 completion 面。** 19.8.6 的 composer 把命令对象交给
  `CombinedAutocompleteProvider`，参数补全只认命令自己的 `getArgumentCompletions`，不经过扩展 provider。
  所以扩展命令要自己挂补全器（`/zh-cn` 就是这么做的，见 `src/zh-command.ts`），扩展侧的 provider 只能翻命令名层。
- **hot reload 是即时的，但只到“实时读取”的那一层。** 设置面板条目、命令描述（`/help`、补全、ACP）都装成查当前词表的 getter，
  `/zh-cn reload` / `on` / `off` / `scope` 之后下一次读就是新词表，不需要重开会话；唯独已渲染的终端画面要等宿主重绘
  （`ctx.ui.requestRender()` 会立刻请求）。
- 不含 `ui.tab` 的 173 个设置项不出现在面板里（registry 中也没有 label/description），不翻译。
- 思考强度、文本冗长度、TTSR 中断模式等枚举参数词（`auto`、`min`、`low`、`medium`、`high`、`xhigh`、`max`、`persistent`、`Low`、`Medium`、`High`、`always`、`prose-only`、`tool-only`、`never`）保持英文原文，不翻译。

## 安装

需要 omp **19.8.9** 或更高版本。

```bash
omp plugin install github:xiyingruyi/omp-zh
```

安装后启动 omp，输入 `/zh-cn status` 查看状态。卸载：`omp plugin uninstall omp-zh`。

### 为什么入口是 dist 单文件

omp 19.8.6 由宿主重写扩展**入口模块**里的裸包名（`@oh-my-pi/*`），只对入口文件本身生效。
实测入口同目录相对 import 可以解析，跨目录 import 会失败：

| 形式 | 结果 |
|---|---|
| 入口同目录相对 import | ✅ 正常解析 |
| 跨目录 import | ❌ `ResolveMessage: Cannot find package '@oh-my-pi/pi-coding-agent'` |
| 入口内运行时 `await import("@oh-my-pi/…")` | ✅ 正常解析 |

所以直接以 `src/index.ts` 作为入口会失败：它的 `src/patches/settings.ts` 等文件里的宿主 import 不在入口文件里。
`scripts/build.ts` 把 `src/**` 按依赖顺序内联成一个 `dist/omp-zh.extension.ts`，所有宿主 import 提升到入口顶层且每个模块只一条
（重复 import 会导致二次模块加载、同样报错）。`src/` 保持分文件可读，`dist/` 由脚本生成并随仓库提交。

## `/zh-cn` 用法

| 命令 | 作用 |
|---|---|
| `/zh-cn` 或 `/zh-cn status` | 显示开关、范围、各面统计、词表条数 |
| `/zh-cn on` / `enable` | 启用并立即应用 |
| `/zh-cn off` / `disable` | 关闭并逐条还原为英文 |
| `/zh-cn toggle` | 切换 |
| `/zh-cn scope all\|settings\|commands\|chrome` | 限定范围 |
| `/zh-cn reload` | 重新读 `catalog/`，先还原再应用 |
| `/zh-cn capture on\|off` | 把未命中词表的界面文案写入 `<agentDir>/omp-zh-missing.log`（JSONL；无参=切换） |
| `/zh-cn help` | 帮助 |

输入 `/zh-cn ` 后补全会列出全部子命令；`/zh-cn scope `、`/zh-cn capture ` 继续补取值。
子命令清单只有一份（`src/zh-command.ts` 的 `SUBCOMMANDS`），补全、`/zh-cn help` 与未知子命令提示同源。

状态存于 `<agentDir>/omp-zh.json`（不会改动 `config.yml`）。环境变量 `OMP_ZH=0/1` 可临时覆盖总开关。

## 诊断与报错

**不会静默降级。** 任何失败都会同时：写 `pi.logger.error`/`warn`（结构化前缀 `[omp-zh] area symbol key field: reason`）、
进内存 `diagnostics` 列表、`/zh-cn status` 显示摘要、`/zh-cn doctor` 显示全量，并在 `session_start` 时把错误
用 `ctx.ui.notify(..., "error")` 直接推到 TUI。

### 何时会报警

| 场景 | 级别 | 说明 |
|---|---|---|
| 静态 import 的子路径不可用（`config/registry`、`config/settings-defs`、`slash-commands/builtin-registry`、根包 `getAgentDir`） | error | `doctor` 的【宿主入口】一节逐条打勾/叉 |
| 上游有、快照基线没有、词表也没有的 key（新功能/新设置项） | error | 按设置项/命令/分组逐条列出，必须补词条 |
| 上游条数与 `scripts/snapshot-<版本>.json` 不一致 | warning | 给出「预期 N / 实际 M」与新增示例，并把新快照写到 `<agentDir>/omp-zh-pending/` |
| 上游英文文案变了（条数不变） | warning | 逐条报“原文变更”，需重译；旧译文可继续用 |
| 词表申报的问题（`catalog/issues.json`） | warning | `stale` 是“英文变了、译文待更”，`source` 与上游不再一致时自动转成“声明过期” |
| 词表里有上游不存在的 key（孤儿词条） | error | 按 `settings` / `commands` / `groups` 分组列出 |
| 上游已删、词表仍留着（孤儿词条） | 仅列出 | 无害，可随维护清理 |
| 单个设置项/命令/选项/分组的改写失败 | error | 逐键报：`设置项 theme.dark ui.label 改写失败：属性不可写且不可配置` |
| 词表 JSON 解析失败 / 目录缺失 / 字段类型不对 | error | 带文件路径与行号（`JSON.parse` 报错含 `line N` 时） |
| `ctx.ui` 上没有可包装的方法 | error | chrome 面不可用 |
| 缺词日志写入失败 | error | 带路径与系统错误 |

### `/zh-cn doctor` 输出格式

```
【宿主入口】
  ✓ config/registry all()
  ✓ config/settings-defs TAB_GROUPS
  ✓ slash-commands/builtin-registry
  ✓ @oh-my-pi/pi-coding-agent getAgentDir()
【注入面】
  settings: applied=true rewritten=2619 skipped=0 failed=0
      ✗ theme.dark ui.label：属性不可写且不可配置   ← 仅在有失败时出现，逐键列出
  commands: applied=true rewritten=443 skipped=0 failed=0
  chrome: active=true wrapped=4
  completion: ok=true
  catalog: files=7 entries=1759
【自检】
  ✓ settings.ui 条目：预期 544 / 实际 544
  ✗ BUILTIN_SLASH_COMMANDS_INTERNAL 命令：预期 95 / 实际 94
      差集：model
  ✓ 子命令：预期 164 / 实际 164
  ✓ TAB_GROUPS 分组：预期 64 / 实际 64
  ✓ SETTING_TABS 标签页：预期 10 / 实际 10
  ✗ 孤儿词条 settings：1 条
      - not.a.real.setting
  ! 缺失词条 commands：1 条
      - new-command
【诊断】
  [error] doctor 孤儿词条 settings：词表里有 1 个上游不存在的 key：not.a.real.setting
```

`status` 只给一行摘要（`诊断：N 个错误 / M 个警告，例：…`），全量走 `doctor`。
告警链路有测试兜底：`test/doctor.test.ts` 故意往词表塞一个上游不存在的 key，断言 `doctor` 能报出孤儿词条。

## 词表

覆盖率（`bun scripts/coverage.ts`，对照 `scripts/snapshot-<宿主版本>.json`）：

| 类别 | 覆盖 |
|---|---|
| 设置项（label + description） | 548 / 548 |
| 命令与子命令 | 259 / 259 |
| 设置分组 | 64 / 64 |
| 选项标签 | 573 / 573 |
| 选项说明 | 598 / 598 |
| 界面文案 exact | 248 / 248 |

产品专名（如 `Agent`、`Subagent`、`omp`、`MCP`）、字体/格式名、量化档位与采样后缀（如 `Nerd Font`、`q4`、`:nitro`、`Amazon S3`）按汉化边界保留英文，
枚举参数词（如思考强度 `auto`/`min`/`low`/`medium`/`high`/`xhigh`/`max`/`persistent`）同样保留原文；
白名单在 `scripts/proper-nouns.json`，`coverage.ts` 会跳过它们；设置项/命令/选项/分组中保留英文的条目还在 `catalog/issues.json` 里以
`kind: "keep"` 申报，`coverage.ts` 同样按已覆盖计。纯数字、百分比、倍数（`0.5`、`20%`、`1.2×`）同理。



`catalog/` 下所有 `*.json` 会被合并加载，新增分片不用改代码：

| 文件 | 结构 |
|---|---|
| `catalog/settings.json` | `{ "<setting.id>": { "label": "…", "description": "…" } }`（字段可缺省） |
| `catalog/options.json` | `{ "<英文选项标签>": "中文" }` |
| `catalog/setting-options.json` | `{ "<setting.id>": { "<option.value>": { "label": "…", "description": "…" } } }`（按设置项与选项值精确绑定，优先于全局 `options.json` / `ui.json`） |
| `catalog/groups.json` | `{ "<英文分组>": "中文" }` |
| `catalog/commands.json` | `{ "命令名": "中文", "命令名:子命令": "中文" }` |
| `catalog/ui.json` | `{ "exact": {}, "prefix": [[en,zh]], "regex": [[src,tmpl]], "span": [[en,zh]] }` |
| `catalog/issues.json` | `{ "issues": [{ "area": "settings\|commands\|options\|groups", "key": "…", "kind": "stale\|keep", "source": "上游英文……", "reason": "……" }] }`：词表自身的“待办”声明，不是翻译条目 |

合并规则：设置项按 `id` 合并字段；其余同名键后加载者覆盖（按文件名排序）。

## 脚本

- `bun scripts/build.ts` —— 内联 `src/**/*.ts` 为 `dist/omp-zh.extension.ts`（安装入口）
- `bun test` —— 引擎 / 词表 / 状态 / doctor / 构建产物静态检查
- `bun scripts/extract.ts` —— 用 headless 探针抓 `all()`、`BUILTIN_SLASH_COMMANDS_INTERNAL`、`TAB_GROUPS`
  到 `scripts/snapshot-<版本>.runtime.json`（与 `uiStrings` 合并后写回 `scripts/snapshot-<版本>.json`）
- `bun scripts/skeleton.ts` —— 从快照生成/补齐词表骨架（缺条目以英文原文占位）
- `bun scripts/coverage.ts` —— 对照快照统计翻译覆盖率；有缺口退出码 1

## 开发

- 只用顶层静态 `import` 引用宿主包；运行时 `await import("@oh-my-pi/...")` 在 19.8.6 会 `ResolveMessage`
  （宿主只重写静态 import）。
- 加载期只注册与读词表，不碰上游、不调用 `pi.sendMessage()` 等运行时动作；后台定时器用 `ctx.setInterval`。
- **注入一律装 getter，不写死译文**：`commands.ts` / `settings.ts` 把 `description`、`ui.label`、`ui.options[].description`、
  `TAB_GROUPS[i]` 换成 `() => translator.current(英文原文, sources)`，`sources` 首见即存英文原文。
  这样 `/zh-cn reload`、`on/off` 下一次读就生效，也不会出现“先改值再还原、还原后读到旧译文”。
- 上游清单只能在**任何 apply 之前**抓：装过 getter 的属性再读会拿到译文。`session_start` 里先 `revertFaces()`、
  再 `captureGroups()` + `refreshUpstream()`，最后 `applyAll()`。
- 待校准快照在 `done` / `session_shutdown` / `/zh-cn doctor` 时落盘；加载期不写文件（Bun 模块加载中写盘会崩）。
- 每个注入面独立 try/catch，坏了只降级该面。
- 每个属性改动都保存 `Object.getOwnPropertyDescriptor` 快照，`off` 逐字还原；`ui.group` 与 `TAB_GROUPS[tab][i]` 成对改、成对还原。

术语表见 `docs/glossary.md`。
