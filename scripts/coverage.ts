/**
 * 覆盖率校验：对照 `scripts/snapshot-<宿主版本>.json` 与 `catalog/` 统计翻译进度。
 *
 * 口径：
 *  - 设置项：快照里带 label/description 的条目为应译清单；label 或 description 仍是英文原文视为未译。
 *  - 命令：`name` 与 `name:sub` 全部为应译清单。
 *  - 分组、选项、界面文案同理由快照给出应译清单。
 *
 * 有缺口时退出码为 1，便于 CI 拦住“少翻一条”的提交；`--allow-gaps` 只统计不失败。
 */
import { accessSync, constants, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CATALOG_DIR, loadCatalog, PACKAGE_ROOT, resolveLayout } from "../src/i18n/catalog";

interface Snapshot {
	settings: Array<{ id: string; label: string | null; description: string | null }>;
	commands: Array<{ name: string; description: string | null; subcommands: Array<{ name: string; description: string | null }> }>;
	tabs: { pages: Array<{ id: string; label: string }>; groups: Record<string, string[]> };
	uiStrings: { exact: Record<string, string> };
}

/** 取 scripts/ 下版本号最大的快照（仓库只随包发一份基线）。 */
function latestSnapshot(dir: string): { path: string; version: string } | undefined {
	let best: { path: string; version: string; parts: number[] } | undefined;
	for (const entry of readdirSync(dir)) {
		const match = /^snapshot-(\d+)\.(\d+)\.(\d+)\.json$/.exec(entry);
		if (!match) continue;
		const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
		const ahead = !best || parts.some((value, index) => value !== best.parts[index] && value > best.parts[index] && parts.slice(0, index).every((v, i) => v === best.parts[i]));
		if (ahead) best = { path: join(dir, entry), version: `${match[1]}.${match[2]}.${match[3]}`, parts };
	}
	return best;
}

const snapshotDirPath = join(PACKAGE_ROOT, "scripts");
const snapshotEntry = latestSnapshot(snapshotDirPath);
const SNAPSHOT = snapshotEntry?.path ?? join(snapshotDirPath, "snapshot-19.8.9.json");
const PROPER_NOUNS = join(PACKAGE_ROOT, "scripts/proper-nouns.json");

function readJson<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

