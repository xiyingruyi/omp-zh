/**
 * 启动自检（doctor）。
 *
 * 快照按**宿主版本**取：`scripts/snapshot-<ompVersion>.json`（本仓库名即 `omp-zh`）。升级 omp 后：
 *  - 手上没有该版本快照 → 用当前上游清单现场生成一份，写进 `<agentDir>/omp-zh-pending/snapshot-<版本>.json`
 *    （会话结束再写；加载期写文件会撞上 Bun 的模块加载），并按“无基线”判：新 key 一律视为缺词；
 *  - 有快照但条数对不上 → 同样现场生成待写盘文件，并逐条报差异。
 * 落盘的快照就是下一次的基线：把文件拷进 `scripts/` 即可。
 *  - 跑 `bun scripts/extract.ts` 输出探针，`omp -p "ok" -e <探针>` 生成正式快照（含界面文案）——这是推荐路线。
 *
 * 检查内容：
 *  1. 静态 import 的宿主子路径可用性（由 index.ts 另外收集）；
 *  2. 上游清单条数与快照是否一致（设置项、命令、子命令、TAB_GROUPS 分组、标签页）；
 *  3. 新增的词条 key（error）、未译的词条（warning）、词表主动申报的问题（`catalog/issues.json`）。
 * 孤儿词条只列不报警：上游删掉的中文译文留着无害，可随维护清理。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Diagnostics } from "./diagnostics";
import type { Catalog, KnownIssue } from "./i18n/engine";
import { SNAPSHOT_DIR } from "./i18n/catalog";

export interface CountCheck {
	label: string;
	expected: number;
	actual: number;
	ok: boolean;
	/** 差集示例（最多 10 条）。 */
	sample: string[];
}

export interface OrphanReport {
	area: string;
	keys: string[];
}

/** 词表申报的问题在报告里的呈现。 */
export interface IssueReport extends KnownIssue {
	/** 主动申报的原文与上游当前英文不同：上游又改了，声明过期。 */
	expired: boolean;
	/** 词表里已经没有对应条目（`keep` 的 key 可能随上游删除一起清掉）。 */
	resolved: boolean;
}

export interface DoctorReport {
	/** 每项检查一行；false 即报警。 */
	checks: CountCheck[];
	orphans: OrphanReport[];
	missing: OrphanReport[];
	issues: IssueReport[];
	/** 上游英文文案变了、但条数没变（快照的键集合看不出差异）：逐条列出，需重译。 */
	metadata: Array<{ area: string; key: string }>;
	/** 上报的未译/过期条数（缺失 + 过期 + 未译）。 */
	warnings: number;
	/** 快照版本与判定口径的说明（无基线、条数不符等）。 */
	notes: string[];
	upstream: { settings: number; commands: number; subcommands: number; groups: number; tabs: number };
}

/** 探针抓下来的上游清单：待写盘快照与新鲜度比对都用它。 */
export interface SnapshotSource {
	settings: Array<{
		id?: unknown;
		tab?: unknown;
		group?: unknown;
		label?: unknown;
		description?: unknown;
		warning?: unknown;
		options?: Array<{ value?: unknown; label?: unknown; description?: unknown }> | null;
	}>;
	commands: Array<{ name?: unknown; description?: unknown; subcommands?: Array<{ name?: unknown; description?: unknown }> }>;
	/** 与 `scripts/snapshot-<版本>.json` 同形（`tabs.pages` 等字段原样保留）。 */
	tabs?: { settingTabs?: unknown; pages?: unknown; groups?: Record<string, unknown[]> };
}

export interface SnapshotCounts {
	settings: number;
	commands: number;
	subcommands: number;
	groups: number;
	tabs: number;
	/** 用于差集比对的键集合；快照缺失时为空。 */
	settingIds: Set<string>;
	commandKeys: Set<string>;
	groupNames: Set<string>;
	/** 快照里真实存在的词条 key（`id.label` / `id.description`），判断“缺词”用。 */
	settingKeys: Set<string>;
	/** 词条 key → 上游英文原文（设置项 `id.label` / `id.description`，选项标签也用 `id.label`）。 */
	settingSources: Map<string, string>;
	commandSources: Map<string, string>;
	optionKeys: Set<string>;
	/** 选项标签 → 首次出现的 `ui.options[].description`（申报“选项过期”用）。 */
	optionDescriptions: Map<string, string>;
	groupSources: Map<string, string>;
}

