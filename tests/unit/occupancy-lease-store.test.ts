import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	createLockLeaseId,
	LeaseConflictError,
	LeaseStore,
} from "@/application/occupancy/store/index.js";
import {
	AgentWorkspaceCrdtService,
	WorkspaceClaimConflictError,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	RowConcurrencyService,
	RowLockConflictError,
} from "@/application/services/RowConcurrencyService.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import {
	applyDatabaseMigrations,
	createDatabaseMigrations,
} from "@/infrastructure/database/sqlite/DatabaseMigrationRunner.js";
import { Database } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { EMBEDDED_INITIAL_SCHEMA_SQL } from "@/generated/embedded-assets.js";

const T_FUTURE = "2099-01-01T00:00:00.000Z";
const T_PAST = "2020-01-01T00:00:00.000Z";
const NOW = "2030-01-01T00:00:00.000Z";
const T0 = "2026-12-19T06:00:00.000Z";
const T1 = "2026-12-19T06:00:10.000Z";
const TABLE_ALIAS = "leases-space";

let container: DIContainer | undefined;
const openDatabases: Database[] = [];

afterEach(async () => {
	await container?.dispose();
	container = undefined;
	while (openDatabases.length > 0) {
		openDatabases.pop()?.close();
	}
});

interface ContainerEnv {
	db: ISqliteDatabase;
	workspace: AgentWorkspaceCrdtService;
	concurrency: RowConcurrencyService;
	leaseStore: LeaseStore;
}

async function makeContainerEnv(): Promise<ContainerEnv> {
	container = await createTestContainer();
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const concurrency = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const leaseStore = await container.resolve<LeaseStore>(
		CommonTokens.LEASE_STORE,
	);
	workspace.ensureSchema();
	return { db, workspace, concurrency, leaseStore };
}

interface LegacyScenario {
	db: Database;
	tableId: string;
	tableIdentifier: string;
	legacyClaims: Array<Record<string, unknown>>;
	legacyLocks: Array<Record<string, unknown>>;
}

