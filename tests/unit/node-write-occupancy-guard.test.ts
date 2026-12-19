import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type { NodeWriteContext } from "@/application/services/NodeWriteOccupancyGuard.js";
import type {
	OccupancyMode,
	OccupancyReport,
} from "@/application/services/OccupancyPolicy.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import { TableSchemaProjectionService } from "@/application/services/TableSchemaProjectionService.js";
import type { CreateAttributeUseCase } from "@/application/use-cases/attributes/CreateAttribute.js";
import type { CreateNodeUseCase } from "@/application/use-cases/nodes/CreateNode.js";
import type { CreateTableUseCase } from "@/application/use-cases/tables/CreateTable.js";
import type { IAttributeTypeRepository } from "@/domain/repositories/IAttributeTypeRepository.js";
import type { INodeAttributeRepository } from "@/domain/repositories/INodeAttributeRepository.js";
import type { INodeRepository } from "@/domain/repositories/INodeRepository.js";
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
import {
	OCCUPANCY_REPORT_HEADER,
	readNodeWriteContext,
	withOccupancyReport,
} from "@/presentation/http/routes/OccupancyHttp.js";

interface Fixture {
	tableId: string;
	tableIdentifier: string;
	nodeId: string;
	ownerAttrId: string;
	summaryAttrId: string;
	workspace: AgentWorkspaceCrdtService;
	concurrency: RowConcurrencyService;
	contexts: AsyncLocalNodeWriteContext;
	nodeMutations: NodeMutations;
	nodeRepo: INodeRepository;
	nodeAttributeRepo: INodeAttributeRepository;
}

let container: DIContainer;
let fixture: Fixture;

async function resolve<T>(token: symbol): Promise<T> {
	return (await container.resolve(token)) as T;
}

async function createFixture(): Promise<Fixture> {
	const createTable = await resolve<CreateTableUseCase>(
		UseCaseTokens.CREATE_TABLE_USE_CASE,
	);
	const createAttribute = await resolve<CreateAttributeUseCase>(
		UseCaseTokens.CREATE_ATTRIBUTE_USE_CASE,
	);
	const createNode = await resolve<CreateNodeUseCase>(
		UseCaseTokens.CREATE_NODE_USE_CASE,
	);
	const attributeTypes = await resolve<IAttributeTypeRepository>(
		RepositoryTokens.ATTRIBUTE_TYPE_REPOSITORY,
	);
	const stringType = await attributeTypes.findByIdentifier("string");
	if (!stringType) throw new Error("Expected the built-in string type");

	const { table } = await createTable.execute({
		identifier: "team-tasks",
		description: "Concurrent editing",
	});
	const { attribute: owner } = await createAttribute.execute({
		tableId: table.id,
		identifier: "owner",
		attributeTypeId: stringType.getId(),
		isRequired: false,
	});
	await createAttribute.execute({
		tableId: table.id,
		identifier: "status",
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
		content: "payments-refactor",
		attributes: { owner: "unassigned", status: "todo", summary: "draft" },
	});

	const db = await resolve<ISqliteDatabase>(DatabaseTokens.DATABASE_CONNECTION);
	const concurrency = await resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const workspace = new AgentWorkspaceCrdtService(db, concurrency);
	workspace.ensureSchema();

	return {
		tableId: table.id,
		tableIdentifier: "team-tasks",
		nodeId: node.id,
		ownerAttrId: owner.id,
		summaryAttrId: summary.id,
		workspace,
		concurrency,
		contexts: await resolve<AsyncLocalNodeWriteContext>(
			CommonTokens.NODE_WRITE_CONTEXT,
		),
		nodeMutations: await resolve<NodeMutations>(GraphQLTokens.NODE_MUTATIONS),
		nodeRepo: await resolve<INodeRepository>(RepositoryTokens.NODE_REPOSITORY),
		nodeAttributeRepo: await resolve<INodeAttributeRepository>(
			RepositoryTokens.NODE_ATTRIBUTE_REPOSITORY,
		),
	};
}

