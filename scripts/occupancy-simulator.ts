/**
 * Simulated agents editing one large table concurrently, to watch occupancy
 * live at `/studio/occupancy?tableId=<table>`.
 *
 * Each agent loops: announce a plan on a few cells near the part of the table
 * it works on, claim them, write values over REST as itself (`X-Agent-Id`),
 * then complete with a handoff and a committed revision. Some agents sometimes
 * write into cells another agent holds (advisory → warned, enforce → blocked),
 * and a batch job takes short whole-row locks.
 *
 * Usage:
 *   pnpm run demo:occupancy -- --base http://127.0.0.1:4420 --table occupancy-demo \
 *     --rows 3000 --agents 8 --duration 120
 *
 * Options (defaults in brackets):
 *   --base <url>        server base URL [http://127.0.0.1:4420]
 *   --table <id>        table identifier; created with its rows if missing [occupancy-demo]
 *   --rows <n>          rows to create for a new table [3000]
 *   --agents <n>        concurrent agents [8]
 *   --duration <s>      seconds to run; 0 runs until Ctrl-C [0]
 *   --pace <ms>         base delay between an agent's steps [700]
 *   --intrusion <0-1>   chance an agent writes into another agent's claim [0.15]
 *   --enforce <0-1>     share of those intrusions sent with enforce [0.5]
 *   --batch <0|1>       run a batch job taking whole-row locks [1]
 *   --spread <rows>     agents share a band of this many rows that drifts
 *                       across the table, so they meet; 0 spreads them over
 *                       the whole table [60]
 *   --hotspot <0-1>     chance an agent's next task is in the hotspot: a few
 *                       rows in the middle of the band, where every agent
 *                       wants the same two columns [0.3]
 *   --hotspot-rows <n>  rows in the hotspot [3]
 *   --pushy <0-1>       chance an agent refused a claim writes anyway, sent
 *                       with enforce in the `--enforce` share [0.5]
 */

const COLUMNS = [
	{ identifier: "owner", name: "담당자" },
	{ identifier: "status", name: "상태" },
	{ identifier: "priority", name: "우선순위" },
	{ identifier: "estimate", name: "추정(h)" },
	{ identifier: "reviewer", name: "리뷰어" },
	{ identifier: "summary", name: "요약" },
] as const;

const AGENT_NAMES = [
	"alice", "bob", "carol", "dan", "eve", "frank", "grace", "heidi",
	"ivan", "judy", "mallory", "niaj", "olivia", "peggy", "rupert", "sybil",
];
const STATUSES = ["todo", "in-progress", "review", "done", "blocked"];
const PRIORITIES = ["low", "mid", "high", "urgent"];
const VERBS = ["정리", "리팩터링", "검증", "문서화", "성능 개선", "버그 수정", "테스트 보강"];
const AREAS = ["결제", "인증", "검색", "알림", "정산", "배포", "로그", "캐시", "API", "UI"];
const CREATE_CHUNK = 250;

interface Options {
	base: string;
	table: string;
	rows: number;
	agents: number;
	durationSec: number;
	paceMs: number;
	intrusion: number;
	enforce: number;
	batch: boolean;
	spread: number;
	hotspot: number;
	hotspotRows: number;
	pushy: number;
}

function parseOptions(argv: readonly string[]): Options {
	const values = new Map<string, string>();
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		// `pnpm run x -- --flag` forwards the bare separator too.
		if (arg === "--" || !arg.startsWith("--")) continue;
		const [key, inline] = arg.slice(2).split("=", 2);
		const value = inline ?? argv[i + 1];
		if (inline === undefined) i += 1;
		if (key && value !== undefined) values.set(key, value);
	}
	const num = (key: string, fallback: number, min: number, max: number): number => {
		const raw = values.get(key);
		if (raw === undefined) return fallback;
		const value = Number(raw);
		if (!Number.isFinite(value) || value < min || value > max) {
			throw new RangeError(`--${key} must be a number in [${min}, ${max}]`);
		}
		return value;
	};
	return {
		base: (values.get("base") ?? "http://127.0.0.1:4420").replace(/\/+$/, ""),
		table: values.get("table") ?? "occupancy-demo",
		rows: Math.trunc(num("rows", 3000, 1, 200_000)),
		agents: Math.trunc(num("agents", 8, 1, AGENT_NAMES.length)),
		durationSec: num("duration", 0, 0, 86_400),
		paceMs: num("pace", 700, 50, 60_000),
		intrusion: num("intrusion", 0.15, 0, 1),
		enforce: num("enforce", 0.5, 0, 1),
		batch: num("batch", 1, 0, 1) === 1,
		spread: Math.trunc(num("spread", 60, 0, 200_000)),
		hotspot: num("hotspot", 0.3, 0, 1),
		hotspotRows: Math.trunc(num("hotspot-rows", 3, 1, 1_000)),
		pushy: num("pushy", 0.5, 0, 1),
	};
}

