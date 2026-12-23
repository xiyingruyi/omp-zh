import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { PACKAGE_ROOT } from "../src/i18n/catalog";
import { Diagnostics } from "../src/diagnostics";
import { flushPendingSnapshot, formatDoctor, loadSnapshot, normalizeShortcutGlyphs, resetSnapshotCache, runDoctor } from "../src/doctor";
import type { SnapshotSource, UpstreamLists } from "../src/doctor";
import { emptyCatalog, type Catalog } from "../src/i18n/engine";

function catalogWith(extra: Partial<Catalog>): Catalog {
	return { ...emptyCatalog(), ...extra };
}

/** 随包快照的版本（`scripts/snapshot-<版本>.json` 取最大）。 */
const exactVersion = readdirSync(join(PACKAGE_ROOT, "scripts"))
	.filter(entry => /^snapshot-\d+\.\d+\.\d+\.json$/.test(entry))
	.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
	.slice("snapshot-".length, -".json".length);

/** 夹具用的“上游清单”：只几条假条目，与仓库快照无关，用来验证判定口径。 */
const upstream: UpstreamLists = {
	settingIds: ["theme.dark", "theme.light"],
	uiSettingIds: ["theme.dark", "theme.light"],
	groups: ["Theme", "Display"],
	tabs: ["appearance", "model"],
	commandNames: ["model", "settings"],
	subNames: ["model:list"],
	// 与随包快照同版本：夹具里的条目对不上正式快照，走“实时清单为准”的路径。
	ompVersion: String(exactVersion),
	// 主路径：带实时上游清单，缺词/译文变更/条数比对都走实时数据。
	source: {
		settings: [
			{ id: "theme.dark", label: "Dark theme", description: null },
			{ id: "theme.light", label: "Light theme", description: null },
		],
		commands: [
			{ name: "model", description: "Old wording", subcommands: [{ name: "list", description: "List the models" }] },
			{ name: "settings", description: "Open settings", subcommands: [] },
		],
		tabs: { settingTabs: ["appearance", "model"], groups: { appearance: ["Theme", "Display"] } },
	},
};

/** 把 `exact` 清单原样翻成“同文不同字”的词表，保证没有缺词。 */
function upstreamCatalog(): Catalog {
	return {
		...emptyCatalog(),
		settings: Object.fromEntries(exact.uiSettingIds.map(id => [id, { label: `译 ${id}` }])),
		commands: Object.fromEntries([...exact.commandNames, ...exact.subNames].map(key => [key, `译 ${key}`])),
		groups: Object.fromEntries(exact.groups.map(name => [name, `译 ${name}`])),
	};
}

/** 与 upstream 完全对齐的词表：用于证明“无缺口”。 */
const aligned: Catalog = catalogWith({
	settings: { "theme.dark": { label: "深色主题" }, "theme.light": { label: "浅色主题" } },
	commands: { model: "切换模型", "model:list": "列出模型", settings: "打开设置" },
	groups: { Theme: "主题", Display: "显示" },
});

/** 实时清单与仓库快照完全一致的“上游”：只有它才能验证“无缺口”。 */
const exact: UpstreamLists = (() => {
	// 取 scripts/ 下版本号最大的快照：夹具跟着随包发的那份走，换版本时这里不用改。
	const scriptDir = join(PACKAGE_ROOT, "scripts");
	const name = readdirSync(scriptDir)
		.filter(entry => /^snapshot-\d+\.\d+\.\d+\.json$/.test(entry))
		.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
	const snapshot = JSON.parse(readFileSync(join(scriptDir, name), "utf8"));
	return {
		settingIds: snapshot.settings.map((setting: { id: string }) => setting.id),
		uiSettingIds: snapshot.settings.filter((setting: { label?: string; description?: string }) => setting.label || setting.description).map((setting: { id: string }) => setting.id),
		groups: [...new Set(Object.values(snapshot.tabs.groups as Record<string, string[]>).flat())] as string[],
		tabs: snapshot.tabs.settingTabs,
		commandNames: snapshot.commands.map((command: { name: string }) => command.name),
		subNames: snapshot.commands.flatMap((command: { name: string; subcommands: Array<{ name: string }> }) =>
			command.subcommands.map(sub => `${command.name}:${sub.name}`),
		),
		ompVersion: snapshot.ompVersion,
		source: { settings: snapshot.settings, commands: snapshot.commands, tabs: snapshot.tabs },
	};
})();