function createLegacyScenario(options: { applyLeasesMigration: boolean }): LegacyScenario {
	const db = new Database(":memory:");
	openDatabases.push(db);
	const migrations = createDatabaseMigrations(EMBEDDED_INITIAL_SCHEMA_SQL);
	applyDatabaseMigrations(
		db,
		migrations.filter(
			(migration) =>
				migration.version <= 14 ||
				(options.applyLeasesMigration && migration.version === 15),
		),
	);

	const tableResult = db.run(
		`INSERT INTO tables (identifier, description) VALUES (?, ?)`,
		[TABLE_ALIAS, "Lease migration test"],
	);
	const tableId = String(tableResult.lastInsertRowid);

	db.exec(`
		CREATE TABLE agent_workspace_claims (
			claim_id TEXT PRIMARY KEY,
			table_id TEXT NOT NULL,
			node_id TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			plan_id TEXT NOT NULL,
			properties_json TEXT NOT NULL,
			status TEXT NOT NULL,
			notice TEXT,
			metadata_json TEXT,
			handoff_summary TEXT,
			resulting_version INTEGER,
			lamport INTEGER NOT NULL,
			acquired_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			released_at TEXT
		);
		CREATE TABLE node_locks (
			node_id TEXT PRIMARY KEY,
			table_id TEXT NOT NULL,
			owner_id TEXT NOT NULL,
			acquired_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			note TEXT
		);
		CREATE INDEX idx_agent_workspace_claims_table_status
			ON agent_workspace_claims(table_id, status, expires_at);
		CREATE INDEX idx_agent_workspace_claims_node
			ON agent_workspace_claims(table_id, node_id, status);
		CREATE INDEX idx_node_locks_table_expires
			ON node_locks(table_id, expires_at);
	`);

	const insertClaim = db.query(
		`INSERT INTO agent_workspace_claims (
			claim_id, table_id, node_id, agent_id, plan_id, properties_json,
			status, notice, metadata_json, handoff_summary, resulting_version,
			lamport, acquired_at, expires_at, updated_at, released_at
		 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const claims: Array<[string, string, string, string, string, string, string, string | null, string | null, string | null, number | null, number, string, string]> = [
		[
			"clm-legacy-active",
			TABLE_ALIAS,
			"node-1",
			"agent-a",
			"plan-a",
			JSON.stringify(["title"]),
			"claimed",
			"legacy active claim",
			JSON.stringify({ path: "a.ts" }),
			null,
			null,
			4,
			T0,
			T_FUTURE,
			T0,
		],
		[
			"clm-legacy-updating",
			TABLE_ALIAS,
			"node-1",
			"agent-b",
			"plan-b",
			JSON.stringify(["status"]),
			"updating",
			"legacy updating claim",
			null,
			null,
			2,
			5,
			T0,
			T_FUTURE,
			T0,
		],
		[
			"clm-legacy-done",
			TABLE_ALIAS,
			"node-1",
			"agent-c",
			"plan-c",
			JSON.stringify(["*"]),
			"completed",
			"legacy complete",
			null,
			"done",
			9,
			6,
			T0,
			T_FUTURE,
			T0,
		],
		[
			"clm-legacy-lapsed",
			TABLE_ALIAS,
			"node-1",
			"agent-d",
			"plan-d",
			JSON.stringify(["owner"]),
			"claimed",
			"legacy lapsed",
			null,
			null,
			3,
			7,
			T_PAST,
			T_PAST,
			T_PAST,
		],
	];
	for (const claim of claims) {
		insertClaim.run(
			claim[0],
			claim[1],
			claim[2],
			claim[3],
			claim[4],
			claim[5],
			claim[6],
			claim[7],
			claim[8],
			claim[9],
			claim[10],
			claim[11],
			claim[12],
			claim[13],
			claim[12],
			null,
		);
	}

	const insertLock = db.query(
		`INSERT INTO node_locks (
			node_id, table_id, owner_id, acquired_at, expires_at, note
		 ) VALUES (?, ?, ?, ?, ?, ?)`,
	);
	insertLock.run(
		"node-lock-active",
		TABLE_ALIAS,
		"lock-owner",
		T0,
		T_FUTURE,
		"legacy lock",
	);
	insertLock.run(
		"node-lock-expired",
		TABLE_ALIAS,
		"lock-owner-old",
		T_PAST,
		T_PAST,
		"legacy lapsed lock",
	);

	const legacyClaims = db
		.query<Record<string, unknown>, []>(
			`SELECT * FROM agent_workspace_claims ORDER BY claim_id`,
		)
		.all();
	const legacyLocks = db
		.query<Record<string, unknown>, []>(
			`SELECT * FROM node_locks ORDER BY node_id`,
		)
		.all();

	return {
		db,
		tableId,
		tableIdentifier: TABLE_ALIAS,
		legacyClaims,
		legacyLocks,
	};
}

describe("LeaseStore migration v15", () => {
	it("migrates active legacy claims and locks with canonical table keys and preserves legacy rows", () => {
		const scenario = createLegacyScenario({ applyLeasesMigration: true });
		const { db, tableId } = scenario;
		const applied = db
			.query<{ version: number }, []>(
				`SELECT version FROM schema_migrations ORDER BY version ASC`,
			)
			.all();
		expect(applied.at(-1)?.version).toBe(15);

		const store = new LeaseStore(db);
		const active = store
			.listActiveLeases({ nowIso: NOW })
			.sort((left, right) =>
				left.leaseId.localeCompare(right.leaseId),
			);
		expect(active.map((lease) => lease.leaseId)).toEqual([
			"clm-legacy-active",
			"clm-legacy-updating",
			`lock:${tableId}:node-lock-active`,
		]);
		expect(active[0]).toMatchObject({
			kind: "claim",
			space: tableId,
			path: ["node-1"],
			depth: "self",
			facets: ["title"],
			holderAgentId: "agent-a",
			planId: "plan-a",
			status: "claimed",
			notice: "legacy active claim",
			metadata: { path: "a.ts" },
			lamport: 4,
		});
		expect(active[2]).toMatchObject({
			kind: "lock",
			space: tableId,
			path: ["node-lock-active"],
			depth: "subtree",
			facets: "*",
			holderAgentId: "lock-owner",
			status: "claimed",
			notice: "legacy lock",
		});

		const workspace = new AgentWorkspaceCrdtService(db);
		const concurrency = new RowConcurrencyService(db);
		workspace.ensureSchema();
		const activeClaims = workspace.listActiveClaims({
			tableId: scenario.tableIdentifier,
			nowIso: NOW,
		});
		expect(activeClaims.map((claim) => claim.claimId).sort()).toEqual([
			"clm-legacy-active",
			"clm-legacy-updating",
		]);
		expect(
			concurrency
				.listActiveLocks({
					tableId: scenario.tableIdentifier,
					nowIso: NOW,
				})
				.map((lock) => lock.nodeId),
		).toEqual(["node-lock-active"]);

		expect(
			db
				.query<Record<string, unknown>, []>(
					`SELECT * FROM agent_workspace_claims ORDER BY claim_id`,
				)
				.all(),
		).toEqual(scenario.legacyClaims);
		expect(
			db
				.query<Record<string, unknown>, []>(
					`SELECT * FROM node_locks ORDER BY node_id`,
				)
				.all(),
		).toEqual(scenario.legacyLocks);
	});

	it("also migrates via LeaseStore.ensureSchema for databases without migration v15", () => {
		const scenario = createLegacyScenario({ applyLeasesMigration: false });
		const { db, tableId } = scenario;
		expect(
			db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leases'`,
				)
				.get(),
		).toBeNull();

		const store = new LeaseStore(db);
		store.ensureSchema();
		store.ensureSchema();

		const ids = store
			.listActiveLeases({ nowIso: NOW })
			.map((lease) => lease.leaseId)
			.sort();
		expect(ids).toEqual([
			"clm-legacy-active",
			"clm-legacy-updating",
			`lock:${tableId}:node-lock-active`,
		]);
		expect(
			db
				.query<Record<string, unknown>, []>(
					`SELECT * FROM agent_workspace_claims ORDER BY claim_id`,
				)
				.all(),
		).toEqual(scenario.legacyClaims);
		expect(
			db
				.query<Record<string, unknown>, []>(
					`SELECT * FROM node_locks ORDER BY node_id`,
				)
				.all(),
		).toEqual(scenario.legacyLocks);
	});

	it("is idempotent across repeated migration, ensureSchema, and migrateLegacyTables calls", () => {
		const scenario = createLegacyScenario({ applyLeasesMigration: true });
		const { db } = scenario;
		new AgentWorkspaceCrdtService(db).ensureSchema();
		new RowConcurrencyService(db).ensureSchema();
		const snapshot = () =>
			db
				.query<Record<string, unknown>, []>(
					`SELECT * FROM leases ORDER BY lease_id`,
				)
				.all();
		const before = snapshot();
		expect(before).toHaveLength(6);

		applyDatabaseMigrations(
			db,
			createDatabaseMigrations(EMBEDDED_INITIAL_SCHEMA_SQL),
		);
		const store = new LeaseStore(db);
		const migratedAgain = store.migrateLegacyTables();
		expect(migratedAgain).toBe(0);
		new LeaseStore(db).ensureSchema();
		new LeaseStore(db).migrateLegacyTables();

		expect(snapshot()).toEqual(before);
		expect(
			db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_workspace_claims'`,
				)
				.get(),
		).toBeNull();
		expect(
			db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_locks'`,
				)
				.get(),
		).toBeNull();
	});

	it("creates the leases schema and indexes idempotently without migrations", () => {
		const db = new Database(":memory:");
		openDatabases.push(db);
		const store = new LeaseStore(db);
		store.ensureSchema();
		store.ensureSchema();

		const columns = db
			.query<{ name: string; notnull: number; pk: number }, []>(
				`PRAGMA table_info(leases)`,
			)
			.all();
		expect(columns.map((column) => column.name)).toEqual([
			"lease_id",
			"kind",
			"space",
			"path_json",
			"depth",
			"facets_json",
			"holder_subject_id",
			"holder_agent_id",
			"plan_id",
			"status",
			"expires_at",
			"acquired_at",
			"updated_at",
			"released_at",
			"epoch",
			"notice",
			"metadata_json",
			"handoff_summary",
			"resulting_version",
			"lamport",
		]);
		expect(
			columns.find((column) => column.name === "lease_id")?.pk,
		).toBe(1);
		expect(
			columns.find((column) => column.name === "kind")?.notnull,
		).toBe(1);
		const indexes = db
			.query<{ name: string }, []>(`PRAGMA index_list(leases)`)
			.all()
			.map((index) => index.name);
		expect(indexes).toEqual(
			expect.arrayContaining([
				"idx_leases_space_status_expires",
				"idx_leases_space_kind_status_expires",
				"idx_leases_space_path_status",
			]),
		);
	});
});