function claim(agentId: string, properties: string[], tableId?: string) {
	return fixture.workspace.claimWorkspace({
		tableId: tableId ?? fixture.tableIdentifier,
		nodeId: fixture.nodeId,
		agentId,
		planId: `${agentId}-plan`,
		properties,
		notice: `${agentId} is editing`,
	});
}

function writeContext(
	actorId: string | null,
	occupancy?: OccupancyMode,
): NodeWriteContext {
	return { actorId, occupancy, reports: [] };
}

function writeAs<T>(context: NodeWriteContext, work: () => Promise<T>) {
	return fixture.contexts.run(context, work);
}

function writeSummary(value: string) {
	return fixture.nodeMutations.updateNodeAttributeValue(
		{},
		{ nodeId: fixture.nodeId, attributeId: fixture.summaryAttrId, value },
	);
}

async function storedValue(attributeId: string): Promise<string | undefined> {
	const stored = await fixture.nodeAttributeRepo.findByNodeIdAndAttributeId(
		fixture.nodeId,
		attributeId,
	);
	return stored?.getValue();
}

function holders(report: OccupancyReport | undefined): string[] {
	return (report?.violations ?? []).map((violation) => violation.holderId);
}

beforeEach(async () => {
	TableSchemaProjectionService.clearCache();
	container = await createTestContainer();
	fixture = await createFixture();
});

afterEach(async () => {
	TableSchemaProjectionService.clearCache();
	await container?.dispose();
});

describe("occupancy on raw node writes", () => {
	it("lets writes outside a request context through", async () => {
		claim("alice", ["summary"]);
		const result = await writeSummary("system write");
		expect(result.success).toBe(true);
		expect(await storedValue(fixture.summaryAttrId)).toBe("system write");
	});

	it("warns by default when the write overlaps another agent's claim", async () => {
		claim("alice", ["owner", "summary"]);
		const context = writeContext("carol");

		const result = await writeAs(context, () => writeSummary("carol's take"));

		expect(result.success).toBe(true);
		expect(await storedValue(fixture.summaryAttrId)).toBe("carol's take");
		expect(context.reports).toHaveLength(1);
		const [report] = context.reports;
		expect(report?.mode).toBe("advisory");
		expect(report?.allowed).toBe(true);
		expect(report?.properties).toEqual(["summary"]);
		expect(holders(report)).toEqual(["alice"]);
		expect(report?.violations[0]?.overlappingProperties).toEqual(["summary"]);
	});

	it("blocks the overlapping write when the request enforces", async () => {
		claim("alice", ["summary"]);
		const context = writeContext("carol", "enforce");

		const result = await writeAs(context, () => writeSummary("carol's take"));

		expect(result.success).toBe(false);
		expect(result.errors[0]?.code).toBe("OCCUPANCY_VIOLATION");
		expect(await storedValue(fixture.summaryAttrId)).toBe("draft");
		expect(context.reports[0]?.allowed).toBe(false);
		expect(holders(context.reports[0])).toEqual(["alice"]);
	});

	it("ignores the writer's own claims and claims on other properties", async () => {
		claim("alice", ["summary"]);
		claim("bob", ["status"]);
		const alice = writeContext("alice", "enforce");
		const carol = writeContext("carol", "enforce");

		expect(
			(await writeAs(alice, () => writeSummary("alice's take"))).success,
		).toBe(true);
		const owner = await writeAs(carol, () =>
			fixture.nodeMutations.updateNodeAttributeValue(
				{},
				{
					nodeId: fixture.nodeId,
					attributeId: fixture.ownerAttrId,
					value: "carol",
				},
			),
		);

		expect(owner.success).toBe(true);
		expect(alice.reports).toEqual([]);
		expect(carol.reports).toEqual([]);
		expect(await storedValue(fixture.ownerAttrId)).toBe("carol");
	});

	it("treats an anonymous writer as foreign to every claim", async () => {
		claim("alice", ["summary"]);
		const context = writeContext(null, "enforce");

		const result = await writeAs(context, () => writeSummary("anonymous"));

		expect(result.success).toBe(false);
		expect(holders(context.reports[0])).toEqual(["alice"]);
	});

	it("matches claims that name the table by numeric id", async () => {
		claim("alice", ["summary"], fixture.tableId);
		const context = writeContext("carol", "enforce");

		const result = await writeAs(context, () => writeSummary("carol's take"));

		expect(result.success).toBe(false);
		expect(context.reports[0]?.violations[0]?.tableId).toBe(fixture.tableId);
	});

	it("checks node columns by name and deletes against every property", async () => {
		claim("alice", ["title"]);
		const titleWrite = writeContext("carol", "enforce");
		await expect(
			writeAs(titleWrite, () =>
				fixture.nodeRepo.update(fixture.nodeId, { title: "renamed" }),
			),
		).rejects.toMatchObject({ code: "OCCUPANCY_VIOLATION", statusCode: 409 });
		expect(
			(await fixture.nodeRepo.findById(fixture.nodeId))?.getTitle(),
		).not.toBe("renamed");

		const contentWrite = writeContext("carol", "enforce");
		await writeAs(contentWrite, () =>
			fixture.nodeRepo.update(fixture.nodeId, { content: "renamed-content" }),
		);
		expect(contentWrite.reports).toEqual([]);

		const deletion = writeContext("carol", "enforce");
		const deleted = await writeAs(deletion, () =>
			fixture.nodeMutations.deleteNode({}, { id: fixture.nodeId }),
		);
		expect(deleted.success).toBe(false);
		expect(deletion.reports[0]?.violations[0]?.overlappingProperties).toEqual([
			"title",
		]);
		expect(await fixture.nodeRepo.findById(fixture.nodeId)).not.toBeNull();
	});

	it("reports another owner's whole-node row lock", async () => {
		fixture.concurrency.claimLock({
			tableId: fixture.tableIdentifier,
			nodeId: fixture.nodeId,
			ownerId: "batch-job",
			note: "nightly import",
		});
		const carol = writeContext("carol");
		const batch = writeContext("batch-job", "enforce");

		await writeAs(carol, () => writeSummary("carol's take"));
		const own = await writeAs(batch, () => writeSummary("imported"));

		expect(carol.reports[0]?.violations[0]).toMatchObject({
			kind: "row-lock",
			holderId: "batch-job",
			notice: "nightly import",
		});
		expect(own.success).toBe(true);
		expect(batch.reports).toEqual([]);
	});
});

