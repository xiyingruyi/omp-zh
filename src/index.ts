/**
 * omp-zh —— oh-my-pi 19.8.9 简体中文汉化扩展。
 *
 * 覆盖：
 *  - 设置面板：条目名、说明、告警、选项标签、分组标题（settings 面）
 *  - 斜杠命令：命令与子命令说明、动态说明（commands 面）
 *  - 补全提示：description / nativeDetail / hint / state
 *  - 界面文案：本扩展经手的 ctx.ui 文案（chrome 面）
 *
 * 不翻译：命令名、配置键名、代码标识符、文件路径、产品专名、模型输出、工具原始输出、助手正文、
 * 枚举 value 与 ui.tab/ui.condition。
 *
 * 开关：/zh-cn [status|on|off|toggle|scope|reload|capture|doctor|help]
 *
 * 诊断：所有失败都写 pi.logger.error、进内存列表、在 status 摘要、在 doctor 全量；
 * 不允许空 catch 静默。
 */
import * as root from "@oh-my-pi/pi-coding-agent";
import { dirname, join } from "node:path";
import { assertLayout, type LayoutCheck, loadCatalog } from "./i18n/catalog";
import { type Catalog, emptyCatalog, Translator } from "./i18n/engine";
import { Diagnostics, formatDiagnostics } from "./diagnostics";
import { flushPendingSnapshot, formatDoctor, loadSnapshot, resetSnapshotCache, runDoctor, type DoctorReport, type UpstreamLists } from "./doctor";
import { ChromePatch, createCompletionFactory, type ChromeStats, type InputHook, type UiLike } from "./patches/chrome";
import { installWrappedPainter, revertWrappedPainter } from "./wrapped-painter";
// 根包入口是 `#!/usr/bin/env bun` 的 CLI 脚本：动态 import 会触发 CLI 求值/banner，不能用来取 VERSION。
// 只引入设置补丁，它的副作用（加载根包注册全部设置项）由构建产物里的顶层 import 承担。
import { bindTranslator, commandCompleter, helpText } from "./zh-command";
import { CommandsPatch, type CommandsStats } from "./patches/commands";
import { captureGroups, SettingsPatch, type SettingsStats } from "./patches/settings";
import { configPath, DEFAULT_CONFIG, parseScope, parseToggle, readConfig, scopeIncludes, writeConfig, type ZhConfig } from "./state";

interface ExtensionContextLike {
	ui?: UiLike;
	agentDir?: string;
	mode?: string;
	hasUI?: boolean;
}

interface LoggerLike {
	error?: (message: string, ...args: unknown[]) => unknown;
	warn?: (message: string, ...args: unknown[]) => unknown;
	info?: (message: string, ...args: unknown[]) => unknown;
}

interface ExtensionApiLike {
	logger?: LoggerLike;
	/** 扩展 API 上没有版本字段：版本从根包导出的 `VERSION` 常量读。 */
	version?: string;
	registerCommand(
		name: string,
		spec: {
			description?: string;
			/** 输入 `/命令 ` 后的参数补全：composer 只从这个字段取候选，扩展的 provider 管不到参数层。 */
			getArgumentCompletions?: InputHook;
			handler: (args: string, ctx: ExtensionContextLike) => unknown;
		},
	): void;
	on(event: string, handler: (event: unknown, ctx: ExtensionContextLike) => unknown): void;
}

type FaceName = "settings" | "commands" | "chrome" | "completion" | "catalog";

interface FaceState {
	ok: boolean;
	error?: string;
}