describe("doctor 告警链路", () => {
	test("词表里塞入上游不存在的 key 时能报出孤儿词条", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const catalog = catalogWith({
			// 一个真实存在的设置项，证明正常词条不会被误报。
			settings: { "theme.dark": { label: "深色主题" }, "not.a.real.setting": { label: "幽灵" } },
			commands: { model: "切换模型", "not-a-command": "幽灵命令" },
		});
		const report = runDoctor(catalog, diagnostics, upstream);
		const settingsOrphans = report.orphans.find(item => item.area === "settings");
		const commandOrphans = report.orphans.find(item => item.area === "commands");
		expect(settingsOrphans?.keys).toContain("not.a.real.setting");
		expect(settingsOrphans?.keys).not.toContain("theme.dark");
		expect(commandOrphans?.keys).toContain("not-a-command");
		expect(formatDoctor(report)).toContain("not.a.real.setting");
	});

	test("实时清单与快照一致时没有缺词、没有原文变更", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		// 词表用夹具本身（不是运行时的 catalog/，后者要与仓库保持一致但可能领先于快照）。
		const report = runDoctor(upstreamCatalog(), diagnostics, exact);
		expect(report.missing).toEqual([]);
		expect(report.metadata).toEqual([]);
		expect(diagnostics.errors).toBe(0);
		expect(report.notes).toEqual([]);
	});

	test("按宿主版本读快照：随包快照的条数可读", () => {
		resetSnapshotCache();
		const { counts, error } = loadSnapshot(undefined, String(exact.ompVersion));
		expect(error).toBeUndefined();
		expect(counts?.settings).toBe(exact.uiSettingIds.length);
		expect(counts?.commands).toBe(exact.commandNames.length);
		expect(counts?.subcommands).toBe(exact.subNames.length);
		expect(counts?.tabs).toBe(exact.tabs.length);
	});

	test("没有该版本的快照时报错；拿到原始清单就落成待写盘快照", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const source: SnapshotSource = {
			settings: [{ id: "new.setting", label: "New", description: null }],
			commands: [{ name: "fresh", description: "Fresh", subcommands: [] }],
			tabs: { settingTabs: ["appearance"], groups: { appearance: ["Theme"] } },
		};
		const { counts, error, pending } = loadSnapshot(diagnostics, { ompVersion: "99.0.0", source });
		expect(error).toContain("99.0.0");
		expect(pending).toMatchObject({ ompVersion: "99.0.0" });
		expect(counts?.commands).toBe(1);
		expect(diagnostics.errors).toBe(1);
	});

	test("缺词只看上游与词表：新增命令没有被当成“已在基线里”放过", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const source = { ...upstream.source!, commands: [...upstream.source!.commands, { name: "perf", description: "Perf", subcommands: [] }] };
		const withNew: UpstreamLists = {
			...upstream,
			commandNames: [...upstream.commandNames, "perf"],
			source,
		};
		const report = runDoctor(aligned, diagnostics, withNew);
		const gaps = report.missing.find(item => item.area === "commands");
		expect(gaps?.keys).toEqual(["perf"]);
		expect(diagnostics.errors).toBeGreaterThan(0);
	});

	test("条数不变、英文文案改了：逐条报“原文变更”", () => {
		// 走 A1 夹具（历史/上游不同）：B2 的目录校准会让 counts===baseline，只剩“无实时清单”分支。
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const source = {
			...upstream.source!,
			commands: [
				{ name: "model", description: "New wording", subcommands: [{ name: "list", description: "List the models" }] },
				{ name: "settings", description: "Open settings", subcommands: [] },
			],
		};
		const report = runDoctor(aligned, diagnostics, { ...upstream, source });
		expect(report.metadata.map(item => `${item.area}:${item.key}`).sort()).toEqual([
			"commands:model",
			"commands:settings",
			"settings:theme.dark.label",
			"settings:theme.light.label",
		]);
		expect(diagnostics.items.some(item => item.field === "原文变更")).toBe(true);
	});


	test("无快照时缺词仍然报出（不因缺少基线而全绿）", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const report = runDoctor(catalogWith({}), diagnostics, { ...upstream, ompVersion: "0.0.0", source: undefined });
		const areas = report.missing.map(item => item.area).sort();
		expect(areas).toEqual(["commands", "groups", "settings"]);
		expect(diagnostics.errors).toBeGreaterThan(0);
	});

	test("词表申报的问题：声明过期转成告警，已清理的不再提", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const knownIssues: Catalog["knownIssues"] = [
			{ area: "commands", key: "model", kind: "stale", reason: "上游改过描述", source: "Old wording" },
			{ area: "settings", key: "ghost.setting", kind: "keep", reason: "免译" },
			{ area: "settings", key: "act.enabled.description", kind: "stale", reason: "字段级申报", source: "旧原文" },
		];
		const report = runDoctor(catalogWith({ knownIssues, commands: { model: "切换模型" }, settings: { "act.enabled": { label: "动作" } } }), diagnostics, exact);
		const expired = report.issues.find(item => item.key === "model");
		const resolved = report.issues.find(item => item.key === "ghost.setting");
		const fieldLevel = report.issues.find(item => item.key === "act.enabled.description");
		expect(expired?.expired).toBe(true);
		// 词表里没有这条设置项 → 已清理；词表里有、但该字段原文对不上 → 声明过期。
		expect(resolved?.resolved).toBe(true);
		expect(fieldLevel?.resolved).toBe(false);
		expect(fieldLevel?.expired).toBe(true);
		expect(formatDoctor(report)).toContain("声明过期 commands:model");
	});

	test("待写盘快照落到 agentDir/omp-zh-pending 下", () => {
		const path = flushPendingSnapshot({ ompVersion: "9.9.9", commands: [] }, undefined, "/tmp");
		expect(path).toBe("/tmp/omp-zh-pending/snapshot-9.9.9.json");
		expect(flushPendingSnapshot(null, undefined, "/tmp")).toBeUndefined();
	});

	test("快捷键图标归一化：不同终端的 Ctrl/Alt/Tab 图标不误报原文变更", () => {
		expect(normalizeShortcutGlyphs("Keep drafts cleared with \u{f0634} C")).toBe("Keep drafts cleared with Ctrl+C");
		expect(normalizeShortcutGlyphs("Switch model (same as \u{f0635} P)")).toBe("Switch model (same as Alt+P)");
		expect(normalizeShortcutGlyphs("\u{f0312} accepts")).toBe("Tab accepts");
		expect(normalizeShortcutGlyphs("Press ⌃C or ⌥P")).toBe("Press Ctrl+C or Alt+P");
		expect(normalizeShortcutGlyphs("⎋ cancels, ⇧⇥ cycles, ↩ confirms")).toBe("Esc cancels, Shift+Tab cycles, Enter confirms");

		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const baseSource = exact.source!;
		// 把快照里某条包含 Nerd Font 快捷键的文案换成 ASCII Ctrl+C，模拟跨终端运行
		const tweakedSettings = baseSource.settings.map(s =>
			s.id === "composer.recallClearedDrafts"
				? { ...s, description: "Keep drafts cleared with Ctrl+C in local ↑/↓ history until exit; disabling affects future clears" }
				: s,
		);
		const tweakedCommands = baseSource.commands.map(c =>
			c.name === "switch"
				? { ...c, description: "Switch model for this session (same as Alt+P); accepts fuzzy ids, provider/id, @role, :level, :speed" }
				: c,
		);
		const report = runDoctor(upstreamCatalog(), diagnostics, {
			...exact,
			source: { ...baseSource, settings: tweakedSettings, commands: tweakedCommands },
		});
		expect(report.metadata).toEqual([]);
		expect(diagnostics.errors).toBe(0);
	});
});
