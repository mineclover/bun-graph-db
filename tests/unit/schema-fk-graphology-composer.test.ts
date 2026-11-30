import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ILogger } from "@/application/ports/ILogger.js";
import { exportSchemaToErdDot } from "@/application/services/DiagramDotExporter.js";
import {
	exportSchemaToGraphology,
	exportSubgraphToGraphology,
} from "@/application/services/GraphologyExporter.js";
import { McpToolRegistry } from "@/application/services/McpToolRegistry.js";
import { runCli } from "@/cli/index.js";
import { createHeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import type { TableColumnSummary } from "@/domain/value-objects/ColumnConfig.js";
import {
	extractColumnConfig,
	validateColumnConfig,
} from "@/domain/value-objects/ColumnConfig.js";
import {
	createPortableGraphNode,
	type PortableGraphNode,
} from "@/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { handleRootCustomTool } from "@/mcp/http-server/McpRootToolHandlers.js";
import { handleDiagramRoute } from "@/presentation/http/routes/DiagramRoutes.js";
import { createLocalHeadlessClient } from "@/presentation/ui/clients/LocalHeadlessClient.js";
import { createRemoteHttpClient } from "@/presentation/ui/clients/RemoteHttpClient.js";
import { createDefaultFieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import { mountSchemaBuilderDialog } from "@/presentation/ui/components/SchemaBuilderDialog.js";
import type { ViewDataSlice, ViewIntent } from "@/presentation/ui/contracts.js";
import { createGraphViewPlugin } from "@/presentation/ui/views/GraphViewPlugin.js";
import { createQueryComposerViewPlugin } from "@/presentation/ui/views/QueryComposerViewPlugin.js";

const silentLogger: ILogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

class MiniElement {
	tagName: string;
	className = "";
	textContent = "";
	value = "";
	type = "";
	placeholder = "";
	required = false;
	disabled = false;
	checked = false;
	selected = false;
	rows = 0;
	colSpan = 0;
	style: Record<string, string> = {};
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	children: MiniElement[] = [];
	listeners = new Map<string, Array<(ev: unknown) => void>>();

	constructor(tagName: string) {
		this.tagName = tagName.toUpperCase();
	}

	setAttribute(name: string, val: string): void {
		this.attributes.set(name, String(val));
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	append(...nodes: Array<MiniElement | string>): void {
		for (const node of nodes) {
			if (typeof node === "string") {
				this.textContent += node;
			} else {
				this.children.push(node);
			}
		}
	}

	appendChild(node: MiniElement): MiniElement {
		this.children.push(node);
		return node;
	}

	replaceChildren(...nodes: Array<MiniElement | string>): void {
		this.children = [];
		this.append(...nodes);
	}

	addEventListener(type: string, fn: (ev: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}

	dispatch(type: string, ev: unknown = {}): void {
		for (const fn of this.listeners.get(type) ?? []) {
			fn(ev);
		}
	}

	click(): void {
		this.dispatch("click", { preventDefault: () => {} });
	}

	showModal(): void {
		this.attributes.set("open", "true");
	}

	close(): void {
		this.attributes.delete("open");
	}

	remove(): void {
		this.children = [];
	}

	findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
		const out: MiniElement[] = [];
		const walk = (el: MiniElement): void => {
			if (predicate(el)) out.push(el);
			for (const ch of el.children) walk(ch);
		};
		walk(this);
		return out;
	}
}

function installMiniDom(): () => void {
	const g = globalThis as unknown as {
		document?: unknown;
		Element?: unknown;
		SVGElement?: unknown;
		DOMParser?: unknown;
	};
	const prev = {
		document: g.document,
		Element: g.Element,
		SVGElement: g.SVGElement,
		DOMParser: g.DOMParser,
	};
	g.Element = MiniElement;
	g.SVGElement = MiniElement;
	g.document = {
		createElement: (tag: string) => new MiniElement(tag),
		createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
		createTextNode: (text: string) => {
			const el = new MiniElement("#text");
			el.textContent = text;
			return el;
		},
	};
	return () => {
		g.document = prev.document;
		g.Element = prev.Element;
		g.SVGElement = prev.SVGElement;
		g.DOMParser = prev.DOMParser;
	};
}

describe("Declarative Foreign Keys, Graphology Export & Query Composer", () => {
	const tempRoot = join(tmpdir(), `bgdb-fk-graphology-${Date.now()}`);
	const dbPath = join(tempRoot, "fk-graphology.sqlite");
	let dbConn: SqliteDatabase;
	let portable: PortableGraphNode;
	let db: Awaited<ReturnType<typeof createHeadlessGraphDb>>;

	beforeAll(async () => {
		mkdirSync(tempRoot, { recursive: true });
		dbConn = new SqliteDatabase(":memory:");
		portable = await createPortableGraphNode(dbConn, {
			databaseLabel: ":fk-graphology-test:",
			logger: silentLogger,
		});
		db = await createHeadlessGraphDb({
			database: dbConn,
			databaseLabel: ":fk-graphology-test:",
			runMigrations: false,
			logger: silentLogger,
		});
	});

	afterAll(async () => {
		await dbConn.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("ColumnConfig.reference validates and extracts FK metadata", () => {
		const validCfg = {
			role: "reference" as const,
			reference: {
				targetTable: "services",
				cardinality: "N:1" as const,
				onDelete: "restrict" as const,
				syncRelation: true,
				relationType: "deployed_on",
			},
		};
		expect(() => validateColumnConfig(validCfg)).not.toThrow();

		const extracted = extractColumnConfig(JSON.stringify({ columnConfig: validCfg }));
		expect(extracted?.role).toBe("reference");
		expect(extracted?.reference).toEqual({
			targetTable: "services",
			cardinality: "N:1",
			onDelete: "restrict",
			syncRelation: true,
			relationType: "deployed_on",
		});

		expect(() =>
			validateColumnConfig({
				reference: { targetTable: "   " },
			}),
		).toThrow();
		expect(() =>
			validateColumnConfig({
				reference: { targetTable: "services", cardinality: "many" as never },
			}),
		).toThrow();
		expect(() =>
			validateColumnConfig({
				reference: { targetTable: "services", onDelete: "drop" as never },
			}),
		).toThrow();
	});

	test("ForeignKeyIntegrityService enforces FK targets, auto-syncs & prunes edges, and IaArchitectureAuditor detects broken FKs", async () => {
		const svcRes = await db.createTable({
			identifier: "services",
			description: "Core services",
		});
		const depRes = await db.createTable({
			identifier: "deployments",
			description: "Service deployments",
		});
		const otherRes = await db.createTable({
			identifier: "environments",
			description: "Environments",
		});
		const svcTableId = svcRes.table.id;
		const depTableId = depRes.table.id;
		const otherTableId = otherRes.table.id;

		await db.createAttribute({
			tableId: depTableId,
			identifier: "service_id",
			name: "Service FK",
			attributeTypeId: "string",
			isRequired: true,
			metadata: {
				columnConfig: {
					role: "reference",
					reference: {
						targetTable: "services",
						cardinality: "N:1",
						onDelete: "restrict",
						syncRelation: true,
						relationType: "deployed_service",
					},
				},
			},
		});
		// Column pointing to nonexistent table for negative test & audit
		const brokenRes = await db.createTable({
			identifier: "orphan_refs",
			description: "Holds broken target table FK",
		});
		const brokenTableId = brokenRes.table.id;
		await db.createAttribute({
			tableId: brokenTableId,
			identifier: "missing_tbl_fk",
			name: "Broken Target Table FK",
			attributeTypeId: "string",
			metadata: {
				columnConfig: {
					role: "reference",
					reference: { targetTable: "nonexistent_table", cardinality: "N:1" },
				},
			},
		});

		await expect(
			db.createNode({
				tableId: brokenTableId,
				tableIdentifier: "orphan_refs",
				title: "Broken Ref",
				content: "Should reject missing target table",
				attributes: { missing_tbl_fk: "node-1" },
			}),
		).rejects.toThrow(/nonexistent_table/);

		const svcApi = (
			await db.createNode({
				tableId: svcTableId,
				tableIdentifier: "services",
				title: "billing-api",
				content: "Billing API service",
			})
		).node;
		const svcWorker = (
			await db.createNode({
				tableId: svcTableId,
				tableIdentifier: "services",
				title: "billing-worker",
				content: "Async worker",
			})
		).node;
		const envProd = (
			await db.createNode({
				tableId: otherTableId,
				tableIdentifier: "environments",
				title: "prod",
				content: "Production environment",
			})
		).node;

		// Nonexistent target node ID
		await expect(
			db.createNode({
				tableId: depTableId,
				tableIdentifier: "deployments",
				title: "deploy-invalid-id",
				content: "Missing target",
				attributes: { service_id: "99999999" },
			}),
		).rejects.toThrow(/does not exist/);

		// Node belonging to wrong table
		await expect(
			db.createNode({
				tableId: depTableId,
				tableIdentifier: "deployments",
				title: "deploy-wrong-table",
				content: "Wrong table target",
				attributes: { service_id: envProd.id },
			}),
		).rejects.toThrow(/belongs to another table instead of 'services'/);

		// Valid FK creates node + auto-syncs node_relations edge
		const deploy1 = (
			await db.createNode({
				tableId: depTableId,
				tableIdentifier: "deployments",
				title: "deploy-v1",
				content: "Initial deploy",
				attributes: { service_id: svcApi.id },
			})
		).node;

		const neighbors1 = await db.repositories.nodeRelations.findBySourceNodeId(
			deploy1.id as never,
		);
		expect(
			neighbors1.filter((r) => String(r.getTargetNodeId()) === svcApi.id),
		).toHaveLength(1);

		// Repeat update with same FK must not duplicate the edge
		await db.updateNode(deploy1.id, {
			attributes: { service_id: svcApi.id },
		});
		const neighborsRepeat =
			await db.repositories.nodeRelations.findBySourceNodeId(
				deploy1.id as never,
			);
		expect(
			neighborsRepeat.filter((r) => String(r.getTargetNodeId()) === svcApi.id),
		).toHaveLength(1);

		// Updating FK target prunes stale synced edge and links to new target
		await db.updateNode(deploy1.id, {
			attributes: { service_id: svcWorker.id },
		});
		const neighbors2 = await db.repositories.nodeRelations.findBySourceNodeId(
			deploy1.id as never,
		);
		expect(neighbors2.some((r) => String(r.getTargetNodeId()) === svcApi.id)).toBe(
			false,
		);
		expect(
			neighbors2.some((r) => String(r.getTargetNodeId()) === svcWorker.id),
		).toBe(true);

		// Simulate a legacy/corrupted FK value referencing a deleted/missing node
		dbConn
			.prepare(
				"INSERT INTO nodes (id, table_id, content, title, description, created_at, updated_at) VALUES (90001, ?, 'corrupt', 'corrupt-deploy', NULL, datetime('now'), datetime('now'))",
			)
			.run(Number(depTableId));
		const svcAttr = (
			await db.ia.getTableColumns("deployments")
		).columns.find((c) => c.identifier === "service_id");
		dbConn
			.prepare(
				"INSERT INTO node_attributes (node_id, attribute_id, value, created_at, updated_at) VALUES (90001, ?, '888888', datetime('now'), datetime('now'))",
			)
			.run(Number(svcAttr?.id));

		const audit = await db.ia.auditArchitecture();
		expect(
			audit.issues.some((i) => i.code === "BROKEN_FOREIGN_KEY_TABLE"),
		).toBe(true);
		expect(audit.issues.some((i) => i.code === "BROKEN_FOREIGN_KEY")).toBe(
			true,
		);
	});

	test("exportSchemaToErdDot emits FK badges & column port edges even on empty 0-row tables", () => {
		const colsUsers: TableColumnSummary[] = [
			{
				id: "1",
				identifier: "email",
				name: "Email",
				description: null,
				attributeTypeId: "string",
				isRequired: true,
				config: { role: "title" },
			},
		];
		const colsOrders: TableColumnSummary[] = [
			{
				id: "2",
				identifier: "user_id",
				name: "User FK",
				description: null,
				attributeTypeId: "string",
				isRequired: true,
				config: {
					role: "reference",
					reference: {
						targetTable: "users",
						cardinality: "N:1",
						relationType: "belongs_to",
					},
				},
			},
		];

		const dot = exportSchemaToErdDot(
			[
				{ identifier: "users", description: "Accounts", rowCount: 0, columns: colsUsers },
				{ identifier: "orders", description: "Orders", rowCount: 0, columns: colsOrders },
			],
			[],
		);
		expect(dot).toContain("FK-&gt;users [N:1]");
		expect(dot).toContain("tbl_orders:col_user_id_r -> tbl_users:header");
	});

	test("GraphologyExporter, ia.exportGraphology, HTTP route, MCP tool & CLI output valid SerializedGraph", async () => {
		const colsA: TableColumnSummary[] = [
			{
				id: "1",
				identifier: "name",
				name: "Name",
				description: null,
				attributeTypeId: "string",
				isRequired: true,
				config: { role: "title" },
			},
		];
		const colsB: TableColumnSummary[] = [
			{
				id: "2",
				identifier: "parent_id",
				name: "Parent FK",
				description: null,
				attributeTypeId: "string",
				isRequired: true,
				config: {
					role: "reference",
					reference: { targetTable: "base_entities", cardinality: "N:1" },
				},
			},
		];

		// Topological layering + cycle detection
		const dag = exportSchemaToGraphology(
			[
				{ identifier: "child_items", description: null, rowCount: 0, columns: colsB },
				{ identifier: "base_entities", description: null, rowCount: 0, columns: colsA },
			],
			[],
		);
		expect(dag.options.type).toBe("directed");
		expect(dag.attributes.mode).toBe("schema");
		expect(dag.attributes.hasCycles).toBe(false);
		expect(dag.attributes.topologicalOrder).toEqual([
			"child_items",
			"base_entities",
		]);
		expect(dag.edges).toHaveLength(1);
		expect(dag.edges[0]?.source).toBe("child_items");
		expect(dag.edges[0]?.target).toBe("base_entities");

		const cyclic = exportSchemaToGraphology(
			[
				{ identifier: "alpha", description: null, rowCount: 0, columns: colsA },
				{ identifier: "beta", description: null, rowCount: 0, columns: colsA },
			],
			[
				{
					sourceTableIdentifier: "alpha",
					targetTableIdentifier: "beta",
					relationType: "ref",
					edgeCount: 1,
				},
				{
					sourceTableIdentifier: "beta",
					targetTableIdentifier: "alpha",
					relationType: "ref",
					edgeCount: 1,
				},
			],
		);
		expect(cyclic.attributes.hasCycles).toBe(true);

		const subgraph = exportSubgraphToGraphology({
			nodes: [
				{ id: "n1", tableId: "t1", tableIdentifier: "services", title: "API" },
				{ id: "n2", tableId: "t2", tableIdentifier: "deployments", title: "v1" },
			],
			edges: [
				{
					id: "e1",
					sourceNodeId: "n2",
					targetNodeId: "n1",
					relationType: "deployed_service",
					strength: 4,
					confidence: 4,
				},
			],
		});
		expect(subgraph.attributes.mode).toBe("graph");
		expect(subgraph.nodes).toHaveLength(2);
		expect(typeof subgraph.nodes[0]?.attributes.x).toBe("number");
		expect(typeof subgraph.nodes[0]?.attributes.y).toBe("number");

		// ia.exportGraphology
		const iaGraph = await portable.ia.exportGraphology({ mode: "schema" });
		expect(iaGraph.nodes.some((n) => n.key === "deployments")).toBe(true);
		expect(
			iaGraph.edges.some(
				(e) => e.source === "deployments" && e.target === "services",
			),
		).toBe(true);

		// HTTP route GET /api/diagrams/graphology
		const httpRes = await handleDiagramRoute(
			new Request("http://localhost/api/diagrams/graphology?mode=schema"),
			new URL("http://localhost/api/diagrams/graphology?mode=schema"),
			portable.ia,
		);
		expect(httpRes?.status).toBe(200);
		const httpJson = (await httpRes?.json()) as {
			success: boolean;
			data: { options: { type: string }; nodes: Array<{ key: string }> };
		};
		expect(httpJson.success).toBe(true);
		expect(httpJson.data.options.type).toBe("directed");

		// MCP tool diagram-export-graphology
		const registry = new McpToolRegistry();
		await registry.loadFromContract();
		expect(registry.getTool("diagram-export-graphology").found).toBe(true);
		const mcpRes = await handleRootCustomTool(
			{
				toolRegistry: registry,
				graphDb: db as never,
				restClient: {} as never,
				graphqlExecutor: {} as never,
				iaService: portable.ia,
				memoryService: portable.memory,
			},
			1,
			"diagram-export-graphology",
			{ mode: "schema" },
		);
		expect(mcpRes.result).toBeDefined();
		const contentText = (
			mcpRes.result as { content: Array<{ text: string }> }
		).content[0]?.text;
		expect(contentText).toContain('"deployments"');

		// CLI graph-memory diagram --format graphology
		const diskDb = new SqliteDatabase(dbPath);
		await createPortableGraphNode(diskDb, {
			databaseLabel: ":cli-graphology:",
			logger: silentLogger,
		});
		const diskHeadless = await createHeadlessGraphDb({
			database: diskDb,
			databaseLabel: ":cli-graphology:",
			runMigrations: false,
			logger: silentLogger,
		});
		const cliTbl = await diskHeadless.createTable({
			identifier: "cli_targets",
			description: "Targets",
		});
		await diskHeadless.createAttribute({
			tableId: cliTbl.table.id,
			identifier: "title",
			name: "Title",
			attributeTypeId: "string",
			metadata: { columnConfig: { role: "title" } },
		});
		diskDb.close();

		const cliOut: string[] = [];
		const cliCode = await runCli(
			[
				"diagram",
				"--database-path",
				dbPath,
				"--mode",
				"erd",
				"--format",
				"graphology",
				"--json",
			],
			{ stdout: (line) => cliOut.push(line) },
		);
		expect(cliCode).toBe(0);
		const cliJson = JSON.parse(cliOut.join("\n")) as {
			attributes: { mode: string };
			options: { type: string };
			nodes: Array<{ key: string }>;
		};
		expect(cliJson.attributes.mode).toBe("schema");
		expect(cliJson.options.type).toBe("directed");
		expect(cliJson.nodes.some((n) => n.key === "cli_targets")).toBe(true);
	});

	test("LocalHeadlessClient & RemoteHttpClient support schema creation, auto-templates, GraphQL execution, and graphology", async () => {
		const clientDb = new SqliteDatabase(":memory:");
		await createPortableGraphNode(clientDb, {
			databaseLabel: ":ui-client-schema:",
			logger: silentLogger,
		});
		const clientHeadless = await createHeadlessGraphDb({
			database: clientDb,
			databaseLabel: ":ui-client-schema:",
			runMigrations: false,
			logger: silentLogger,
		});

		const local = createLocalHeadlessClient(clientHeadless);

		const hostsTbl = await local.createTableSchema({
			identifier: "cluster_hosts",
			description: "Host machines",
			columns: [{ identifier: "hostname", typeIdentifier: "string", role: "title", isRequired: true }],
		});
		expect(hostsTbl.identifier).toBe("cluster_hosts");

		const hostNode = await local.createRow({
			tableId: hostsTbl.id,
			tableIdentifier: "cluster_hosts",
			title: "edge-ap-01",
			content: "Seoul edge node",
			attributes: { hostname: "edge-ap-01" },
		});

		const podsTbl = await local.createTableSchema({
			identifier: "cluster_pods",
			description: "Workloads",
			columns: [
				{
					identifier: "phase",
					typeIdentifier: "string",
					role: "status",
					enumValues: ["Pending", "Running"],
				},
			],
		});
		const addedCol = await local.addColumnToTable(
			podsTbl.id,
			"cluster_pods",
			{
				identifier: "host_id",
				typeIdentifier: "string",
				role: "reference",
				isRequired: true,
				reference: { targetTable: "cluster_hosts", cardinality: "N:1" },
			},
		);
		expect(addedCol.config.reference?.targetTable).toBe("cluster_hosts");

		const templates = await local.listAutoTemplates("cluster_pods");
		const createTpl = templates.find(
			(t) => t.identifier === "auto-create-cluster_pods-node",
		);
		expect(createTpl).toBeDefined();
		expect(createTpl?.query).toContain("createNode(input: $input)");

		const mutationRes = await local.executeGraphQL(createTpl?.query ?? "", {
			input: {
				tableId: podsTbl.id,
				title: "pod-gateway-1",
				content: "Ingress gateway pod",
				attributes: [
					{ attributeId: "phase", value: "Running" },
					{ attributeId: addedCol.id, value: hostNode.id },
				],
			},
		});
		expect(mutationRes.errors).toBeUndefined();
		const createdData = mutationRes.data as {
			createNode: { success: boolean; node: { id: string } };
		};
		expect(createdData.createNode.success).toBe(true);

		const searchTpl = templates.find(
			(t) => t.identifier === "auto-search-cluster_pods-nodes",
		);
		const searchRes = await local.executeGraphQL(
			searchTpl?.query ?? "",
			searchTpl?.defaultVariables ?? {},
		);
		const searchData = searchRes.data as {
			nodes: { totalCount: number; nodes: Array<{ title: string }> };
		};
		expect(searchData.nodes.totalCount).toBe(1);
		expect(searchData.nodes.nodes[0]?.title).toBe("pod-gateway-1");

		const graphology = await local.getGraphologyGraph({ mode: "schema" });
		expect(
			graphology.edges.some(
				(e) => e.source === "cluster_pods" && e.target === "cluster_hosts",
			),
		).toBe(true);

		// RemoteHttpClient verification with stubbed fetch
		const calls: Array<{ method: string; url: string; body?: string }> = [];
		const remote = createRemoteHttpClient({
			baseUrl: "http://127.0.0.1:9999",
			fetchImpl: async (input, init) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				const bodyText =
					typeof init?.body === "string" ? init.body : undefined;
				calls.push({ method, url, ...(bodyText ? { body: bodyText } : {}) });

				if (url.endsWith("/api/diagrams/graphology?mode=schema")) {
					return new Response(
						JSON.stringify({ success: true, data: graphology }),
						{ status: 200 },
					);
				}
				if (url.endsWith("/graphql")) {
					const parsed = JSON.parse(bodyText ?? "{}") as { query: string };
					if (parsed.query.includes("attributeTypes")) {
						return new Response(
							JSON.stringify({
								data: {
									attributeTypes: {
										nodes: [{ id: "1", identifier: "string" }],
									},
								},
							}),
							{ status: 200 },
						);
					}
					return new Response(
						JSON.stringify({ data: { searchNodes: { nodes: [] } } }),
						{ status: 200 },
					);
				}
				if (method === "POST" && url.endsWith("/api/tables")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { id: "55", identifier: "remote_tbl", description: "desc" },
						}),
						{ status: 200 },
					);
				}
				if (method === "POST" && url.endsWith("/api/attributes")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { id: "77", identifier: "host_id" },
						}),
						{ status: 200 },
					);
				}
				if (url.includes("/api/tables/") && url.includes("/columns/")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { updated: true },
						}),
						{ status: 200 },
					);
				}
				if (url.includes("/api/tables/") && url.endsWith("/columns")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: {
								tableId: "55",
								tableIdentifier: "remote_tbl",
								columns: [
									{
										id: "77",
										identifier: "host_id",
										name: "host_id",
										description: null,
										attributeTypeId: "string",
										isRequired: true,
										config: {
											role: "reference",
											reference: { targetTable: "cluster_hosts", cardinality: "N:1" },
										},
									},
								],
							},
						}),
						{ status: 200 },
					);
				}
				if (url.includes("/api/templates/search")) {
					return new Response(
						JSON.stringify({ success: true, data: { templates: [] } }),
						{ status: 200 },
					);
				}
				if (url.includes("/api/tables?")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: {
								tables: [
									{
										id: "55",
										identifier: "remote_tbl",
										description: "desc",
										attributeCount: 1,
										nodeCount: 0,
									},
								],
								hasNextPage: false,
							},
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ success: true, data: {} }), {
					status: 200,
				});
			},
		});

		const remoteGraph = await remote.getGraphologyGraph({ mode: "schema" });
		expect(remoteGraph.nodes.length).toBeGreaterThan(0);

		const createdRemoteTbl = await remote.createTableSchema({
			identifier: "remote_tbl",
			columns: [
				{
					identifier: "host_id",
					typeIdentifier: "string",
					role: "reference",
					isRequired: true,
					reference: { targetTable: "cluster_hosts", cardinality: "N:1" },
				},
			],
		});
		expect(createdRemoteTbl.identifier).toBe("remote_tbl");
		expect(
			calls.some(
				(c) =>
					c.method === "PUT" &&
					c.url.includes("/api/tables/remote_tbl/columns/host_id"),
			),
		).toBe(true);

		const remoteTpls = await remote.listAutoTemplates("remote_tbl");
		expect(remoteTpls.some((t) => t.identifier === "auto-create-remote_tbl-node")).toBe(
			true,
		);

		const remoteGql = await remote.executeGraphQL("query { searchNodes { nodes { id } } }");
		expect(remoteGql.data).toBeDefined();

		await clientDb.close();
	});

	test("UI plugins & dialogs render SchemaBuilderDialog, QueryComposerViewPlugin, and GraphViewPlugin Graphology mode", async () => {
		const restoreDom = installMiniDom();
		try {
			const clientDb = new SqliteDatabase(":memory:");
			await createPortableGraphNode(clientDb, {
				databaseLabel: ":ui-dom-test:",
				logger: silentLogger,
			});
			const clientHeadless = await createHeadlessGraphDb({
				database: clientDb,
				databaseLabel: ":ui-dom-test:",
				runMigrations: false,
				logger: silentLogger,
			});
			const local = createLocalHeadlessClient(clientHeadless);

			const tSvc = await local.createTableSchema({
				identifier: "dom_services",
				columns: [{ identifier: "name", typeIdentifier: "string", role: "title" }],
			});
			const svcRow = await local.createRow({
				tableId: tSvc.id,
				tableIdentifier: "dom_services",
				title: "auth-gateway",
				content: "Auth gateway",
			});
			const tDep = await local.createTableSchema({
				identifier: "dom_deploys",
				columns: [
					{
						identifier: "svc_id",
						typeIdentifier: "string",
						role: "reference",
						reference: { targetTable: "dom_services", cardinality: "N:1" },
					},
				],
			});
			const cols = (await local.getTableColumns("dom_deploys")).columns;
			const graphology = await local.getGraphologyGraph({ mode: "schema" });
			const autoTemplates = await local.listAutoTemplates("dom_deploys");

			const slice: ViewDataSlice = {
				tables: [tSvc, tDep],
				table: tDep,
				columns: cols,
				rows: [],
				selectedRow: null,
				totalRows: 0,
				facets: [],
				graph: {
					focusNodeId: null,
					relationTypes: [],
					nodes: [],
					edges: [],
				},
				diagram: {
					mode: "erd",
					renderer: "graphology",
					theme: "obsidian-emerald",
					routing: "erd-step",
					rankdir: "LR",
					lineJump: true,
					dot: null,
					svg: null,
					graphology,
					capabilities: { available: false, reason: "n/a" },
					loading: false,
				},
				audit: null,
				referenceCandidatesByTable: {
					dom_services: [{ id: svcRow.id, label: svcRow.title ?? "auth-gateway" }],
				},
				autoTemplates,
				activeFilters: {},
				searchQuery: "",
			};

			// 1. SchemaBuilderDialog
			const dialogHost = new MiniElement("div");
			const ctrl = mountSchemaBuilderDialog(
				dialogHost as unknown as HTMLElement,
				local,
				async () => {},
				() => {},
			);
			ctrl.open(slice, "table");
			expect(dialogHost.children[0]?.getAttribute("open")).toBe("true");
			expect(
				dialogHost.children[0]
					?.findAll((el) => el.tagName === "H2")
					.some((h) => h.textContent.includes("Schema & Foreign Key Builder")),
			).toBe(true);
			ctrl.destroy();

			// 2. QueryComposerViewPlugin
			const queryRoot = new MiniElement("div");
			const intents: ViewIntent[] = [];
			const queryPlugin = createQueryComposerViewPlugin({
				client: local,
				editors: createDefaultFieldEditorRegistry(),
			});
			queryPlugin.mount(queryRoot as unknown as HTMLElement, (intent) => {
				intents.push(intent);
			});
			queryPlugin.update(slice);

			const runButtons = queryRoot.findAll(
				(el) => el.tagName === "BUTTON" && el.textContent.includes("Run GraphQL"),
			);
			expect(runButtons).toHaveLength(1);
			const selects = queryRoot.findAll((el) => el.tagName === "SELECT");
			// Template selector + FK reference candidate selector both present
			expect(selects.length).toBeGreaterThanOrEqual(2);
			const fkOptions = queryRoot.findAll(
				(el) => el.tagName === "OPTION" && el.textContent.includes("auth-gateway"),
			);
			expect(fkOptions.length).toBeGreaterThanOrEqual(1);
			queryPlugin.destroy();

			// 3. GraphViewPlugin in Graphology Interactive renderer mode
			const graphRoot = new MiniElement("div");
			const graphIntents: ViewIntent[] = [];
			const graphPlugin = createGraphViewPlugin();
			graphPlugin.mount(graphRoot as unknown as HTMLElement, (intent) => {
				graphIntents.push(intent);
			});
			graphPlugin.update(slice);

			const statusEl = graphRoot.findAll(
				(el) => el.className.includes("graph-diagram-status"),
			)[0];
			expect(statusEl?.textContent).toContain("Graphology (schema");
			const exportGraphologyBtn = graphRoot.findAll(
				(el) => el.tagName === "BUTTON" && el.textContent.includes("Export .graphology"),
			)[0];
			expect(exportGraphologyBtn).toBeDefined();
			exportGraphologyBtn?.click();
			expect(
				graphIntents.some((i) => i.type === "export-diagram-graphology"),
			).toBe(true);
			graphPlugin.destroy();

			// 4. Self-Documentation Hub: column/table description + versioned docs + DocsViewPlugin
			const docTbl = await local.createTableSchema?.({
				identifier: "self_doc_items",
				description: "초기 테이블 설명",
				columns: [
					{
						identifier: "target_svc_id",
						name: "대상 서비스",
						description: "연결될 서비스 노드 ID를 선택합니다.",
						typeIdentifier: "string",
						isRequired: true,
						role: "reference",
						reference: { targetTable: "dom_services", cardinality: "N:1" },
					},
				],
			});
			expect(docTbl).toBeDefined();
			if (!docTbl) throw new Error("Expected created table");

			await local.updateTableDescription?.(docTbl.id, "갱신된 테이블 목적 설명");
			const updatedProfile = await local.getTableColumns(docTbl.identifier);
			const targetCol = updatedProfile.columns.find(
				(c) => c.identifier === "target_svc_id",
			);
			expect(targetCol?.description).toBe("연결될 서비스 노드 ID를 선택합니다.");
			if (targetCol) {
				await local.updateColumnDescription?.(targetCol.id, {
					description: "외래키로 연결되는 서비스 ID",
				});
			}
			const profileAfterColEdit = await local.getTableColumns(docTbl.identifier);
			const refreshedCol = profileAfterColEdit.columns.find(
				(c) => c.identifier === "target_svc_id",
			);
			expect(refreshedCol?.description).toBe("외래키로 연결되는 서비스 ID");

			const v1 = await local.saveTableDoc?.({
				tableId: docTbl.id,
				category: "usage",
				content: "# v1 사용법\n기본 설명",
				asNewVersion: true,
			});
			expect(v1?.version).toBe(1);
			expect(v1?.isActive).toBe(true);

			const v2 = await local.saveTableDoc?.({
				tableId: docTbl.id,
				category: "usage",
				content: "# v2 사용법\n보완된 설명",
				asNewVersion: true,
			});
			expect(v2?.version).toBe(2);
			expect(v2?.isActive).toBe(true);

			if (v1) {
				await local.activateTableDoc?.(v1.id);
			}
			const listedDocs = (await local.listTableDocs?.(docTbl.id, "usage")) ?? [];
			expect(listedDocs.find((d) => d.version === 1)?.isActive).toBe(true);
			expect(listedDocs.find((d) => d.version === 2)?.isActive).toBe(false);
			if (v2) {
				await local.deleteTableDoc?.(v2.id);
			}
			const remainingDocs = (await local.listTableDocs?.(docTbl.id, "usage")) ?? [];
			expect(remainingDocs).toHaveLength(1);

			const { buildTableHandbookMarkdown, createDefaultViewRegistry } =
				await import("@/presentation/ui/index.js");
			const docsPlugin = createDefaultViewRegistry(
				createDefaultFieldEditorRegistry(),
			).find((v) => v.id === "docs");
			expect(docsPlugin?.id).toBe("docs");

			const updatedTables = await local.inspectArchitecture();
			const freshTbl = updatedTables.find((t) => t.id === docTbl.id);
			if (!freshTbl) throw new Error("Expected updated table summary");
			const handbook = buildTableHandbookMarkdown({
				table: freshTbl,
				columns: profileAfterColEdit.columns,
				docs: remainingDocs,
			});
			expect(handbook).toContain("# self_doc_items 테이블 설명서 핸드북");
			expect(handbook).toContain("외래키로 연결되는 서비스 ID");
			expect(handbook).toContain("# v1 사용법");

			const docsRoot = new MiniElement("div");
			const docsIntents: ViewIntent[] = [];
			docsPlugin?.mount(docsRoot as unknown as HTMLElement, (intent) => {
				docsIntents.push(intent);
			});
			docsPlugin?.update({
				...slice,
				table: freshTbl,
				tables: updatedTables,
				columns: profileAfterColEdit.columns,
				columnProfile: profileAfterColEdit,
				tableDocs: remainingDocs,
			});
			const exportMdBtn = docsRoot.findAll(
				(el) => el.tagName === "BUTTON" && el.textContent.includes(".md"),
			)[0];
			expect(exportMdBtn).toBeDefined();
			exportMdBtn?.click();
			expect(
				docsIntents.some((i) => i.type === "export-table-docs-markdown"),
			).toBe(true);
			docsPlugin?.destroy();

			await clientDb.close();
		} finally {
			restoreDom();
		}
	});
});