describe("LeaseStore migration v17", () => {
	const legacyObjects = [
		"agent_workspace_claims",
		"node_locks",
		"idx_agent_workspace_claims_table_status",
		"idx_agent_workspace_claims_node",
		"idx_node_locks_table_expires",
	] as const;

	const objectExists = (db: ISqliteDatabase, name: string): boolean =>
		Boolean(
			db
				.query<{ name: string }, [string]>(
					`SELECT name FROM sqlite_master WHERE name = ?`,
				)
				.get(name),
		);

	it("upgrades pre-v15 legacy claims and locks directly to v17 with zero loss and drops legacy tables and indexes", () => {
		const scenario = createLegacyScenario({ applyLeasesMigration: false });
		const { db, tableId, legacyClaims, legacyLocks } = scenario;
		expect(
			db
				.query<{ version: number }, []>(
					`SELECT version FROM schema_migrations ORDER BY version ASC`,
				)
				.all()
				.at(-1)?.version,
		).toBe(14);
		expect(objectExists(db, "agent_workspace_claims")).toBe(true);
		expect(objectExists(db, "node_locks")).toBe(true);

		applyDatabaseMigrations(
			db,
			createDatabaseMigrations(EMBEDDED_INITIAL_SCHEMA_SQL),
		);

		const applied = db
			.query<{ version: number }, []>(
				`SELECT version FROM schema_migrations ORDER BY version ASC`,
			)
			.all();
		expect(applied.at(-1)?.version).toBe(17);

		for (const name of legacyObjects) {
			expect(objectExists(db, name), `${name} must be dropped`).toBe(
				false,
			);
		}

		const leases = db
			.query<
				{
					lease_id: string;
					kind: string;
					space: string;
					path_json: string;
					status: string;
					expires_at: string;
					holder_agent_id: string;
					plan_id: string | null;
					handoff_summary: string | null;
					resulting_version: number | null;
					lamport: number | null;
					metadata_json: string | null;
					notice: string | null;
				},
				[]
			>(
				`SELECT lease_id, kind, space, path_json, status, expires_at,
				        holder_agent_id, plan_id, handoff_summary, resulting_version,
				        lamport, metadata_json, notice
				 FROM leases
				 ORDER BY lease_id`,
			)
			.all();
		expect(leases).toHaveLength(
			legacyClaims.length + legacyLocks.length,
		);
		const leaseIds = leases.map((lease) => lease.lease_id);
		for (const claim of legacyClaims) {
			expect(leaseIds).toContain(String(claim.claim_id));
		}
		for (const lock of legacyLocks) {
			expect(leaseIds).toContain(
				createLockLeaseId(tableId, [String(lock.node_id)]),
			);
		}
		expect(new Set(leases.map((lease) => lease.space))).toEqual(
			new Set([tableId]),
		);
		const byId = new Map(leases.map((lease) => [lease.lease_id, lease]));
		expect(byId.get("clm-legacy-active")).toMatchObject({
			kind: "claim",
			space: tableId,
			path_json: JSON.stringify(["node-1"]),
			status: "claimed",
			expires_at: T_FUTURE,
			holder_agent_id: "agent-a",
			plan_id: "plan-a",
			metadata_json: JSON.stringify({ path: "a.ts" }),
			notice: "legacy active claim",
			lamport: 4,
		});
		expect(byId.get("clm-legacy-updating")).toMatchObject({
			kind: "claim",
			space: tableId,
			status: "updating",
			holder_agent_id: "agent-b",
			plan_id: "plan-b",
			resulting_version: 2,
			lamport: 5,
		});
		expect(byId.get("clm-legacy-done")).toMatchObject({
			kind: "claim",
			space: tableId,
			status: "completed",
			holder_agent_id: "agent-c",
			plan_id: "plan-c",
			handoff_summary: "done",
			resulting_version: 9,
			lamport: 6,
		});
		expect(byId.get("clm-legacy-lapsed")).toMatchObject({
			kind: "claim",
			space: tableId,
			status: "claimed",
			expires_at: T_PAST,
			holder_agent_id: "agent-d",
			plan_id: "plan-d",
			resulting_version: 3,
			lamport: 7,
		});
		expect(
			byId.get(createLockLeaseId(tableId, ["node-lock-active"])),
		).toMatchObject({
			kind: "lock",
			space: tableId,
			path_json: JSON.stringify(["node-lock-active"]),
			status: "claimed",
			expires_at: T_FUTURE,
			holder_agent_id: "lock-owner",
			plan_id: null,
			notice: "legacy lock",
		});
		expect(
			byId.get(createLockLeaseId(tableId, ["node-lock-expired"])),
		).toMatchObject({
			kind: "lock",
			space: tableId,
			path_json: JSON.stringify(["node-lock-expired"]),
			status: "claimed",
			expires_at: T_PAST,
			holder_agent_id: "lock-owner-old",
			plan_id: null,
			notice: "legacy lapsed lock",
		});

		const store = new LeaseStore(db);
		expect(
			store
				.listActiveLeases({ nowIso: NOW })
				.map((lease) => lease.leaseId)
				.sort(),
		).toEqual(
			[
				"clm-legacy-active",
				"clm-legacy-updating",
				createLockLeaseId(tableId, ["node-lock-active"]),
			].sort(),
		);
	});

	it("is idempotent when migrations, ensureSchema, and migrateLegacyTables re-run after v17", () => {
		const scenario = createLegacyScenario({ applyLeasesMigration: false });
		const { db } = scenario;
		const migrations = createDatabaseMigrations(
			EMBEDDED_INITIAL_SCHEMA_SQL,
		);
		applyDatabaseMigrations(db, migrations);
		const snapshot = () =>
			db
				.query<Record<string, unknown>, []>(
					`SELECT * FROM leases ORDER BY lease_id`,
				)
				.all();
		const before = snapshot();
		expect(before).toHaveLength(6);
		expect(objectExists(db, "agent_workspace_claims")).toBe(false);
		expect(objectExists(db, "node_locks")).toBe(false);

		applyDatabaseMigrations(db, migrations);
		const applied = db
			.query<{ version: number }, []>(
				`SELECT version FROM schema_migrations ORDER BY version ASC`,
			)
			.all();
		expect(applied).toHaveLength(17);
		expect(applied.at(-1)?.version).toBe(17);

		const store = new LeaseStore(db);
		expect(store.migrateLegacyTables()).toBe(0);
		expect(new LeaseStore(db).migrateLegacyTables()).toBe(0);
		new LeaseStore(db).ensureSchema();
		expect(new LeaseStore(db).migrateLegacyTables()).toBe(0);
		new LeaseStore(db).ensureSchema();

		expect(snapshot()).toEqual(before);
		expect(objectExists(db, "agent_workspace_claims")).toBe(false);
		expect(objectExists(db, "node_locks")).toBe(false);
	});
});