describe("occupancy headers on raw node writes", () => {
	it("reads the writer and mode and rejects unknown modes", () => {
		const request = (headers: Record<string, string>) =>
			new Request("http://localhost/graphql", { method: "POST", headers });

		expect(
			readNodeWriteContext(
				request({ "X-Agent-Id": " carol ", "X-Occupancy-Mode": "enforce" }),
			),
		).toEqual({
			ok: true,
			value: { actorId: "carol", occupancy: "enforce", reports: [] },
		});
		expect(readNodeWriteContext(request({}))).toEqual({
			ok: true,
			value: { actorId: null, occupancy: undefined, reports: [] },
		});
		const invalid = readNodeWriteContext(
			request({ "X-Occupancy-Mode": "block" }),
		);
		expect(invalid.ok).toBe(false);
	});

	it("summarizes the request's reports in a URI-encoded header", async () => {
		claim("alice", ["summary"]);
		const context = writeContext("carol");
		await writeAs(context, () => writeSummary("first"));
		await writeAs(context, () => writeSummary("second"));

		const plain = new Response("{}", { status: 200 });
		expect(
			withOccupancyReport(plain, []).headers.has(OCCUPANCY_REPORT_HEADER),
		).toBe(false);

		const response = withOccupancyReport(plain, context.reports);
		const header = response.headers.get(OCCUPANCY_REPORT_HEADER);
		expect(header).not.toBeNull();
		const summary = JSON.parse(decodeURIComponent(header ?? ""));
		expect(summary).toMatchObject({
			mode: "advisory",
			allowed: true,
			properties: ["summary"],
			violationCount: 1,
		});
		expect(summary.violations[0]).toMatchObject({
			holderId: "alice",
			notice: "alice is editing",
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("{}");
	});
});
