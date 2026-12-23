/**
 * 词表加载：直接读磁盘（不经 import 缓存），支持 `/zh-cn reload` 热更新。
 *
 * `catalog/` 下所有 `*.json` 合并，两种写法都支持：
 *  1. 直挂：顶层键就是条目键，按文件名决定归入哪一类
 *     —— `settings.json` 的 `{ "<id>": { label, description } }`、
 *        `options.json` / `groups.json` / `commands.json` 的 `{ "英文": "中文" }`；
 *  2. 分字段：`{ "settings": {...}, "options": {...}, "exact": {...}, "prefix": [...] }`，
 *     适合把多类词表塞进一个文件（`ui.json` 就是这种）。
 *
 * 新增分片无需改代码；同名条目后加载者覆盖（按文件名排序），设置项按字段合并。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Catalog, emptyCatalog, parseKnownIssues } from "./engine";

/** 随包发的快照只作校准基线；运行时按宿主版本另有 `snapshot-<版本>.json`。 */
const SNAPSHOT_FILE_NAME = "snapshot-19.8.12.json";

/**
 * 仓库根。
 *
 * 入口 `dist/omp-zh.extension.ts` 在仓根下一级，`import.meta.url` 就是它。
 * 推导结果由 `assertLayout()` 校验；找不到词表/快照时显式报错，不静默降级。
 */
export interface LayoutCheck {
	ok: boolean;
	/** 当前加载文件（import.meta.url 原值，含宿主附加的查询串）。 */
	loadUrl: string;
	/** 去掉查询串后的文件路径。 */
	path: string;
	/** 入口文件名（`omp-zh.extension.ts` / `index.ts`）。 */
	entry: string;
	dirname: string;
	/** 依次尝试的目录（入口所在目录、上一级、上两级）。 */
	candidates: string[];
	packageRoot: string;
	catalogDir: string;
	/** 快照目录（按宿主版本取文件，见 doctor.loadSnapshot）。 */
	snapshotDir: string;
	/** 上次校准过的快照（仅用于诊断展示与打包检查）。 */
	snapshotFile: string;
	missing: string[];
	/** 失败时的完整说明；成功为空。 */
	error?: string;
}

export const PACKAGE_ROOT = resolveLayout(import.meta.url).packageRoot;
export const CATALOG_DIR = join(PACKAGE_ROOT, "catalog");
/** 快照目录：文件名带宿主版本（`snapshot-<ompVersion>.json`）。 */
export const SNAPSHOT_DIR = join(PACKAGE_ROOT, "scripts");
export const SNAPSHOT_FILE = join(SNAPSHOT_DIR, SNAPSHOT_FILE_NAME);

/**
 * 路径推导：入口既可能是 `dist/omp-zh.extension.ts`（仓根下一级），也可能是 `src/index.ts`（仓根下两级）。
 * 两种都从 `import.meta.url` 推导候选目录，取第一个含 `catalog/` 的；推导失败时结果里带完整说明。
 */
export function resolveLayout(loadUrl: string = import.meta.url, options: { needSnapshot?: boolean } = {}): LayoutCheck {
	// 宿主以 `file:///path.ts?mtime=…` 形式提供 import.meta.url，查询串必须剥掉。
	const url = new URL(loadUrl);
	url.search = "";
	url.hash = "";
	const sourcePath = fileURLToPath(url);
	const here = dirname(sourcePath);
	const base = basename(sourcePath);
	const candidates = [here, resolve(here, ".."), resolve(here, "../..")];
	const catalogDir = candidates.map(dir => join(dir, "catalog")).find(dir => existsSync(dir));
	const packageRoot = catalogDir ? dirname(catalogDir) : resolve(here, "..");
	const snapshotDir = join(packageRoot, "scripts");
	const snapshotFile = join(snapshotDir, SNAPSHOT_FILE_NAME);
	const missing: string[] = [];
	if (!catalogDir) missing.push(...[...new Set(candidates.map(dir => join(dir, "catalog")))]);
	// 运行时按宿主版本另取 `snapshot-<版本>.json`（见 doctor.loadSnapshot）：目录里有任意一份快照就算布局完整，
	// 新装的宿主版本会在会话结束时自己落一份待校准快照。
	let hasAnySnapshot = false;
	if (existsSync(snapshotDir)) {
		try {
			hasAnySnapshot = readdirSync(snapshotDir).some(name => /^snapshot-\d+\.\d+\.\d+\.json$/.test(name));
		} catch {
			hasAnySnapshot = false;
		}
	}
	if (options.needSnapshot !== false && !hasAnySnapshot) missing.push(`${snapshotDir}/snapshot-*.json`);
	return {
		ok: missing.length === 0,
		loadUrl,
		path: sourcePath,
		entry: base,
		dirname: here,
		candidates,
		packageRoot,
		catalogDir: catalogDir ?? join(packageRoot, "catalog"),
		snapshotDir,
		snapshotFile,
		missing,
		error:
			missing.length === 0
				? undefined
				: `omp-zh 路径解析失败：import.meta.url=${loadUrl}（文件 ${sourcePath}），dirname=${here}，PACKAGE_ROOT=${packageRoot}；` +
					`期望存在但找不到：${missing.join("、")}。入口应为 dist/omp-zh.extension.ts（bun scripts/build.ts）或 src/index.ts`,
	};
}

