import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createTableRootScope,
	createTableRowScope,
} from "@/application/occupancy/core/index.js";
import {
	formatLeaseToken,
	generateClaimId,
	LEASE_EPOCH_STATE_TABLE,
	LeaseStore,
	LeaseTokenSyntaxError,
	parseLeaseToken,
	verifyLeaseToken,
	type LeaseToken,
} from "@/application/occupancy/store/index.js";
import type { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type {
	NodeWriteContext,
	NodeWriteOccupancyGuard,
} from "@/application/services/NodeWriteOccupancyGuard.js";
import {
	LeaseRequiredError,
	LeaseTokenInvalidError,
	OccupancyViolationError,
} from "@/application/services/OccupancyPolicy.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import { TableSchemaProjectionService } from "@/application/services/TableSchemaProjectionService.js";
import type { CreateAttributeUseCase } from "@/application/use-cases/attributes/CreateAttribute.js";
import type { CreateNodeUseCase } from "@/application/use-cases/nodes/CreateNode.js";
import type { CreateTableUseCase } from "@/application/use-cases/tables/CreateTable.js";
import type { IAttributeTypeRepository } from "@/domain/repositories/IAttributeTypeRepository.js";
import type { INodeAttributeRepository } from "@/domain/repositories/INodeAttributeRepository.js";
import type { AsyncLocalNodeWriteContext } from "@/infrastructure/concurrency/AsyncLocalNodeWriteContext.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import { GraphQLTokens } from "@/infrastructure/container/tokens/GraphQLTokens.js";
import { RepositoryTokens } from "@/infrastructure/container/tokens/RepositoryTokens.js";
import { UseCaseTokens } from "@/infrastructure/container/tokens/UseCaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import type { NodeMutations } from "@/presentation/graphql/mutations/NodeMutations.js";
import { handleConcurrencyRoute } from "@/presentation/http/routes/ConcurrencyRoutes.js";
import {
	LEASE_TOKEN_HEADER,
	readLeaseTokens,
	readNodeWriteContext,
} from "@/presentation/http/routes/OccupancyHttp.js";
import { handleWorkspaceRoute } from "@/presentation/http/routes/WorkspaceRoutes.js";

const T0 = "2030-01-01T00:00:00.000Z";
const T1 = "2030-01-01T00:00:10.000Z";
const T2 = "2030-01-01T00:05:00.000Z";
const T_PAST = "2020-01-01T00:00:00.000Z";
const T_FUTURE = "2099-01-01T00:00:00.000Z";
const TABLE_IDENTIFIER = "fencing-tasks";

const containers = new Set<DIContainer>();
const tempDirectories = new Set<string>();

interface EnvIds {
	tableId: string;
	tableIdentifier: string;
	nodeId: string;
	ownerAttrId: string;
	summaryAttrId: string;
}

interface TestEnv extends EnvIds {
	container: DIContainer;
	db: ISqliteDatabase;
	workspace: AgentWorkspaceCrdtService;
	concurrency: RowConcurrencyService;
	leaseStore: LeaseStore;
	guard: NodeWriteOccupancyGuard;
	contexts: AsyncLocalNodeWriteContext;
	nodeMutations: NodeMutations;
	nodeAttributeRepo: INodeAttributeRepository;
}

function captureError(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("Expected function to throw");
}

function expectLeaseTokenInvalid(
	run: () => unknown,
	reason?: string,
): LeaseTokenInvalidError {
	const error = captureError(run);
	expect(error).toBeInstanceOf(LeaseTokenInvalidError);
	const tokenError = error as LeaseTokenInvalidError;
	expect(tokenError.code).toBe("LEASE_TOKEN_INVALID");
	expect(tokenError.statusCode).toBe(409);
	expect(tokenError.details).toMatchObject({
		claimId: expect.any(String),
		epoch: expect.any(Number),
	});
	if (reason !== undefined) {
		expect(tokenError.reason).toBe(reason);
		expect(tokenError.details.reason).toBe(reason);
	}
	return tokenError;
}

function expectLeaseRequired(run: () => unknown): LeaseRequiredError {
	const error = captureError(run);
	expect(error).toBeInstanceOf(LeaseRequiredError);
	expect((error as LeaseRequiredError).code).toBe("LEASE_REQUIRED");
	expect((error as LeaseRequiredError).statusCode).toBe(409);
	return error as LeaseRequiredError;
}

async function openContainer(databasePath?: string): Promise<DIContainer> {
	const container = await createTestContainer(
		databasePath ? { databasePath } : {},
	);
	containers.add(container);
	return container;
}

async function resolveEnvServices(container: DIContainer) {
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
	const guard = await container.resolve<NodeWriteOccupancyGuard>(
		CommonTokens.NODE_WRITE_OCCUPANCY_GUARD,
	);
	const contexts = await container.resolve<AsyncLocalNodeWriteContext>(
		CommonTokens.NODE_WRITE_CONTEXT,
	);
	const nodeMutations = await container.resolve<NodeMutations>(
		GraphQLTokens.NODE_MUTATIONS,
	);
	const nodeAttributeRepo = await container.resolve<INodeAttributeRepository>(
		RepositoryTokens.NODE_ATTRIBUTE_REPOSITORY,
	);
	workspace.ensureSchema();
	return {
		db,
		workspace,
		concurrency,
		leaseStore,
		guard,
		contexts,
		nodeMutations,
		nodeAttributeRepo,
	};
}

async function createEnv(): Promise<TestEnv> {
	const container = await openContainer();
	const createTable = await container.resolve<CreateTableUseCase>(
		UseCaseTokens.CREATE_TABLE_USE_CASE,
	);
	const createAttribute = await container.resolve<CreateAttributeUseCase>(
		UseCaseTokens.CREATE_ATTRIBUTE_USE_CASE,
	);
	const createNode = await container.resolve<CreateNodeUseCase>(
		UseCaseTokens.CREATE_NODE_USE_CASE,
	);
	const attributeTypes = await container.resolve<IAttributeTypeRepository>(
		RepositoryTokens.ATTRIBUTE_TYPE_REPOSITORY,
	);
	const stringType = await attributeTypes.findByIdentifier("string");
	if (!stringType) throw new Error("Expected the built-in string type");

	const { table } = await createTable.execute({
		identifier: TABLE_IDENTIFIER,
		description: "Lease fencing test table",
	});
	const { attribute: owner } = await createAttribute.execute({
		tableId: table.id,
		identifier: "owner",
		attributeTypeId: stringType.getId(),
		isRequired: false,
	});
	const { attribute: summary } = await createAttribute.execute({
		tableId: table.id,
		identifier: "summary",
		attributeTypeId: stringType.getId(),
		isRequired: false,
	});
	const { node } = await createNode.execute({
		tableId: table.id,
		content: "fencing-node",
		attributes: { owner: "nobody", summary: "draft" },
	});
	const services = await resolveEnvServices(container);
	return {
		container,
		...services,
		tableId: table.id,
		tableIdentifier: TABLE_IDENTIFIER,
		nodeId: node.id,
		ownerAttrId: owner.id,
		summaryAttrId: summary.id,
	};
}

async function reopenEnv(
	databasePath: string,
	ids: EnvIds,
): Promise<TestEnv> {
	const container = await openContainer(databasePath);
	const services = await resolveEnvServices(container);
	return { container, ...services, ...ids };
}

async function disposeEnv(env: TestEnv): Promise<void> {
	if (!containers.delete(env.container)) return;
	await env.container.dispose();
}

async function writeSummary(
	env: TestEnv,
	value: string,
): Promise<{ success: boolean; errors?: Array<{ code?: string }> }> {
	return (await env.nodeMutations.updateNodeAttributeValue(
		{},
		{ nodeId: env.nodeId, attributeId: env.summaryAttrId, value },
	)) as { success: boolean; errors?: Array<{ code?: string }> };
}

async function storedSummary(env: TestEnv): Promise<string | undefined> {
	const stored = await env.nodeAttributeRepo.findByNodeIdAndAttributeId(
		env.nodeId,
		env.summaryAttrId,
	);
	return stored?.getValue();
}

function writeContext(
	actorId: string | null,
	occupancy: "advisory" | "enforce" | undefined,
	leaseTokens?: readonly LeaseToken[],
): NodeWriteContext {
	return {
		actorId,
		occupancy,
		reports: [],
		...(leaseTokens !== undefined ? { leaseTokens } : {}),
	};
}

async function invokeConcurrency(
	service: RowConcurrencyService,
	path: string,
	body: Record<string, unknown>,
	headers: HeadersInit = {},
): Promise<{ status: number; payload: Record<string, unknown> }> {
	const request = new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	const response = await handleConcurrencyRoute(
		request,
		new URL(request.url),
		service,
	);
	if (!response) throw new Error(`No route handled ${path}`);
	return {
		status: response.status,
		payload: (await response.json()) as Record<string, unknown>,
	};
}

async function invokeWorkspace(
	service: AgentWorkspaceCrdtService,
	path: string,
	body: Record<string, unknown>,
	headers: HeadersInit = {},
): Promise<{ status: number; payload: Record<string, unknown> }> {
	const request = new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	const response = await handleWorkspaceRoute(
		request,
		new URL(request.url),
		service,
	);
	if (!response) throw new Error(`No route handled ${path}`);
	return {
		status: response.status,
		payload: (await response.json()) as Record<string, unknown>,
	};
}

beforeEach(() => {
	TableSchemaProjectionService.clearCache();
});

afterEach(async () => {
	TableSchemaProjectionService.clearCache();
	for (const container of containers) {
		await container.dispose();
	}
	containers.clear();
	for (const directory of tempDirectories) {
		rmSync(directory, { recursive: true, force: true });
	}
	tempDirectories.clear();
});

describe("fencing token syntax and transport", () => {
	it("parses and formats <claimId>:<epoch> and rejects malformed syntax with VALIDATION_ERROR", () => {
		const token = parseLeaseToken("clm-abc_123:42");
		expect(token).toEqual({ claimId: "clm-abc_123", epoch: 42 });
		expect(formatLeaseToken(token)).toBe("clm-abc_123:42");
		expect(formatLeaseToken({ claimId: "clm-b", epoch: 7 })).toBe(
			"clm-b:7",
		);

		for (const raw of [
			"bad",
			"abc:notanint",
			"abc:0",
			"abc:-1",
			"abc:1.5",
			"a:b:1",
			"abc:01",
			"",
		]) {
			const error = captureError(() => parseLeaseToken(raw));
			expect(error).toBeInstanceOf(LeaseTokenSyntaxError);
			expect((error as LeaseTokenSyntaxError).code).toBe(
				"VALIDATION_ERROR",
			);
		}
		expect(() =>
			verifyLeaseToken("abc:1", {
				leaseId: "abc",
				epoch: 1,
				status: "claimed",
				expiresAt: T_FUTURE,
				holderSubjectId: null,
				holderAgentId: "alice",
				metadata: null,
				scope: createTableRowScope("t", "N", ["summary"]),
			}),
		).not.toThrow();
	});

	it("merges repeated/comma-separated headers and body leaseTokens as a union", () => {
		const headers = new Headers();
		headers.append(LEASE_TOKEN_HEADER, "clm-a:1");
		headers.append(LEASE_TOKEN_HEADER, "clm-b:2, clm-c:3");
		const request = new Request("http://localhost/write", {
			method: "POST",
			headers,
		});
		const parsed = readLeaseTokens(request, {
			leaseTokens: [
				{ claimId: "clm-b", epoch: 2 },
				{ claimId: "clm-d", epoch: 4 },
			],
		});
		expect(parsed).toEqual({
			ok: true,
			value: [
				{ claimId: "clm-a", epoch: 1 },
				{ claimId: "clm-b", epoch: 2 },
				{ claimId: "clm-c", epoch: 3 },
				{ claimId: "clm-d", epoch: 4 },
			],
		});

		for (const raw of ["bad", "abc:notanint", "abc:0", "a:b:1"]) {
			const malformed = new Request("http://localhost/write", {
				method: "POST",
				headers: { [LEASE_TOKEN_HEADER]: raw },
			});
			const result = readLeaseTokens(malformed, {});
			expect(result.ok).toBe(false);
			expect(readNodeWriteContext(malformed).ok).toBe(false);
		}
		const badBody = readLeaseTokens(
			new Request("http://localhost/write", { method: "POST" }),
			{ leaseTokens: [{ claimId: "abc", epoch: 0 }] },
		);
		expect(badBody.ok).toBe(false);
	});

	it("returns 400 VALIDATION_ERROR for malformed tokens on workspace and concurrency routes", async () => {
		const env = await createEnv();
		const claim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-a",
			properties: ["summary"],
			nowIso: T0,
		});
		for (const raw of ["bad", "abc:notanint", "abc:0", "a:b:1"]) {
			const commit = await invokeConcurrency(
				env.concurrency,
				"/api/concurrency/commit",
				{
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["summary"],
					actorId: "alice",
				},
				{ [LEASE_TOKEN_HEADER]: raw },
			);
			expect(commit.status).toBe(400);
			expect(commit.payload.code).toBe("VALIDATION_ERROR");

			const heartbeat = await invokeWorkspace(
				env.workspace,
				"/api/workspace/heartbeat",
				{
					claimId: claim.claim.claimId,
					agentId: "alice",
				},
				{ [LEASE_TOKEN_HEADER]: raw },
			);
			expect(heartbeat.status).toBe(400);
			expect(heartbeat.payload.code).toBe("VALIDATION_ERROR");

			const update = await invokeWorkspace(
				env.workspace,
				"/api/workspace/update",
				{
					claimId: claim.claim.claimId,
					agentId: "alice",
				},
				{ [LEASE_TOKEN_HEADER]: raw },
			);
			expect(update.status).toBe(400);
			expect(update.payload.code).toBe("VALIDATION_ERROR");
		}
		const badBody = await invokeWorkspace(
			env.workspace,
			"/api/workspace/update",
			{
				claimId: claim.claim.claimId,
				agentId: "alice",
				leaseTokens: [{ claimId: "abc", epoch: 0 }],
			},
		);
		expect(badBody.status).toBe(400);
		expect(badBody.payload.code).toBe("VALIDATION_ERROR");
	});
});

