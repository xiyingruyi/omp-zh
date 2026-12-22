import { describe, expect, test } from "bun:test";
import { canPatchProperty, emptyCatalog, localizeOptionsArray, patchProperty, restoreProperty, Translator } from "../src/i18n/engine";

describe("选项副本隔离与按设置项绑定", () => {
	test("不修改共享原始 option 对象，且支持热重载与一键还原", () => {
		// 模拟宿主与 /effort 参数补全共享同一个 option 对象引用
		const sharedOption = { value: "high", label: "High", description: "Deep reasoning", extra: 42 };
		const originalArray = [sharedOption, { value: "low", label: "Low", description: "Fast replies" }];
		const ui = { options: originalArray };

		const translator = new Translator({
			...emptyCatalog(),
			options: { High: "高（全局）", Low: "低（全局）" },
			settingOptions: {
				"thinking.level": {
					high: { label: "高强度", description: "深度思考推理" },
					low: { description: "快速回复" },
				},
			},
		});
		const sources = new Map<string, string>();
		const { localized, hooked, skipped, failed } = localizeOptionsArray("thinking.level", ui.options, translator, sources);
		expect(hooked).toBe(4);
		expect(skipped).toBe(0);
		expect(failed).toEqual([]);

		const patched = patchProperty(ui, "options", () => localized);
		expect(patched.ok).toBe(true);

		// 1. 原始共享对象纹丝不动（/effort 参数补全不会受污染）
		expect(sharedOption.label).toBe("High");
		expect(sharedOption.description).toBe("Deep reasoning");
		expect(Object.getOwnPropertyDescriptor(sharedOption, "label")?.get).toBeUndefined();
		expect(originalArray[0]).toBe(sharedOption);

		// 2. 设置面板读到的是隔离副本，按 settingId+value 优先命中，未命中回落全局 options
		const view = ui.options as Array<Record<string, unknown>>;
		expect(view).not.toBe(originalArray);
		expect(view[0].value).toBe("high");
		expect(view[0].extra).toBe(42);
		expect(view[0].label).toBe("高强度");
		expect(view[0].description).toBe("深度思考推理");
		expect(view[1].label).toBe("低（全局）");
		expect(view[1].description).toBe("快速回复");

		// 3. 热重载词表后副本 getter 立即生效
		translator.replace({
			...emptyCatalog(),
			settingOptions: {
				"thinking.level": {
					high: { label: "超高强度", description: "更深度的推理" },
				},
			},
		});
		expect(view[0].label).toBe("超高强度");
		expect(view[0].description).toBe("更深度的推理");
		expect(view[1].label).toBe("Low");
		expect(view[1].description).toBe("Fast replies");

		// 4. 还原后 ui.options 严格回到原始数组引用
		if (patched.ok) restoreProperty(patched.snapshot);
		expect(ui.options).toBe(originalArray);
	});

	test("canPatchProperty 准确识别冻结/不可配置属性", () => {
		const mutable = ["Theme"];
		expect(canPatchProperty(mutable, "0")).toBe(true);
		const frozen = Object.freeze(["Theme"]);
		expect(canPatchProperty(frozen, "0")).toBe(false);
	});
});