/** 启动期路径自检：推导失败时抛错（带 import.meta.url 原值、推导路径、期望文件），不静默降级。 */
export function assertLayout(loadUrl: string = import.meta.url, options: { needSnapshot?: boolean } = {}): LayoutCheck {
	const check = resolveLayout(loadUrl, options);
	if (!check.ok) throw new Error(check.error);
	return check;
}

type Json = Record<string, unknown>;

/** 分字段写法的字段名；顶层出现这些键时按 section 解析。 */
const SECTIONS: Record<string, true> = {
	settings: true,
	options: true,
	settingOptions: true,
	groups: true,
	commands: true,
	exact: true,
	prefix: true,
	regex: true,
	span: true,
};

/** 直挂写法下，文件名决定条目归入哪一类。 */
const BY_FILE: Record<string, "settings" | "options" | "settingOptions" | "groups" | "commands"> = {
	settings: "settings",
	options: "options",
	"setting-options": "settingOptions",
	groups: "groups",
	commands: "commands",
};

interface ReadResult {
	data?: Json;
	error?: string;
	/** 出错时的 1-based 行号（能从 JSON 报错里定位时）。 */
	line?: number;
}

/** JSON.parse 的报错形如 `... at position 123 (line 4 column 5)`；取出 line。 */
function lineFromMessage(message: string): number | undefined {
	const match = /line (\d+)/.exec(message);
	return match ? Number(match[1]) : undefined;
}

function readJson(path: string): ReadResult {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return { error: `读取失败：${error instanceof Error ? error.message : String(error)}` };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { error: `顶层必须是 JSON 对象，实际是 ${Array.isArray(parsed) ? "数组" : typeof parsed}` };
		}
		return { data: parsed as Json };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { error: `JSON 解析失败：${message}`, line: lineFromMessage(message) };
	}
}

function isPlainObject(value: unknown): value is Json {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function pairs(input: unknown, file: string, field: string, report: (issue: CatalogIssue) => void): Array<[string, string]> {
	if (!Array.isArray(input)) {
		report({ file, reason: `${field} 必须是数组，实际是 ${typeof input}` });
		return [];
	}
	const out: Array<[string, string]> = [];
	for (const pair of input) {
		if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
			report({ file, reason: `${field} 条目必须是 [英文, 中文] 两个字符串，已跳过：${JSON.stringify(pair)}` });
			continue;
		}
		out.push([pair[0], pair[1]]);
	}
	return out;
}

function addSetting(catalog: Catalog, id: string, entry: unknown, file: string, report: (issue: CatalogIssue) => void): void {
	if (!isPlainObject(entry)) {
		report({ file, reason: `设置项 ${id} 的值必须是对象，实际是 ${Array.isArray(entry) ? "数组" : typeof entry}` });
		return;
	}
	const target = catalog.settings[id] ?? {};
	if (typeof entry.label === "string" && entry.label.length > 0) target.label = entry.label;
	if (typeof entry.description === "string" && entry.description.length > 0) target.description = entry.description;
	catalog.settings[id] = target;
}

