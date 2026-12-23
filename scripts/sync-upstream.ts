/**
 * 上游 omp 版本自动同步与翻译脚本。
 *
 * 翻译后端优先级：
 *  1. 自定义 OpenAI 兼容接口（`TRANSLATE_API_BASE` + `TRANSLATE_API_KEY` + `TRANSLATE_MODEL`）；
 *  2. Google Gemini API（设置 `GEMINI_API_KEY`，直连官方 OpenAI 兼容端点，自动选择最新免费 Flash 模型，可用 `GEMINI_MODEL` 覆盖）；
 *  3. 回退至 Bilibili Index-Translate-35B-A3B 免费公共 API（免 Key）。
 *
 * 用法：
 *   bun scripts/sync-upstream.ts [--omp-bin <path>] [--version <ver>] [--snapshot <path>] [--summary-file <path>] [--dry-run] [--no-translate] [--check-api]
 *
 * 流程：
 *  1. 通过指定 omp 二进制无头加载探针，抓取最新上游清单（合并旧快照的 tabs.pages 与 uiStrings）；
 *  2. 对比旧快照与当前 catalog/，找出新增或英文原文变更的词条（变更条目附带旧英文与旧译文参考）；
 *  3. 调用翻译模型（按 docs/glossary.md 术语表与 JSON 约束）分批翻译；
 *  4. 写回 catalog/*.json、scripts/snapshot-<ver>.json，并同步更新 src/i18n/catalog.ts、package.json、README.md。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeShortcutGlyphs } from "../src/doctor";
import { CATALOG_DIR, loadCatalog, PACKAGE_ROOT } from "../src/i18n/catalog";

export const GEMINI_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
export const GEMINI_FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];
export const DEFAULT_API_BASE = process.env.INDEX_TRANSLATE_API_BASE ?? "https://index-translate.bilibili.com/v1";
export const DEFAULT_MODEL = process.env.INDEX_TRANSLATE_MODEL ?? "Index-Translate-35B-A3B";
const DEFAULT_BATCH_SIZE = Math.max(1, Number(process.env.TRANSLATE_BATCH_SIZE ?? process.env.INDEX_TRANSLATE_BATCH_SIZE ?? "20") || 20);

export type TranslationProvider = "gemini" | "openai-compat" | "index-translate";

export interface TranslationBackendConfig {
	provider: TranslationProvider;
	apiBase: string;
	apiKey?: string;
	model: string;
	/** 每批翻译条数（Groq 免费层受 OTPM 1000 限制自动降为小批）。 */
	batchSize: number;
	/** 单次请求 max_tokens 上限（Groq 按 max_tokens 预扣 OTPM，需严格控制）。 */
	maxTokens: number;
	/** 未显式指定模型时，按优先级尝试的候选模型列表（主要供 Gemini 自动降级）。 */
	candidateModels?: string[];
	explicitModel: boolean;
}

export interface SnapshotOption {
	value: string;
	label: string | null;
	description: string | null;
}

export interface SnapshotSetting {
	id: string;
	tab: string | null;
	group: string | null;
	label: string | null;
	description: string | null;
	warning: string | null;
	options: SnapshotOption[] | null;
}

export interface SnapshotCommand {
	name: string;
	description: string | null;
	aliases?: string[];
	dynamicDescription?: boolean;
	subcommands: Array<{ name: string; description: string | null }>;
}

export interface SnapshotData {
	ompVersion: string;
	generatedAt: string;
	source?: string;
	stats?: Record<string, number>;
	settings: SnapshotSetting[];
	commands: SnapshotCommand[];
	tabs: {
		pages?: Array<{ id: string; label: string; lead: string }>;
		settingTabs?: string[];
		groups: Record<string, string[]>;
	};
	uiStrings?: {
		source?: string;
		exact: Record<string, string>;
		prefix?: unknown[];
		regex?: unknown[];
		span?: unknown[];
		evidence?: unknown;
	};
}

export interface TranslationItem {
	/** 唯一内部键，如 `settings:foo.bar::label` */
	id: string;
	area: "settings" | "commands" | "groups" | "options" | "settingOptions";
	/** 目标词表中的主 key */
	key: string;
	/** 二级键（settings 为 label/description；settingOptions 为 option.value） */
	subkey?: string;
	source: string;
	reason: "missing" | "changed";
	/** 原文变更时的旧英文，供模型增量修订参考 */
	previousSource?: string;
	/** 原文变更时的旧译文，供模型保持术语与风格一致 */
	previousZh?: string;
}

export interface TranslationReference {
	previousSource: string;
	previousZh: string;
}

export interface SyncSummary {
	previousVersion: string;
	targetVersion: string;
	model: string;
	translated: number;
	missingCount: number;
	changedCount: number;
	failed: Array<{ id: string; source: string; error: string }>;
	byArea: Record<string, number>;
}

const needsTranslation = (text: string): boolean => /[A-Za-z]/.test(text);

