/**
 * 翻译引擎。
 *
 * 词表分四类，按“越来越宽松”的顺序匹配，任何一类命中即返回：
 *  1. exact   —— 整条文案精确命中；
 *  2. regex   —— 带占位符的模板（模板里用 `$1..$9` 引用捕获组）；
 *  3. prefix  —— 固定前缀 + 动态后缀，后缀继续走 span 替换；
 *  4. span    —— 片段级替换，按整词边界匹配。
 *
 * 所有替换都在“可见文本”上做，ANSI 转义序列保持原位不动，因此颜色/粗体不会丢。
 * 匹配结果按文本做 LRU 缓存（默认 2048 条）。
 */

export interface Catalog {
	/** 整条文案。 */
	exact: Record<string, string>;
	/** [英文前缀, 中文前缀]，按长度降序匹配。 */
	prefix: Array<[string, string]>;
	/** [正则源码, 中文模板]。 */
	regex: Array<[string, string]>;
	/** [英文片段, 中文片段]，只做整词替换。 */
	span: Array<[string, string]>;
	/** 设置项：id -> { label, description }。 */
	settings: Record<string, { label?: string; description?: string }>;
	/** 选项 / 枚举标签：英文 -> 中文。 */
	options: Record<string, string>;
	/** 按设置项 id + option.value 绑定的选项译文（优先于全局 options / exact）。 */
	settingOptions: Record<string, Record<string, { label?: string; description?: string }>>;
	/** 设置分组标题：英文分组 -> 中文分组。 */
	groups: Record<string, string>;
	/** 斜杠命令："name" 或 "name:sub" -> 中文说明。 */
	commands: Record<string, string>;
	/** 问题词表（`catalog/issues.json`）：词表自身的问题声明，一行一条，由 doctor 上报。 */
	knownIssues: KnownIssue[];
}

/**
 * 词表主动申报的问题：上游改了英文、译文待更，但上游条目本身在（不是新功能）。
 *
 * `source` 必须与上游当前英文逐字一致；上游再改就自动失效并作为「译文过期」报出，强迫复查。
 */
export interface KnownIssue {
	area: "settings" | "commands" | "options" | "groups";
	key: string;
	kind: "stale" | "keep";
	reason: string;
	/** kind = stale 时的上游英文原文。 */
	source?: string;
}

const KNOWN_ISSUE_AREAS = new Set(["settings", "commands", "options", "groups"]);
const KNOWN_ISSUE_KINDS = new Set(["stale", "keep"]);

/** 解析并校验 `catalog/issues.json`；非法条目带上 "issue N:" 前缀交给诊断。 */
export function parseKnownIssues(raw: unknown): { issues: KnownIssue[]; problems: string[] } {
	const issues: KnownIssue[] = [];
	const problems: string[] = [];
	if (raw === undefined || raw === null) return { issues, problems };
	if (typeof raw !== "object") return { issues, problems: ["issues 必须是数组"] };
	const list = (raw as Record<string, unknown>).issues;
	if (!Array.isArray(list)) return { issues, problems: ["issues 文件缺 `issues` 数组"] };
	list.forEach((item, index) => {
		const at = `issue N=${index}`;
		if (!item || typeof item !== "object") {
			problems.push(`${at}：不是对象`);
			return;
		}
		const entry = item as Record<string, unknown>;
		if (typeof entry.area !== "string" || !KNOWN_ISSUE_AREAS.has(entry.area)) {
			problems.push(`${at}：area 必须是 settings / commands / options / groups`);
			return;
		}
		if (typeof entry.key !== "string" || entry.key.length === 0) {
			problems.push(`${at}：缺 key`);
			return;
		}
		if (typeof entry.kind !== "string" || !KNOWN_ISSUE_KINDS.has(entry.kind)) {
			problems.push(`${at}（${entry.key}）：kind 必须是 stale / keep`);
			return;
		}
		if (typeof entry.reason !== "string" || entry.reason.length === 0) {
			problems.push(`${at}（${entry.key}）：缺 reason`);
			return;
		}
		if (entry.kind === "stale" && (typeof entry.source !== "string" || entry.source.length === 0)) {
			problems.push(`${at}（${entry.key}）：kind=stale 必须带 source（上游英文原文）`);
			return;
		}
		issues.push({
			area: entry.area as KnownIssue["area"],
			key: entry.key,
			kind: entry.kind as KnownIssue["kind"],
			reason: entry.reason,
			...(typeof entry.source === "string" ? { source: entry.source } : {}),
		});
	});
	return { issues, problems };
}