describe("persistent monotonic epoch counter (Q8)", () => {
	it("persists the high-water mark across reopen and never reuses released or deleted epochs", async () => {
		const directory = mkdtempSync(join(tmpdir(), "bgdb-fencing-"));
		tempDirectories.add(directory);
		const databasePath = join(directory, "fencing.sqlite");

		// File-backed container: create the real fixture in the temp database.
		const container = await openContainer(databasePath);
		const createTable = await container.resolve<CreateTableUseCase>(
			UseCaseTokens.CREATE_TABLE_USE_CASE,
		);
		const createNode = await container.resolve<CreateNodeUseCase>(
			UseCaseTokens.CREATE_NODE_USE_CASE,
		);
		const { table } = await createTable.execute({
			identifier: TABLE_IDENTIFIER,
			description: "Restart epoch persistence",
		});
		const { node } = await createNode.execute({
			tableId: table.id,
			content: "restart-node",
		});
		const services = await resolveEnvServices(container);
		const ids: EnvIds = {
			tableId: table.id,
			tableIdentifier: TABLE_IDENTIFIER,
			nodeId: node.id,
			ownerAttrId: "",
			summaryAttrId: "",
		};
		const env1: TestEnv = { container, ...services, ...ids };
		expect(
			env1.db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
				)
				.get(LEASE_EPOCH_STATE_TABLE),
		).not.toBeNull();

		const c1 = env1.workspace.claimWorkspace({
			tableId: env1.tableId,
			nodeId: env1.nodeId,
			agentId: "agent-a",
			planId: "plan-1",
			properties: ["*"],
			nowIso: T0,
		});
		expect(c1.epoch).toBeGreaterThan(0);
		const l1 = env1.concurrency.claimLock({
			tableId: env1.tableId,
			nodeId: env1.nodeId,
			ownerId: "agent-a",
			nowIso: T1,
		});
		expect(l1.epoch).toBeGreaterThan(c1.epoch);
		const highWater = env1.leaseStore.getEpochHighWaterMark();
		expect(highWater).toBeGreaterThanOrEqual(l1.epoch);

		// Release and delete rows; the counter must not move backwards.
		env1.concurrency.releaseLock({
			nodeId: env1.nodeId,
			ownerId: "agent-a",
		});
		env1.db.run(`DELETE FROM leases`);
		expect(env1.leaseStore.getEpochHighWaterMark()).toBeGreaterThanOrEqual(
			highWater,
		);
		const bumped = env1.leaseStore.allocateEpoch();
		expect(bumped).toBeGreaterThan(highWater);

		await disposeEnv(env1);
		const env2 = await reopenEnv(databasePath, ids);
		expect(env2.leaseStore.getEpochHighWaterMark()).toBeGreaterThanOrEqual(
			bumped,
		);
		const c2 = env2.workspace.claimWorkspace({
			tableId: env2.tableId,
			nodeId: env2.nodeId,
			agentId: "agent-a",
			planId: "plan-2",
			properties: ["*"],
			nowIso: T2,
		});
		expect(c2.epoch).toBeGreaterThan(bumped);
		expect(c2.epoch).not.toBe(c1.epoch);
		expect(c2.claim.claimId).not.toBe(c1.claim.claimId);
	});

	it("initializes the epoch counter from existing lease rows with higher epochs", async () => {
		const env = await createEnv();
		env.leaseStore.upsertLease({
			leaseId: "clm-legacy-high",
			kind: "claim",
			space: env.tableId,
			path: [env.nodeId],
			depth: "self",
			facets: ["summary"],
			holderAgentId: "legacy",
			status: "claimed",
			expiresAt: T_FUTURE,
			acquiredAt: T0,
			epoch: 77,
		});
		const freshStore = new LeaseStore(env.db);
		freshStore.ensureSchema();
		freshStore.ensureSchema();
		expect(freshStore.getEpochHighWaterMark()).toBeGreaterThanOrEqual(77);
		expect(env.leaseStore.allocateEpoch()).toBeGreaterThan(77);
		const next = env.leaseStore.allocateEpoch();
		expect(next).toBeGreaterThan(77);
		expect(next).not.toBe(77);
	});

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
		expect(files).toContain("FencingToken.ts");
		expect(files).toContain("index.ts");
		for (const file of files) {
			const source = readFileSync(join(storeDirectory, file), "utf8");
			expect(
				source,
				`${file} must not import a node:* builtin`,
			).not.toMatch(
				/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']node:/,
			);
			expect(source, `${file} must not mention node:*`).not.toMatch(
				/["']node:[^"']+["']/,
			);
		}
	});
});