/** 上游清单；由 index.ts 抓取后传入，doctor 本身不依赖宿主包（便于测试）。 */
export interface UpstreamLists {
	/** 全部设置项 id。 */
	settingIds: string[];
	/** 带 ui.label 或 ui.description 的设置项 id（与快照口径一致）。 */
	uiSettingIds: string[];
	/** TAB_GROUPS 里的分组标题（去重）。 */
	groups: string[];
	/** SETTING_TABS 顺序。 */
	tabs: string[];
	/** 命令名。 */
	commandNames: string[];
	/** "name:sub" 形式的子命令键。 */
	subNames: string[];
	/** 当前运行的宿主版本（`pi.version`）。 */
	ompVersion?: string;
	/** 当前上游清单原始数据；缺省时不能生成待写盘快照。 */
	source?: SnapshotSource;
}

interface SnapshotShape extends SnapshotSource {
	ompVersion?: string;
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/**
 * 归一化快捷键图标：omp 在不同终端/平台（Nerd Font / macOS / Linux）下会把同一个快捷键
 * 渲染成 `󰘴 C`、`⌃C` 或 `Ctrl+C`。doctor 做原文比对前统一转成 ASCII 形式，避免跨环境误报。
 */
export function normalizeShortcutGlyphs(text: string): string {
	return text
		.replace(/\u{f0634}\s*/gu, "Ctrl+")
		.replace(/\u{f0635}\s*/gu, "Alt+")
		.replace(/\u{f0636}\s*/gu, "Shift+")
		.replace(/\u{f0312}/gu, "Tab")
		.replace(/\u{f0311}/gu, "Enter")
		.replace(/\u{f12b7}/gu, "Esc")
		.replace(/⌃\s*/g, "Ctrl+")
		.replace(/⌥\s*/g, "Alt+")
		.replace(/⇧\s*/g, "Shift+")
		.replace(/⌘\s*/g, "Cmd+")
		.replace(/⇥/g, "Tab")
		.replace(/⎋/g, "Esc")
		.replace(/[↩⏎]/g, "Enter");
}

/** 从快照 JSON（或本次运行抓到的上游原始数据）统计条数与键集合。 */
function countsOf(parsed: SnapshotShape): SnapshotCounts {
	const settingIds = new Set<string>();
	const settingSources = new Map<string, string>();
	const optionKeys = new Set<string>();
	const optionDescriptions = new Map<string, string>();
	for (const setting of parsed.settings ?? []) {
		if (typeof setting.id !== "string") continue;
		const label = str(setting.label);
		const description = str(setting.description);
		if (!label && !description) continue;
		settingIds.add(setting.id);
		if (label) {
			settingSources.set(`${setting.id}.label`, label);
			optionKeys.add(label);
		}
		if (description) settingSources.set(`${setting.id}.description`, description);
		for (const option of setting.options ?? []) {
			const optionLabel = str(option?.label);
			if (!optionLabel) continue;
			optionKeys.add(optionLabel);
			const optionDescription = str(option?.description);
			if (optionDescription && !optionDescriptions.has(optionLabel)) optionDescriptions.set(optionLabel, optionDescription);
		}
	}
	const commandKeys = new Set<string>();
	const commandSources = new Map<string, string>();
	for (const command of parsed.commands ?? []) {
		if (typeof command.name !== "string") continue;
		const description = str(command.description);
		commandKeys.add(command.name);
		if (description) commandSources.set(command.name, description);
		for (const sub of command.subcommands ?? []) {
			if (typeof sub.name !== "string") continue;
			const key = `${command.name}:${sub.name}`;
			commandKeys.add(key);
			if (str(sub.description)) commandSources.set(key, sub.description as string);
		}
	}
	const groupNames = new Set<string>();
	const groupSources = new Map<string, string>();
	for (const list of Object.values(parsed.tabs?.groups ?? {})) {
		if (!Array.isArray(list)) continue;
		for (const group of list) {
			if (typeof group !== "string") continue;
			groupNames.add(group);
			groupSources.set(group, group);
		}
	}
	return {
		// 与上游口径一致：设置项只数带 UI 文案的；命令数按条目数，子命令数按去重后的 `name:sub` 键数
		// （extract.ts 的探针统计与 doctor 的 diff 都用后者）。
		settings: settingIds.size,
		commands: (parsed.commands ?? []).length,
		subcommands: [...commandKeys].filter(key => key.includes(":")).length,
		groups: groupNames.size,
		tabs: Array.isArray(parsed.tabs?.settingTabs) ? parsed.tabs.settingTabs.length : 0,
		settingIds,
		commandKeys,
		groupNames,
		settingKeys: new Set(settingSources.keys()),
		settingSources,
		commandSources,
		optionKeys,
		optionDescriptions,
		groupSources,
	};
}

interface LoadedSnapshot {
	version?: string;
	counts?: SnapshotCounts;
	baseline?: SnapshotCounts;
	error?: string;
	pending?: unknown;
	note?: string;
}

let cachedSnapshot: LoadedSnapshot | undefined;

function snapshotPath(version: string, dir: string): string {
	return join(dir, `snapshot-${version}.json`);
}

/**
 * 读宿主版本对应的快照；缺失或条数对不上时用 `upstream.source` 现场生成，作为 `pending` 返回（供落盘）。
 * 结果按版本缓存，`resetSnapshotCache()` 清空。
 */
export function loadSnapshot(
	diagnostics: Diagnostics | undefined,
	upstream?: Pick<UpstreamLists, "ompVersion" | "source"> | string,
	dir = SNAPSHOT_DIR,
): LoadedSnapshot {
	const requested = typeof upstream === "string" ? upstream : upstream?.ompVersion;
	const version = requested ?? "unknown";
	if (cachedSnapshot?.version === version) return cachedSnapshot;
	const path = snapshotPath(version, dir);
	let parsed: SnapshotShape | undefined;
	let error: string | undefined;
	let note: string | undefined;
	if (!requested) {
		error = "拿不到宿主版本（根包未导出 VERSION），无法匹配快照";
		note = error;
	} else if (!existsSync(path)) {
		error = `没有 ${version} 的快照：${path}`;
		note = `没有 ${version} 的基线快照：缺词只按“上游有、词表没有”判定，新增/删除无法与旧版对比`;
	} else {
		try {
			parsed = JSON.parse(readFileSync(path, "utf8")) as SnapshotShape;
		} catch (cause) {
			error = `快照解析失败：${cause instanceof Error ? cause.message : String(cause)}`;
			note = error;
		}
	}

	let pending: unknown;
	if (diagnostics && error) diagnostics.error({ area: "doctor", field: "snapshot", key: path, reason: error });
	const source = typeof upstream === "string" ? undefined : upstream?.source;
	const live = source ? countsOf(source) : undefined;
	if (!parsed) {
		// 没有基线：用本次抓到的上游清单当基线，让新增 key 照样能被发现；顺手留给下一次复用。
		if (live) pending = { ompVersion: version, generatedAt: new Date().toISOString(), source: "runtime-probe", ...source };
		cachedSnapshot = { version, error, note, pending, counts: live };
		return cachedSnapshot;
	}
	const baseline = countsOf(parsed);
	let counts = baseline;
	if (live) {
		const same =
			baseline.settings === live.settings &&
			baseline.commands === live.commands &&
			baseline.subcommands === live.subcommands &&
			baseline.groups === live.groups &&
			baseline.tabs === live.tabs;
		if (!same) {
			pending = { ompVersion: version, generatedAt: new Date().toISOString(), source: "runtime-probe", ...source };
			note = `上游清单与 ${version} 快照条数不一致（设置项 ${live.settings}/${baseline.settings}、命令 ${live.commands}/${baseline.commands}、子命令 ${live.subcommands}/${baseline.subcommands}）；会话结束时把新快照写到 <agentDir>/omp-zh-pending/snapshot-${version}.json`;
			counts = live;
		}
	}
	cachedSnapshot = { version, counts, baseline, pending, note };
	return cachedSnapshot;
}

/** 测试用：清掉快照缓存，便于换一份快照重跑。 */
export function resetSnapshotCache(): void {
	cachedSnapshot = undefined;
}

/**
 * 把待写盘的快照落到 `<agentDir>/omp-zh-pending/snapshot-<版本>.json`。
 * 加载期不能写盘（Bun 模块加载中写文件会崩），所以只在会话结束或用户主动查 doctor 时调用。
 */
export function flushPendingSnapshot(pending: unknown, diagnostics?: Diagnostics, agentDir?: string): string | undefined {
	if (!pending || !agentDir) return undefined;
	const version = str((pending as { ompVersion?: unknown }).ompVersion) ?? "unknown";
	const targetDir = join(agentDir, "omp-zh-pending");
	const path = join(targetDir, `snapshot-${version}.json`);
	try {
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(path, `${JSON.stringify(pending, null, "\t")}\n`, "utf8");
		return path;
	} catch (error) {
		diagnostics?.error({
			area: "doctor",
			field: "snapshot",
			key: path,
			reason: `待写盘快照写入失败：${error instanceof Error ? error.message : String(error)}`,
		});
		return undefined;
	}
}

/** 设置项申报 key 的原文：`id` 取整条，`id.description` / `id.label` 取对应字段。 */
function settingsSource(counts: SnapshotCounts | undefined, key: string): string | undefined {
	if (!counts) return undefined;
	const field = /^(.*)\.(label|description)$/.exec(key);
	if (!field) {
		const entry = counts.settingSources.get(`${key}.description`) ?? counts.settingSources.get(`${key}.label`);
		return entry;
	}
	return counts.settingSources.get(`${field[1]}.${field[2]}`);
}

function diff(actual: Iterable<string>, expected: ReadonlySet<string>): string[] {
	const out: string[] = [];
	for (const key of actual) if (!expected.has(key)) out.push(key);
	return out.sort();
}

export function runDoctor(catalog: Catalog, diagnostics: Diagnostics, upstream: UpstreamLists): DoctorReport {
	const actual = {
		settings: upstream.uiSettingIds.length,
		commands: upstream.commandNames.length,
		subcommands: upstream.subNames.length,
		groups: upstream.groups.length,
		tabs: upstream.tabs.length,
	};

	const { counts, baseline, error, note } = loadSnapshot(diagnostics, upstream);
	const checks: CountCheck[] = [];
	const orphans: OrphanReport[] = [];
	const missing: OrphanReport[] = [];
	const notes: string[] = note ? [note] : [];
	let warnings = 0;

	const compare = (label: string, expected: number | undefined, actualCount: number, additions: string[]) => {
		const ok = expected === actualCount;
		checks.push({ label, expected: expected ?? -1, actual: actualCount, ok, sample: additions.slice(0, 10) });
		if (ok) return;
		// 条数变化本身不算错：新增的 key 在下面按“缺词”逐条报，删掉的 key 只是孤儿。
		warnings++;
		diagnostics.warning({
			area: "doctor",
			field: label,
			reason: `条数与快照不一致：预期 ${expected ?? "无快照"} / 实际 ${actualCount}；新增示例：${additions.slice(0, 10).join(", ") || "（无）"}`,
		});
	};
	const commandKeys = [...upstream.commandNames, ...upstream.subNames];
	compare("settings.ui 条目", counts?.settings, actual.settings, diff(upstream.uiSettingIds, counts?.settingIds ?? new Set()));
	compare("BUILTIN_SLASH_COMMANDS_INTERNAL 命令", counts?.commands, actual.commands, diff(upstream.commandNames, counts?.commandKeys ?? new Set()));
	compare("子命令", counts?.subcommands, actual.subcommands, diff(upstream.subNames, counts?.commandKeys ?? new Set()));
	compare("TAB_GROUPS 分组", counts?.groups, actual.groups, diff(upstream.groups, counts?.groupNames ?? new Set()));
	compare("SETTING_TABS 标签页", counts?.tabs, actual.tabs, []);

	// 孤儿词条：词表里有、上游清单里没有（上游删掉的译文留着无害，只列不报）。
	const liveIds = new Set([...upstream.settingIds, ...upstream.uiSettingIds]);
	const settingOrphans = Object.keys(catalog.settings).filter(id => !counts?.settingIds.has(id) && !liveIds.has(id));
	const commandOrphans = Object.keys(catalog.commands).filter(key => !counts?.commandKeys.has(key));
	const liveGroups = new Set(upstream.groups);
	const groupOrphans = Object.keys(catalog.groups).filter(name => !counts?.groupNames.has(name) && !liveGroups.has(name));
	if (settingOrphans.length > 0) orphans.push({ area: "settings", keys: settingOrphans });
	if (commandOrphans.length > 0) orphans.push({ area: "commands", keys: commandOrphans });
	if (groupOrphans.length > 0) orphans.push({ area: "groups", keys: groupOrphans });

	// 缺词（error）只按“上游有、词表没有”判定，不依赖基线：没有快照时也能发现新 key。
	// 基线只管分类——基线里也没有的算新增（新功能），基线里有、这次没了的算上游删除（看词表是否还留着）。
	const lostSettings = [...(baseline?.settingIds ?? [])].filter(id => !counts?.settingIds.has(id));
	const lostCommands = [...(baseline?.commandKeys ?? [])].filter(key => !counts?.commandKeys.has(key));
	const lostGroups = [...(baseline?.groupNames ?? [])].filter(name => !counts?.groupNames.has(name));
	const gap = (area: string, keys: Iterable<string>, level: "error" | "warning") => {
		const list = [...new Set(keys)].sort();
		if (list.length === 0) return;
		missing.push({ area, keys: list });
		const reason = `上游 ${list.length} 个 key 没有词条：${list.slice(0, 10).join(", ")}`;
		if (level === "error") diagnostics.error({ area: "doctor", field: "缺失词条", key: area, reason });
		else diagnostics.warning({ area: "doctor", field: "未译词条", key: area, reason });
		warnings++;
	};
	gap("settings", upstream.uiSettingIds.filter(id => !catalog.settings[id]), "error");
	gap("commands", commandKeys.filter(key => !catalog.commands[key]), "error");
	gap("groups", upstream.groups.filter(name => !catalog.groups[name]), "error");
	// 上游删掉、词表仍留着的：不报警（孤儿词条已列出），但记进 notes 便于批量清理。
	if (lostCommands.length + lostGroups.length + lostSettings.length > 0) {
		notes.push(`上游本次消失：设置项 ${lostSettings.length}、命令 ${lostCommands.length}、分组 ${lostGroups.length}（词表可清理）`);
	}
	// 词表申报的问题（`catalog/issues.json`）：声明过期自动转成“译文过期”告警。
	// 申报的 key 可以是设置项整条（`id`），也可以是单字段（`id.label` / `id.description`）。
	const present = (issue: KnownIssue) => {
		if (issue.area === "settings") {
			// 字段级 key（`id.label` / `id.description`）按所属设置项判定存在性。
			const id = issue.key.replace(/\.(label|description)$/, "");
			return catalog.settings[id] !== undefined;
		}
		if (issue.area === "commands") return catalog.commands[issue.key] !== undefined;
		if (issue.area === "options") return catalog.options[issue.key] !== undefined;
		return catalog.groups[issue.key] !== undefined;
	};
	const issues: IssueReport[] = catalog.knownIssues.map(issue => {
		const current =
			issue.area === "settings"
				? settingsSource(counts, issue.key)
				: issue.area === "commands"
					? counts?.commandSources.get(issue.key)
					: issue.area === "options"
						? counts?.optionDescriptions.get(issue.key) ?? (counts?.optionKeys.has(issue.key) ? issue.key : undefined)
						: counts?.groupSources.get(issue.key);
		const expired =
			issue.kind === "stale" &&
			current !== undefined &&
			issue.source !== undefined &&
			normalizeShortcutGlyphs(current) !== normalizeShortcutGlyphs(issue.source);
		return { ...issue, expired, resolved: !present(issue) };
	});
	for (const issue of issues) {
		if (issue.resolved) continue;
		if (issue.expired) {
			diagnostics.warning({
				area: "doctor",
				field: "译文过期",
				key: `${issue.area}:${issue.key}`,
				reason: `上游英文已变，申报的原文不再一致，需重译并更新声明（${issue.reason}）`,
			});
			warnings++;
		} else if (issue.kind === "stale") {
			diagnostics.warning({ area: "doctor", field: "译文过期", key: `${issue.area}:${issue.key}`, reason: issue.reason });
			warnings++;
		}
	}

	// 上游英文文案变了（条数不变的变更，键集合看不出来）：只对词表里已有的条目有“过期”意义。
	// 实时清单存在时以实时与快照原文逐条比对；否则退化为比对“当前词表是否仍是快照里的原文”。
	const metadata: Array<{ area: string; key: string }> = [];
	if (baseline) {
		const pairs: Array<[string, Map<string, string> | undefined]> = [
			["commands", counts?.commandSources],
			["settings", counts?.settingSources],
			["groups", counts?.groupSources],
		];
		for (const [area, current] of pairs) {
			for (const [key, fresh] of current ?? []) {
				const base = (area === "commands" ? baseline.commandSources : area === "settings" ? baseline.settingSources : baseline.groupSources).get(key);
				const id = area === "settings" ? key.slice(0, key.lastIndexOf(".")) : key;
				const present = area === "commands" ? catalog.commands[key] !== undefined : area === "settings" ? catalog.settings[id] !== undefined : catalog.groups[id] !== undefined;
				if (
					fresh !== undefined &&
					base !== undefined &&
					normalizeShortcutGlyphs(base) !== normalizeShortcutGlyphs(fresh) &&
					present
				) {
					metadata.push({ area, key });
				}
			}
		}
	}
	if (metadata.length > 0) {
		warnings++;
		diagnostics.warning({
			area: "doctor",
			field: "原文变更",
			reason: `上游英文文案变了 ${metadata.length} 处，需重译并更新快照：${metadata.slice(0, 10).map(item => `${item.area}:${item.key}`).join(", ")}`,
		});
	}

	return { checks, orphans, missing, issues, metadata, warnings, notes, upstream: actual };
}

/** 供 `/zh-cn doctor` 的文本输出。 */
export function formatDoctor(report: DoctorReport): string {
	const lines: string[] = ["【自检】", ...report.notes.map(note => `  · ${note}`)];
	const section = (title: string, entries: OrphanReport[]) => {
		for (const entry of entries) {
			lines.push(`  ${title} ${entry.area}：${entry.keys.length} 条`);
			for (const key of entry.keys.slice(0, 20)) lines.push(`      - ${key}`);
			if (entry.keys.length > 20) lines.push(`      … 其余 ${entry.keys.length - 20} 条`);
		}
	};
	for (const check of report.checks) {
		const expected = check.expected < 0 ? "无快照" : String(check.expected);
		lines.push(`  ${check.ok ? "✓" : "·"} ${check.label}：预期 ${expected} / 实际 ${check.actual}`);
		if (!check.ok && check.sample.length > 0) lines.push(`      新增：${check.sample.join(", ")}`);
	}
	section("✗ 缺词", report.missing);
	if (report.metadata.length > 0) section("! 原文变更（需重译）", [{ area: "", keys: report.metadata.map(item => `${item.area}:${item.key}`) }]);
	section("· 孤儿词条（上游已删，可清理）", report.orphans);
	if (report.issues.length > 0) {
		lines.push(`  · 词表申报 ${report.issues.length} 条（catalog/issues.json）`);
		for (const issue of report.issues) {
			const state = issue.resolved ? "已清理" : issue.expired ? "声明过期" : issue.kind === "stale" ? "译文过期" : "免译";
			lines.push(`      ${state} ${issue.area}:${issue.key} —— ${issue.reason}`);
		}
	}
	lines.push(report.warnings === 0 ? "  ✓ 未译/过期：无" : `  ! 未译/过期：${report.warnings} 组`);
	return lines.join("\n");
}