/** ANSI / OSC 转义序列（含光标控制、超链接）。 */
const ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const WORD = /[A-Za-z0-9]/;

export function emptyCatalog(): Catalog {
	return {
		exact: {},
		prefix: [],
		regex: [],
		span: [],
		settings: {},
		options: {},
		settingOptions: {},
		groups: {},
		commands: {},
		knownIssues: [],
	};
}

export function stripAnsi(text: string): string {
	return text.replace(ESCAPE, "");
}

/** 是否含可翻译的拉丁字母（纯符号、纯数字、纯中文都直接跳过）。 */
const LATIN = /[A-Za-z]/;

interface Compiled {
	exact: Map<string, string>;
	/** 选项标签（`options`）也按整条精确命中：渲染层拿到的就是标签本身，不是整句文案。 */
	options: Map<string, string>;
	prefix: Array<[string, string]>;
	regex: Array<[RegExp, string]>;
	span: Array<[string, string]>;
}

function compile(catalog: Catalog): Compiled {
	const regex: Array<[RegExp, string]> = [];
	for (const [source, zh] of catalog.regex) {
		try {
			regex.push([new RegExp(source), zh]);
		} catch {
			// 坏正则只跳过这一条，不让整张词表失效。
		}
	}
	return {
		exact: new Map(Object.entries(catalog.exact)),
		options: new Map(Object.entries(catalog.options)),
		prefix: [...catalog.prefix].sort((a, b) => b[0].length - a[0].length),
		regex,
		span: [...catalog.span].sort((a, b) => b[0].length - a[0].length),
	};
}

export const DEFAULT_CACHE_SIZE = 2048;

export class Translator {
	#catalog: Catalog;
	#compiled: Compiled;
	#cache = new Map<string, string>();
	#limit: number;
	#spanCache = new Map<string, string>();
	/**
	 * 注入面按 key 算出的当前译文（命令名 / `name:sub` / 设置项 id）。
	 *
	 * 命令说明的内容常常就是另一条命令的译文（`/add-dir` 的 TUI 候选描述正好就是它的词表译文），
	 * 按内容查表会绕回同一个中文；补全候选与带 key 的注入按 key 取才稳。
	 * 同时记住该译文的英文原文：19.8.2 起命令候选可能带动态描述（如 `Plan: off`），
	 * 这类文本与静态原文不同，必须回落走普通文案模板，不能被静态译文覆盖。
	 */
	#overrides = new Map<string, { zh: string | undefined; source: string }>();

	constructor(catalog: Catalog = emptyCatalog(), cacheSize = DEFAULT_CACHE_SIZE) {
		this.#catalog = catalog;
		this.#compiled = compile(catalog);
		this.#limit = Math.max(0, cacheSize);
	}

	get catalog(): Catalog {
		return this.#catalog;
	}

	/** 换词表（热重载用），清空全部缓存；`#overrides` 由下一次注入刷新。 */
	replace(catalog: Catalog): void {
		this.#catalog = catalog;
		this.#compiled = compile(catalog);
		this.#cache.clear();
		this.#spanCache.clear();
	}

	/** 记录一条按 key 的当前译文与对应的英文原文。 */
	setTranslation(key: string, zh: string | undefined, source: string): void {
		this.#overrides.set(key, { zh, source });
	}

	/**
	 * 按 key 取当前译文：文本仍等于静态原文时用按 key 的译文，否则按普通文案翻译。
	 * 没记录也走普通文案翻译（动态描述可能只命中 ui.json 的模板）。
	 */
	translation(key: string, original: string): string {
		const entry = this.#overrides.get(key);
		if (entry && original === entry.source) return entry.zh ?? original;
		return this.text(original);
	}