describe("same-agent overlapping re-claim supersedes old leases (Q3)", () => {
	it("supersedes an overlapping own claim and fences its token as superseded", async () => {
		const env = await createEnv();
		const first = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-1",
			properties: ["summary"],
			nowIso: T0,
		});
		expect(first.epoch).toBeGreaterThan(0);
		expect(first.leaseToken).toBe(
			`${first.claim.claimId}:${first.epoch}`,
		);
		expect(first.claim.epoch).toBe(first.epoch);
		expect(first.claim.leaseToken).toBe(first.leaseToken);
		expect(parseLeaseToken(first.leaseToken)).toEqual({
			claimId: first.claim.claimId,
			epoch: first.epoch,
		});

		const second = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-2",
			properties: ["summary", "owner"],
			nowIso: T1,
		});
		expect(second.claim.claimId).not.toBe(first.claim.claimId);
		expect(second.epoch).toBeGreaterThan(first.epoch);
		expect(second.leaseToken).toBe(
			`${second.claim.claimId}:${second.epoch}`,
		);

		const oldLease = env.leaseStore.getLease(first.claim.claimId);
		expect(oldLease?.status).toBe("aborted");
		expect(oldLease?.metadata?.superseded).toBe(true);
		expect(
			env.leaseStore.verifyLeaseToken(first.leaseToken, {
				nowIso: T1,
				holderAgentId: "alice",
			}),
		).toMatchObject({ valid: false, reason: "superseded" });

		expectLeaseTokenInvalid(
			() =>
				env.workspace.heartbeatClaim({
					claimId: first.claim.claimId,
					agentId: "alice",
					leaseTokens: [first.leaseToken],
					nowIso: T1,
				}),
			"superseded",
		);
		const report = env.concurrency.checkOccupancy({
			nodeId: env.nodeId,
			tableId: env.tableId,
			actorId: "alice",
			properties: ["summary"],
			leaseTokens: [first.leaseToken],
			nowIso: T1,
		});
		expect(report).toMatchObject({
			allowed: false,
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			leaseTokenError: {
				reason: "superseded",
				claimId: first.claim.claimId,
				epoch: first.epoch,
			},
		});
	});

	it("issues a new claimId and higher epoch when a lock reclaims its own range", async () => {
		const env = await createEnv();
		const lock1 = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "worker-a",
			note: "first",
			nowIso: T0,
		});
		const lock2 = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "worker-a",
			note: "second",
			nowIso: T1,
		});
		expect(lock2.claimId).not.toBe(lock1.claimId);
		expect(lock2.epoch).toBeGreaterThan(lock1.epoch);
		expect(lock2.note).toBe("second");
		expect(
			env.leaseStore.verifyLeaseToken(lock1.leaseToken, {
				nowIso: T1,
				holderAgentId: "worker-a",
			}),
		).toMatchObject({ valid: false, reason: "superseded" });
		expect(env.concurrency.listActiveLocks({ nowIso: T1 })).toHaveLength(1);
		expect(env.concurrency.listActiveLocks({ nowIso: T1 })[0]?.ownerId).toBe(
			"worker-a",
		);
		// Lock acquisition is mode-independent and must still reject foreign owners.
		const conflict = captureError(() =>
			env.concurrency.claimLock({
				tableId: env.tableId,
				nodeId: env.nodeId,
				ownerId: "worker-b",
				nowIso: T1,
			}),
		);
		expect(conflict).not.toBeInstanceOf(LeaseTokenInvalidError);

		const httpClaim = await invokeConcurrency(
			env.concurrency,
			"/api/concurrency/claim",
			{
				nodeId: "http-lock-node",
				tableId: env.tableId,
				ownerId: "http-owner",
			},
		);
		expect(httpClaim.status).toBe(200);
		expect(httpClaim.payload.data).toMatchObject({
			claimId: expect.any(String),
			epoch: expect.any(Number),
			leaseToken: expect.any(String),
		});
	});
});

