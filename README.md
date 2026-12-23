# omp-zh

> 个人自用项目，由 AI Agent 制作与维护，按个人使用节奏随 `omp` 版本更新，不保证长期维护或及时响应 Issue。

[oh-my-pi](https://github.com/can1357/oh-my-pi)（`omp`）**19.8.12** 的简体中文汉化扩展，Fork 自 [Krimoire/omp-zh](https://github.com/Krimoire/omp-zh)。

纯插件运行，**只翻译界面展示元数据**（设置面板、选项标签与说明、斜杠命令与补全、`/wrapped` 卡片与扩展提示），不改官方二进制，不触碰 system prompt、工具定义、配置键名、选项值或模型输出，零网络请求。

## 安装与更新

需要 `omp >= 19.8.9`：

```bash
# 安装
omp plugin install github:xiyingruyi/omp-zh

# 更新到最新提交（github: 插件不在 omp update --plugins / marketplace 范围内）
omp plugin upgrade omp-zh

# 强制覆盖重装（upgrade 未拉到新提交时使用）
omp plugin install github:xiyingruyi/omp-zh --force

# 卸载
omp plugin uninstall omp-zh
```

安装或更新后重开 `omp` 标签页即可生效。环境变量 `OMP_ZH=0/1` 可临时开关；状态保存在 `~/.omp/agent/omp-zh.json`（不改动 `config.yml`）。

## 命令

| 命令 | 作用 |
|---|---|
| `/zh-cn` / `/zh-cn status` | 查看开关状态、覆盖面与词表条数 |
| `/zh-cn on` / `off` / `toggle` | 热切换中英文（无需重启，逐条还原） |
| `/zh-cn scope all\|settings\|commands\|chrome` | 限定汉化范围 |
| `/zh-cn reload` | 重新加载 `catalog/` 词表 |
| `/zh-cn doctor` | 自检宿主入口、词表覆盖与上游版本差异 |
| `/zh-cn capture on\|off` | 收集未命中词表的界面文案到 `omp-zh-missing.log` |

## 覆盖范围（omp 19.8.12）

| 类别 | 覆盖率 | 说明 |
|---|---|---|
| 设置项（名称 + 说明） | 548 / 548（100%） | `catalog/settings.json` |
| 选项标签 | 572 / 572（100%） | `catalog/options.json` |
| 选项说明 | 597 / 597（100%） | `catalog/setting-options.json`（副本隔离，按 `id + value` 绑定） |
| 设置分组 | 64 / 64（100%） | `catalog/groups.json`（预检 + 失败整批回滚） |
| 命令与子命令 | 264 / 264（100%） | `catalog/commands.json` |
| 界面文案 & `/wrapped` | 248 / 248（100%） | `catalog/ui.json` + `src/wrapped.ts` |

**设计边界**：
- **不译**：命令名、配置键、`option.value`、产品/模型专名（见 `scripts/proper-nouns.json`）、思考强度等枚举字面量、代码与模型输出。
- **不支持**：设置面板顶部的标签页名与导语（宿主未导出注入面）、宿主内部 dialog 静态文案。

## 开发与校验

入口为构建生成的单文件 `dist/omp-zh.extension.ts`（宿主只重写入口文件内的 `@oh-my-pi/*` 裸导入）。修改 `src/` 或 `catalog/` 后执行：

```bash
bun scripts/build.ts      # 构建 dist/omp-zh.extension.ts
bun scripts/coverage.ts   # 校验 100% 词表覆盖与产物布局
bun test                  # 运行单元测试
```

- 翻译术语规范见 [docs/glossary.md](docs/glossary.md)。
- 仓库配置了 GitHub Actions 自动同步（每 3 小时巡检 `can1357/oh-my-pi` 新版本，下载官方 Linux 二进制抽取快照，若有新增或变更文案则优先调用自定义 OpenAI 兼容接口（`TRANSLATE_API_BASE` / `TRANSLATE_API_KEY` / `TRANSLATE_MODEL`，如 Groq `qwen/qwen3.8-27b`）或 Google Gemini API（`GEMINI_API_KEY`），均未配置时回退至 Bilibili [Index-Translate-35B-A3B](https://github.com/bilibili/Index-Translate) 免费公共 API，按术语表与旧译文增量翻译；100% 覆盖率与单元测试全过则直接推送 `main`，否则自动开 PR 供复核）。也可手动运行 `bun scripts/sync-upstream.ts`。

## License

[MIT](LICENSE)