	/**
	 * 设置项译文：`id` 就是词表键，`en` 是首次注入时抓到的英文原文。
	 *
	 * 不按内容查 `settings`，因为宿主的英文描述与既有译文会重复（`Act (judge-picked clicks)`
	 * 既是 label 又是 description），按内容查会把另一条译文套回来。
	 */
	#setting(key: string, en: string): { label?: string; description?: string } | undefined {
		// 注入面传的是 `id.label` / `id.description`；词表按设置项 id 存整条。
		return this.#catalog.settings[key] ?? this.#catalog.settings[key.replace(/\.(label|description|warning)$/, "")] ?? this.#catalog.settings[en];
	}

	/** 按 id 取设置项译文；传 `key` 时优先按 id。 */
	setting(key: string, en: string): { label?: string; description?: string } | undefined {
		return this.#setting(key, en);
	}

	/** 按分组名取译文：`key` 是注入时用的唯一键，`en` 是英文原文。 */
	group(key: string, en: string): string | undefined {
		return this.#catalog.groups[key] ?? this.#catalog.groups[en];
	}

	/** 按选项标签取译文：`key` 是注入时用的唯一键，`en` 是英文原文。 */
	option(key: string, en: string): string | undefined {
		return this.#catalog.options[key] ?? this.#catalog.options[en];
	}

	/** 按设置项 id + option.value 取选项标签译文；未命中回落到全局 options 词表。 */
	optionLabel(settingId: string, value: string, en: string): string | undefined {
		return this.#catalog.settingOptions[settingId]?.[value]?.label ?? this.#catalog.options[en];
	}

	/** 按设置项 id + option.value 取选项说明译文；未命中回落到普通文案翻译。 */
	optionDescription(settingId: string, value: string, en: string): string {
		const scoped = this.#catalog.settingOptions[settingId]?.[value]?.description;
		if (scoped !== undefined) return scoped;
		return this.text(en);
	}

	/**
	 * 热更新用的“当前译文”：当前词表命中就用当前译文，否则回落到首次应用时抓到的英文原文。
	 *
	 * 供不改写宿主对象的注入面（动态 getter、补全包装）使用：它们每次读都要看到最新词表，
	 * 又不能拿被改写过的值当输入，所以原文在 `apply()` 时抓一次存进 `sources`。
	 * `sources` 里没有这个原文（例如说明文案的整句翻译仍在 `exact` 里）就用传入的原文。
	 */
	current(source: string, sources?: Map<string, string>): string {
		const zh = this.text(source);
		if (zh !== source) return zh;
		const original = sources?.get(source);
		return original !== undefined ? this.text(original) : source;
	}

	/** 可见文本层面的翻译：命中返回译文，否则原样返回（同一引用）。 */
	text(text: string): string {
		if (!text || !LATIN.test(text)) return text;
		const cached = this.#cache.get(text);
		if (cached !== undefined) return cached;
		const result = this.#resolve(text);
		this.#remember(text, result);
		return result;
	}

	#remember(key: string, value: string): void {
		if (this.#limit === 0) return;
		if (this.#cache.size >= this.#limit) {
			// Map 迭代序即插入序：删掉最旧的一半，避免每帧都 O(1) 淘汰带来的碎片。
			let drop = this.#limit >> 1;
			for (const oldest of this.#cache.keys()) {
				this.#cache.delete(oldest);
				if (--drop <= 0) break;
			}
		}
		this.#cache.set(key, value);
	}

	/** 只做可见文本替换，不做首尾 trim（供已有固定词表命中的整条文案）。 */
	#resolve(text: string): string {
		const { exact, options, prefix, regex } = this.#compiled;

		const direct = exact.get(text) ?? options.get(text);
		if (direct !== undefined) return direct;

		const trimmed = text.trim();
		if (trimmed !== text) {
			const inner = exact.get(trimmed) ?? options.get(trimmed);
			if (inner !== undefined) return text.replace(trimmed, inner);
		}

		for (const [pattern, zh] of regex) {
			const m = pattern.exec(text);
			if (m) return text.replace(pattern, zh);
		}

		for (const [en, zh] of prefix) {
			if (text.startsWith(en)) return zh + this.#spanReplace(text.slice(en.length));
		}

		return this.#spanReplace(text);
	}

	#spanReplace(text: string): string {
		if (this.#compiled.span.length === 0) return text;
		const cached = this.#spanCache.get(text);
		if (cached !== undefined) return cached;
		let out = text;
		for (const [en, zh] of this.#compiled.span) {
			let index = out.indexOf(en);
			while (index !== -1) {
				if (!boundaryOk(out, index, en)) {
					index = out.indexOf(en, index + 1);
					continue;
				}
				out = out.slice(0, index) + zh + out.slice(index + en.length);
				index = out.indexOf(en, index + zh.length);
			}
		}
		if (this.#spanCache.size >= this.#limit) this.#spanCache.clear();
		this.#spanCache.set(text, out);
		return out;
	}

	/**
	 * 翻译一行已渲染的终端文本：只替换 ANSI 之外最外层可见字符区间，
	 * 左侧样式序列、缩进与右侧复位序列、补位空格全部原样保留（单色行不掉色）。
	 */
	line(line: string): string {
		if (!line || !LATIN.test(line)) return line;
		const plain = stripAnsi(line);
		const trimmed = plain.trim();
		if (!trimmed) return line;
		const translated = this.text(trimmed);
		if (translated === trimmed) return line;
		const [start, end] = visibleSpan(line);
		if (start === -1) return line;
		return line.slice(0, start) + translated + line.slice(end);
	}

	command(name: string, sub?: string): string | undefined {
		return this.#catalog.commands[sub ? `${name}:${sub}` : name];
	}

	get stats(): {
		exact: number;
		prefix: number;
		regex: number;
		span: number;
		settings: number;
		options: number;
		settingOptions: number;
		groups: number;
		commands: number;
		total: number;
	} {
		const c = this.#catalog;
		const settings = Object.keys(c.settings).length;
		const options = Object.keys(c.options).length;
		const settingOptions = Object.values(c.settingOptions).reduce((sum, map) => sum + Object.keys(map).length, 0);
		const groups = Object.keys(c.groups).length;
		const commands = Object.keys(c.commands).length;
		return {
			exact: Object.keys(c.exact).length,
			prefix: c.prefix.length,
			regex: c.regex.length,
			span: c.span.length,
			settings,
			options,
			settingOptions,
			groups,
			commands,
			total: Object.keys(c.exact).length + c.prefix.length + c.regex.length + c.span.length + settings + options + settingOptions + groups + commands,
		};
	}
}

