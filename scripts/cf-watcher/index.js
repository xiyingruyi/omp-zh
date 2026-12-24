const UPSTREAM_REPO = "can1357/oh-my-pi";
const TARGET_REPO = "xiyingruyi/omp-zh";
const WORKFLOW_FILE = "upstream-watch.yml";

function parseSemver(ver) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? "").trim());
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isNewer(a, b) {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return false;
	for (let i = 0; i < 3; i++) {
		if (pa[i] !== pb[i]) return pa[i] > pb[i];
	}
	return false;
}

async function ghFetch(path, token, init = {}) {
	const headers = {
		Accept: "application/vnd.github+json",
		"User-Agent": "omp-zh-cf-watcher/1.0",
		"X-GitHub-Api-Version": "2022-11-28",
		...(init.headers || {}),
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	return fetch(`https://api.github.com${path}`, { ...init, headers });
}

async function checkAndDispatch(env) {
	const token = env.GH_TOKEN;

	// 1. 若已有在途同步任务则跳过，避免重复触发
	if (token) {
		const runsRes = await ghFetch(
			`/repos/${TARGET_REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`,
			token,
		);
		if (runsRes.ok) {
			const runs = await runsRes.json();
			const latestRun = runs.workflow_runs?.[0];
			if (latestRun && (latestRun.status === "queued" || latestRun.status === "in_progress")) {
				console.log(`Skip: workflow run ${latestRun.id} is already ${latestRun.status}`);
				return { status: "skipped_in_progress", runId: latestRun.id };
			}
		}
	}

	// 2. 取上游最新 release 版本
	const relRes = await ghFetch(`/repos/${UPSTREAM_REPO}/releases/latest`, token);
	if (!relRes.ok) throw new Error(`Upstream release fetch failed: ${relRes.status}`);
	const rel = await relRes.json();
	const upstreamVer = String(rel.tag_name || "").replace(/^v/, "");

	// 3. 取本地仓库 scripts/ 下最新的 snapshot-x.y.z.json 版本
	const dirRes = await ghFetch(`/repos/${TARGET_REPO}/contents/scripts`, token);
	if (!dirRes.ok) throw new Error(`Target scripts fetch failed: ${dirRes.status}`);
	const files = await dirRes.json();
	let localVer = "0.0.0";
	for (const f of Array.isArray(files) ? files : []) {
		const m = /^snapshot-(\d+\.\d+\.\d+)\.json$/.exec(f.name || "");
		if (m && isNewer(m[1], localVer)) localVer = m[1];
	}

	if (!isNewer(upstreamVer, localVer)) {
		console.log(`Up to date: local=${localVer}, upstream=${upstreamVer}`);
		return { status: "up_to_date", localVer, upstreamVer };
	}

	if (!token) {
		console.warn(`New upstream ${upstreamVer} > local ${localVer}, but GH_TOKEN secret is not set yet`);
		return { status: "missing_token", localVer, upstreamVer };
	}

	// 4. 仅在发现新版本时触发 GitHub Actions workflow_dispatch
	const dispRes = await ghFetch(
		`/repos/${TARGET_REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
		token,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				ref: "main",
				inputs: { target_version: upstreamVer },
			}),
		},
	);
	if (!dispRes.ok) {
		const body = await dispRes.text().catch(() => "");
		throw new Error(`Dispatch failed (${dispRes.status}): ${body}`);
	}
	console.log(`Dispatched ${WORKFLOW_FILE} for omp ${localVer} -> ${upstreamVer}`);
	return { status: "dispatched", localVer, upstreamVer };
}

export default {
	async scheduled(_controller, env, ctx) {
		ctx.waitUntil(checkAndDispatch(env));
	},
	// 公网 GET 仅作健康检查，不触发同步
	async fetch(_request, env) {
		return Response.json({
			service: "omp-zh-watch",
			tokenConfigured: Boolean(env.GH_TOKEN),
		});
	},
};