function readJson<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, data: unknown): void {
	writeFileSync(path, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
	return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

/** 取 scripts/ 下版本号最大的快照。 */
export function findLatestSnapshot(dir: string): { path: string; version: string } | undefined {
	let best: { path: string; version: string; parts: number[] } | undefined;
	if (!existsSync(dir)) return undefined;
	for (const entry of readdirSync(dir)) {
		const match = /^snapshot-(\d+)\.(\d+)\.(\d+)\.json$/.exec(entry);
		if (!match) continue;
		const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
		const ahead =
			!best ||
			parts.some(
				(value, index) => value !== best!.parts[index] && value > best!.parts[index] && parts.slice(0, index).every((v, i) => v === best!.parts[i]),
			);
		if (ahead) best = { path: join(dir, entry), version: `${match[1]}.${match[2]}.${match[3]}`, parts };
	}
	return best ? { path: best.path, version: best.version } : undefined;
}

/** 从 docs/glossary.md 表格解析 `[英文, 中文]` 术语对。 */
export function parseGlossaryMarkdown(markdown: string): Array<[string, string]> {
	const pairs: Array<[string, string]> = [];
	const seen = new Set<string>();
	for (const line of markdown.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("|") || trimmed.startsWith("|---") || trimmed.startsWith("| 英文")) continue;
		const cells = trimmed
			.split("|")
			.slice(1, -1)
			.map(c => c.trim());
		if (cells.length < 2) continue;
		const [rawEn, rawZh] = cells;
		if (!rawEn || !rawZh) continue;
		const enParts = rawEn.split("/").map(s => s.trim()).filter(Boolean);
		const zhParts = rawZh.split("/").map(s => s.trim()).filter(Boolean);
		for (let i = 0; i < enParts.length; i++) {
			const en = enParts[i];
			const zh = rawZh === "原样" ? en : (zhParts[i] ?? zhParts[0] ?? rawZh);
			if (!en || !zh) continue;
			const key = en.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			pairs.push([en, zh]);
		}
	}
	return pairs;
}

/** 选出在当前批次源文中出现的术语对照，控制 prompt 简洁精准。 */
export function selectGlossaryForBatch(batch: Record<string, string>, glossary: Array<[string, string]>): string[] {
	const corpus = Object.values(batch).join("\n").toLowerCase();
	const matched: string[] = [];
	for (const [en, zh] of glossary) {
		const escaped = en.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const re = new RegExp(`(?<![a-z0-9_])${escaped.toLowerCase()}(?![a-z0-9_])`, "i");
		if (re.test(corpus)) matched.push(`${en}→${zh}`);
	}
	return matched;
}

/** 从 Gemini `/models` 返回的模型列表中筛选并按优先级排序适合翻译的 Flash 候选模型。 */
export function rankGeminiFlashModels(modelIds: string[]): string[] {
	const excluded = /embedding|imagen|veo|tts|audio|image|live|aqa|bisection|robotics|computer-use|customtools|deep-research|learnlm|gemma|thinking|vision/i;
	const normalized = [...new Set(modelIds.map(id => id.replace(/^models\//, "").trim()).filter(Boolean))];
	const candidates = normalized.filter(id => /^gemini-/i.test(id) && /flash/i.test(id) && !excluded.test(id));

	const versionScore = (id: string): [number, number] => {
		const m = /^gemini-(\d+)(?:\.(\d+))?/i.exec(id);
		return m ? [Number(m[1]), Number(m[2] ?? 0)] : [0, 0];
	};
	const tierOf = (id: string): number => {
		const isLite = /lite/i.test(id);
		const isPreviewOrExp = /preview|exp|latest|-\d{3}$/i.test(id);
		if (!isLite && !isPreviewOrExp) return 0; // 稳定版 Flash（首选）
		if (!isLite && isPreviewOrExp) return 1; // Preview Flash
		if (isLite && !isPreviewOrExp) return 2; // 稳定版 Flash-Lite
		return 3;
	};

	return candidates.sort((a, b) => {
		const ta = tierOf(a);
		const tb = tierOf(b);
		if (ta !== tb) return ta - tb;
		const [ma, na] = versionScore(a);
		const [mb, nb] = versionScore(b);
		if (ma !== mb) return mb - ma;
		if (na !== nb) return nb - na;
		return a.localeCompare(b);
	});
}

/** 解析 429 响应头 `Retry-After` 或错误信息中的等待秒数（上限 65s）。 */
export function parseRetryDelayMs(retryAfterHeader: string | null, errBody: string, fallbackMs: number): number {
	if (retryAfterHeader) {
		const sec = Number(retryAfterHeader.trim());
		if (Number.isFinite(sec) && sec > 0) return Math.min(65_000, Math.ceil(sec * 1000) + 500);
	}
	const match = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(errBody);
	if (match) {
		const num = Number(match[1]);
		const unit = match[2].toLowerCase();
		if (Number.isFinite(num) && num > 0) {
			const ms = unit === "ms" ? num : num * 1000;
			return Math.min(65_000, Math.ceil(ms) + 500);
		}
	}
	return fallbackMs;
}

/** 识别 429 错误是否属于每日额度耗尽（RPD / TPD），日限额耗尽时应立即中止并保留已完成进度。 */
export function isDailyQuotaError(errBody: string): boolean {
	return /\b(RPD|TPD)\b|per day/i.test(errBody);
}

/** 估算单条翻译在短键 JSON 输出中大约占用的输出 token 数。 */
export function estimateItemOutputTokens(source: string): number {
	return 6 + Math.ceil(source.length * 0.48);
}

/** 按预估输出 token 预算与单批条数上限动态装桶，在 Groq OTPM 限制下最大化单次请求利用率、节省 RPD。 */
export function packTranslationBatches(
	items: TranslationItem[],
	options: { maxItemsPerBatch: number; maxOutputTokensPerBatch: number },
): TranslationItem[][] {
	const batches: TranslationItem[][] = [];
	let current: TranslationItem[] = [];
	let currentTokens = 0;
	for (const item of items) {
		const est = estimateItemOutputTokens(item.source);
		if (
			current.length > 0 &&
			(current.length >= options.maxItemsPerBatch || currentTokens + est > options.maxOutputTokensPerBatch)
		) {
			batches.push(current);
			current = [];
			currentTokens = 0;
		}
		current.push(item);
		currentTokens += est;
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

/** 按环境变量解析翻译后端配置（自定义 OpenAI 兼容 > Gemini > Index-Translate 免费回退）。 */
export function resolveTranslationBackend(env: Record<string, string | undefined> = process.env): TranslationBackendConfig {
	const envBatch = Number(env.TRANSLATE_BATCH_SIZE ?? env.INDEX_TRANSLATE_BATCH_SIZE ?? "");
	const envMaxTokens = Number(env.TRANSLATE_MAX_TOKENS ?? "");
	const customBase = env.TRANSLATE_API_BASE?.trim();
	const customKey = env.TRANSLATE_API_KEY?.trim();
	const customModel = env.TRANSLATE_MODEL?.trim();
	if (customBase) {
		const isGroq = /(^|\/\/|\.)api\.groq\.com(\/|$)/i.test(customBase);
		return {
			provider: "openai-compat",
			apiBase: customBase,
			apiKey: customKey || undefined,
			model: customModel || "gpt-4o-mini",
			batchSize: Number.isFinite(envBatch) && envBatch >= 1 ? Math.floor(envBatch) : isGroq ? 30 : DEFAULT_BATCH_SIZE,
			maxTokens: Number.isFinite(envMaxTokens) && envMaxTokens >= 256 ? Math.floor(envMaxTokens) : isGroq ? 950 : 8192,
			explicitModel: Boolean(customModel),
		};
	}

	const geminiKey = env.GEMINI_API_KEY?.trim();
	if (geminiKey) {
		const geminiBase = env.GEMINI_API_BASE?.trim() || GEMINI_OPENAI_BASE;
		const geminiModel = env.GEMINI_MODEL?.trim() || customModel;
		return {
			provider: "gemini",
			apiBase: geminiBase,
			apiKey: geminiKey,
			model: geminiModel || GEMINI_FALLBACK_MODELS[0],
			batchSize: Number.isFinite(envBatch) && envBatch >= 1 ? Math.floor(envBatch) : DEFAULT_BATCH_SIZE,
			maxTokens: Number.isFinite(envMaxTokens) && envMaxTokens >= 256 ? Math.floor(envMaxTokens) : 8192,
			candidateModels: geminiModel ? [geminiModel] : [...GEMINI_FALLBACK_MODELS],
			explicitModel: Boolean(geminiModel),
		};
	}

	return {
		provider: "index-translate",
		apiBase: env.INDEX_TRANSLATE_API_BASE?.trim() || DEFAULT_API_BASE,
		model: env.INDEX_TRANSLATE_MODEL?.trim() || DEFAULT_MODEL,
		batchSize: Number.isFinite(envBatch) && envBatch >= 1 ? Math.floor(envBatch) : DEFAULT_BATCH_SIZE,
		maxTokens: Number.isFinite(envMaxTokens) && envMaxTokens >= 256 ? Math.floor(envMaxTokens) : 4096,
		explicitModel: true,
	};
}

/** 动态查询 Gemini 账号可用的最新 Flash 模型列表，失败时保留内置兜底顺序。 */
async function discoverGeminiModels(config: TranslationBackendConfig): Promise<TranslationBackendConfig> {
	if (config.provider !== "gemini" || config.explicitModel || !config.apiKey) return config;
	const url = `${config.apiBase.replace(/\/+$/, "")}/models`;
	try {
		const res = await fetch(url, {
			headers: { Authorization: `Bearer ${config.apiKey}` },
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) return config;
		const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
		const ids = (json.data ?? []).map(item => (typeof item.id === "string" ? item.id : "")).filter(Boolean);
		const ranked = rankGeminiFlashModels(ids);
		if (ranked.length === 0) return config;
		const merged = [...new Set([...ranked, ...GEMINI_FALLBACK_MODELS])];
		return { ...config, model: merged[0], candidateModels: merged };
	} catch {
		return config;
	}
}

/** 构造 JSON 批量翻译 prompt（兼容 Gemini / 通用 OpenAI 模型与 Index-Translate）。 */
export function buildTranslationPrompt(
	batch: Record<string, string>,
	glossaryTerms: string[],
	references?: Record<string, TranslationReference>,
): string {
	const constraints: string[] = [];
	if (glossaryTerms.length > 0) {
		constraints.push(`【硬性要求】专名/术语对照: ${glossaryTerms.join("、")}`);
	}
	constraints.push("【硬性要求】严格保留合法 JSON 语法格式，仅翻译 value 文本，key 必须完全原样保留");
	constraints.push("【硬性要求】所有条目都必须产出中文译文，禁止偷懒照抄英文原文（即使是 Auto Resume、Motion、Branch Summaries、Tool Calling Mode 等短标题也须译为中文）；若原文几乎全为专名/API 常量且含英文括号说明（如 `Windows FSCTL_... (ReFS / Dev Drive)`），保持专名不变但将外层括号转为中文全角括号“（）”");
	constraints.push("【硬性要求】严禁翻译以下标识符与占位符，必须原样保留英文：斜杠命令名（如 /compact、/text-tools）、角色与参数标记（@role、@smol、@slow、:level、:speed、provider/id）、配置键（如 bash.enabled）、环境变量（$EDITOR）、路径、URL、反引号内代码、模型 ID 与快捷键（Alt+P、Ctrl+C）");
	constraints.push("【硬性要求】忠于英文语法结构（尤其注意省略 that 的定语从句，如 `tool calls a model writes as text` 意为“模型以文本写出的工具调用”），不要颠倒主语/宾语，也不要遗漏并列项（如 file、web page、image）");
	constraints.push("【注意】这是终端 AI 编程工具（omp）的简体中文界面文案，译文简洁专业；原文句末无句号则译文不加句号；中英文间留一个半角空格；引号用中文引号“”");

	const reqLines = constraints.map((c, idx) => `${idx + 1}. ${c}`).join("\n");
	const sourceJson = JSON.stringify(batch, null, 2);

	const refEntries = references ? Object.entries(references) : [];
	const refBlock =
		refEntries.length > 0
			? `\n\n【旧版参考（以下条目为原文微调，请在旧译文基础上增量修订，保留原有术语与中文标点风格）】\n${JSON.stringify(
					Object.fromEntries(refEntries.map(([k, r]) => [k, { 旧英文: r.previousSource, 旧译文: r.previousZh }])),
					null,
					2,
				)}`
			: "";

	return (
		"请将以下英语文本翻译成简体中文，并且严格遵循所有约束要求。\n\n" +
		"【源文】\n" +
		`${sourceJson}${refBlock}\n\n` +
		"【约束要求】\n" +
		`${reqLines}\n\n` +
		"请以相同的 JSON 格式输出翻译结果，key 保持不变，value 为对应译文。只输出 JSON，不要有任何额外说明。"
	);
}

/** 兼容旧导出名。 */
export const buildIndexTranslatePrompt = buildTranslationPrompt;

/** 清洗模型返回并校验 JSON 键完整性。 */
export function parseJsonTranslationResponse(raw: string, expectedKeys: string[]): Record<string, string> {
	let text = raw.trim();
	if (text.includes("</think>")) text = text.split("</think>", 2)[1].trim();
	text = text.replace(/^<think>/, "").trim();
	// 去除偶发 markdown 代码块围栏
	const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(text);
	if (fence) text = fence[1].trim();
	if (!text.startsWith("{")) {
		const start = text.indexOf("{");
		const end = text.lastIndexOf("}");
		if (start !== -1 && end > start) text = text.slice(start, end + 1);
	}
	const parsed = JSON.parse(text) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("模型返回不是 JSON 对象");
	}
	const obj = parsed as Record<string, unknown>;
	const out: Record<string, string> = {};
	for (const key of expectedKeys) {
		const val = obj[key];
		if (typeof val !== "string" || val.trim().length === 0) {
			throw new Error(`返回缺少或为空的键：${key}`);
		}
		out[key] = val.trim();
	}
	return out;
}

class HttpApiError extends Error {
	constructor(
		public readonly status: number,
		message: string,
		public readonly retryAfterMs?: number,
		public readonly dailyQuotaExhausted = false,
	) {
		super(message);
	}
}

/** 调用单次 OpenAI 兼容 Chat Completions 接口（带指数退避与 429 Retry-After 重试；识别日限额立即中止）。 */
async function callChatCompletionOnce(
	prompt: string,
	options: { provider: TranslationProvider; apiBase: string; apiKey?: string; model: string; maxTokens: number; maxRetries?: number },
): Promise<string> {
	const url = `${options.apiBase.replace(/\/+$/, "")}/chat/completions`;
	const maxRetries = options.maxRetries ?? 6;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"User-Agent": "omp-zh-sync/1.0",
	};
	if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

	const payload: Record<string, unknown> = {
		model: options.model,
		messages: [{ role: "user", content: prompt }],
		temperature: 0,
		max_tokens: options.maxTokens,
		stream: false,
	};
	if (options.provider === "index-translate") {
		payload.chat_template_kwargs = { enable_thinking: false };
	} else {
		payload.response_format = { type: "json_object" };
	}

	let lastError: unknown;
	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(120_000),
			});
			if (!res.ok) {
				const errBody = await res.text().catch(() => "");
				const dailyExhausted = res.status === 429 && isDailyQuotaError(errBody);
				const fallbackWait = res.status === 429 ? Math.min(60_000, 5000 * attempt) : 1500 * Math.pow(2, attempt - 1);
				const retryAfterMs = res.status === 429 ? parseRetryDelayMs(res.headers.get("retry-after"), errBody, fallbackWait) : undefined;
				throw new HttpApiError(res.status, `HTTP ${res.status}: ${errBody.slice(0, 300)}`, retryAfterMs, dailyExhausted);
			}
			const json = (await res.json()) as {
				choices?: Array<{ message?: { content?: string | null } }>;
			};
			const content = json.choices?.[0]?.message?.content;
			if (typeof content !== "string" || !content.trim()) {
				throw new Error("API 返回空内容");
			}
			return content;
		} catch (error) {
			lastError = error;
			const nonRetryable =
				error instanceof HttpApiError &&
				([400, 401, 403, 404].includes(error.status) || error.dailyQuotaExhausted);
			if (nonRetryable || attempt >= maxRetries) break;
			const waitMs =
				error instanceof HttpApiError && error.retryAfterMs !== undefined
					? error.retryAfterMs
					: 1500 * Math.pow(2, attempt - 1);
			console.warn(`${options.provider}/${options.model} 请求失败（第 ${attempt}/${maxRetries} 次），${waitMs}ms 后重试：${error instanceof Error ? error.message : String(error)}`);
			await Bun.sleep(waitMs);
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 调用翻译接口；若配置了候选模型列表（如 Gemini 自动探测）且当前模型 404/429/不可用，自动切换到下一个候选模型。 */
async function callTranslationApi(prompt: string, config: TranslationBackendConfig): Promise<string> {
	const models = config.candidateModels && config.candidateModels.length > 0 ? config.candidateModels : [config.model];
	let lastError: unknown;
	for (let i = 0; i < models.length; i++) {
		const model = models[i];
		try {
			const content = await callChatCompletionOnce(prompt, {
				provider: config.provider,
				apiBase: config.apiBase,
				apiKey: config.apiKey,
				model,
				maxTokens: config.maxTokens,
			});
			// 记录最终实际跑通的模型，后续批次直接使用
			config.model = model;
			if (i > 0) config.candidateModels = models.slice(i);
			return content;
		} catch (error) {
			lastError = error;
			const isAuthError = error instanceof HttpApiError && (error.status === 401 || error.status === 403);
			if (isAuthError || i >= models.length - 1) throw error;
			console.warn(`模型 ${model} 不可用，切换下一候选模型 ${models[i + 1]}：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 分批翻译（使用短数字键节省输出 token），遇到单批解析失败自动二分降级；若命中每日限额直接向上抛出以保留已落盘进度。 */
async function translateBatchWithFallback(
	items: TranslationItem[],
	glossary: Array<[string, string]>,
	config: TranslationBackendConfig,
	out: Map<string, string>,
	failed: Array<{ id: string; source: string; error: string }>,
): Promise<void> {
	if (items.length === 0) return;
	const batchObj: Record<string, string> = {};
	const references: Record<string, TranslationReference> = {};
	const shortKeys: string[] = [];
	for (let idx = 0; idx < items.length; idx++) {
		const item = items[idx];
		const sk = String(idx);
		shortKeys.push(sk);
		batchObj[sk] = item.source;
		if (item.previousSource && item.previousZh) {
			references[sk] = { previousSource: item.previousSource, previousZh: item.previousZh };
		}
	}
	const terms = selectGlossaryForBatch(batchObj, glossary);
	const prompt = buildTranslationPrompt(batchObj, terms, Object.keys(references).length > 0 ? references : undefined);

	try {
		const raw = await callTranslationApi(prompt, config);
		const parsed = parseJsonTranslationResponse(raw, shortKeys);
		for (let idx = 0; idx < items.length; idx++) {
			out.set(items[idx].id, parsed[shortKeys[idx]]);
		}
	} catch (error) {
		if (error instanceof HttpApiError && error.dailyQuotaExhausted) throw error;
		if (items.length === 1) {
			failed.push({
				id: items[0].id,
				source: items[0].source,
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const mid = Math.ceil(items.length / 2);
		console.warn(`批次（${items.length} 条）解析/调用失败，拆分为 ${mid} + ${items.length - mid} 重试：${error instanceof Error ? error.message : String(error)}`);
		await translateBatchWithFallback(items.slice(0, mid), glossary, config, out, failed);
		await translateBatchWithFallback(items.slice(mid), glossary, config, out, failed);
	}
}

/** 用无头 omp 探针抓取运行时快照。 */
function extractRuntimeSnapshot(ompBin: string, version: string): SnapshotData {
	const workDir = mkdtempSync(join(tmpdir(), "omp-zh-sync-"));
	const emptyHome = join(workDir, "home");
	const probePath = join(workDir, "probe.ts");
	const outPath = join(workDir, "runtime-snapshot.json");
	try {
		const probeCode = `// 由 scripts/sync-upstream.ts 生成的临时探针
import { writeFileSync } from "node:fs";
import * as root from "@oh-my-pi/pi-coding-agent";
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";
import { SETTING_TABS, TAB_GROUPS } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

void root;
const str = (v: unknown) => (typeof v === "string" ? v : null);

const settings = all().map((setting: any) => {
	const ui = setting.ui ?? {};
	const options = Array.isArray(ui.options)
		? ui.options.map((o: any) => ({ value: String(o?.value), label: str(o?.label), description: str(o?.description) }))
		: null;
	return {
		id: setting.id,
		tab: str(ui.tab),
		group: str(ui.group),
		label: str(ui.label),
		description: str(ui.description),
		warning: str(ui.warning),
		options,
	};
});

const commands = (BUILTIN_SLASH_COMMANDS_INTERNAL ?? []).map((spec: any) => ({
	name: spec.name,
	description: str(spec.description),
	aliases: Array.isArray(spec.aliases) ? [...spec.aliases] : [],
	dynamicDescription: typeof spec.getTuiAutocompleteDescription === "function",
	subcommands: (spec.subcommands ?? []).map((sub: any) => ({ name: sub.name, description: str(sub.description) })),
}));

const tabs = {
	settingTabs: SETTING_TABS,
	groups: Object.fromEntries(Object.entries(TAB_GROUPS).map(([tab, list]) => [tab, list])),
};

const stats = {
	settings: settings.length,
	settingsWithUi: settings.filter((s: any) => s.tab !== null || s.label !== null).length,
	optionsTotal: settings.reduce((n: number, s: any) => n + (s.options?.length ?? 0), 0),
	commands: commands.length,
	subcommands: commands.reduce((n: number, c: any) => n + c.subcommands.length, 0),
};

writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ ompVersion: ${JSON.stringify(version)}, generatedAt: new Date().toISOString(), source: "ci-probe", stats, settings, commands, tabs }, null, "\\t") + "\\n");
export default function probe() {}
`;
		writeFileSync(probePath, probeCode, "utf8");
		const proc = Bun.spawnSync([ompBin, "--no-session", "-p", "ok", "-e", probePath], {
			env: { ...process.env, HOME: emptyHome, NO_COLOR: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		if (!existsSync(outPath)) {
			const stderr = proc.stderr?.toString() ?? "";
			const stdout = proc.stdout?.toString() ?? "";
			throw new Error(`探针未产出快照（exit=${proc.exitCode}）：${(stderr || stdout).slice(0, 600)}`);
		}
		const parsed = JSON.parse(readFileSync(outPath, "utf8")) as SnapshotData;
		if (!Array.isArray(parsed.settings) || parsed.settings.length === 0 || !Array.isArray(parsed.commands) || parsed.commands.length === 0) {
			throw new Error(`探针产出的快照为空：settings=${parsed.settings?.length ?? 0}, commands=${parsed.commands?.length ?? 0}`);
		}
		return parsed;
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

/** 对比旧快照、新快照与当前词表，收集全部待译（缺失或原文变更）条目。 */
export function collectPendingTranslations(
	prevSnapshot: SnapshotData | undefined,
	nextSnapshot: SnapshotData,
	catalogDir = CATALOG_DIR,
	properNounsPath = join(PACKAGE_ROOT, "scripts/proper-nouns.json"),
): TranslationItem[] {
	const { catalog } = loadCatalog(catalogDir);
	const proper = readJson<{ options?: string[]; optionDescriptions?: string[]; groups?: string[] }>(properNounsPath, {});
	const skipOptions = new Set(proper.options ?? []);
	const skipOptionDescriptions = new Set(proper.optionDescriptions ?? []);
	const skipGroups = new Set(proper.groups ?? []);
	const keep = new Set(catalog.knownIssues.filter(issue => issue.kind === "keep").map(issue => `${issue.area}:${issue.key}`));
	const kept = (area: string, ...keys: string[]) => keys.some(key => keep.has(`${area}:${key}`));

	// 建旧快照原文索引，用来识别“条数没变但英文改了”的词条
	const prevSettings = new Map<string, { label?: string; description?: string }>();
	const prevOptionDescs = new Map<string, string>();
	for (const s of prevSnapshot?.settings ?? []) {
		prevSettings.set(s.id, {
			label: s.label ?? undefined,
			description: s.description ?? undefined,
		});
		for (const opt of s.options ?? []) {
			if (opt.description) prevOptionDescs.set(`${s.id}\0${String(opt.value)}`, opt.description);
		}
	}
	const prevCommands = new Map<string, string>();
	for (const cmd of prevSnapshot?.commands ?? []) {
		if (cmd.description) prevCommands.set(cmd.name, cmd.description);
		for (const sub of cmd.subcommands ?? []) {
			if (sub.description) prevCommands.set(`${cmd.name}:${sub.name}`, sub.description);
		}
	}

	const items: TranslationItem[] = [];
	const seenIds = new Set<string>();
	const push = (item: TranslationItem) => {
		if (seenIds.has(item.id)) return;
		seenIds.add(item.id);
		items.push(item);
	};

	const changed = (prev: string | undefined, next: string): boolean =>
		prev !== undefined && normalizeShortcutGlyphs(prev) !== normalizeShortcutGlyphs(next);

	// 1. 设置项 label / description
	for (const setting of nextSnapshot.settings) {
		if (!setting.label && !setting.description) continue;
		const existing = catalog.settings[setting.id];
		const prev = prevSettings.get(setting.id);
		if (setting.label && needsTranslation(setting.label) && !kept("settings", `${setting.id}.label`, setting.id)) {
			const missing = !existing?.label || existing.label === setting.label;
			if (missing || changed(prev?.label, setting.label)) {
				push({
					id: `settings:${setting.id}::label`,
					area: "settings",
					key: setting.id,
					subkey: "label",
					source: setting.label,
					reason: missing ? "missing" : "changed",
					previousSource: !missing ? prev?.label : undefined,
					previousZh: !missing ? existing?.label : undefined,
				});
			}
		}
		if (setting.description && needsTranslation(setting.description) && !kept("settings", `${setting.id}.description`, setting.id)) {
			const missing = !existing?.description || existing.description === setting.description;
			if (missing || changed(prev?.description, setting.description)) {
				push({
					id: `settings:${setting.id}::description`,
					area: "settings",
					key: setting.id,
					subkey: "description",
					source: setting.description,
					reason: missing ? "missing" : "changed",
					previousSource: !missing ? prev?.description : undefined,
					previousZh: !missing ? existing?.description : undefined,
				});
			}
		}
	}

	// 2. 命令与子命令
	for (const command of nextSnapshot.commands) {
		if (command.description && needsTranslation(command.description) && !kept("commands", command.name)) {
			const existing = catalog.commands[command.name];
			const missing = !existing || existing === command.description;
			const prevDesc = prevCommands.get(command.name);
			if (missing || changed(prevDesc, command.description)) {
				push({
					id: `commands:${command.name}`,
					area: "commands",
					key: command.name,
					source: command.description,
					reason: missing ? "missing" : "changed",
					previousSource: !missing ? prevDesc : undefined,
					previousZh: !missing ? existing : undefined,
				});
			}
		}
		for (const sub of command.subcommands ?? []) {
			const key = `${command.name}:${sub.name}`;
			if (!sub.description || !needsTranslation(sub.description) || kept("commands", key)) continue;
			const existing = catalog.commands[key];
			const missing = !existing || existing === sub.description;
			const prevDesc = prevCommands.get(key);
			if (missing || changed(prevDesc, sub.description)) {
				push({
					id: `commands:${key}`,
					area: "commands",
					key,
					source: sub.description,
					reason: missing ? "missing" : "changed",
					previousSource: !missing ? prevDesc : undefined,
					previousZh: !missing ? existing : undefined,
				});
			}
		}
	}

	// 3. 分组
	const groups = new Set<string>();
	for (const list of Object.values(nextSnapshot.tabs?.groups ?? {})) {
		for (const g of list) groups.add(g);
	}
	for (const group of groups) {
		if (!needsTranslation(group) || skipGroups.has(group) || kept("groups", group)) continue;
		const existing = catalog.groups[group];
		if (!existing || existing === group) {
			push({
				id: `groups:${group}`,
				area: "groups",
				key: group,
				source: group,
				reason: "missing",
			});
		}
	}

	// 4. 选项标签
	const optionLabels = new Set<string>();
	for (const setting of nextSnapshot.settings) {
		for (const option of setting.options ?? []) {
			if (option.label) optionLabels.add(option.label);
		}
	}
	for (const label of optionLabels) {
		if (!needsTranslation(label) || skipOptions.has(label) || kept("options", label)) continue;
		const existing = catalog.options[label];
		if (!existing || existing === label) {
			push({
				id: `options:${label}`,
				area: "options",
				key: label,
				source: label,
				reason: "missing",
			});
		}
	}

	// 5. 选项说明（按 id + value 绑定）
	for (const setting of nextSnapshot.settings) {
		for (const option of setting.options ?? []) {
			if (!option.description) continue;
			const desc = option.description;
			if (!needsTranslation(desc) || skipOptionDescriptions.has(desc)) continue;
			const val = String(option.value);
			const scoped = catalog.settingOptions[setting.id]?.[val]?.description;
			const exact = catalog.exact[desc];
			const existing = scoped ?? exact;
			const missing = !existing || existing === desc;
			const prevDesc = prevOptionDescs.get(`${setting.id}\0${val}`);
			if (missing || changed(prevDesc, desc)) {
				push({
					id: `settingOptions:${setting.id}::${val}`,
					area: "settingOptions",
					key: setting.id,
					subkey: val,
					source: desc,
					reason: missing ? "missing" : "changed",
					previousSource: !missing ? prevDesc : undefined,
					previousZh: !missing ? existing : undefined,
				});
			}
		}
	}

	return items;
}

/** 把翻译结果写回 catalog/*.json，保持原有排序与制表符缩进。 */
function applyTranslationsToCatalog(items: TranslationItem[], translated: Map<string, string>, catalogDir = CATALOG_DIR): void {
	const settingsPath = join(catalogDir, "settings.json");
	const commandsPath = join(catalogDir, "commands.json");
	const groupsPath = join(catalogDir, "groups.json");
	const optionsPath = join(catalogDir, "options.json");
	const settingOptionsPath = join(catalogDir, "setting-options.json");

	const settings = readJson<Record<string, { label?: string; description?: string }>>(settingsPath, {});
	const commands = readJson<Record<string, string>>(commandsPath, {});
	const groups = readJson<Record<string, string>>(groupsPath, {});
	const options = readJson<Record<string, string>>(optionsPath, {});
	const settingOptions = readJson<Record<string, Record<string, { label?: string; description?: string }>>>(settingOptionsPath, {});

	let dirtySettings = false;
	let dirtyCommands = false;
	let dirtyGroups = false;
	let dirtyOptions = false;
	let dirtySettingOptions = false;

	for (const item of items) {
		const zh = translated.get(item.id);
		if (!zh) continue;
		if (item.area === "settings") {
			const slot = settings[item.key] ?? {};
			if (item.subkey === "label") slot.label = zh;
			else if (item.subkey === "description") slot.description = zh;
			settings[item.key] = slot;
			dirtySettings = true;
		} else if (item.area === "commands") {
			commands[item.key] = zh;
			dirtyCommands = true;
		} else if (item.area === "groups") {
			groups[item.key] = zh;
			dirtyGroups = true;
		} else if (item.area === "options") {
			options[item.key] = zh;
			dirtyOptions = true;
		} else if (item.area === "settingOptions" && item.subkey !== undefined) {
			const bucket = settingOptions[item.key] ?? {};
			const entry = bucket[item.subkey] ?? {};
			entry.description = zh;
			bucket[item.subkey] = entry;
			settingOptions[item.key] = sortRecord(bucket);
			dirtySettingOptions = true;
		}
	}

	if (dirtySettings) writeJson(settingsPath, sortRecord(settings));
	if (dirtyCommands) writeJson(commandsPath, sortRecord(commands));
	if (dirtyGroups) writeJson(groupsPath, sortRecord(groups));
	if (dirtyOptions) writeJson(optionsPath, sortRecord(options));
	if (dirtySettingOptions) writeJson(settingOptionsPath, sortRecord(settingOptions));
}

/** 同步更新 src/i18n/catalog.ts、package.json、README.md 中的宿主版本号与覆盖统计。 */
function updateVersionMetadata(targetVersion: string, snapshot: SnapshotData): void {
	// 1. src/i18n/catalog.ts
	const catalogTsPath = join(PACKAGE_ROOT, "src/i18n/catalog.ts");
	const catalogTs = readFileSync(catalogTsPath, "utf8");
	const nextCatalogTs = catalogTs.replace(
		/const SNAPSHOT_FILE_NAME = "snapshot-\d+\.\d+\.\d+\.json";/,
		`const SNAPSHOT_FILE_NAME = "snapshot-${targetVersion}.json";`,
	);
	if (nextCatalogTs !== catalogTs) writeFileSync(catalogTsPath, nextCatalogTs, "utf8");

	// 2. package.json
	const pkgPath = join(PACKAGE_ROOT, "package.json");
	const pkg = readJson<Record<string, unknown>>(pkgPath, {});
	if (typeof pkg.description === "string") {
		pkg.description = pkg.description.replace(/oh-my-pi \d+\.\d+\.\d+/, `oh-my-pi ${targetVersion}`);
		writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
	}

	// 3. README.md
	const readmePath = join(PACKAGE_ROOT, "README.md");
	if (existsSync(readmePath)) {
		const settingCount = snapshot.settings.filter(s => s.label || s.description).length;
		const optionLabels = new Set<string>();
		let optionDescCount = 0;
		for (const s of snapshot.settings) {
			for (const o of s.options ?? []) {
				if (o.label) optionLabels.add(o.label);
				if (o.description) optionDescCount++;
			}
		}
		const groupSet = new Set<string>();
		for (const list of Object.values(snapshot.tabs?.groups ?? {})) for (const g of list) groupSet.add(g);
		const commandKeys = new Set<string>();
		for (const c of snapshot.commands) {
			commandKeys.add(c.name);
			for (const sub of c.subcommands ?? []) commandKeys.add(`${c.name}:${sub.name}`);
		}
		const uiCount = Object.keys(snapshot.uiStrings?.exact ?? {}).length;

		let readme = readFileSync(readmePath, "utf8");
		readme = readme.replace(/（`omp`）\*\*\d+\.\d+\.\d+\*\*/, `（\`omp\`）**${targetVersion}**`);
		readme = readme.replace(/## 覆盖范围（omp \d+\.\d+\.\d+）/, `## 覆盖范围（omp ${targetVersion}）`);
		readme = readme.replace(/\| 设置项（名称 \+ 说明） \| \d+ \/ \d+（100%） \|/, `| 设置项（名称 + 说明） | ${settingCount} / ${settingCount}（100%） |`);
		readme = readme.replace(/\| 选项标签 \| \d+ \/ \d+（100%） \|/, `| 选项标签 | ${optionLabels.size} / ${optionLabels.size}（100%） |`);
		readme = readme.replace(/\| 选项说明 \| \d+ \/ \d+（100%） \|/, `| 选项说明 | ${optionDescCount} / ${optionDescCount}（100%） |`);
		readme = readme.replace(/\| 设置分组 \| \d+ \/ \d+（100%） \|/, `| 设置分组 | ${groupSet.size} / ${groupSet.size}（100%） |`);
		readme = readme.replace(/\| 命令与子命令 \| \d+ \/ \d+（100%） \|/, `| 命令与子命令 | ${commandKeys.size} / ${commandKeys.size}（100%） |`);
		readme = readme.replace(/\| 界面文案 & `\/wrapped` \| \d+ \/ \d+（100%） \|/, `| 界面文案 & \`/wrapped\` | ${uiCount} / ${uiCount}（100%） |`);
		writeFileSync(readmePath, readme, "utf8");
	}
}

function parseCliArgs(argv: string[]) {
	let ompBin = "omp";
	let version: string | undefined;
	let snapshotInput: string | undefined;
	let summaryFile: string | undefined;
	let dryRun = false;
	let noTranslate = false;
	let checkApi = false;
	let retranslateAll = false;
	let retranslateResume = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--omp-bin" && argv[i + 1]) ompBin = argv[++i];
		else if (arg === "--version" && argv[i + 1]) version = argv[++i].replace(/^v/, "");
		else if (arg === "--snapshot" && argv[i + 1]) snapshotInput = resolve(argv[++i]);
		else if (arg === "--summary-file" && argv[i + 1]) summaryFile = resolve(argv[++i]);
		else if (arg === "--dry-run") dryRun = true;
		else if (arg === "--no-translate") noTranslate = true;
		else if (arg === "--check-api") checkApi = true;
		else if (arg === "--retranslate-all") retranslateAll = true;
		else if (arg === "--retranslate-resume") retranslateResume = true;
	}
	return { ompBin, version, snapshotInput, summaryFile, dryRun, noTranslate, checkApi, retranslateAll, retranslateResume };
}

/** 仅检测当前配置的翻译后端连通性与样例翻译质量（不读写仓库文件）。 */
async function runApiSmokeCheck(): Promise<void> {
	const glossaryPath = join(PACKAGE_ROOT, "docs/glossary.md");
	const glossary = existsSync(glossaryPath) ? parseGlossaryMarkdown(readFileSync(glossaryPath, "utf8")) : [];
	const config = await discoverGeminiModels(resolveTranslationBackend());
	console.log(
		`API 连通性检测：provider=${config.provider}, model=${config.model}, base=${config.apiBase}, batchSize=${config.batchSize}, maxTokens=${config.maxTokens}`,
	);
	if (config.candidateModels && config.candidateModels.length > 1) {
		console.log(`候选模型顺序：${config.candidateModels.slice(0, 6).join(", ")}`);
	}
	const sampleItems: TranslationItem[] = [
		{
			id: "sample:nested-clause",
			area: "settings",
			key: "sample.nested",
			subkey: "description",
			source: "Run tool calls a model writes as text instead of calling the tool. Danger: a file, web page or image can get the model to write out a call.",
			reason: "missing",
		},
		{
			id: "sample:incremental-option",
			area: "settingOptions",
			key: "isolation.backend",
			subkey: "block-clone",
			source: "Windows FSCTL_DUPLICATE_EXTENTS_TO_FILE (ReFS / Dev Drive)",
			reason: "changed",
			previousSource: "Windows FSCTL_DUPLICATE_EXTENTS_TO_FILE (NTFS/ReFS)",
			previousZh: "Windows FSCTL_DUPLICATE_EXTENTS_TO_FILE（NTFS/ReFS）",
		},
	];
	const out = new Map<string, string>();
	const failed: Array<{ id: string; source: string; error: string }> = [];
	await translateBatchWithFallback(sampleItems, glossary, config, out, failed);
	if (failed.length > 0) {
		for (const f of failed) console.error(`检测失败 [${f.id}]: ${f.error}`);
		process.exitCode = 1;
		return;
	}
	console.log(`检测通过（实际使用模型：${config.model}）：`);
	for (const item of sampleItems) {
		console.log(`  - ${item.id}: ${out.get(item.id)}`);
	}
}

async function main() {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.checkApi) {
		await runApiSmokeCheck();
		return;
	}

	const scriptsDir = join(PACKAGE_ROOT, "scripts");
	const prevEntry = findLatestSnapshot(scriptsDir);
	const prevSnapshot = prevEntry ? readJson<SnapshotData>(prevEntry.path, undefined as unknown as SnapshotData) : undefined;
	const previousVersion = prevEntry?.version ?? "unknown";

	// 全量重翻 / 断点续翻模式：直接基于当前最新快照重翻 5 个词表文件，每批落盘防丢进度
	if (args.retranslateAll || args.retranslateResume) {
		if (!prevSnapshot) throw new Error(`未在 ${scriptsDir} 下找到基线快照`);
		const resetFiles = ["settings.json", "commands.json", "groups.json", "options.json", "setting-options.json"];
		if (args.retranslateAll && !args.dryRun) {
			for (const name of resetFiles) writeJson(join(CATALOG_DIR, name), {});
			console.log(`已清空 ${resetFiles.join(", ")}，准备全量重翻 omp ${previousVersion} 词表…`);
		} else if (args.retranslateResume) {
			console.log(`断点续翻模式：基于 omp ${previousVersion} 快照继续补齐剩余未译词条…`);
		}

		const pending = collectPendingTranslations(undefined, prevSnapshot);
		const byArea: Record<string, number> = {};
		for (const item of pending) byArea[item.area] = (byArea[item.area] ?? 0) + 1;
		let backend = await discoverGeminiModels(resolveTranslationBackend());
		const targetOutBudget = Math.min(Math.floor(backend.maxTokens * 0.78), 2200);
		const batches = packTranslationBatches(pending, {
			maxItemsPerBatch: backend.batchSize,
			maxOutputTokensPerBatch: targetOutBudget,
		});
		console.log(
			`全量重翻计划：待译 ${pending.length} 条，按 ~${targetOutBudget} 输出 token/批 动态分为 ${batches.length} 批（模型：${backend.provider}/${backend.model}，max_tokens=${backend.maxTokens}）`,
		);
		console.log(`分布：${JSON.stringify(byArea)}`);

		const translated = new Map<string, string>();
		const failed: Array<{ id: string; source: string; error: string }> = [];
		let stoppedByDailyQuota = false;

		if (pending.length > 0 && !args.dryRun && !args.noTranslate) {
			const glossaryPath = join(PACKAGE_ROOT, "docs/glossary.md");
			const glossary = existsSync(glossaryPath) ? parseGlossaryMarkdown(readFileSync(glossaryPath, "utf8")) : [];
			for (let idx = 0; idx < batches.length; idx++) {
				const slice = batches[idx];
				console.log(`  [${idx + 1}/${batches.length}] 翻译 ${slice.length} 条（已完成 ${translated.size}/${pending.length}）…`);
				const batchOut = new Map<string, string>();
				try {
					await translateBatchWithFallback(slice, glossary, backend, batchOut, failed);
				} catch (error) {
					if (error instanceof HttpApiError && error.dailyQuotaExhausted) {
						stoppedByDailyQuota = true;
						console.warn(`命中每日限额（RPD/TPD），已保留前 ${translated.size} 条结果并优雅中止：${error.message}`);
						break;
					}
					throw error;
				}
				if (batchOut.size > 0) {
					for (const [k, v] of batchOut) translated.set(k, v);
					applyTranslationsToCatalog(slice, batchOut);
				}
			}
		}

		const summary = {
			previousVersion,
			targetVersion: previousVersion,
			model: backend.model,
			translated: translated.size,
			totalPending: pending.length,
			batchesPlanned: batches.length,
			stoppedByDailyQuota,
			missingCount: pending.length,
			changedCount: 0,
			failed,
			byArea,
		};
		if (args.summaryFile) writeJson(args.summaryFile, summary);
		console.log(
			`全量重翻结束：本次成功 ${translated.size}/${pending.length} 条，失败 ${failed.length} 条${stoppedByDailyQuota ? "（因命中每日限额中止，可次日用 --retranslate-resume 续跑）" : ""}`,
		);
		if (failed.length > 0 || stoppedByDailyQuota) process.exitCode = 1;
		return;
	}

	let targetVersion = args.version;
	if (!targetVersion && args.snapshotInput) {
		const raw = readJson<SnapshotData>(args.snapshotInput, undefined as unknown as SnapshotData);
		targetVersion = raw?.ompVersion;
	}
	if (!targetVersion) {
		const raw = Bun.spawnSync([args.ompBin, "--version"]).stdout?.toString() ?? "";
		targetVersion = /(\d+\.\d+\.\d+)/.exec(raw)?.[1];
	}
	if (!targetVersion) throw new Error(`无法从 ${args.ompBin} --version 识别 omp 版本号`);

	console.log(`同步目标：omp ${previousVersion} → ${targetVersion}`);

	// 1. 获取新快照，并沿用旧快照的 tabs.pages 与 uiStrings
	const extracted = args.snapshotInput
		? readJson<SnapshotData>(args.snapshotInput, undefined as unknown as SnapshotData)
		: extractRuntimeSnapshot(args.ompBin, targetVersion);

	const nextSnapshot: SnapshotData = {
		ompVersion: targetVersion,
		generatedAt: extracted.generatedAt ?? new Date().toISOString(),
		source: extracted.source ?? "ci-probe",
		stats: extracted.stats,
		settings: extracted.settings,
		commands: extracted.commands,
		tabs: {
			pages: extracted.tabs?.pages ?? prevSnapshot?.tabs?.pages ?? [],
			settingTabs: extracted.tabs?.settingTabs ?? [],
			groups: extracted.tabs?.groups ?? {},
		},
		uiStrings: extracted.uiStrings ?? prevSnapshot?.uiStrings ?? { exact: {} },
	};

	// 2. 计算待译清单
	const pending = collectPendingTranslations(prevSnapshot, nextSnapshot);
	const missingCount = pending.filter(i => i.reason === "missing").length;
	const changedCount = pending.filter(i => i.reason === "changed").length;
	const byArea: Record<string, number> = {};
	for (const item of pending) byArea[item.area] = (byArea[item.area] ?? 0) + 1;

	console.log(`差异检测：待译 ${pending.length} 条（新增/缺失 ${missingCount}，原文变更 ${changedCount}）`);
	if (pending.length > 0) console.log(`分布：${JSON.stringify(byArea)}`);

	const translated = new Map<string, string>();
	const failed: Array<{ id: string; source: string; error: string }> = [];
	let backend = resolveTranslationBackend();

	// 3. 调用翻译模型（自定义 OpenAI 兼容 > Gemini > Index-Translate）
	if (pending.length > 0 && !args.dryRun && !args.noTranslate) {
		backend = await discoverGeminiModels(backend);
		const glossaryPath = join(PACKAGE_ROOT, "docs/glossary.md");
		const glossary = existsSync(glossaryPath) ? parseGlossaryMarkdown(readFileSync(glossaryPath, "utf8")) : [];
		const targetOutBudget = Math.min(Math.floor(backend.maxTokens * 0.78), 2200);
		const batches = packTranslationBatches(pending, {
			maxItemsPerBatch: backend.batchSize,
			maxOutputTokensPerBatch: targetOutBudget,
		});
		console.log(`调用 ${backend.provider}/${backend.model}（${backend.apiBase}），已加载术语 ${glossary.length} 条，共 ${batches.length} 批，max_tokens=${backend.maxTokens}…`);
		for (let i = 0; i < batches.length; i++) {
			const slice = batches[i];
			console.log(`  翻译批次 ${i + 1}/${batches.length}（${slice.length} 条）`);
			await translateBatchWithFallback(slice, glossary, backend, translated, failed);
		}
		console.log(`翻译完成（实际模型：${backend.model}）：成功 ${translated.size} 条，失败 ${failed.length} 条`);
	}

	if (!args.dryRun) {
		// 4. 写回词表、快照与版本号
		if (translated.size > 0) applyTranslationsToCatalog(pending, translated);
		const nextSnapshotPath = join(scriptsDir, `snapshot-${targetVersion}.json`);
		writeJson(nextSnapshotPath, nextSnapshot);
		if (prevEntry && prevEntry.version !== targetVersion && existsSync(prevEntry.path)) {
			unlinkSync(prevEntry.path);
		}
		updateVersionMetadata(targetVersion, nextSnapshot);
		console.log(`已写入 ${nextSnapshotPath} 并更新版本元数据`);
	}

	const summary: SyncSummary = {
		previousVersion,
		targetVersion,
		model: backend.model,
		translated: translated.size,
		missingCount,
		changedCount,
		failed,
		byArea,
	};
	if (args.summaryFile) writeJson(args.summaryFile, summary);
	if (failed.length > 0) {
		console.error(`有 ${failed.length} 条翻译失败：`);
		for (const f of failed.slice(0, 10)) console.error(`  - ${f.id}: ${f.error}`);
		process.exitCode = 1;
	}
}

if (import.meta.main) {
	await main();
}