describe("token verification failures (A2-a, A2-b)", () => {
	it("rejects an expired token with reason expired in both advisory and enforce", async () => {
		const env = await createEnv();
		const expired = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-expired",
			properties: ["summary"],
			ttlMs: 1_000,
			nowIso: T_PAST,
		});
		for (const mode of ["advisory", "enforce"] as const) {
			expectLeaseTokenInvalid(
				() =>
					env.concurrency.commitWithVersionCheck({
						nodeId: env.nodeId,
						tableId: env.tableId,
						properties: ["summary"],
						actorId: "alice",
						occupancy: mode,
						leaseTokens: [expired.leaseToken],
						nowIso: T0,
					}),
				"expired",
			);
			const report = env.concurrency.checkOccupancy({
				nodeId: env.nodeId,
				tableId: env.tableId,
				actorId: "alice",
				properties: ["summary"],
				occupancy: mode,
				leaseTokens: [expired.leaseToken],
				nowIso: T0,
			});
			expect(report).toMatchObject({
				mode,
				allowed: false,
				decision: "deny",
				reason: "LEASE_TOKEN_INVALID",
				leaseTokenError: { reason: "expired" },
			});

			const http = await invokeConcurrency(
				env.concurrency,
				"/api/concurrency/commit",
				{
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["summary"],
					actorId: "alice",
					occupancy: mode,
				},
				{ [LEASE_TOKEN_HEADER]: expired.leaseToken },
			);
			expect(http.status).toBe(409);
			expect(http.payload.code).toBe("LEASE_TOKEN_INVALID");
			expect(http.payload.details).toMatchObject({
				reason: "expired",
				claimId: expired.claim.claimId,
				epoch: expired.epoch,
			});
		}

		const context = writeContext("alice", "advisory", [
			{
				claimId: expired.claim.claimId,
				epoch: expired.epoch,
			},
		]);
		const result = await env.contexts.run(context, () =>
			writeSummary(env, "blocked by expired token"),
		);
		expect(result.success).toBe(false);
		expect(result.errors?.[0]?.code).toBe("LEASE_TOKEN_INVALID");
		expect(await storedSummary(env)).toBe("draft");
	});

	it("fences an expired lease reclaimed by another agent", async () => {
		const env = await createEnv();
		const old = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-old",
			properties: ["summary"],
			ttlMs: 1_000,
			nowIso: T_PAST,
		});
		const takeover = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "bob",
			planId: "plan-new",
			properties: ["summary"],
			nowIso: T0,
		});
		expect(takeover.claim.claimId).not.toBe(old.claim.claimId);
		expect(env.leaseStore.getLease(old.claim.claimId)?.status).toBe(
			"expired",
		);

		for (const mode of ["advisory", "enforce"] as const) {
			for (const actorId of ["alice", "bob"]) {
				const error = expectLeaseTokenInvalid(
					() =>
						env.concurrency.commitWithVersionCheck({
							nodeId: env.nodeId,
							tableId: env.tableId,
							properties: ["summary"],
							actorId,
							occupancy: mode,
							leaseTokens: [old.leaseToken],
							nowIso: T0,
						}),
				);
				expect(["expired", "owner_mismatch", "superseded"]).toContain(
					error.reason,
				);
			}
			const check = env.concurrency.checkOccupancy({
				nodeId: env.nodeId,
				tableId: env.tableId,
				actorId: "alice",
				properties: ["summary"],
				occupancy: mode,
				leaseTokens: [old.leaseToken],
				nowIso: T0,
			});
			expect(check).toMatchObject({
				allowed: false,
				decision: "deny",
				reason: "LEASE_TOKEN_INVALID",
			});
		}

		const oldLock = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "locker-a",
			ttlMs: 1_000,
			nowIso: T_PAST,
		});
		const newLock = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "locker-b",
			ttlMs: 60_000,
			nowIso: T0,
		});
		expect(newLock.epoch).toBeGreaterThan(oldLock.epoch);
		expect(
			env.leaseStore.verifyLeaseToken(oldLock.leaseToken, {
				nowIso: T0,
				holderAgentId: "locker-a",
			}),
		).toMatchObject({ valid: false, reason: "expired" });
	});

	it("rejects unknown and forged tokens with reason unknown", async () => {
		const env = await createEnv();
		const claim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-a",
			properties: ["summary"],
			nowIso: T0,
		});
		const highWater = env.leaseStore.getEpochHighWaterMark();
		const forgedHighEpoch = `${claim.claim.claimId}:${highWater + 10}`;
		const bogusClaim = "clm-doesnotexist:1";
		const counterfeitGrantEpoch = `${claim.claim.claimId}:${claim.epoch + 1}`;

		for (const token of [
			forgedHighEpoch,
			bogusClaim,
			counterfeitGrantEpoch,
		]) {
			expectLeaseTokenInvalid(
				() =>
					env.concurrency.commitWithVersionCheck({
						nodeId: env.nodeId,
						tableId: env.tableId,
						properties: ["summary"],
						actorId: "alice",
						leaseTokens: [token],
						nowIso: T1,
					}),
				"unknown",
			);
		}
		const report = env.concurrency.checkOccupancy({
			nodeId: env.nodeId,
			tableId: env.tableId,
			actorId: "alice",
			properties: ["summary"],
			leaseTokens: [forgedHighEpoch],
			nowIso: T1,
		});
		expect(report).toMatchObject({
			allowed: false,
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			leaseTokenError: { reason: "unknown" },
		});
	});

	it("rejects completed, aborted, and released tokens with reason inactive", async () => {
		const env = await createEnv();
		const completed = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-complete",
			properties: ["summary"],
			nowIso: T0,
		});
		const completedDone = env.workspace.completeWorkspace({
			claimId: completed.claim.claimId,
			agentId: "alice",
			handoffSummary: "done",
			nowIso: T1,
		});
		expect(completedDone.epoch).toBe(completed.epoch);
		expect(
			env.leaseStore.verifyLeaseToken(completed.leaseToken, {
				nowIso: T1,
				holderAgentId: "alice",
			}),
		).toMatchObject({ valid: false, reason: "inactive" });
		expectLeaseTokenInvalid(
			() =>
				env.concurrency.commitWithVersionCheck({
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["summary"],
					actorId: "alice",
					leaseTokens: [completed.leaseToken],
					nowIso: T1,
				}),
			"inactive",
		);

		const aborted = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-abort",
			properties: ["owner"],
			nowIso: T0,
		});
		env.workspace.abortWorkspace({
			claimId: aborted.claim.claimId,
			agentId: "alice",
			nowIso: T1,
		});
		expectLeaseTokenInvalid(
			() =>
				env.workspace.updateWorkspace({
					claimId: aborted.claim.claimId,
					agentId: "alice",
					leaseTokens: [aborted.leaseToken],
					nowIso: T1,
				}),
			"inactive",
		);
		expect(
			env.leaseStore.verifyLeaseToken(aborted.leaseToken, {
				nowIso: T1,
				holderAgentId: "alice",
			}),
		).toMatchObject({ valid: false, reason: "inactive" });

		const locked = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "locker",
			nowIso: T0,
		});
		env.concurrency.releaseLock({
			nodeId: env.nodeId,
			ownerId: "locker",
		});
		expect(
			env.leaseStore.verifyLeaseToken(locked.leaseToken, {
				nowIso: T1,
				holderAgentId: "locker",
			}),
		).toMatchObject({ valid: false, reason: "inactive" });
		expectLeaseTokenInvalid(
			() =>
				env.concurrency.commitWithVersionCheck({
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["summary"],
					actorId: "locker",
					leaseTokens: [locked.leaseToken],
					nowIso: T1,
				}),
			"inactive",
		);
	});

	it("rejects a valid token presented by another owner with reason owner_mismatch", async () => {
		const env = await createEnv();
		const claim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-alice",
			properties: ["summary"],
			nowIso: T0,
		});
		for (const mode of ["advisory", "enforce"] as const) {
			expectLeaseTokenInvalid(
				() =>
					env.concurrency.commitWithVersionCheck({
						nodeId: env.nodeId,
						tableId: env.tableId,
						properties: ["summary"],
						actorId: "bob",
						occupancy: mode,
						leaseTokens: [claim.leaseToken],
						nowIso: T1,
					}),
				"owner_mismatch",
			);
			const check = env.concurrency.checkOccupancy({
				nodeId: env.nodeId,
				tableId: env.tableId,
				actorId: "bob",
				properties: ["summary"],
				occupancy: mode,
				leaseTokens: [claim.leaseToken],
				nowIso: T1,
			});
			expect(check).toMatchObject({
				mode,
				allowed: false,
				decision: "deny",
				reason: "LEASE_TOKEN_INVALID",
				leaseTokenError: { reason: "owner_mismatch" },
			});
		}
		expectLeaseTokenInvalid(
			() =>
				env.workspace.heartbeatClaim({
					claimId: claim.claim.claimId,
					agentId: "bob",
					leaseTokens: [claim.leaseToken],
					nowIso: T1,
				}),
			"owner_mismatch",
		);
		const context = writeContext("bob", "advisory", [
			{ claimId: claim.claim.claimId, epoch: claim.epoch },
		]);
		const result = await env.contexts.run(context, () =>
			writeSummary(env, "stolen token"),
		);
		expect(result.success).toBe(false);
		expect(result.errors?.[0]?.code).toBe("LEASE_TOKEN_INVALID");
		expect(await storedSummary(env)).toBe("draft");
	});

	it("keeps untokened advisory/enforce behavior while rejecting explicitly presented bad tokens in advisory", async () => {
		const env = await createEnv();
		const claim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-a",
			properties: ["summary"],
			nowIso: T0,
		});
		const untokenedAdvisory = env.concurrency.commitWithVersionCheck({
			nodeId: env.nodeId,
			tableId: env.tableId,
			properties: ["summary"],
			actorId: "bob",
			occupancy: "advisory",
			nowIso: T1,
		});
		expect(untokenedAdvisory.occupancy.allowed).toBe(true);
		expect(
			untokenedAdvisory.occupancy.violations.map((v) => v.holderId),
		).toEqual(["alice"]);

		const untokenedEnforce = captureError(() =>
			env.concurrency.commitWithVersionCheck({
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "bob",
				occupancy: "enforce",
				nowIso: T1,
			}),
		);
		expect(untokenedEnforce).toBeInstanceOf(OccupancyViolationError);

		// Free scope untokened writes stay allowed in both modes.
		for (const mode of ["advisory", "enforce"] as const) {
			const free = env.concurrency.commitWithVersionCheck({
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["owner"],
				actorId: "bob",
				occupancy: mode,
				nowIso: T1,
			});
			expect(free.occupancy.allowed).toBe(true);
		}

		// A2-b: a stale presented token is rejected even in advisory mode.
		expectLeaseTokenInvalid(
			() =>
				env.concurrency.commitWithVersionCheck({
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["summary"],
					actorId: "alice",
					occupancy: "advisory",
					leaseTokens: [`${claim.claim.claimId}:${claim.epoch + 50}`],
					nowIso: T1,
				}),
			"unknown",
		);

		// Untokened raw write keeps advisory warn / enforce block behavior.
		const advisoryContext = writeContext("bob", "advisory");
		expect(
			(await env.contexts.run(advisoryContext, () =>
				writeSummary(env, "advisory untokened"),
			)).success,
		).toBe(true);
		expect(advisoryContext.reports[0]?.allowed).toBe(true);

		const enforceContext = writeContext("bob", "enforce");
		const blocked = await env.contexts.run(enforceContext, () =>
			writeSummary(env, "enforce untokened"),
		);
		expect(blocked.success).toBe(false);
		expect(blocked.errors?.[0]?.code).toBe("OCCUPANCY_VIOLATION");
	});
});

