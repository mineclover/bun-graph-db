import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { getPresetBlueprint } from "@/application/blueprints/PresetBlueprints.js";
import type { ILogger } from "@/application/ports/ILogger.js";
import {
	buildSchemaErdRelations,
	computeDiagramSubgraph,
	exportGraphToDot,
	exportSchemaToErdDot,
	GRAPHIFORGE_ROUTING_MODES,
	GRAPHIFORGE_THEME_PRESETS,
} from "@/application/services/DiagramDotExporter.js";
import { runCli } from "@/cli/index.js";
import { createHeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import {
	createPortableGraphNode,
	type PortableGraphNode,
} from "@/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import {
	getGraphiForgeCapabilities,
	renderStyledSvgWithGraphiForge,
} from "@/infrastructure/diagrams/GraphiForgeBridge.js";
import { MODERN_MCP_PROTOCOL_VERSION } from "@/mcp/http-server/modern-protocol.js";
import { handleDiagramRoute } from "@/presentation/http/routes/DiagramRoutes.js";

const silentLogger: ILogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

describe("GraphiForge diagram & schema ERD bridge", () => {
	const tempRoot = join(tmpdir(), `bgdb-diagram-test-${Date.now()}`);
	const dbPath = join(tempRoot, "diagram.sqlite");
	let nodeDatabase: SqliteDatabase;
	let portableNode: PortableGraphNode;
	let nodeDb: Awaited<ReturnType<typeof createHeadlessGraphDb>>;

	beforeAll(async () => {
		mkdirSync(tempRoot, { recursive: true });
		nodeDatabase = new SqliteDatabase(":memory:");
		portableNode = await createPortableGraphNode(nodeDatabase, {
			databaseLabel: ":diagram-bridge-test:",
			logger: silentLogger,
		});
		nodeDb = await createHeadlessGraphDb({
			database: nodeDatabase,
			databaseLabel: ":diagram-bridge-test:",
			runMigrations: false,
			logger: silentLogger,
		});
		const applied = await portableNode.ia.applyBlueprint(
			getPresetBlueprint("product-spec"),
		);
		const compTableId = applied.tables.spec_components;
		const reqTableId = applied.tables.spec_requirements;
		if (!compTableId || !reqTableId) {
			throw new Error("Expected product-spec tables");
		}
		const a = await nodeDb.createNode({
			tableId: compTableId,
			tableIdentifier: "spec_components",
			title: "Exporter",
			content: "Pure DOT exporter",
			attributes: { layer: "application", stability: "stable" },
		});
		const b = await nodeDb.createNode({
			tableId: compTableId,
			tableIdentifier: "spec_components",
			title: "Bridge",
			content: "Node SVG bridge",
			attributes: { layer: "infrastructure", stability: "beta" },
		});
		const req = await nodeDb.createNode({
			tableId: reqTableId,
			tableIdentifier: "spec_requirements",
			title: "Render SVGs",
			content: "Style DOT with GraphiForge",
			attributes: {
				status: "approved",
				priority: 90,
				owner: "platform-team",
				release: "v1.2",
			},
		});
		const dependsOnType =
			await nodeDb.repositories.relationTypes.findByIdentifier("dependsOn");
		const implementedByType =
			await nodeDb.repositories.relationTypes.findByIdentifier("implementedBy");
		if (!dependsOnType || !implementedByType) {
			throw new Error("Expected product-spec relation types");
		}
		await nodeDb.createRelation({
			tableId: compTableId,
			sourceNodeId: a.node.id,
			targetNodeId: b.node.id,
			relationTypeId: String(dependsOnType.getId()),
		});
		await nodeDb.createRelation({
			tableId: reqTableId,
			sourceNodeId: req.node.id,
			targetNodeId: a.node.id,
			relationTypeId: String(implementedByType.getId()),
		});

		// Seed on-disk SQLite DB for CLI diagram tests (empty tables so knowledge preset defaults work cleanly)
		const cliAdapter = new SqliteDatabase(dbPath);
		const cliDb = await createHeadlessGraphDb({
			database: cliAdapter,
			databaseLabel: dbPath,
			runMigrations: true,
			logger: silentLogger,
		});
		try {
			await cliDb.ia.applyBlueprint(getPresetBlueprint("knowledge"));
		} finally {
			await cliDb.dispose();
		}
	});

	afterAll(async () => {
		await portableNode.dispose();
		nodeDatabase.close();
		if (existsSync(tempRoot)) {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("exportGraphToDot renders SCC subgraphs, focus impact styling, and escaped quotes", () => {
		const subgraph = computeDiagramSubgraph(
			[
				{ id: "1", label: 'Service "Alpha"', tableIdentifier: "components" },
				{ id: "2", label: "Service Beta", tableIdentifier: "components" },
				{ id: "3", label: "Standalone Gamma", tableIdentifier: "components" },
			],
			[
				{
					id: "e1",
					tableId: "t1",
					sourceNodeId: "1",
					targetNodeId: "2",
					relationType: "depends_on",
				},
				{
					id: "e2",
					tableId: "t1",
					sourceNodeId: "2",
					targetNodeId: "1",
					relationType: "derived_from",
				},
			],
			"1",
		);
		const dot = exportGraphToDot(subgraph, { rankdir: "LR" });
		expect(dot).toContain("digraph bun_graph_db");
		expect(dot).toContain("subgraph cluster_scc_");
		expect(dot).toContain('Service \\"Alpha\\"');
		expect(dot).toContain("peripheries=2, penwidth=2.4");
		expect(dot).toContain('label="depends_on"');
		expect(dot).toContain('style="dashed"');
	});

	test("exportSchemaToErdDot & buildSchemaErdRelations emit GraphiForge HTML table ERD", () => {
		const erdTables = [
			{
				id: "t1",
				identifier: "orders",
				nodeCount: 12,
				columns: [
					{
						id: "c1",
						identifier: "status",
						name: "Status",
						description: null,
						attributeTypeId: "string",
						isRequired: true,
						config: { role: "status" as const, enumValues: ["open", "closed"] },
					},
				],
			},
			{
				id: "t2",
				identifier: "customers",
				nodeCount: 5,
				columns: [],
			},
		];
		const rels = buildSchemaErdRelations(
			erdTables,
			[
				{
					id: "r1",
					tableId: "t1",
					sourceNodeId: "10",
					targetNodeId: "20",
					relationType: "belongs_to",
				},
			],
			new Map([
				["10", "orders"],
				["20", "customers"],
			]),
		);
		expect(rels).toHaveLength(1);
		expect(rels[0]).toMatchObject({
			sourceTableIdentifier: "orders",
			targetTableIdentifier: "customers",
			relationType: "belongs_to",
			edgeCount: 1,
		});
		const dot = exportSchemaToErdDot(erdTables, rels, { rankdir: "TB" });
		expect(dot).toContain("digraph bun_graph_db_erd");
		expect(dot).toContain("<TABLE BORDER=\"0\" CELLBORDER=\"1\"");
		expect(dot).toContain("REQ ENUM(2)");
		expect(dot).toContain('label="belongs_to"');
	});

	test("ia.exportDiagramDot and MCP tool diagram-export-dot produce graph and ERD DOT", async () => {
		const erd = await portableNode.ia.exportDiagramDot({ mode: "erd" });
		expect(erd.mode).toBe("erd");
		expect(erd.tableCount).toBeGreaterThanOrEqual(3);
		expect(erd.dot).toContain("digraph bun_graph_db_erd");

		const res = await portableNode.fetch(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"MCP-Protocol-Version": MODERN_MCP_PROTOCOL_VERSION,
					"Mcp-Method": "tools/call",
					"Mcp-Name": "diagram-export-dot",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "diag-mcp-1",
					method: "tools/call",
					params: {
						name: "diagram-export-dot",
						arguments: {
							mode: "graph",
							tableIdentifier: "spec_components",
						},
						_meta: {
							"io.modelcontextprotocol/protocolVersion":
								MODERN_MCP_PROTOCOL_VERSION,
							"io.modelcontextprotocol/clientCapabilities": {},
							"io.modelcontextprotocol/clientInfo": {
								name: "diagram-test",
								version: "1.0.0",
							},
						},
					},
				}),
			}),
		);
		expect(res.status).toBe(200);
		const payload = (await res.json()) as {
			result: {
				isError?: boolean;
				structuredContent?: { mode: string; dot: string; nodeCount: number };
			};
		};
		expect(payload.result.isError).toBe(false);
		expect(payload.result.structuredContent?.mode).toBe("graph");
		expect(payload.result.structuredContent?.dot).toContain("digraph bun_graph_db");
		expect(payload.result.structuredContent?.nodeCount).toBeGreaterThanOrEqual(2);
	});

	test("GraphiForgeBridge validates allowlists and renders real SVGs when GraphiForge is available", async () => {
		const caps = await getGraphiForgeCapabilities();
		expect(caps.themes.length).toBe(GRAPHIFORGE_THEME_PRESETS.length);
		expect(caps.routingModes.length).toBe(GRAPHIFORGE_ROUTING_MODES.length);

		await expect(
			renderStyledSvgWithGraphiForge("digraph x { a -> b; }", {
				theme: "nonexistent-theme",
			}),
		).rejects.toThrow(/Unsupported GraphiForge theme/);

		await expect(
			renderStyledSvgWithGraphiForge("digraph x { a -> b; }", {
				routing: "bogus-routing",
			}),
		).rejects.toThrow(/Unsupported GraphiForge routing/);

		await expect(renderStyledSvgWithGraphiForge("   ")).rejects.toThrow(
			/non-empty/,
		);

		if (caps.available) {
			const erd = await portableNode.ia.exportDiagramDot({ mode: "erd" });
			const lightSvg = await renderStyledSvgWithGraphiForge(erd.dot, {
				theme: "cloud-light",
				routing: "erd-step",
				lineJump: true,
			});
			expect(lightSvg.svg).toContain("<svg");
			expect(lightSvg.theme).toBe("cloud-light");

			const darkSvg = await renderStyledSvgWithGraphiForge(erd.dot, {
				theme: "obsidian-emerald",
				routing: "ortho-rounded",
				lineJump: true,
			});
			expect(darkSvg.svg).toContain("<svg");
			expect(darkSvg.theme).toBe("obsidian-emerald");
			expect(darkSvg.svg).not.toEqual(lightSvg.svg);
		}
	});

	test("DiagramRoutes handles /api/diagrams/themes, /api/diagrams/dot, and /api/diagrams/render-svg", async () => {
		const themesRes = await handleDiagramRoute(
			new Request("http://localhost/api/diagrams/themes"),
			new URL("http://localhost/api/diagrams/themes"),
			portableNode.ia,
		);
		expect(themesRes?.status).toBe(200);
		const themesBody = (await themesRes?.json()) as {
			success: boolean;
			data: { themes: unknown[]; routingModes: unknown[]; available: boolean };
		};
		expect(themesBody.success).toBe(true);
		expect(themesBody.data.themes).toHaveLength(15);
		expect(themesBody.data.routingModes).toHaveLength(9);

		const dotRes = await handleDiagramRoute(
			new Request("http://localhost/api/diagrams/dot?mode=erd&format=dot"),
			new URL("http://localhost/api/diagrams/dot?mode=erd&format=dot"),
			portableNode.ia,
		);
		expect(dotRes?.status).toBe(200);
		expect(dotRes?.headers.get("Content-Type")).toContain("text/vnd.graphviz");
		expect(await dotRes?.text()).toContain("digraph bun_graph_db_erd");

		const badSvgRes = await handleDiagramRoute(
			new Request("http://localhost/api/diagrams/render-svg", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "erd", theme: "invalid-theme" }),
			}),
			new URL("http://localhost/api/diagrams/render-svg"),
			portableNode.ia,
		);
		expect(badSvgRes?.status).toBe(400);

		const caps = await getGraphiForgeCapabilities();
		if (caps.available) {
			const svgRes = await handleDiagramRoute(
				new Request("http://localhost/api/diagrams/render-svg", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						mode: "erd",
						theme: "obsidian-emerald",
						routing: "erd-step",
						lineJump: true,
					}),
				}),
				new URL("http://localhost/api/diagrams/render-svg"),
				portableNode.ia,
			);
			expect(svgRes?.status).toBe(200);
			const svgBody = (await svgRes?.json()) as {
				success: boolean;
				data: { svg: string; dot: string; theme: string };
			};
			expect(svgBody.success).toBe(true);
			expect(svgBody.data.svg).toContain("<svg");
			expect(svgBody.data.theme).toBe("obsidian-emerald");
		}
	});

	test("CLI `graph-memory diagram` exports DOT and SVG outputs", async () => {
		const dotOut: string[] = [];
		const dotCode = await runCli(
			[
				"diagram",
				"--database-path",
				dbPath,
				"--mode",
				"erd",
				"--format",
				"dot",
				"--json",
			],
			{ stdout: (line) => dotOut.push(line) },
		);
		expect(dotCode).toBe(0);
		const parsedDot = JSON.parse(dotOut.join("\n")) as {
			mode: string;
			format: string;
			dot: string;
		};
		expect(parsedDot.mode).toBe("erd");
		expect(parsedDot.format).toBe("dot");
		expect(parsedDot.dot).toContain("ia_documents");

		const caps = await getGraphiForgeCapabilities();
		if (caps.available) {
			const outSvgPath = join(tempRoot, "cli-erd.svg");
			const svgOut: string[] = [];
			const svgCode = await runCli(
				[
					"diagram",
					"--database-path",
					dbPath,
					"--mode",
					"erd",
					"--format",
					"svg",
					"--theme",
					"enterprise-blueprint",
					"--routing",
					"erd-step",
					"--output",
					outSvgPath,
				],
				{ stdout: (line) => svgOut.push(line) },
			);
			expect(svgCode).toBe(0);
			expect(existsSync(outSvgPath)).toBe(true);
			const written = readFileSync(outSvgPath, "utf8");
			expect(written).toContain("<svg");
		}
	});
});
