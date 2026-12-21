import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AgentWorkspaceCrdtService,
	WorkspaceClaimConflictError,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	RowConcurrencyService,
	RowLockConflictError,
} from "@/application/services/RowConcurrencyService.js";
import { TableSchemaProjectionService } from "@/application/services/TableSchemaProjectionService.js";
import { resolveTableKey } from "@/application/services/TableKeyResolver.js";
import {
	workspaceEventMatchesTable,
	workspaceEventTableKeys,
} from "@/application/services/WorkspaceEvents.js";
import type { CreateNodeUseCase } from "@/application/use-cases/nodes/CreateNode.js";
import type { CreateTableUseCase } from "@/application/use-cases/tables/CreateTable.js";
import { EMBEDDED_INITIAL_SCHEMA_SQL } from "@/generated/embedded-assets.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import { UseCaseTokens } from "@/infrastructure/container/tokens/UseCaseTokens.js";
import {
	applyDatabaseMigrations,
	createDatabaseMigrations,
} from "@/infrastructure/database/sqlite/DatabaseMigrationRunner.js";
import { Database } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

const TABLE_IDENTIFIER = "alias-t";
const T0 = "2026-12-19T06:00:00.000Z";
const T1 = "2026-12-19T06:00:30.000Z";
const T2 = "2026-12-19T06:02:00.000Z";
const FUTURE = "2099-01-01T00:00:00.000Z";

let container: DIContainer;

interface Fixture {
	db: ISqliteDatabase;
	tableId: string;
	tableIdentifier: string;
	nodeId: string;
	workspace: AgentWorkspaceCrdtService;
	concurrency: RowConcurrencyService;
}

async function createFixture(): Promise<Fixture> {
	const createTable = await container.resolve<CreateTableUseCase>(
		UseCaseTokens.CREATE_TABLE_USE_CASE,
	);
	const createNode = await container.resolve<CreateNodeUseCase>(
		UseCaseTokens.CREATE_NODE_USE_CASE,
	);
	const { table } = await createTable.execute({
		identifier: TABLE_IDENTIFIER,
		description: "Table alias normalization",
	});
	const { node } = await createNode.execute({
		tableId: table.id,
		content: "n1",
	});
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const concurrency = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	workspace.ensureSchema();
	return {
		db,
		tableId: table.id,
		tableIdentifier: table.identifier,
		nodeId: node.id,
		workspace,
		concurrency,
	};
}

let fixture: Fixture;

beforeEach(async () => {
	TableSchemaProjectionService.clearCache();
	container = await createTestContainer();
	fixture = await createFixture();
});

afterEach(async () => {
	TableSchemaProjectionService.clearCache();
	await container?.dispose();
});

describe("table key resolution", () => {
	it("resolves identifiers and numeric ids to the numeric id string, leaving unknown keys unchanged", () => {
		const { db, tableId, tableIdentifier } = fixture;
		expect(tableId).toMatch(/^\d+$/);
		expect(tableIdentifier).not.toBe(tableId);
		expect(resolveTableKey(db, tableId)).toBe(tableId);
		expect(resolveTableKey(db, tableIdentifier)).toBe(tableId);
		expect(resolveTableKey(db, "missing-table")).toBe("missing-table");
	});

	it("keeps the existing behavior for tables that do not exist", () => {
		const { workspace, concurrency } = fixture;
		const claim = workspace.claimWorkspace({
			tableId: "missing-table",
			nodeId: "ghost-node",
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["owner"],
			nowIso: T0,
		});
		expect(claim.claim.tableId).toBe("missing-table");
		expect(
			workspace.listClaims({ tableId: "missing-table", nowIso: T0 }),
		).toHaveLength(1);
		expect(
			workspace.listClaims({ tableId: "missing-table", nowIso: T0 })[0]
				?.tableId,
		).toBe("missing-table");

		const lock = concurrency.claimLock({
			tableId: "missing-table",
			nodeId: "ghost-node",
			ownerId: "owner-a",
			nowIso: T0,
		});
		expect(lock.tableId).toBe("missing-table");
		expect(
			concurrency.listActiveLocks({ tableId: "missing-table", nowIso: T0 })[0]
				?.tableId,
		).toBe("missing-table");
	});
});