/** 片段替换的整词边界判定：两端是字母数字时，外侧不能紧邻字母数字。 */
export function boundaryOk(text: string, index: number, en: string): boolean {
	const first = en[0] ?? "";
	const last = en.at(-1) ?? "";
	const checkFirst = WORD.test(first);
	const checkLast = WORD.test(last);
	if (!checkFirst && !checkLast) return true;
	if (checkFirst && index > 0 && WORD.test(text[index - 1])) return false;
	if (checkLast && index + en.length < text.length && WORD.test(text[index + en.length])) return false;
	return true;
}

/** ANSI 之外最外层可见字符的 [起, 止) 索引；整行空白返回 [-1, -1]。 */
export function visibleSpan(line: string): [number, number] {
	const escapes: Array<[number, number]> = [];
	for (const m of line.matchAll(ESCAPE)) escapes.push([m.index!, m.index! + m[0].length]);
	let start = -1;
	let end = -1;
	let cursor = 0;
	for (let i = 0; i < line.length; i++) {
		if (cursor < escapes.length && i === escapes[cursor][0]) {
			i = escapes[cursor][1] - 1;
			cursor++;
			continue;
		}
		if (/\s/.test(line[i])) continue;
		if (start === -1) start = i;
		end = i + 1;
	}
	return start === -1 ? [-1, -1] : [start, end];
}

/**
 * 属性描述符快照。宿主的设置元数据与命令 spec 大多是可写属性，但 getter 仍可能出现，
 * 因此统一走 defineProperty 并保存原始描述符，还原时逐字放回。
 */
export interface PropertySnapshot {
	target: object;
	key: string;
	descriptor: PropertyDescriptor | undefined;
}

export type PatchOutcome = { ok: true; snapshot: PropertySnapshot } | { ok: false; reason: string };

function snapshotProperty(target: object, key: string): PropertySnapshot {
	return { target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) };
}

/** 预检目标属性是否允许用 getter 改写（不产生任何副作用）。 */
export function canPatchProperty(target: object, key: string): boolean {
	if (!target || typeof target !== "object") return false;
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	if (!descriptor) return Object.isExtensible(target);
	if (!descriptor.configurable) return false;
	return true;
}