describe("Q11 lifecycle transition compatibility", () => {
	it("accepts claimId alone and returns epoch while fenced tokens stay strict", async () => {
		const env = await createEnv();
		const claim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-a",
			properties: ["summary"],
			nowIso: T0,
		});
		const heartbeat = env.workspace.heartbeatClaim({
			claimId: claim.claim.claimId,
			agentId: "alice",
			ttlMs: 120_000,
			nowIso: T1,
		});
		expect(heartbeat.epoch).toBe(claim.epoch);
		expect(heartbeat.leaseToken).toBe(claim.leaseToken);
		expect(heartbeat.epoch).toBeGreaterThan(0);

		const update = env.workspace.updateWorkspace({
			claimId: claim.claim.claimId,
			agentId: "alice",
			nowIso: T1,
		});
		expect(update.epoch).toBe(claim.epoch);
		expect(update.leaseToken).toBe(claim.leaseToken);
		expect(update.claim.epoch).toBe(claim.epoch);

		const withToken = env.workspace.heartbeatClaim({
			claimId: claim.claim.claimId,
			agentId: "alice",
			leaseTokens: [claim.leaseToken],
			nowIso: T1,
		});
		expect(withToken.epoch).toBe(claim.epoch);

		const completed = env.workspace.completeWorkspace({
			claimId: claim.claim.claimId,
			agentId: "alice",
			handoffSummary: "done",
			nowIso: T1,
		});
		expect(completed.epoch).toBe(claim.epoch);
		expect(completed.leaseToken).toBe(claim.leaseToken);
		expect(completed.claim.status).toBe("completed");

		const second = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-b",
			properties: ["summary"],
			nowIso: T0,
		});
		const aborted = env.workspace.abortWorkspace({
			claimId: second.claim.claimId,
			agentId: "alice",
			nowIso: T1,
		});
		expect(aborted.epoch).toBe(second.epoch);
		expect(aborted.leaseToken).toBe(second.leaseToken);

		// Stale token after same-agent supersede fails strictly.
		const latest = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-c",
			properties: ["summary"],
			nowIso: T1,
		});
		expectLeaseTokenInvalid(
			() =>
				env.workspace.heartbeatClaim({
					claimId: latest.claim.claimId,
					agentId: "alice",
					leaseTokens: [second.leaseToken],
					nowIso: T2,
				}),
			"inactive",
		);
		expectLeaseTokenInvalid(
			() =>
				env.workspace.updateWorkspace({
					claimId: latest.claim.claimId,
					agentId: "alice",
					leaseTokens: [`${latest.claim.claimId}:${latest.epoch + 1}`],
					nowIso: T2,
				}),
			"unknown",
		);

		const heartbeatRoute = await invokeWorkspace(
			env.workspace,
			"/api/workspace/heartbeat",
			{
				claimId: latest.claim.claimId,
				agentId: "alice",
			},
		);
		expect(heartbeatRoute.status).toBe(200);
		expect(heartbeatRoute.payload.data).toMatchObject({
			claimId: latest.claim.claimId,
			epoch: latest.epoch,
			leaseToken: latest.leaseToken,
		});

		const staleRoute = await invokeWorkspace(
			env.workspace,
			"/api/workspace/abort",
			{
				claimId: latest.claim.claimId,
				agentId: "alice",
				leaseTokens: [second.leaseToken],
			},
		);
		expect(staleRoute.status).toBe(409);
		expect(staleRoute.payload.code).toBe("LEASE_TOKEN_INVALID");
		expect(staleRoute.payload.details).toMatchObject({ reason: "inactive" });

		const completeRoute = await invokeWorkspace(
			env.workspace,
			"/api/workspace/complete",
			{
				claimId: latest.claim.claimId,
				agentId: "alice",
				handoffSummary: "done",
				leaseTokens: [latest.leaseToken],
			},
		);
		expect(completeRoute.status).toBe(200);
		expect(completeRoute.payload.data).toMatchObject({
			epoch: latest.epoch,
			leaseToken: latest.leaseToken,
		});
	});
});