describe("LeaseStore unified claim and lock storage", () => {
	it("stores a whole-node claim as one claim row with wildcard facets and no lock row", async () => {
		const { db, workspace, leaseStore } = await makeContainerEnv();
		const claimed = workspace.claimWorkspace({
			tableId: "lean-table",
			nodeId: "node-1",
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["*"],
			nowIso: T0,
		});
		expect(claimed.rowLockAcquired).toBe(true);

		const raw = db
			.query<
				{
					lease_id: string;
					kind: string;
					space: string;
					path_json: string;
					depth: string;
					facets_json: string;
				},
				[string]
			>(
				`SELECT lease_id, kind, space, path_json, depth, facets_json
				 FROM leases
				 WHERE space = ?`,
			)
			.all("lean-table");
		expect(raw).toEqual([
			{
				lease_id: claimed.claim.claimId,
				kind: "claim",
				space: "lean-table",
				path_json: JSON.stringify(["node-1"]),
				depth: "self",
				facets_json: JSON.stringify("*"),
			},
		]);
		expect(
			leaseStore.listLeases({ space: "lean-table", kind: "lock" }),
		).toEqual([]);
		expect(
			db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_workspace_claims'`,
				)
				.get(),
		).toBeNull();
		expect(
			db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_locks'`,
				)
				.get(),
		).toBeNull();

		const completed = workspace.completeWorkspace({
			claimId: claimed.claim.claimId,
			agentId: "agent-a",
			handoffSummary: "done",
			nowIso: T1,
		});
		expect(completed.rowLockReleased).toBe(true);
		expect(
			db
				.query<{ count: number }, []>(
					`SELECT COUNT(*) AS count FROM leases WHERE space = ?`,
				)
				.get("lean-table")?.count,
		).toBe(1);
	});

	it("enforces row lock and property claim mutual exclusion in both orders", async () => {
		const { workspace, concurrency, leaseStore } =
			await makeContainerEnv();
		const tableId = "row-claim-conflict";
		const nodeId = "node-1";

		concurrency.claimLock({
			tableId,
			nodeId,
			ownerId: "worker-lock",
			ttlMs: 60_000,
			nowIso: T0,
		});
		expect(() =>
			workspace.claimWorkspace({
				tableId,
				nodeId,
				agentId: "agent-claim",
				planId: "plan-claim",
				properties: ["title"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimConflictError);
		concurrency.releaseLock({ nodeId, ownerId: "worker-lock" });

		const claimed = workspace.claimWorkspace({
			tableId,
			nodeId,
			agentId: "agent-claim",
			planId: "plan-claim",
			properties: ["title"],
			nowIso: T0,
		});
		expect(() =>
			leaseStore.acquireLease(
				{
					leaseId: createLockLeaseId(tableId, [nodeId]),
					kind: "lock",
					space: tableId,
					path: [nodeId],
					depth: "subtree",
					facets: "*",
					holderAgentId: "worker-lock",
					status: "claimed",
					expiresAt: T_FUTURE,
					acquiredAt: T0,
				},
				{ nowIso: T0 },
			),
		).toThrowError(LeaseConflictError);
		expect(() =>
			concurrency.claimLock({
				tableId,
				nodeId,
				ownerId: "worker-lock",
				occupancy: "enforce",
				nowIso: T0,
			}),
		).toThrow();

		const leaseTable = "lease-row-claim-order";
		const leaseNode = "node-2";
		leaseStore.acquireLease(
			{
				leaseId: createLockLeaseId(leaseTable, [leaseNode]),
				kind: "lock",
				space: leaseTable,
				path: [leaseNode],
				depth: "subtree",
				facets: "*",
				holderAgentId: "worker-a",
				status: "claimed",
				expiresAt: T_FUTURE,
				acquiredAt: T0,
			},
			{ nowIso: T0 },
		);
		expect(() =>
			leaseStore.acquireLease(
				{
					leaseId: claimed.claim.claimId,
					kind: "claim",
					space: leaseTable,
					path: [leaseNode],
					depth: "self",
					facets: ["title"],
					holderAgentId: "agent-a",
					status: "claimed",
					expiresAt: T_FUTURE,
					acquiredAt: T0,
				},
				{ nowIso: T0 },
			),
		).toThrowError(LeaseConflictError);
	});

	it("enforces table lock mutual exclusion against row claims, cell claims, and row locks (Q18)", async () => {
		const { workspace, concurrency, leaseStore } =
			await makeContainerEnv();
		const lockedTable = "table-lock-first";
		concurrency.claimTableLock({
			tableId: lockedTable,
			ownerId: "table-owner",
			ttlMs: 60_000,
			nowIso: T0,
		});

		expect(() =>
			workspace.claimWorkspace({
				tableId: lockedTable,
				nodeId: "node-row",
				agentId: "agent-row",
				planId: "plan-row",
				properties: ["*"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimConflictError);
		expect(() =>
			workspace.claimWorkspace({
				tableId: lockedTable,
				nodeId: "node-cell",
				agentId: "agent-cell",
				planId: "plan-cell",
				properties: ["title"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimConflictError);
		expect(() =>
			concurrency.claimLock({
				tableId: lockedTable,
				nodeId: "node-lock",
				ownerId: "worker-lock",
				nowIso: T0,
			}),
		).toThrowError(RowLockConflictError);
		for (const target of [
			{
				leaseId: "claim-row-test",
				kind: "claim" as const,
				space: lockedTable,
				path: ["node-row"],
				depth: "self" as const,
				facets: "*" as const,
				holderAgentId: "agent-row",
			},
			{
				leaseId: "claim-cell-test",
				kind: "claim" as const,
				space: lockedTable,
				path: ["node-cell"],
				depth: "self" as const,
				facets: ["title"],
				holderAgentId: "agent-cell",
			},
			{
				leaseId: createLockLeaseId(lockedTable, ["node-lock"]),
				kind: "lock" as const,
				space: lockedTable,
				path: ["node-lock"],
				depth: "subtree" as const,
				facets: "*" as const,
				holderAgentId: "worker-lock",
			},
		]) {
			expect(() =>
				leaseStore.acquireLease(
					{
						...target,
						status: "claimed",
						expiresAt: T_FUTURE,
						acquiredAt: T0,
					},
					{ nowIso: T0 },
				),
			).toThrowError(LeaseConflictError);
		}

		// Reverse order: existing row/cell claims and row locks block table locks.
		const rowTable = "table-lock-after-row-claim";
		workspace.claimWorkspace({
			tableId: rowTable,
			nodeId: "node-row",
			agentId: "agent-row",
			planId: "plan-row",
			properties: ["*"],
			nowIso: T0,
		});
		const cellTable = "table-lock-after-cell-claim";
		workspace.claimWorkspace({
			tableId: cellTable,
			nodeId: "node-cell",
			agentId: "agent-cell",
			planId: "plan-cell",
			properties: ["title"],
			nowIso: T0,
		});
		const lockTable = "table-lock-after-row-lock";
		concurrency.claimLock({
			tableId: lockTable,
			nodeId: "node-lock",
			ownerId: "worker-lock",
			nowIso: T0,
		});
		for (const tableId of [rowTable, cellTable, lockTable]) {
			expect(() =>
				leaseStore.acquireLease(
					{
						leaseId: createLockLeaseId(tableId, []),
						kind: "lock",
						space: tableId,
						path: [],
						depth: "subtree",
						facets: "*",
						holderAgentId: "table-owner",
						status: "claimed",
						expiresAt: T_FUTURE,
						acquiredAt: T0,
					},
					{ nowIso: T0 },
				),
			).toThrowError(LeaseConflictError);
			expect(() =>
				concurrency.claimTableLock({
					tableId,
					ownerId: "table-owner",
					nowIso: T0,
				}),
			).toThrowError(RowLockConflictError);
		}
	});

	it("rolls back failed conflict checks without partial writes", async () => {
		const { db, workspace, leaseStore } = await makeContainerEnv();
		const tableId = "atomicity-table";
		const nodeId = "node-1";
		workspace.claimWorkspace({
			tableId,
			nodeId,
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["title"],
			nowIso: T0,
		});
		expect(() =>
			workspace.claimWorkspace({
				tableId,
				nodeId,
				agentId: "agent-b",
				planId: "plan-b",
				properties: ["title"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimConflictError);
		expect(
			leaseStore.listLeases({ space: tableId }).map((lease) => lease.leaseId),
		).toHaveLength(1);
		expect(
			db
				.query<{ count: number }, [string]>(
					`SELECT COUNT(*) AS count FROM agent_crdt_intents WHERE plan_id = ?`,
				)
				.get("plan-b")?.count,
		).toBe(0);

		expect(() =>
			db.transaction(() => {
				leaseStore.acquireLease(
					{
						leaseId: "atomic-ok",
						kind: "claim",
						space: "atomic-store-table",
						path: ["node-ok"],
						depth: "self",
						facets: ["title"],
						holderAgentId: "agent-ok",
						status: "claimed",
						expiresAt: T_FUTURE,
						acquiredAt: T0,
					},
					{ nowIso: T0 },
				);
				leaseStore.acquireLease(
					{
						leaseId: createLockLeaseId(tableId, [nodeId]),
						kind: "lock",
						space: tableId,
						path: [nodeId],
						depth: "subtree",
						facets: "*",
						holderAgentId: "worker-conflict",
						status: "claimed",
						expiresAt: T_FUTURE,
						acquiredAt: T0,
					},
					{ nowIso: T0 },
				);
			})(),
		).toThrowError(LeaseConflictError);
		expect(leaseStore.getLease("atomic-ok")).toBeNull();
		expect(
			leaseStore.getLease(createLockLeaseId(tableId, [nodeId])),
		).toBeNull();
		expect(leaseStore.listLeases({ space: tableId })).toHaveLength(1);
	});
});

describe("portable lease store boundary", () => {
	it("has zero node:* imports under src/application/occupancy/store", () => {
		const testFile = fileURLToPath(import.meta.url);
		const storeDirectory = resolve(
			dirname(testFile),
			"../../src/application/occupancy/store",
		);
		const files = readdirSync(storeDirectory, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
			.map((entry) => entry.name)
			.sort();
		expect(files).toContain("LeaseStore.ts");
		expect(files).toContain("index.ts");
		for (const file of files) {
			const source = readFileSync(join(storeDirectory, file), "utf8");
			expect(
				source,
				`${file} must not import a node:* builtin`,
			).not.toMatch(
				/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']node:/,
			);
			expect(source, `${file} must not mention node:* specifiers`).not.toMatch(
				/["']node:[^"']+["']/,
			);
		}
	});
});