// dist 产物布局校验：以产物内的 PACKAGE_ROOT 推导逻辑为准，确认 catalog/ 与快照真实可读。
const DIST = join(PACKAGE_ROOT, "dist/omp-zh.extension.ts");
const layoutProblems: string[] = [];
if (!existsSync(DIST)) {
	layoutProblems.push(`产物不存在：${DIST}（先运行 bun scripts/build.ts）`);
} else {
	const distSource = readFileSync(DIST, "utf8");
	if (!/resolveLayout\(import\.meta\.url\)/.test(distSource) || !/new URL\(loadUrl\)/.test(distSource)) {
		layoutProblems.push("产物里的 PACKAGE_ROOT 不是由 import.meta.url 推导（缺 resolveLayout/fileURLToPath）");
	}
	if (/\/disk\/|\/home\/|\/tmp\//.test(distSource)) layoutProblems.push("产物含硬编码绝对路径");
	// 产物的 import.meta.url 就是产物文件本身；用同一套推导规则复算一遍。
	const layout = resolveLayout(pathToFileURL(DIST).href, { needSnapshot: true });
	if (!layout.ok) layoutProblems.push(layout.error ?? "布局校验失败");
	if (layout.packageRoot !== PACKAGE_ROOT) {
		layoutProblems.push(`PACKAGE_ROOT 推导不一致：产物解析为 ${layout.packageRoot}，期望 ${PACKAGE_ROOT}`);
	}
	for (const path of [join(layout.packageRoot, "catalog"), SNAPSHOT]) {
		try {
			accessSync(path, constants.R_OK);
		} catch (error) {
			layoutProblems.push(`不可读：${path}（${error instanceof Error ? error.message : String(error)}）`);
		}
	}
}
console.log(
	layoutProblems.length === 0
		? `dist 产物布局：PACKAGE_ROOT=${PACKAGE_ROOT}，catalog/ 与快照均可读`
		: `dist 产物布局：${layoutProblems.length} 个问题`,
);
for (const problem of layoutProblems) console.log(`  ! ${problem}`);

const snapshot = readJson<Snapshot>(SNAPSHOT, { settings: [], commands: [], tabs: { pages: [], groups: {} }, uiStrings: { exact: {} } });
const { catalog, files, issues } = loadCatalog();
// 产品专名、字体/格式名、采样后缀按汉化边界保留英文，不计入缺口。
const proper = readJson<{ options?: string[]; optionDescriptions?: string[]; uiExact?: string[]; groups?: string[] }>(PROPER_NOUNS, {});
const skipOptions = new Set(proper.options ?? []);
const skipOptionDescriptions = new Set(proper.optionDescriptions ?? []);
const skipExact = new Set(proper.uiExact ?? []);
const skipGroups = new Set(proper.groups ?? []);
// catalog/issues.json 里的 kind:"keep" 声明与专名白名单等价：保留英文原文的条目不算缺口。
const keep = new Set(
	catalog.knownIssues.filter(issue => issue.kind === "keep").map(issue => `${issue.area}:${issue.key}`),
);
const kept = (area: string, ...keys: string[]) => keys.some(key => keep.has(`${area}:${key}`));
const allowGaps = process.argv.includes("--allow-gaps");

const rows: Array<{ area: string; total: number; done: number }> = [];

const settingTargets = snapshot.settings.filter(setting => setting.label || setting.description);
let settingDone = 0;
for (const setting of settingTargets) {
	const entry = catalog.settings[setting.id];
	if (!entry) continue;
	const labelDone =
		!setting.label ||
		kept("settings", `${setting.id}.label`, setting.id) ||
		(entry.label !== undefined && entry.label !== setting.label);
	const descDone =
		!setting.description ||
		kept("settings", `${setting.id}.description`, setting.id) ||
		(entry.description !== undefined && entry.description !== setting.description);
	if (labelDone && descDone) settingDone++;
}
rows.push({ area: "设置项", total: settingTargets.length, done: settingDone });

const commandTargets = new Map<string, string | null>();
for (const command of snapshot.commands) {
	commandTargets.set(command.name, command.description);
	for (const sub of command.subcommands) commandTargets.set(`${command.name}:${sub.name}`, sub.description);
}
let commandDone = 0;
for (const [key, source] of commandTargets) {
	const zh = catalog.commands[key];
	if (zh !== undefined && (kept("commands", key) || !source || zh !== source)) commandDone++;
}
rows.push({ area: "命令", total: commandTargets.size, done: commandDone });

const groupTargets = new Set<string>();
for (const list of Object.values(snapshot.tabs.groups)) for (const group of list) groupTargets.add(group);
let groupDone = 0;
for (const group of groupTargets) {
	if (skipGroups.has(group) || kept("groups", group)) {
		groupDone++;
		continue;
	}
	const zh = catalog.groups[group];
	if (zh !== undefined && zh !== group) groupDone++;
}
rows.push({ area: "分组", total: groupTargets.size, done: groupDone });

const optionTargets = new Set<string>();
const optionDescTargets: Array<{ id: string; value: string; description: string }> = [];
for (const setting of snapshot.settings) {
	for (const option of (setting as { options?: Array<{ value: string; label: string | null; description: string | null }> | null }).options ?? []) {
		if (option.label) optionTargets.add(option.label);
		if (option.description) optionDescTargets.push({ id: setting.id, value: String(option.value), description: option.description });
	}
}
// 纯数字、百分比、倍数（如 0.5、20%、1.2×）无需翻译。
const needsTranslation = (text: string) => /[A-Za-z]/.test(text);
let optionDone = 0;
for (const label of optionTargets) {
	if (!needsTranslation(label) || skipOptions.has(label) || kept("options", label)) {
		optionDone++;
		continue;
	}
	const zh = catalog.options[label];
	if (zh !== undefined && zh !== label) optionDone++;
}
rows.push({ area: "选项", total: optionTargets.size, done: optionDone });

let optionDescDone = 0;
for (const item of optionDescTargets) {
	if (!needsTranslation(item.description) || skipOptionDescriptions.has(item.description)) {
		optionDescDone++;
		continue;
	}
	const scoped = catalog.settingOptions[item.id]?.[item.value]?.description;
	const exact = catalog.exact[item.description];
	const zh = scoped ?? exact;
	if (zh !== undefined && zh !== item.description) optionDescDone++;
}
rows.push({ area: "选项说明", total: optionDescTargets.length, done: optionDescDone });

const exactTargets = Object.keys(snapshot.uiStrings.exact);
let exactDone = 0;
for (const en of exactTargets) {
	if (!needsTranslation(en) || skipExact.has(en)) {
		exactDone++;
		continue;
	}
	const zh = catalog.exact[en];
	if (zh !== undefined && zh !== en) exactDone++;
}
rows.push({ area: "界面文案", total: exactTargets.length, done: exactDone });

console.log(`词表文件 ${files.length} 个，加载问题 ${issues.length} 个（专名白名单：选项 ${skipOptions.size}、分组 ${skipGroups.size}、界面文案 ${skipExact.size}；keep 申报 ${keep.size}）`);
for (const issue of issues) console.log(`  ! ${issue.file}${issue.line ? `:${issue.line}` : ""}：${issue.reason}`);
console.log("覆盖率：");
let gaps = layoutProblems.length;
for (const row of rows) {
	const pct = row.total === 0 ? 100 : Math.round((row.done / row.total) * 100);
	gaps += row.total - row.done;
	console.log(`  ${row.area.padEnd(6)} ${String(row.done).padStart(4)}/${String(row.total).padStart(4)}  ${String(pct).padStart(3)}%`);
}

if (gaps > 0 && !allowGaps) {
	console.log(`存在 ${gaps} 个问题（未译缺口 + 布局问题，退出码 1）。`);
	process.exit(1);
}
console.log(gaps > 0 ? `存在 ${gaps} 条未译缺口（--allow-gaps 不失败）。` : "全部覆盖。");