describe("table lock and rows facet token coverage (Q18)", () => {
	it("covers row commits with a table lock token and checks tokens in the write transaction", async () => {
		const env = await createEnv();
		const lock = env.concurrency.claimTableLock({
			tableId: env.tableId,
			ownerId: "taylor",
			ttlMs: 60_000,
			nowIso: T0,
		});
		expect(lock.claimId).toBeTruthy();
		expect(lock.epoch).toBeGreaterThan(0);
		expect(lock.leaseToken).toBe(`${lock.claimId}:${lock.epoch}`);
		const token = parseLeaseToken(lock.leaseToken);

		expect(
			env.leaseStore.verifyLeaseToken(lock.leaseToken, {
				nowIso: T0,
				holderAgentId: "taylor",
				requiredScopes: [
					createTableRootScope(env.tableId),
					createTableRowScope(env.tableId, env.nodeId, ["summary"]),
				],
			}),
		).toMatchObject({ valid: true });

		const committed = env.concurrency.commitWithVersionCheck({
			nodeId: env.nodeId,
			tableId: env.tableId,
			properties: ["summary"],
			actorId: "taylor",
			occupancy: "enforce",
			leaseTokens: [token],
			nowIso: T0,
		});
		expect(committed.version).toBe(1);

		const httpCommit = await invokeConcurrency(
			env.concurrency,
			"/api/concurrency/commit",
			{
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "taylor",
				occupancy: "enforce",
			},
			{ [LEASE_TOKEN_HEADER]: lock.leaseToken },
		);
		expect(httpCommit.status).toBe(200);

		const bodyTokenCommit = await invokeConcurrency(
			env.concurrency,
			"/api/concurrency/commit",
			{
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "taylor",
				occupancy: "enforce",
				leaseTokens: [token],
			},
		);
		expect(bodyTokenCommit.status).toBe(200);

		const mismatch = await invokeConcurrency(
			env.concurrency,
			"/api/concurrency/commit",
			{
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "bob",
				occupancy: "advisory",
			},
			{ [LEASE_TOKEN_HEADER]: lock.leaseToken },
		);
		expect(mismatch.status).toBe(409);
		expect(mismatch.payload.code).toBe("LEASE_TOKEN_INVALID");
		expect(mismatch.payload.details).toMatchObject({
			reason: "owner_mismatch",
		});

		const context = writeContext("taylor", "enforce", [token]);
		expect(() =>
			env.contexts.run(context, () =>
				env.guard.checkTableNodes(env.tableId),
			),
		).not.toThrow();

		env.concurrency.releaseTableLock({
			tableId: env.tableId,
			ownerId: "taylor",
		});
		const stale = await invokeConcurrency(
			env.concurrency,
			"/api/concurrency/commit",
			{
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "taylor",
			},
			{ [LEASE_TOKEN_HEADER]: lock.leaseToken },
		);
		expect(stale.status).toBe(409);
		expect(stale.payload.code).toBe("LEASE_TOKEN_INVALID");
		expect(stale.payload.details).toMatchObject({ reason: "inactive" });
	});

	it("requires table root rows coverage for row deletion and rejects rows-only row writes", async () => {
		const env = await createEnv();
		const rowsClaimId = generateClaimId();
		const rowsEpoch = env.leaseStore.allocateEpoch();
		env.leaseStore.saveLease({
			leaseId: rowsClaimId,
			kind: "claim",
			space: env.tableId,
			path: [],
			depth: "self",
			facets: ["rows"],
			holderAgentId: "taylor",
			status: "claimed",
			expiresAt: T_FUTURE,
			acquiredAt: T0,
			updatedAt: T0,
			epoch: rowsEpoch,
		});
		const rowsToken: LeaseToken = {
			claimId: rowsClaimId,
			epoch: rowsEpoch,
		};
		expectLeaseRequired(() =>
			env.concurrency.commitWithVersionCheck({
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "taylor",
				occupancy: "advisory",
				leaseTokens: [rowsToken],
				nowIso: T0,
			}),
		);
		const httpRequired = await invokeConcurrency(
			env.concurrency,
			"/api/concurrency/commit",
			{
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "taylor",
				occupancy: "advisory",
				leaseTokens: [rowsToken],
			},
		);
		expect(httpRequired.status).toBe(409);
		expect(httpRequired.payload.code).toBe("LEASE_REQUIRED");

		const rowClaim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "taylor",
			planId: "plan-row",
			properties: ["*"],
			nowIso: T0,
		});
		const rowToken: LeaseToken = {
			claimId: rowClaim.claim.claimId,
			epoch: rowClaim.epoch,
		};

		// Row deletion requires row "*" plus table root rows coverage.
		const rowOnlyContext = writeContext("taylor", "enforce", [rowToken]);
		expect(() =>
			env.contexts.run(rowOnlyContext, () =>
				env.guard.checkWholeNodes([env.nodeId]),
			),
		).toThrow(LeaseRequiredError);

		const bothContext = writeContext("taylor", "enforce", [
			rowToken,
			rowsToken,
		]);
		expect(() =>
			env.contexts.run(bothContext, () =>
				env.guard.checkWholeNodes([env.nodeId]),
			),
		).not.toThrow();

		// Rows facet alone is insufficient for table-wide node deletion too.
		const rowsOnlyContext = writeContext("taylor", "advisory", [rowsToken]);
		expect(() =>
			env.contexts.run(rowsOnlyContext, () =>
				env.guard.checkTableNodes(env.tableId),
			),
		).toThrow(LeaseRequiredError);
	});

	it("blocks or warns row creation and deletion against another agent's table-root rows lease", async () => {
		const env = await createEnv();
		const rowsClaimId = generateClaimId();
		const rowsEpoch = env.leaseStore.allocateEpoch();
		env.leaseStore.saveLease({
			leaseId: rowsClaimId,
			kind: "claim",
			space: env.tableId,
			path: [],
			depth: "self",
			facets: ["rows"],
			holderAgentId: "taylor",
			status: "claimed",
			expiresAt: T_FUTURE,
			acquiredAt: T0,
			updatedAt: T0,
			epoch: rowsEpoch,
		});
		const createNode = await env.container.resolve<CreateNodeUseCase>(
			UseCaseTokens.CREATE_NODE_USE_CASE,
		);

		const advisoryCreation = writeContext("bob", "advisory");
		const created = await env.contexts.run(advisoryCreation, () =>
			createNode.execute({
				tableId: env.tableId,
				content: "advisory-row-creation",
			}),
		);
		expect(created.node.id).toBeTruthy();
		expect(
			advisoryCreation.reports.some((report) =>
				report.violations.some(
					(violation) =>
						violation.holderId === "taylor" &&
						violation.overlappingProperties.includes("rows"),
				),
			),
		).toBe(true);

		const enforceCreation = writeContext("bob", "enforce");
		await expect(
			env.contexts.run(enforceCreation, () =>
				createNode.execute({
					tableId: env.tableId,
					content: "enforce-row-creation",
				}),
			),
		).rejects.toBeInstanceOf(OccupancyViolationError);
		const count = env.db
			.query<{ count: number | bigint }, [string]>(
				`SELECT COUNT(*) AS count FROM nodes WHERE table_id = ?`,
			)
			.get(env.tableId);
		expect(Number(count?.count)).toBe(2);

		const advisoryDeletion = writeContext("bob", "advisory");
		env.contexts.run(advisoryDeletion, () =>
			env.guard.checkWholeNodes([env.nodeId]),
		);
		expect(
			advisoryDeletion.reports.some((report) =>
				report.violations.some(
					(violation) =>
						violation.holderId === "taylor" &&
						violation.overlappingProperties.includes("rows"),
				),
			),
		).toBe(true);

		const enforceDeletion = writeContext("bob", "enforce");
		expect(() =>
			env.contexts.run(enforceDeletion, () =>
				env.guard.checkWholeNodes([env.nodeId]),
			),
		).toThrow(OccupancyViolationError);
	});
});