interface Runtime {
	translator: Translator;
	catalog: Catalog;
	files: number;
	config: ZhConfig;
	configFile: string;
	missingLog: string;
	settings: SettingsPatch;
	commands: CommandsPatch;
	chrome: ChromePatch;
	diagnostics: Diagnostics;
	faces: Record<FaceName, FaceState>;
	completionInstalled: WeakSet<object>;
	/** 宿主版本（`pi.version`）；拿不到时自检会明说，不猜。 */
	hostVersion?: string;
	/** 会话上下文里能拿到的 agentDir（写待校准快照用）。 */
	agentDir?: string;
	/** 各面的上游英文原文（属性被换成 getter 后不能再当输入读回）。 */
	sources: Map<string, string>;
	/** 自检有错时待写盘的快照（宿主版本不在仓库里或条数对不上）；null 表示无事。 */
	pendingSnapshot: unknown;
	lastDoctor?: DoctorReport;
	/** 路径自检成功的说明，写进 doctor 输出。 */
	layoutNote?: string;
	upstream: UpstreamLists;
	announced: boolean;
	host: { registry: boolean; settingsDefs: boolean; slashCommands: boolean; agentDir: boolean };
}

const runtime: Runtime = {
	translator: new Translator(),
	catalog: emptyCatalog(),
	files: 0,
	config: { ...DEFAULT_CONFIG },
	configFile: "",
	missingLog: "",
	settings: new SettingsPatch(),
	commands: new CommandsPatch(),
	chrome: new ChromePatch(),
	diagnostics: new Diagnostics(),
	faces: {
		settings: { ok: false, error: "未应用" },
		commands: { ok: false, error: "未应用" },
		chrome: { ok: false, error: "未安装" },
		completion: { ok: false, error: "未注册" },
		catalog: { ok: false, error: "未加载" },
	},
	completionInstalled: new WeakSet(),
	hostVersion: undefined,
	agentDir: undefined,
	sources: new Map(),
	pendingSnapshot: null,
	lastDoctor: undefined,
	upstream: { settingIds: [], uiSettingIds: [], groups: [], tabs: [], commandNames: [], subNames: [] },
	announced: false,
	host: { registry: false, settingsDefs: false, slashCommands: false, agentDir: false },
};

/** `addAutocompleteProvider` 在 print/RPC 里是空实现，必须探测，不能只看 typeof。 */
function isNoopFunction(fn: unknown): boolean {
	if (typeof fn !== "function") return true;
	const source = Function.prototype.toString.call(fn).replace(/\s+/g, "");
	return /^(?:function(?:[A-Za-z_$][\w$]*)?\([^)]*\)|\([^)]*\)=>|[A-Za-z_$][\w$]*=>)\{\}$/.test(source);
}

function hostAgentDir(): string | undefined {
	const get = (root as { getAgentDir?: unknown }).getAgentDir;
	if (typeof get !== "function") return undefined;
	try {
		const value = (get as () => unknown)();
		return typeof value === "string" && value.length > 0 ? value : undefined;
	} catch (error) {
		runtime.diagnostics.error({
			area: "host",
			symbol: "@oh-my-pi/pi-coding-agent",
			field: "getAgentDir()",
			reason: `调用抛错：${error instanceof Error ? error.message : String(error)}`,
		});
		return undefined;
	}
}

