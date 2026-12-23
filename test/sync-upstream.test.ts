import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildIndexTranslatePrompt,
	collectPendingTranslations,
	parseGlossaryMarkdown,
	parseJsonTranslationResponse,
	selectGlossaryForBatch,
	type SnapshotData,
} from "../scripts/sync-upstream";

describe("sync-upstream 工具函数", () => {
	test("解析 docs/glossary.md 术语表并按批次筛选", () => {
		const md = `
| 英文 | 中文 | 备注 |
|---|---|---|
| setting / settings | 设置项 / 设置 | 说明 |
| compaction / compact | 压缩 | |
| Spotlight / Shake | 原样 | 不译 |
`;
		const glossary = parseGlossaryMarkdown(md);
		expect(glossary).toContainEqual(["setting", "设置项"]);
		expect(glossary).toContainEqual(["settings", "设置"]);
		expect(glossary).toContainEqual(["compact", "压缩"]);
		expect(glossary).toContainEqual(["Spotlight", "Spotlight"]);

		const matched = selectGlossaryForBatch({ a: "Auto compact settings" }, glossary);
		expect(matched).toContain("compact→压缩");
		expect(matched).toContain("settings→设置");
		expect(matched).not.toContain("Spotlight→Spotlight");
	});

	test("构造 Index-Translate instTrans JSON 约束 prompt 并清洗解析输出", () => {
		const prompt = buildIndexTranslatePrompt({ "a.label": "Enable sandbox" }, ["sandbox→沙箱"]);
		expect(prompt).toContain("【源文】");
		expect(prompt).toContain("【硬性要求】专名/术语对照: sandbox→沙箱");
		expect(prompt).toContain("只输出 JSON");

		const parsed = parseJsonTranslationResponse(
			"<think>思考过程</think>\n```json\n{\"a.label\": \"启用沙箱\"}\n```",
			["a.label"],
		);
		expect(parsed).toEqual({ "a.label": "启用沙箱" });

		expect(() => parseJsonTranslationResponse("{\"wrong\": \"x\"}", ["a.label"])).toThrow("返回缺少或为空的键");
	});

	test("识别新增与原文变更条目，且忽略快捷键图标差异", () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-zh-sync-test-"));
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ "s.keep": { label: "已有", description: "旧描述" } }));
		writeFileSync(join(dir, "commands.json"), JSON.stringify({ cmd: "命令说明" }));
		writeFileSync(join(dir, "groups.json"), JSON.stringify({ General: "常规" }));
		writeFileSync(join(dir, "options.json"), JSON.stringify({ Auto: "自动" }));
		writeFileSync(join(dir, "setting-options.json"), JSON.stringify({}));
		writeFileSync(join(dir, "ui.json"), JSON.stringify({ exact: {} }));
		const properPath = join(dir, "proper.json");
		writeFileSync(properPath, JSON.stringify({ options: ["SkipMe"], groups: [], optionDescriptions: [] }));

		const prev: SnapshotData = {
			ompVersion: "1.0.0",
			generatedAt: "2026-01-01T00:00:00Z",
			settings: [
				{
					id: "s.keep",
					tab: "general",
					group: "General",
					label: "Existing",
					description: "Press \u{f0634} C to clear",
					warning: null,
					options: [{ value: "auto", label: "Auto", description: null }],
				},
			],
			commands: [{ name: "cmd", description: "Old command desc", subcommands: [] }],
			tabs: { settingTabs: ["general"], groups: { general: ["General"] } },
		};
		const next: SnapshotData = {
			ompVersion: "1.0.1",
			generatedAt: "2026-01-02T00:00:00Z",
			settings: [
				{
					id: "s.keep",
					tab: "general",
					group: "General",
					label: "Existing",
					// 仅快捷键图标从 Nerd Font 变成 ASCII Ctrl+C，不应判为原文变更
					description: "Press Ctrl+C to clear",
					warning: null,
					options: [
						{ value: "auto", label: "Auto", description: null },
						{ value: "skip", label: "SkipMe", description: "New option detail" },
					],
				},
				{
					id: "s.new",
					tab: "general",
					group: "NewGroup",
					label: "Brand new",
					description: "A brand new setting",
					warning: null,
					options: [{ value: "fast", label: "Fast mode", description: null }],
				},
			],
			commands: [{ name: "cmd", description: "Updated command desc", subcommands: [] }],
			tabs: { settingTabs: ["general"], groups: { general: ["General", "NewGroup"] } },
		};

		const pending = collectPendingTranslations(prev, next, dir, properPath);
		const ids = pending.map(p => `${p.id}:${p.reason}`).sort();
		expect(ids).toEqual([
			"commands:cmd:changed",
			"groups:NewGroup:missing",
			"options:Fast mode:missing",
			"settingOptions:s.keep::skip:missing",
			"settings:s.new::description:missing",
			"settings:s.new::label:missing",
		]);
	});
});