describe("table aliases on workspace claims and plans", () => {
	it("rejects a claim made through the identifier when the same node and property are claimed by numeric id", () => {
		const { workspace, tableId, tableIdentifier, nodeId } = fixture;
		const claimed = workspace.claimWorkspace({
			tableId,
			nodeId,
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["owner"],
			nowIso: T0,
		});
		expect(claimed.claim.tableId).toBe(tableId);

		expect(() =>
			workspace.claimWorkspace({
				tableId: tableIdentifier,
				nodeId,
				agentId: "agent-b",
				planId: "plan-b",
				properties: ["owner"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimConflictError);
	});

	it("rejects a claim made through the numeric id when the identifier claim exists", () => {
		const { workspace, tableId, tableIdentifier, nodeId } = fixture;
		workspace.claimWorkspace({
			tableId: tableIdentifier,
			nodeId,
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["owner"],
			nowIso: T0,
		});

		expect(() =>
			workspace.claimWorkspace({
				tableId,
				nodeId,
				agentId: "agent-b",
				planId: "plan-b",
				properties: ["owner"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimConflictError);
	});

	it("returns the same plan, heartbeat, complete, listClaims, and context results through either alias", () => {
		const { workspace, tableId, tableIdentifier, nodeId } = fixture;

		const planned = workspace.announcePlan({
			tableId: tableIdentifier,
			nodeId,
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["owner"],
			notice: "plan through identifier",
			nowIso: T0,
		});
		expect(planned.tableId).toBe(tableId);
		workspace.announcePlan({
			tableId,
			nodeId,
			agentId: "agent-b",
			planId: "plan-b",
			properties: ["summary"],
			notice: "plan through numeric id",
			nowIso: T0,
		});

		const plannedContextById = workspace.inspectContext({
			tableId,
			nodeId,
			nowIso: T0,
		});
		const plannedContextByAlias = workspace.inspectContext({
			tableId: tableIdentifier,
			nodeId,
			nowIso: T0,
		});
		expect(plannedContextByAlias).toEqual(plannedContextById);
		expect(plannedContextById.tableId).toBe(tableId);
		expect(plannedContextById.plannedIntents).toHaveLength(2);
		expect(
			plannedContextById.plannedIntents.every(
				(register) => register.tableId === tableId,
			),
		).toBe(true);
		const snapshotByAlias = workspace.exportCrdtSnapshot({
			tableId: tableIdentifier,
		});
		const snapshotById = workspace.exportCrdtSnapshot({ tableId });
		expect(snapshotByAlias.registers).toEqual(snapshotById.registers);
		expect(snapshotByAlias.lamportClock).toBe(snapshotById.lamportClock);

		const claimId = "clm-alias-flow";
		const claimed = workspace.claimWorkspace({
			claimId,
			tableId,
			nodeId,
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["owner"],
			nowIso: T0,
		});
		expect(claimed.claim.tableId).toBe(tableId);

		const reclaimed = workspace.claimWorkspace({
			claimId,
			tableId: tableIdentifier,
			nodeId,
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["summary"],
			nowIso: T0,
		});
		expect(reclaimed.claim.claimId).toBe(claimed.claim.claimId);
		expect(reclaimed.claim.tableId).toBe(tableId);
		expect(reclaimed.claim.properties).toEqual(["owner", "summary"]);

		const heartbeat = workspace.heartbeatClaim({
			claimId,
			agentId: "agent-a",
			ttlMs: 120_000,
			nowIso: T1,
		});
		expect(heartbeat.tableId).toBe(tableId);
		expect(heartbeat.expiresAt).toBe("2026-12-19T06:02:30.000Z");

		const claimsById = workspace.listClaims({
			tableId,
			includeReleased: true,
			nowIso: T1,
		});
		const claimsByAlias = workspace.listClaims({
			tableId: tableIdentifier,
			includeReleased: true,
			nowIso: T1,
		});
		expect(claimsByAlias).toEqual(claimsById);
		expect(claimsById).toHaveLength(1);
		expect(claimsById[0]?.tableId).toBe(tableId);
		expect(
			workspace.listActiveClaims({ tableId: tableIdentifier, nowIso: T1 }),
		).toEqual(workspace.listActiveClaims({ tableId, nowIso: T1 }));
		expect(
			workspace.inspectContext({
				tableId: tableIdentifier,
				nodeId,
				nowIso: T1,
			}),
		).toEqual(workspace.inspectContext({ tableId, nodeId, nowIso: T1 }));

		const completed = workspace.completeWorkspace({
			claimId,
			agentId: "agent-a",
			handoffSummary: "owner and summary done",
			updatedProperties: ["owner", "summary"],
			nowIso: T2,
		});
		expect(completed.claim.tableId).toBe(tableId);
		expect(completed.claim.status).toBe("completed");

		const archivedById = workspace.listClaims({
			tableId,
			includeReleased: true,
			nowIso: T2,
		});
		const archivedByAlias = workspace.listClaims({
			tableId: tableIdentifier,
			includeReleased: true,
			nowIso: T2,
		});
		expect(archivedByAlias).toEqual(archivedById);
		expect(archivedById[0]?.handoffSummary).toBe("owner and summary done");

		const contextById = workspace.inspectContext({
			tableId,
			nodeId,
			nowIso: T2,
		});
		const contextByAlias = workspace.inspectContext({
			tableId: tableIdentifier,
			nodeId,
			nowIso: T2,
		});
		expect(contextByAlias).toEqual(contextById);
		expect(contextById.recentHandoffs[0]?.handoffSummary).toBe(
			"owner and summary done",
		);
		expect(
			contextById.mergedRegisters.every(
				(register) => register.tableId === tableId,
			),
		).toBe(true);
	});

	it("normalizes table ids when merging a CRDT snapshot", () => {
		const { workspace, tableId, tableIdentifier, nodeId } = fixture;
		const snapshot = {
			schemaVersion: "bgdb-workspace-crdt/v2",
			lamportClock: 1,
			exportedAt: T0,
			registers: [
				{
					tableId: tableIdentifier,
					nodeId,
					agentId: "agent-merge",
					planId: "plan-merge",
					phase: "planned",
					targetProperties: ["owner"],
					notice: "merged plan",
					value: null,
					lamport: 1,
					hlcTs: T0,
					expiresAt: FUTURE,
					deleted: false,
				},
			],
		};

		expect(workspace.mergeCrdtSnapshot(snapshot).applied).toBe(1);
		expect(workspace.mergeCrdtSnapshot(snapshot).applied).toBe(0);

		const context = workspace.inspectContext({
			tableId,
			nodeId,
			nowIso: T0,
		});
		expect(
			workspace.inspectContext({
				tableId: tableIdentifier,
				nodeId,
				nowIso: T0,
			}),
		).toEqual(context);
		expect(context.plannedIntents).toMatchObject([
			{tableId, agentId: "agent-merge", planId: "plan-merge"},
		]);
		expect(
			workspace.exportCrdtSnapshot({ tableId }).registers.map(
				(register) => register.tableId,
			),
		).toEqual([tableId]);
	});
});

describe("table aliases on row concurrency", () => {
	it("normalizes locks, occupancy checks, revisions, and change logs through either alias", () => {
		const { concurrency, tableId, tableIdentifier, nodeId } = fixture;

		const lock = concurrency.claimLock({
			tableId: tableIdentifier,
			nodeId,
			ownerId: "worker-a",
			ttlMs: 120_000,
			note: "editing",
			nowIso: T0,
		});
		expect(lock.tableId).toBe(tableId);

		expect(() =>
			concurrency.claimLock({
				tableId,
				nodeId,
				ownerId: "worker-b",
				nowIso: T0,
			}),
		).toThrowError(RowLockConflictError);

		const locksById = concurrency.listActiveLocks({
			tableId,
			nowIso: T0,
		});
		const locksByAlias = concurrency.listActiveLocks({
			tableId: tableIdentifier,
			nowIso: T0,
		});
		expect(locksByAlias).toEqual(locksById);
		expect(locksById).toMatchObject([{ tableId, ownerId: "worker-a" }]);

		const occupancy = concurrency.checkOccupancy({
			tableId: tableIdentifier,
			nodeId,
			actorId: "worker-b",
			properties: ["owner"],
			nowIso: T0,
		});
		expect(occupancy.violations[0]).toMatchObject({
			kind: "row-lock",
			tableId,
			holderId: "worker-a",
		});

		const commit = concurrency.commitWithVersionCheck({
			tableId: tableIdentifier,
			nodeId,
			expectedVersion: 0,
			actorId: "worker-a",
			properties: ["owner"],
			nowIso: T0,
		});
		expect(commit.version).toBe(1);
		expect(concurrency.getNodeRevision(nodeId)).toMatchObject({
			tableId,
			version: 1,
		});
		expect(
			concurrency.listRevisions(tableIdentifier),
		).toEqual(concurrency.listRevisions(tableId));
		expect(concurrency.listRevisions(tableId)).toMatchObject([
			{ nodeId, tableId, version: 1 },
		]);
		expect(
			concurrency.listChanges({ tableId: tableIdentifier }),
		).toEqual(concurrency.listChanges({ tableId }));
		expect(concurrency.listChanges({ tableId })).toMatchObject([
			{ tableId, nodeId, version: 1 },
		]);

		const heartbeat = concurrency.heartbeatLock({
			nodeId,
			ownerId: "worker-a",
			ttlMs: 60_000,
			nowIso: T1,
		});
		expect(heartbeat.tableId).toBe(tableId);
	});
});

describe("stored table key migration", () => {
	it("moves stored claim, plan, lock, revision, and change log keys to the canonical id and is idempotent", () => {
		const db = new Database(":memory:");
		const migrations = createDatabaseMigrations(
			EMBEDDED_INITIAL_SCHEMA_SQL,
		);
		applyDatabaseMigrations(
			db,
			migrations.filter((migration) => migration.version <= 14),
		);
		const seedConcurrency = new RowConcurrencyService(db);
		new AgentWorkspaceCrdtService(db, seedConcurrency).ensureSchema();
		const tableIdentifier = TABLE_IDENTIFIER;
		const insert = (sql: string, params: unknown[]) => db.run(sql, params);
		const tableResult = insert(
			`INSERT INTO tables (identifier, description) VALUES (?, ?)`,
			[tableIdentifier, "Table alias normalization"],
		);
		const tableId = String(tableResult.lastInsertRowid);
		const nodeResult = insert(
			`INSERT INTO nodes (table_id, content) VALUES (?, ?)`,
			[tableId, "n1"],
		);
		const nodeId = String(nodeResult.lastInsertRowid);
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
			CREATE INDEX idx_agent_workspace_claims_table_status
				ON agent_workspace_claims(table_id, status, expires_at);
			CREATE INDEX idx_agent_workspace_claims_node
				ON agent_workspace_claims(table_id, node_id, status);
			CREATE TABLE node_locks (
				node_id TEXT PRIMARY KEY,
				table_id TEXT NOT NULL,
				owner_id TEXT NOT NULL,
				acquired_at TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				note TEXT
			);
			CREATE INDEX idx_node_locks_table_expires
				ON node_locks(table_id, expires_at);
		`);

		insert(
			`INSERT INTO agent_workspace_claims (
				claim_id, table_id, node_id, agent_id, plan_id, properties_json,
				status, notice, metadata_json, handoff_summary, resulting_version,
				lamport, acquired_at, expires_at, updated_at, released_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL)`,
			[
				"clm-legacy-claim",
				tableIdentifier,
				nodeId,
				"agent-legacy",
				"plan-legacy",
				JSON.stringify(["owner"]),
				"claimed",
				"legacy claim",
				7,
				T0,
				FUTURE,
				T0,
			],
		);

		const insertIntent = (
			tableKey: string,
			node: string,
			planId: string,
			phase: string,
			notice: string,
			lamport: number,
		) =>
			insert(
				`INSERT INTO agent_crdt_intents (
					table_id, node_id, agent_id, plan_id, phase, target_properties_json,
					notice, value_json, lamport, hlc_ts, expires_at, deleted
				 ) VALUES (?, ?, 'agent-legacy', ?, ?, ?, ?, NULL, ?, ?, ?, 0)`,
				[
					tableKey,
					node,
					planId,
					phase,
					JSON.stringify(["owner"]),
					notice,
					lamport,
					T0,
					FUTURE,
				],
			);
		insertIntent(
			tableIdentifier,
			"legacy-plan-node",
			"plan-legacy",
			"planned",
			"legacy plan",
			1,
		);
		// Alias row wins the LWW join over the canonical row.
		insertIntent(
			tableId,
			"collision-alias-wins",
			"plan-collision",
			"claimed",
			"canonical older",
			2,
		);
		insertIntent(
			tableIdentifier,
			"collision-alias-wins",
			"plan-collision",
			"updating",
			"alias newer",
			3,
		);
		// Canonical row wins the LWW join over the alias row.
		insertIntent(
			tableId,
			"collision-canonical-wins",
			"plan-collision",
			"updating",
			"canonical newer",
			5,
		);
		insertIntent(
			tableIdentifier,
			"collision-canonical-wins",
			"plan-collision",
			"claimed",
			"alias older",
			4,
		);

		insert(
			`INSERT INTO node_locks (
				node_id, table_id, owner_id, acquired_at, expires_at, note
			 ) VALUES (?, ?, ?, ?, ?, ?)`,
			["legacy-lock-node", tableIdentifier, "owner-legacy", T0, FUTURE, "legacy lock"],
		);
		insert(
			`INSERT INTO node_locks (
				node_id, table_id, owner_id, acquired_at, expires_at, note
			 ) VALUES (?, ?, ?, ?, ?, ?)`,
			["ghost-lock-node", "ghost", "owner-ghost", T0, FUTURE, "unknown table"],
		);
		insert(
			`INSERT INTO node_revisions (
				node_id, table_id, version, updated_by, updated_at
			 ) VALUES (?, ?, ?, ?, ?)`,
			["legacy-rev-node", tableIdentifier, 4, "actor-legacy", T0],
		);
		insert(
			`INSERT INTO node_property_revisions (
				node_id, property_key, table_id, version, updated_at
			 ) VALUES (?, ?, ?, ?, ?)`,
			["legacy-rev-node", "owner", tableIdentifier, 4, T0],
		);
		insert(
			`INSERT INTO node_change_log (
				table_id, node_id, op, version, actor_id, changed_at, summary_json
			 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[tableIdentifier, "legacy-rev-node", "update", 4, "actor-legacy", T0, '{"legacy":true}'],
		);

		applyDatabaseMigrations(db, migrations);
		const legacyTableExists = (name: string) =>
			Boolean(
				db
					.query<{ name: string }, [string]>(
						`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
					)
					.get(name),
			);
		expect(legacyTableExists("agent_workspace_claims")).toBe(false);
		expect(legacyTableExists("node_locks")).toBe(false);

		const migratedConcurrency = new RowConcurrencyService(db);
		const migratedWorkspace = new AgentWorkspaceCrdtService(
			db,
			migratedConcurrency,
		);
		migratedWorkspace.ensureSchema();

		const distinctTableIds = (table: string) =>
			db
				.query<{ table_id: string }, []>(
					`SELECT DISTINCT table_id FROM ${table} ORDER BY table_id`,
				)
				.all()
				.map((row) => row.table_id);

		const distinctLeaseSpaces = (kind: "claim" | "lock") =>
			db
				.query<{ space: string }, [string]>(
					`SELECT DISTINCT space FROM leases WHERE kind = ? ORDER BY space`,
				)
				.all(kind)
				.map((row) => row.space);

		expect(distinctLeaseSpaces("claim")).toEqual([tableId]);
		expect(distinctTableIds("agent_crdt_intents")).toEqual([tableId]);
		expect(distinctTableIds("node_revisions")).toEqual([tableId]);
		expect(distinctTableIds("node_property_revisions")).toEqual([tableId]);
		expect(distinctTableIds("node_change_log")).toEqual([tableId]);
		expect(new Set(distinctLeaseSpaces("lock"))).toEqual(
			new Set([tableId, "ghost"]),
		);

		const intentsFor = (node: string) =>
			db
				.query<
					{
						table_id: string;
						phase: string;
						notice: string | null;
						lamport: number | bigint;
					},
					[string]
				>(
					`SELECT table_id, phase, notice, lamport FROM agent_crdt_intents
					 WHERE node_id = ?`,
				)
				.all(node);
		const aliasWins = intentsFor("collision-alias-wins");
		expect(aliasWins).toHaveLength(1);
		expect(aliasWins[0]).toMatchObject({
			table_id: tableId,
			phase: "updating",
			notice: "alias newer",
		});
		expect(Number(aliasWins[0]?.lamport)).toBe(3);
		const canonicalWins = intentsFor("collision-canonical-wins");
		expect(canonicalWins).toHaveLength(1);
		expect(canonicalWins[0]).toMatchObject({
			table_id: tableId,
			phase: "updating",
			notice: "canonical newer",
		});
		expect(Number(canonicalWins[0]?.lamport)).toBe(5);

		const claimsById = migratedWorkspace.listClaims({
			tableId,
			includeReleased: true,
			nowIso: T0,
		});
		expect(
			migratedWorkspace.listClaims({
				tableId: tableIdentifier,
				includeReleased: true,
				nowIso: T0,
			}),
		).toEqual(claimsById);
		expect(claimsById).toMatchObject([
			{ claimId: "clm-legacy-claim", tableId },
		]);

		expect(
			migratedConcurrency.listActiveLocks({
				tableId: tableIdentifier,
				nowIso: T0,
			}),
		).toEqual(
			migratedConcurrency.listActiveLocks({ tableId, nowIso: T0 }),
		);
		expect(
			migratedConcurrency.listRevisions(tableIdentifier),
		).toEqual(migratedConcurrency.listRevisions(tableId));
		expect(
			migratedConcurrency.listChanges({ tableId: tableIdentifier }),
		).toEqual(migratedConcurrency.listChanges({ tableId }));

		const snapshot = () => ({
			leases: db.query(`SELECT * FROM leases ORDER BY lease_id`).all(),
			intents: db
				.query(
					`SELECT * FROM agent_crdt_intents ORDER BY node_id, agent_id, plan_id`,
				)
				.all(),
			revisions: db
				.query(`SELECT * FROM node_revisions ORDER BY node_id`)
				.all(),
			propertyRevisions: db
				.query(
					`SELECT * FROM node_property_revisions ORDER BY node_id, property_key`,
				)
				.all(),
			changeLog: db
				.query(`SELECT * FROM node_change_log ORDER BY seq`)
				.all(),
		});
		const beforeSecondRun = snapshot();
		const secondConcurrency = new RowConcurrencyService(db);
		const secondWorkspace = new AgentWorkspaceCrdtService(
			db,
			secondConcurrency,
		);
		secondWorkspace.ensureSchema();
		migratedWorkspace.ensureSchema();
		expect(snapshot()).toEqual(beforeSecondRun);

		// Migrated services remain usable with either alias.
		expect(
			migratedWorkspace.listClaims({
				tableId: tableIdentifier,
				includeReleased: true,
				nowIso: T0,
			}),
		).toEqual(
			migratedWorkspace.listClaims({
				tableId,
				includeReleased: true,
				nowIso: T0,
			}),
		);
		expect(
			migratedConcurrency.listActiveLocks({
				tableId: tableIdentifier,
				nowIso: T0,
			}),
		).toEqual(
			migratedConcurrency.listActiveLocks({ tableId, nowIso: T0 }),
		);
		db.close();
	});
});

describe("canonical table keys in events", () => {
	it("matches events by their canonical table key", () => {
		const event = {
			type: "write" as const,
			tableId: "7",
			tableIdentifier: "tasks",
			nodeId: "n1",
			actorId: "alice",
			properties: ["owner"],
			outcome: "ok" as const,
			mode: "advisory" as const,
			holders: [],
		};
		expect(workspaceEventTableKeys(event)).toEqual(["7"]);
		expect(workspaceEventMatchesTable(event, new Set(["7"]))).toBe(true);
	});
});