function addSettingOptions(catalog: Catalog, id: string, entry: unknown, file: string, report: (issue: CatalogIssue) => void): void {
	if (!isPlainObject(entry)) {
		report({ file, reason: `设置项选项 ${id} 的值必须是对象，实际是 ${Array.isArray(entry) ? "数组" : typeof entry}` });
		return;
	}
	const bucket = catalog.settingOptions[id] ?? {};
	for (const [value, raw] of Object.entries(entry)) {
		if (!isPlainObject(raw)) {
			report({ file, reason: `设置项选项 ${id}[${value}] 必须是对象，实际是 ${Array.isArray(raw) ? "数组" : typeof raw}` });
			continue;
		}
		const target = bucket[value] ?? {};
		if (typeof raw.label === "string" && raw.label.length > 0) target.label = raw.label;
		if (typeof raw.description === "string" && raw.description.length > 0) target.description = raw.description;
		if (target.label !== undefined || target.description !== undefined) bucket[value] = target;
	}
	if (Object.keys(bucket).length > 0) catalog.settingOptions[id] = bucket;
}

function addStrings(
	catalog: Catalog,
	section: "exact" | "options" | "groups" | "commands",
	entries: Json,
	file: string,
	report: (issue: CatalogIssue) => void,
): void {
	for (const [en, zh] of Object.entries(entries)) {
		if (typeof zh !== "string" || zh.length === 0) {
			report({ file, reason: `${section} 的 ${JSON.stringify(en)} 必须是中文字符串，实际是 ${typeof zh}` });
			continue;
		}
		catalog[section][en] = zh;
	}
}

function absorb(catalog: Catalog, file: string, data: Json, shard: string, report: (issue: CatalogIssue) => void): void {
	const direct = BY_FILE[shard];
	// 有同名分片时一律按直挂解析：命令名可能恰好叫 `settings`/`groups`，不能被当成 section 键。
	for (const [key, value] of Object.entries(data)) {
		if (!direct && SECTIONS[key]) {
			if (key === "prefix" || key === "regex" || key === "span") {
				catalog[key].push(...pairs(value, file, key, report));
				continue;
			}
			if (!isPlainObject(value)) continue;
			if (key === "settings") {
				for (const [id, entry] of Object.entries(value)) addSetting(catalog, id, entry, file, report);
			} else if (key === "settingOptions") {
				for (const [id, entry] of Object.entries(value)) addSettingOptions(catalog, id, entry, file, report);
			} else if (key === "exact" || key === "options" || key === "groups" || key === "commands") {
				addStrings(catalog, key, value, file, report);
			}
			continue;
		}
		// 直挂写法：按分片类型解释。
		if (!direct) continue;
		if (direct === "settings") addSetting(catalog, key, value, file, report);
		else if (direct === "settingOptions") addSettingOptions(catalog, key, value, file, report);
		else if (typeof value === "string" && value.length > 0) catalog[direct][key] = value;
	}
}

export interface CatalogIssue {
	file: string;
	line?: number;
	reason: string;
}

export interface LoadedCatalog {
	catalog: Catalog;
	files: string[];
	/** 加载失败或降级的文件/条目；调用方必须作为 error 上报，不得忽略。 */
	issues: CatalogIssue[];
}

export function loadCatalog(dir = CATALOG_DIR): LoadedCatalog {
	const catalog = emptyCatalog();
	const issues: CatalogIssue[] = [];
	const files: string[] = [];
	const report = (issue: CatalogIssue) => issues.push(issue);

	if (!existsSync(dir)) {
		report({ file: dir, reason: `词表目录不存在（import.meta.url=${import.meta.url}，CATALOG_DIR=${CATALOG_DIR}）` });
		return { catalog, files, issues };
	}
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name: string) => name.endsWith(".json")).sort();
	} catch (error) {
		report({ file: dir, reason: `目录读取失败：${error instanceof Error ? error.message : String(error)}` });
		return { catalog, files, issues };
	}
	if (names.length === 0) report({ file: dir, reason: "词表目录里没有任何 *.json" });

	for (const name of names) {
		const path = join(dir, name);
		const result = readJson(path);
		if (!result.data) {
			report({ file: path, line: result.line, reason: result.error ?? "未知解析错误" });
			continue;
		}
		const shard = name.slice(0, -".json".length);
		if (shard === "issues") {
			// 问题词表不是翻译条目：结构校验交给 parseKnownIssues，逐条报错后照常收下合法条目。
			const parsed = parseKnownIssues(result.data);
			for (const problem of parsed.problems) report({ file: path, reason: problem });
			catalog.knownIssues.push(...parsed.issues);
			files.push(path);
			continue;
		}
		absorb(catalog, path, result.data, shard, report);
		files.push(path);
	}
	return { catalog, files, issues };
}