describe("raw node write token verification", () => {
	it("verifies presented leaseTokens from the request context and rejects invalid tokens before writing", async () => {
		const env = await createEnv();
		const claim = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-a",
			properties: ["summary"],
			nowIso: T0,
		});
		const token: LeaseToken = {
			claimId: claim.claim.claimId,
			epoch: claim.epoch,
		};

		const validContext = writeContext("alice", "enforce", [token]);
		const written = await env.contexts.run(validContext, () =>
			writeSummary(env, "fenced value"),
		);
		expect(written.success).toBe(true);
		expect(await storedSummary(env)).toBe("fenced value");

		// Forged epoch in a raw write is rejected even in advisory mode.
		const forgedContext = writeContext("alice", "advisory", [
			{ claimId: claim.claim.claimId, epoch: claim.epoch + 100 },
		]);
		const forged = await env.contexts.run(forgedContext, () =>
			writeSummary(env, "forged value"),
		);
		expect(forged.success).toBe(false);
		expect(forged.errors?.[0]?.code).toBe("LEASE_TOKEN_INVALID");
		expect(await storedSummary(env)).toBe("fenced value");
		expect(forgedContext.reports.at(-1)).toMatchObject({
			allowed: false,
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			leaseTokenError: { reason: "unknown" },
		});

		// Header transport feeds the shared write context with leaseTokens.
		const headerRequest = new Request("http://localhost/graphql", {
			method: "POST",
			headers: {
				"X-Agent-Id": "alice",
				"X-Occupancy-Mode": "enforce",
				[LEASE_TOKEN_HEADER]: claim.leaseToken,
			},
		});
		const headerContext = readNodeWriteContext(headerRequest);
		expect(headerContext.ok).toBe(true);
		if (headerContext.ok) {
			expect(headerContext.value.leaseTokens).toEqual([token]);
		}
	});
});