/** 会话上下文里的 agentDir（宿主未挂 getAgentDir 时的兜底）。 */
function contextAgentDir(ctx: ExtensionContextLike | undefined): string | undefined {
	const value = ctx?.agentDir;
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 读取上游清单（供 doctor 与 status 比对）。
 *
 * 必须在 `applyAll()` **之前**调用：apply 之后设置项的 label/description 变成查词表的 getter，
 * 快照里存进去的就是译文，而不是校准基线要的英文原文。
 */
function refreshUpstream(): void {
	const settings = SettingsPatch.upstream();
	runtime.upstream = {
		settingIds: settings.settingIds,
		uiSettingIds: SettingsPatch.upstreamUiIds(),
		groups: settings.groups,
		tabs: settings.tabs,
		commandNames: CommandsPatch.upstream().names,
		subNames: CommandsPatch.upstream().subNames,
		ompVersion: runtime.hostVersion,
		source: { settings: settings.source, commands: CommandsPatch.snapshotSource(), tabs: settings.tabsRaw },
	};
}

/** 启动自检：四个静态 import 的宿主入口是否可用。 */
function checkHost(): void {
	runtime.host = {
		registry: runtime.settings.available,
		settingsDefs: runtime.upstream.groups.length > 0,
		slashCommands: runtime.commands.available,
		agentDir: hostAgentDir() !== undefined,
	};
	const entries: Array<[keyof Runtime["host"], string, string]> = [
		["registry", "config/registry", "all() 不可用"],
		["settingsDefs", "config/settings-defs", "TAB_GROUPS 为空或不可读"],
		["slashCommands", "slash-commands/builtin-registry", "BUILTIN_SLASH_COMMANDS_INTERNAL 为空或不可读"],
		["agentDir", "@oh-my-pi/pi-coding-agent", "getAgentDir() 不可用"],
	];
	for (const [key, symbol, reason] of entries) {
		if (runtime.host[key]) continue;
		runtime.diagnostics.error({ area: "host", symbol, reason });
	}
}

/**
 * 加载期路径校验：定位不到词表/快照时显式抛错（带 import.meta.url 原值、推导路径、期望文件），
 * 不静默当空词表跑下去；成功时把定位结果记进 runtime 供 doctor 展示。
 */
function verifyLayout(pi: ExtensionApiLike): LayoutCheck {
	try {
		const layout = assertLayout();
		runtime.layoutNote = `词表目录已定位：${layout.catalogDir}（import.meta.url=${layout.loadUrl}，PACKAGE_ROOT=${layout.packageRoot}）`;
		return layout;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		runtime.diagnostics.error({ area: "catalog", field: "layout", key: "PACKAGE_ROOT", reason });
		pi.logger?.error?.(`[omp-zh] catalog layout: ${reason}`);
		throw new Error(reason);
	}
}

function refreshCatalog(): void {
	runtime.diagnostics.clear("catalog");
	const loaded = loadCatalog();
	runtime.catalog = loaded.catalog;
	runtime.files = loaded.files.length;
	runtime.translator.replace(loaded.catalog);
	for (const issue of loaded.issues) {
		runtime.diagnostics.error({
			area: "catalog",
			key: issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`,
			reason: issue.reason,
		});
	}
	runtime.faces.catalog = loaded.issues.length === 0 ? { ok: true } : { ok: false, error: `${loaded.issues.length} 个词表问题` };
}

function revertFaces(): void {
	try {
		runtime.settings.revert(runtime.diagnostics);
	} catch (error) {
		runtime.diagnostics.error({ area: "settings", field: "revert", reason: error instanceof Error ? error.message : String(error) });
	}
	try {
		runtime.commands.revert(runtime.diagnostics);
	} catch (error) {
		runtime.diagnostics.error({ area: "commands", field: "revert", reason: error instanceof Error ? error.message : String(error) });
	}
	try {
		runtime.chrome.revert();
	} catch (error) {
		runtime.diagnostics.error({ area: "chrome", field: "revert", reason: error instanceof Error ? error.message : String(error) });
	}
	runtime.faces.settings = { ok: false, error: "未应用" };
	runtime.faces.commands = { ok: false, error: "未应用" };
	runtime.faces.chrome = { ok: false, error: "未安装" };
	revertWrappedPainter();
}

/** 界面文案面（chrome 范围）开启时给 `/wrapped` 的 painter 装底部提示翻译；关闭时还原。 */
function applyWrappedPainter(): void {
	const active = () => scopeIncludes(runtime.config, "chrome");
	if (active()) {
		try {
			installWrappedPainter(active);
		} catch (error) {
			runtime.diagnostics.error({ area: "chrome", symbol: "omp.wrapped", field: "painter", reason: error instanceof Error ? error.message : String(error) });
		}
	} else {
		revertWrappedPainter();
	}
}

/** 应用一个注入面；异常只让该面降级，但必须记录具体原因。 */
function applyFace(name: "settings" | "commands"): void {
	runtime.diagnostics.clear(name);
	try {
		if (name === "settings") runtime.settings.apply(runtime.translator, runtime.diagnostics, runtime.sources);
		else runtime.commands.apply(runtime.translator, runtime.diagnostics, runtime.sources);
		const failed = name === "settings" ? runtime.settings.stats.failed : runtime.commands.stats.failed;
		runtime.faces[name] = failed.length === 0 ? { ok: true } : { ok: false, error: `${failed.length} 处改写失败` };
	} catch (error) {
		runtime.faces[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function applyAll(): void {
	revertFaces();
	if (scopeIncludes(runtime.config, "settings")) applyFace("settings");
	if (scopeIncludes(runtime.config, "commands")) applyFace("commands");
	applyWrappedPainter();
}

function installChrome(ctx: ExtensionContextLike | undefined): void {
	runtime.diagnostics.clear("chrome");
	try {
		const stats: ChromeStats = runtime.chrome.install(
			ctx?.ui,
			runtime.translator,
			{
				isActive: () => scopeIncludes(runtime.config, "chrome"),
				capture: () => runtime.config.capture,
				logFile: runtime.missingLog || undefined,
			},
			runtime.diagnostics,
		);
		runtime.faces.chrome = stats.active ? { ok: true } : { ok: false, error: "ctx.ui 没有可包装的方法" };
	} catch (error) {
		runtime.faces.chrome = { ok: false, error: error instanceof Error ? error.message : String(error) };
		runtime.diagnostics.error({ area: "chrome", field: "install", reason: runtime.faces.chrome.error! });
	}
}

function installCompletion(ctx: ExtensionContextLike | undefined): void {
	runtime.diagnostics.clear("completion");
	const ui = ctx?.ui;
	const add = ui?.addAutocompleteProvider;
	if (!ui || typeof add !== "function" || isNoopFunction(add)) {
		runtime.faces.completion = { ok: false, error: "当前模式不支持补全 provider" };
		return;
	}
	if (runtime.completionInstalled.has(ui)) {
		runtime.faces.completion = { ok: true };
		return;
	}
	try {
		add.call(
			ui,
			createCompletionFactory(runtime.translator, () => scopeIncludes(runtime.config, "commands")),
		);
		runtime.completionInstalled.add(ui);
		runtime.faces.completion = { ok: true };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		runtime.faces.completion = { ok: false, error: reason };
		runtime.diagnostics.error({ area: "completion", symbol: "ctx.ui.addAutocompleteProvider", reason });
	}
}

const SCOPE_LABEL: Record<string, string> = {
	all: "全部",
	settings: "仅设置面板",
	commands: "仅命令与补全",
	chrome: "仅界面文案",
};

function faceLine(name: string, state: FaceState, detail: string): string {
	return state.ok ? `${name}：${detail}` : `${name}：降级（${state.error ?? "未知原因"}）`;
}

function settingsDetail(): string {
	const s: SettingsStats = runtime.settings.stats;
	return `条目 ${s.settings}（名称 ${s.labels}、说明 ${s.descriptions}），选项 ${s.options}，分组 ${s.groups}（标题 ${s.groupTitles}），失败 ${s.failed.length}`;
}

function commandsDetail(): string {
	const s: CommandsStats = runtime.commands.stats;
	return `命令 ${s.commands}，子命令 ${s.subcommands}，动态 ${s.dynamic}，失败 ${s.failed.length}`;
}

function chromeDetail(): string {
	const s = runtime.chrome.stats;
	return `已接管 ${s.wrapped} 个方法，已译 ${s.translated} 条，缺词 ${s.captured} 条`;
}

function statusText(): string {
	const config = runtime.config;
	const stats = runtime.translator.stats;
	return [
		`中文界面：${config.enabled ? "已启用" : "已关闭"}`,
		`范围：${SCOPE_LABEL[config.scope] ?? config.scope}`,
		`缺词收集：${config.capture ? `开启（${runtime.missingLog}）` : "关闭"}`,
		`配置文件：${runtime.configFile}`,
		`词表：${runtime.files} 个文件，${stats.total} 条（设置项 ${stats.settings} / 选项 ${stats.options} / 分组 ${stats.groups} / 命令 ${stats.commands} / 界面文案 ${stats.exact + stats.prefix + stats.regex + stats.span}）`,
		faceLine("设置面板", runtime.faces.settings, settingsDetail()),
		faceLine("斜杠命令", runtime.faces.commands, commandsDetail()),
		faceLine("补全说明", runtime.faces.completion, "已注册"),
		faceLine("界面文案", runtime.faces.chrome, chromeDetail()),
		"标签页名/导语：不支持（上游无注入面）",
		runtime.diagnostics.summary(),
	].join("\n");
}

function doctorText(): string {
	const report = runDoctor(runtime.catalog, runtime.diagnostics, runtime.upstream);
	runtime.lastDoctor = report;
	const stats = runtime.translator.stats;
	const lines = [
		"【宿主入口】",
		`  ${runtime.host.registry ? "✓" : "✗"} config/registry all()`,
		`  ${runtime.host.settingsDefs ? "✓" : "✗"} config/settings-defs TAB_GROUPS`,
		`  ${runtime.host.slashCommands ? "✓" : "✗"} slash-commands/builtin-registry`,
		`  ${runtime.host.agentDir ? "✓" : "✗"} @oh-my-pi/pi-coding-agent getAgentDir()`,
		"【注入面】",
		`  settings: applied=${runtime.settings.applied} rewritten=${runtime.settings.stats.settings + runtime.settings.stats.options + runtime.settings.stats.groups + runtime.settings.stats.groupTitles} skipped=${runtime.settings.stats.skipped} failed=${runtime.settings.stats.failed.length}`,
		...runtime.settings.stats.failed.slice(0, 20).map(f => `      ✗ ${f.key} ${f.field}：${f.reason}`),
		`  commands: applied=${runtime.commands.applied} rewritten=${runtime.commands.stats.commands + runtime.commands.stats.subcommands + runtime.commands.stats.dynamic} skipped=${runtime.commands.stats.skipped} failed=${runtime.commands.stats.failed.length}`,
		...runtime.commands.stats.failed.slice(0, 20).map(f => `      ✗ ${f.key} ${f.field}：${f.reason}`),
		`  chrome: active=${runtime.chrome.active} wrapped=${runtime.chrome.stats.wrapped}`,
		`  completion: ok=${runtime.faces.completion.ok}`,
		`  catalog: files=${runtime.files} entries=${stats.total}${runtime.layoutNote ? `\n      ${runtime.layoutNote}` : ""}`,
		formatDoctor(report),
		...flushHint(),
		"【诊断】",
		runtime.diagnostics.items.length === 0 ? "  无" : formatDiagnostics(runtime.diagnostics.items, 40),
	];
	return lines.join("\n");
}

const help = () => helpText();

function persistConfig(): string {
	return writeConfig(runtime.configFile, runtime.config) ? "" : "（配置未能写入磁盘，仅本次会话生效）";
}

/** 待校准快照落盘（会话结束、done、`/zh-cn doctor` 都走这里）；写成功返回路径。 */
function flushSnapshot(): string | undefined {
	if (!runtime.pendingSnapshot) return undefined;
	const path = flushPendingSnapshot(runtime.pendingSnapshot, runtime.diagnostics, runtime.agentDir ?? hostAgentDir());
	if (path) runtime.pendingSnapshot = null;
	return path;
}

/** 有错的自检结果在会话结束时落盘；写成功就把路径告诉用户。 */
function flushHint(): string[] {
	const path = flushSnapshot();
	return path ? [`  待校准快照已写入：${path}（拷到 scripts/ 即成为新基线）`] : [];
}

async function handleCommand(args: string, ctx: ExtensionContextLike): Promise<void> {
	const raw = (args ?? "").trim();
	const [action = "status", ...rest] = raw.split(/\s+/);
	const verb = action.toLowerCase();
	let message: string;
	let level: "info" | "warning" | "error" = "info";

	switch (verb) {
		case "on":
		case "enable":
			runtime.config.enabled = true;
			applyAll();
			installChrome(ctx);
			installCompletion(ctx);
			message = `中文界面已启用。\n${statusText()}`;
			if (runtime.diagnostics.errors > 0) level = "warning";
			message += persistConfig();
			break;
		case "off":
		case "disable":
			runtime.config.enabled = false;
			revertFaces();
			message = "已恢复 omp 原始英文界面（设置项、命令说明、界面文案均已还原）。";
			message += persistConfig();
			break;
		case "toggle":
			runtime.config.enabled = !runtime.config.enabled;
			if (runtime.config.enabled) {
				applyAll();
				installChrome(ctx);
				installCompletion(ctx);
				message = `中文界面已启用。\n${statusText()}`;
				if (runtime.diagnostics.errors > 0) level = "warning";
			} else {
				revertFaces();
				message = "已恢复 omp 原始英文界面。";
			}
			message += persistConfig();
			break;
		case "scope": {
			const scope = parseScope(rest[0]);
			if (!scope) {
				level = "error";
				message = "范围只能是 all / settings / commands / chrome。";
				break;
			}
			runtime.config.scope = scope;
			applyAll();
			installChrome(ctx);
			installCompletion(ctx);
			message = `汉化范围已设为：${SCOPE_LABEL[scope]}。设置面板需重新打开 /settings 才生效。`;
			message += persistConfig();
			break;
		}
		case "reload":
			refreshCatalog();
			applyAll();
			installChrome(ctx);
			installCompletion(ctx);
			message = `词表已重新加载。\n${statusText()}`;
			if (runtime.faces.catalog.ok === false) level = "error";
			break;
		case "capture":
			runtime.config.capture = parseToggle(rest[0], runtime.config.capture);
			message = runtime.config.capture
				? `缺词收集已开启，未翻译的界面文案会写入 ${runtime.missingLog}。`
				: "缺词收集已关闭。";
			message += persistConfig();
			break;
		case "doctor":
			message = doctorText();
			if (runtime.diagnostics.errors > 0) level = "error";
			break;
		case "status":
			message = statusText();
			if (runtime.diagnostics.errors > 0) level = "warning";
			break;
		case "help":
			message = help();
			break;
		default:
			level = "warning";
			message = `未知子命令：${action}\n${help()}`;
			break;
	}

	try {
		ctx?.ui?.requestRender?.();
	} catch (error) {
		runtime.diagnostics.warning({
			area: "chrome",
			symbol: "ctx.ui.requestRender",
			reason: `重绘失败：${error instanceof Error ? error.message : String(error)}`,
		});
	}
	ctx?.ui?.notify?.(message, level);
}

export default function ompZh(pi: ExtensionApiLike): void {
	runtime.diagnostics.setLogger(pi.logger);
	// 扩展 API 不含版本号；根包的 `VERSION` 常量（`19.8.9`）才是可靠来源。
	const version = (root as { VERSION?: unknown }).VERSION;
	runtime.hostVersion = typeof version === "string" && version.length > 0 ? version : undefined;
	const agentDir = hostAgentDir();
	runtime.configFile = configPath(agentDir);
	runtime.missingLog = join(dirname(runtime.configFile), "omp-zh-missing.log");
	runtime.config = readConfig(runtime.configFile);

	// 加载期只装命令层：不调任何 session 运行时动作。
	//
	// 前一半（注册表 `BUILTIN_SLASH_COMMANDS_INTERNAL` + 拷贝层 `BUILTIN_SLASH_COMMAND_DEFS`）必须
	// 留在英文原文上，直到 `session_start` 才换成译文：宿主要在启动时读 `theme.dark` 这类配置值
	// 初始化主题、状态行与符号集，而这些值此刻正由我们装的 getter 提供。装早了，界面用中文主题名
	// 去查主题，整块渲染退回默认；看上去就像“设置页没汉化”。
	//
	// 后一半（TUI 快照 `BUILTIN_SLASH_COMMANDS`）必须在这里装：宿主把命令清单物化成快照的动作
	 // 就在加载期，晚一步 `/` 补全与内联提示就永远是英文。
	refreshCatalog();
	const bootSources = new Map<string, string>();
	CommandsPatch.captureDescriptions(bootSources);
	// 没开就用英文原文当“译文”：getter 也装上，`/zh-cn on` 之后下一次读立刻变中文。
	if (!runtime.config.enabled) runtime.translator.replace({ ...emptyCatalog(), commands: Object.fromEntries(bootSources) });
	runtime.commands.applyTable({ translator: runtime.translator, diagnostics: runtime.diagnostics, sources: bootSources });
	runtime.faces.commands = runtime.commands.stats.failed.length === 0 ? { ok: true } : { ok: false, error: `${runtime.commands.stats.failed.length} 处改写失败` };
	runtime.translator.replace(runtime.catalog);
	runtime.sources = bootSources;

	const description = "中文界面开关：状态、启停、范围、热重载、缺词收集与自检";
	// 补全器必须挂在注册项上：composer 只从命令对象取 `getArgumentCompletions`，
	// 扩展的 autocomplete provider 只在命令名层被询问，管不到参数。
	// 补全与帮助文案经 translator 现取，`/zh-cn reload` 之后立即生效。
	bindTranslator(runtime.translator);
	const completer = commandCompleter(
		() => runtime.translator,
		() => scopeIncludes(runtime.config, "commands"),
		runtime.sources,
	);
	pi.registerCommand("zh-cn", { description, getArgumentCompletions: completer, handler: handleCommand });
	pi.registerCommand("zhcn", {
		description: "中文界面开关（/zh-cn 的简写）",
		getArgumentCompletions: completer,
		handler: handleCommand,
	});

	pi.on("session_start", (_event, ctx) => {
		runtime.agentDir = contextAgentDir(ctx) ?? runtime.agentDir;
		// 顺序要紧：先还原上一轮改动（入口可能被重复执行，属性上还挂着 getter），
		// 再抓干净的英文上游清单，最后才按配置应用。反过来抓到的就是上一轮的译文。
		revertFaces();
		captureGroups();
		CommandsPatch.captureDescriptions(runtime.sources);
		refreshUpstream();
		resetSnapshotCache();
		const snapshot = loadSnapshot(runtime.diagnostics, runtime.upstream);
		runtime.pendingSnapshot = snapshot.pending ?? null;
		if (runtime.config.enabled) applyAll();
		installChrome(ctx);
		installCompletion(ctx);
		const report = runDoctor(runtime.catalog, runtime.diagnostics, runtime.upstream);
		// 宿主入口已全部读过一遍，这时再记自检：入口在加载期判会误报（根包副作用尚未注册设置项）。
		checkHost();
		if (runtime.announced) return;
		runtime.announced = true;
		const stats = runtime.translator.stats;
		const text = runtime.config.enabled
			? `omp-zh：中文界面已启用（词表 ${stats.total} 条）。输入 /zh-cn help 查看用法。`
			: "omp-zh：当前为英文界面。输入 /zh-cn on 启用中文。";
		ctx?.ui?.notify?.(text, runtime.config.enabled ? "info" : "warning");
		const notify = ctx?.ui?.notify;
		if (runtime.diagnostics.errors > 0 && notify) {
			const top = formatDiagnostics(runtime.diagnostics.items.filter(item => item.level === "error"), 5);
			notify.call(ctx?.ui, `omp-zh 自检发现 ${runtime.diagnostics.errors} 个错误、${report.warnings} 组未译/过期：\n${top}\n输入 /zh-cn doctor 查看全量。`, "error");
		}
	});

	// `done` 与 `session_shutdown` 都落盘：前者一定在 dispose 之前到，后者覆盖交互式退出。
	const flushOnExit = () => {
		const path = flushSnapshot();
		pi.logger?.info?.(`[omp-zh/debug] flush: pending=${runtime.pendingSnapshot ? "有" : "无"} path=${path ?? "-"} agentDir=${runtime.agentDir ?? "-"}`);
	};
	pi.on("done", flushOnExit);

	pi.on("session_shutdown", () => {
		// 进程可能被复用：保留补丁（getter 继续查当前词表），只清渲染缓存。
		runtime.translator.replace(runtime.catalog);
		// 加载期不能写盘（Bun 模块加载中写文件会崩），待校准快照统一在这里落盘。
		flushOnExit();
	});
}