const options = parseOptions(process.argv.slice(2));
let running = true;
const stats = {
	plans: 0,
	claims: 0,
	claimConflicts: 0,
	writes: 0,
	warned: 0,
	blocked: 0,
	completed: 0,
	locks: 0,
	errors: 0,
};

/** Start of the shared band of rows agents work in (see `--spread`). */
const band = { start: 0 };
/** Without a band the hotspot stays where it was first put. */
let fixedHotspotStart = 0;

/** First row of the hotspot: the middle of the band, or a fixed spot. */
function hotspotStart(rowCount: number): number {
	const rows = Math.min(options.hotspotRows, rowCount);
	const banded = options.spread > 0 && options.spread < rowCount;
	const start = banded
		? band.start + Math.floor((options.spread - Math.min(rows, options.spread)) / 2)
		: fixedHotspotStart;
	return Math.min(rowCount - rows, Math.max(0, start));
}

function startBandDrift(rowCount: number): ReturnType<typeof setInterval> | null {
	fixedHotspotStart = Math.floor(Math.random() * Math.max(1, rowCount - options.hotspotRows));
	if (options.spread <= 0 || options.spread >= rowCount) return null;
	band.start = Math.floor(Math.random() * (rowCount - options.spread));
	return setInterval(() => {
		const step = Math.round((Math.random() - 0.3) * options.spread * 0.5);
		band.start = Math.min(rowCount - options.spread, Math.max(0, band.start + step));
	}, 4_000);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pick = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)] as T;
const jitter = (ms: number) => ms * (0.5 + Math.random());

interface HttpResult<T> {
	status: number;
	body: T;
	headers: Headers;
}