describe("re-acquire race fencing", () => {
	it("lets only the latest epoch token commit after sequential re-acquires", async () => {
		const env = await createEnv();
		const first = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "racer",
			planId: "plan-1",
			properties: ["summary"],
			nowIso: T0,
		});
		const second = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "racer",
			planId: "plan-2",
			properties: ["summary"],
			nowIso: T0,
		});
		const third = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "racer",
			planId: "plan-3",
			properties: ["summary"],
			nowIso: T1,
		});
		expect(first.epoch).toBeLessThan(second.epoch);
		expect(second.epoch).toBeLessThan(third.epoch);

		for (const stale of [first, second]) {
			expectLeaseTokenInvalid(
				() =>
					env.concurrency.commitWithVersionCheck({
						nodeId: env.nodeId,
						tableId: env.tableId,
						properties: ["summary"],
						actorId: "racer",
						leaseTokens: [stale.leaseToken],
						nowIso: T2,
					}),
				"superseded",
			);
		}
		const commits = [
			env.concurrency.commitWithVersionCheck({
				nodeId: env.nodeId,
				tableId: env.tableId,
				properties: ["summary"],
				actorId: "racer",
				leaseTokens: [third.leaseToken],
				nowIso: T1,
			}),
		];
		expect(commits.map((commit) => commit.version)).toEqual([1]);
		expect(env.concurrency.getNodeRevision(env.nodeId)?.version).toBe(1);

		const lock1 = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "locker",
			nowIso: T0,
		});
		const lock2 = env.concurrency.claimLock({
			tableId: env.tableId,
			nodeId: env.nodeId,
			ownerId: "locker",
			nowIso: T1,
		});
		expectLeaseTokenInvalid(
			() =>
				env.concurrency.commitWithVersionCheck({
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["*"],
					actorId: "locker",
					leaseTokens: [lock1.leaseToken],
					nowIso: T2,
				}),
			"superseded",
		);
		const lockedCommit = env.concurrency.commitWithVersionCheck({
			nodeId: env.nodeId,
			tableId: env.tableId,
			properties: ["*"],
			actorId: "locker",
			requireLockByOwner: "locker",
			leaseTokens: [lock2.leaseToken],
			nowIso: T1,
		});
		expect(lockedCommit.version).toBe(2);
	});

	it("rejects a token set when any presented token is invalid", async () => {
		const env = await createEnv();
		const first = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-1",
			properties: ["summary"],
			nowIso: T0,
		});
		const second = env.workspace.claimWorkspace({
			tableId: env.tableId,
			nodeId: env.nodeId,
			agentId: "alice",
			planId: "plan-2",
			properties: ["owner"],
			nowIso: T0,
		});
		const rowsClaimId = generateClaimId();
		const rowsEpoch = env.leaseStore.allocateEpoch();
		env.leaseStore.saveLease({
			leaseId: rowsClaimId,
			kind: "claim",
			space: env.tableId,
			path: [],
			depth: "self",
			facets: ["rows"],
			holderAgentId: "alice",
			status: "claimed",
			expiresAt: T_FUTURE,
			acquiredAt: T0,
			updatedAt: T0,
			epoch: rowsEpoch,
		});
		expectLeaseTokenInvalid(
			() =>
				env.concurrency.commitWithVersionCheck({
					nodeId: env.nodeId,
					tableId: env.tableId,
					properties: ["summary", "owner"],
					actorId: "alice",
					leaseTokens: [
						second.leaseToken,
						`${rowsClaimId}:${rowsEpoch + 10}`,
					],
					nowIso: T1,
				}),
			"unknown",
		);
		// Two disjoint valid tokens cover their row facets together.
		const combined = env.concurrency.commitWithVersionCheck({
			nodeId: env.nodeId,
			tableId: env.tableId,
			properties: ["summary", "owner"],
			actorId: "alice",
			leaseTokens: [first.leaseToken, second.leaseToken],
			nowIso: T1,
		});
		expect(combined.version).toBe(1);
	});
});