/**
 * 把一个属性换成给定的值或 getter，返回描述符快照供 `restoreProperty` 逐字还原。
 * 失败时返回具体原因（不可写 / 不可配置 / 对象不可扩展 / defineProperty 抛错），
 * 调用方必须把原因记进诊断，不得静默跳过。
 */
export function patchProperty(target: object, key: string, get: () => unknown): PatchOutcome {
	if (!target || typeof target !== "object") return { ok: false, reason: "目标不是对象" };
	const snapshot = snapshotProperty(target, key);
	const descriptor = snapshot.descriptor;
	if (descriptor) {
		if (!descriptor.configurable && !("value" in descriptor)) {
			return { ok: false, reason: "属性是不可配置的 getter（configurable: false）" };
		}
		if (!descriptor.configurable && "value" in descriptor && !descriptor.writable) {
			return { ok: false, reason: "属性不可写且不可配置（writable: false, configurable: false）" };
		}
	} else if (!Object.isExtensible(target)) {
		return { ok: false, reason: "对象不可扩展（Object.isExtensible = false）" };
	}
	try {
		Object.defineProperty(target, key, {
			get,
			set: undefined,
			configurable: descriptor?.configurable ?? true,
			enumerable: descriptor?.enumerable ?? true,
		});
		return { ok: true, snapshot };
	} catch (error) {
		return { ok: false, reason: `defineProperty 抛错：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 按快照原样还原（访问器、值、可写性、可配置性、可枚举性）；原本不存在的属性删掉。失败返回原因。 */
export function restoreProperty(snapshot: PropertySnapshot): string | undefined {
	try {
		if (snapshot.descriptor) Object.defineProperty(snapshot.target, snapshot.key, snapshot.descriptor);
		else delete (snapshot.target as Record<string, unknown>)[snapshot.key];
		return undefined;
	} catch (error) {
		return `还原失败：${error instanceof Error ? error.message : String(error)}`;
	}
}

export interface LocalizeOptionsOutcome {
	localized: unknown[];
	hooked: number;
	skipped: number;
	failed: Array<{ key: string; field: string; reason: string }>;
}

/**
 * 选项副本隔离：不原地改写原始 `ui.options` 里的任何对象（防止污染宿主与命令参数补全共享的元数据），
 * 而是返回克隆后的新数组，只在副本的 `label` / `description` 上装查词表的 getter。
 */
export function localizeOptionsArray(
	settingId: string,
	options: readonly unknown[],
	translator: Translator,
	sources: Map<string, string>,
): LocalizeOptionsOutcome {
	let hooked = 0;
	let skipped = 0;
	const failed: Array<{ key: string; field: string; reason: string }> = [];

	const localized = options.map((option, index) => {
		if (!option || typeof option !== "object") {
			skipped++;
			return option;
		}
		const item = option as Record<string, unknown>;
		const optValue = item.value !== undefined ? String(item.value) : String(index);
		const hasLabel = typeof item.label === "string" && item.label.length > 0;
		const hasDesc = typeof item.description === "string" && item.description.length > 0;
		if (!hasLabel && !hasDesc) return option;

		const descriptors = Object.getOwnPropertyDescriptors(option);
		if (hasLabel && descriptors.label) descriptors.label = { ...descriptors.label, configurable: true };
		if (hasDesc && descriptors.description) descriptors.description = { ...descriptors.description, configurable: true };
		const copy = Object.create(Object.getPrototypeOf(option), descriptors) as Record<string, unknown>;

		if (hasLabel) {
			const key = `${settingId}.options[${index}].label`;
			if (!sources.has(key)) sources.set(key, item.label as string);
			const outcome = patchProperty(copy, "label", () => translator.optionLabel(settingId, optValue, sources.get(key)!) ?? sources.get(key)!);
			if (outcome.ok) hooked++;
			else failed.push({ key, field: `ui.options[${index}].label`, reason: outcome.reason });
		}
		if (hasDesc) {
			const key = `${settingId}.options[${index}].description`;
			if (!sources.has(key)) sources.set(key, item.description as string);
			const outcome = patchProperty(copy, "description", () => translator.optionDescription(settingId, optValue, sources.get(key)!));
			if (outcome.ok) hooked++;
			else failed.push({ key, field: `ui.options[${index}].description`, reason: outcome.reason });
		}
		return copy;
	});

	return { localized, hooked, skipped, failed };
}