async function http<T>(
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<HttpResult<T>> {
	const response = await fetch(`${options.base}${path}`, {
		method,
		headers: { "Content-Type": "application/json", ...headers },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	let parsed: unknown = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = text;
	}
	return { status: response.status, body: parsed as T, headers: response.headers };
}

async function graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
	const result = await http<{ data?: T; errors?: Array<{ message: string }> }>(
		"POST",
		"/graphql",
		{ query, variables },
	);
	if (result.body.errors?.length || !result.body.data) {
		throw new Error(result.body.errors?.map((e) => e.message).join("; ") ?? `GraphQL ${result.status}`);
	}
	return result.body.data;
}

interface BoardColumn {
	id: string;
	identifier: string;
}

interface BoardSnapshot {
	table: { id: string; identifier: string };
	columns: BoardColumn[];
	totalRows: number;
	rows: Array<{ id: string }>;
}

async function readBoard(offset = 0, limit = 1000): Promise<BoardSnapshot | null> {
	const result = await http<{ success: boolean; data?: BoardSnapshot }>(
		"GET",
		`/api/workspace/board?tableId=${encodeURIComponent(options.table)}&offset=${offset}&limit=${limit}`,
	);
	if (result.status === 404) return null;
	if (!result.body.success || !result.body.data) {
		throw new Error(`Board read failed (${result.status})`);
	}
	return result.body.data;
}

function randomValue(column: string, agent: string): string {
	switch (column) {
		case "owner":
		case "reviewer":
			return agent;
		case "status":
			return pick(STATUSES);
		case "priority":
			return pick(PRIORITIES);
		case "estimate":
			return String(1 + Math.floor(Math.random() * 16));
		default:
			return `${pick(AREAS)} ${pick(VERBS)} (${agent})`;
	}
}

async function ensureTable(): Promise<{ tableId: string; columns: BoardColumn[]; nodeIds: string[] }> {
	let board = await readBoard();
	if (!board) {
		console.log(`표 '${options.table}' 생성, 행 ${options.rows}개...`);
		await graphql(
			`mutation($input: CreateTableInput!) { createTable(input: $input) { success } }`,
			{ input: { identifier: options.table, description: "점유 실시간 보기 데모" } },
		);
		const typeData = await graphql<{ attributeTypeByIdentifier: { id: string } | null }>(
			`{ attributeTypeByIdentifier(identifier: "string") { id } }`,
		);
		const typeId = typeData.attributeTypeByIdentifier?.id;
		if (!typeId) throw new Error("attribute type 'string' not found");
		const created = await readBoard();
		if (!created) throw new Error("table was not created");
		for (const column of COLUMNS) {
			await graphql(
				`mutation($input: CreateAttributeInput!) { createAttribute(input: $input) { success } }`,
				{
					input: {
						identifier: column.identifier,
						name: column.name,
						attributeTypeId: typeId,
						tableId: created.table.id,
					},
				},
			);
		}
		for (let start = 0; start < options.rows; start += CREATE_CHUNK) {
			const nodes = [];
			for (let i = start; i < Math.min(options.rows, start + CREATE_CHUNK); i += 1) {
				nodes.push({
					tableId: created.table.id,
					content: `task-${i + 1}`,
					title: `${pick(AREAS)} 작업 ${i + 1}`,
					attributes: COLUMNS.map((column) => ({
						attributeId: column.identifier,
						value: column.identifier === "owner" || column.identifier === "reviewer"
							? "미정"
							: randomValue(column.identifier, "seed"),
					})),
				});
			}
			const result = await graphql<{ batchCreateNodes: { totalFailed: number; errors: Array<{ message: string }> } }>(
				`mutation($nodes: [CreateNodeInput!]) { batchCreateNodes(nodes: $nodes) { totalFailed errors { message } } }`,
				{ nodes },
			);
			if (result.batchCreateNodes.totalFailed > 0) {
				throw new Error(`row creation failed: ${result.batchCreateNodes.errors[0]?.message ?? "unknown"}`);
			}
			process.stdout.write(`  ${Math.min(options.rows, start + CREATE_CHUNK)}/${options.rows}\r`);
		}
		process.stdout.write("\n");
		board = await readBoard();
		if (!board) throw new Error("table disappeared");
	}
	const nodeIds = board.rows.map((row) => row.id);
	for (let offset = nodeIds.length; offset < board.totalRows; offset += 1000) {
		const page = await readBoard(offset, 1000);
		if (!page || page.rows.length === 0) break;
		nodeIds.push(...page.rows.map((row) => row.id));
	}
	return { tableId: board.table.id, columns: board.columns, nodeIds };
}

interface ClaimResponse {
	success?: boolean;
	code?: string | null;
	data?: { claim: { claimId: string } };
}

interface ActiveClaim {
	claimId: string;
	agentId: string;
	nodeId: string;
	properties: string[];
}

async function runAgent(
	agent: string,
	table: { tableId: string; columns: BoardColumn[]; nodeIds: string[] },
): Promise<void> {
	const attributeIds = new Map(table.columns.map((column) => [column.identifier, column.id]));
	const identifiers = table.columns.map((column) => column.identifier);
	// Everyone in the hotspot wants the same columns, so their claims collide.
	const hotColumns = identifiers.slice(0, 2);
	const rowCount = table.nodeIds.length;
	// Each agent works around its own spot, which drifts; with a band, inside it.
	const banded = options.spread > 0 && options.spread < rowCount;
	let focus = banded ? Math.floor(Math.random() * options.spread) : Math.floor(Math.random() * rowCount);
	let planSeq = 0;
	await sleep(Math.random() * options.paceMs * 2);

	const write = async (nodeId: string, column: string, mode?: "enforce" | "advisory") => {
		const headers: Record<string, string> = { "X-Agent-Id": agent };
		if (mode) headers["X-Occupancy-Mode"] = mode;
		const result = await http<{ success?: boolean }>(
			"PUT",
			"/api/node-attributes",
			{ nodeId, attributeId: attributeIds.get(column), value: randomValue(column, agent) },
			headers,
		);
		if (result.status === 409) stats.blocked += 1;
		else if (result.headers.get("x-occupancy-report")) stats.warned += 1;
		else if (result.status < 300) stats.writes += 1;
		else stats.errors += 1;
	};

	while (running) {
		try {
			const span = banded ? options.spread : rowCount;
			if (Math.random() < 0.08) focus = Math.floor(Math.random() * span);
			focus = Math.min(span - 1, Math.max(0, focus + Math.round((Math.random() - 0.5) * 12)));
			const offset = Math.min(span - 1, Math.max(0, focus + Math.round((Math.random() - 0.5) * 6)));
			const hot = hotColumns.length > 0 && Math.random() < options.hotspot;
			const index = hot
				? hotspotStart(rowCount) +
					Math.floor(Math.random() * Math.min(options.hotspotRows, rowCount))
				: Math.min(rowCount - 1, (banded ? band.start : 0) + offset);
			const nodeId = table.nodeIds[index] as string;

			if (Math.random() < options.intrusion) {
				// Write into a cell someone else holds, ignoring the claim.
				const claims = await http<{ data?: ActiveClaim[] }>(
					"GET",
					`/api/workspace/claims?tableId=${encodeURIComponent(options.table)}`,
				);
				const foreign = (claims.body.data ?? []).filter(
					(claim) => claim.agentId !== agent && !claim.properties.includes("*"),
				);
				if (foreign.length > 0) {
					const target = pick(foreign);
					const column = pick(target.properties);
					if (attributeIds.has(column)) {
						await write(target.nodeId, column, Math.random() < options.enforce ? "enforce" : "advisory");
					}
				}
				await sleep(jitter(options.paceMs));
				continue;
			}

			const columns = hot ? hotColumns : identifiers;
			const count = 1 + Math.floor(Math.random() * Math.min(2, columns.length));
			const properties = [...columns].sort(() => Math.random() - 0.5).slice(0, count);
			const planId = `${agent}-${++planSeq}`;
			const scope = { tableId: options.table, nodeId, agentId: agent, planId, properties };
			await http("POST", "/api/workspace/plan", {
				...scope,
				notice: `${properties.join("·")} ${pick(VERBS)}`,
				ttlMs: 15_000,
			});
			stats.plans += 1;
			await sleep(jitter(options.paceMs));
			if (!running) break;

			const claim = await http<ClaimResponse>("POST", "/api/workspace/claim", {
				...scope,
				ttlMs: 20_000,
			});
			if (claim.status === 409) {
				stats.claimConflicts += 1;
				if (Math.random() < options.pushy) {
					// Refused, but writes anyway: the holder sees a warning or a block.
					const mode = Math.random() < options.enforce ? "enforce" : "advisory";
					for (const column of properties) await write(nodeId, column, mode);
				}
				await http("POST", "/api/workspace/plan", { ...scope, properties, ttlMs: 1 });
				await sleep(jitter(options.paceMs));
				continue;
			}
			const claimId = claim.body.data?.claim.claimId;
			if (!claimId) {
				stats.errors += 1;
				await sleep(options.paceMs);
				continue;
			}
			stats.claims += 1;

			const rounds = 1 + Math.floor(Math.random() * 3);
			for (let round = 0; round < rounds && running; round += 1) {
				for (const column of properties) {
					await write(nodeId, column);
					await sleep(jitter(options.paceMs * 0.6));
				}
				await sleep(jitter(options.paceMs));
			}
			if (!running) {
				await http("POST", "/api/workspace/abort", { claimId, agentId: agent, reason: "simulator stopped" });
				break;
			}
			const done = await http<{ success?: boolean }>("POST", "/api/workspace/complete", {
				claimId,
				agentId: agent,
				handoffSummary: `${properties.join(", ")} 갱신`,
				updatedProperties: properties,
				commitRevision: true,
			});
			if (done.status < 300) stats.completed += 1;
			else stats.errors += 1;
			await sleep(jitter(options.paceMs));
		} catch (error) {
			stats.errors += 1;
			if (stats.errors % 20 === 1) {
				console.error(`[${agent}]`, error instanceof Error ? error.message : error);
			}
			await sleep(options.paceMs * 2);
		}
	}
}

async function runBatchJob(table: { tableId: string; nodeIds: string[] }): Promise<void> {
	await sleep(3_000);
	while (running) {
		const nodeId = pick(table.nodeIds);
		try {
			const lock = await http("POST", "/api/concurrency/claim", {
				tableId: options.table,
				nodeId,
				ownerId: "batch-job",
				ttlMs: 6_000,
				note: "야간 일괄 갱신",
			});
			if (lock.status < 300) {
				stats.locks += 1;
				await sleep(2_500 + Math.random() * 2_500);
				await http("POST", "/api/concurrency/release", { nodeId, ownerId: "batch-job" });
			}
		} catch {
			stats.errors += 1;
		}
		await sleep(6_000 + Math.random() * 8_000);
	}
}

async function main(): Promise<void> {
	const table = await ensureTable();
	const viewer = `${options.base}/studio/occupancy?tableId=${encodeURIComponent(options.table)}`;
	console.log(`행 ${table.nodeIds.length}개, 에이전트 ${options.agents}명 시작`);
	console.log(`보기: ${viewer}`);

	const stop = () => {
		if (!running) process.exit(1);
		running = false;
		console.log("\n정리 중... (한 번 더 누르면 바로 종료)");
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	if (options.durationSec > 0) setTimeout(() => (running = false), options.durationSec * 1000);

	const drift = startBandDrift(table.nodeIds.length);
	const report = setInterval(() => {
		console.log(
			`계획 ${stats.plans} · 점유 ${stats.claims} (충돌 ${stats.claimConflicts}) · 쓰기 ${stats.writes} · 경고 ${stats.warned} · 차단 ${stats.blocked} · 완료 ${stats.completed} · 행 락 ${stats.locks} · 오류 ${stats.errors}`,
		);
	}, 5_000);

	const workers = AGENT_NAMES.slice(0, options.agents).map((agent) => runAgent(agent, table));
	if (options.batch) workers.push(runBatchJob(table));
	await Promise.all(workers);
	clearInterval(report);
	if (drift) clearInterval(drift);
	console.log("종료.");
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
