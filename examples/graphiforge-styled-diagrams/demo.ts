import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getPresetBlueprint } from "@/application/blueprints/PresetBlueprints.js";
import { LogLevel } from "@/application/ports/ILogger.js";
import { createHeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import { Database as SqliteDatabase } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import {
	getGraphiForgeCapabilities,
	renderStyledSvgWithGraphiForge,
} from "@/infrastructure/diagrams/GraphiForgeBridge.js";
import { ConsoleLogger } from "@/infrastructure/logging/ConsoleLogger.js";

async function main(): Promise<void> {
	const writeSamples = process.argv.includes("--write-samples");
	const sqliteDb = new SqliteDatabase(":memory:");
	const db = await createHeadlessGraphDb({
		database: sqliteDb,
		databaseLabel: "demo:diagram",
		runMigrations: true,
		logger: new ConsoleLogger(LogLevel.ERROR, false),
	});

	try {
		const applied = await db.ia.applyBlueprint(
			getPresetBlueprint("product-spec"),
		);
		const domainsTableId = applied.tables.spec_domains;
		const reqsTableId = applied.tables.spec_requirements;
		const compsTableId = applied.tables.spec_components;
		if (!domainsTableId || !reqsTableId || !compsTableId) {
			throw new Error("Expected product-spec preset tables to be created");
		}

		const compExporter = await db.createNode({
			tableId: compsTableId,
			tableIdentifier: "spec_components",
			title: "DiagramDotExporter",
			content: "Pure-TS Graph & Schema ERD DOT builder",
			attributes: { layer: "application", stability: "stable" },
		});
		const compBridge = await db.createNode({
			tableId: compsTableId,
			tableIdentifier: "spec_components",
			title: "GraphiForgeBridge",
			content: "Node SVG renderer invoking GraphiForge style engine",
			attributes: { layer: "infrastructure", stability: "stable" },
		});

		const req = await db.createNode({
			tableId: reqsTableId,
			tableIdentifier: "spec_requirements",
			title: "Support Multi-Theme ERD & Graph SVGs",
			content: "Render Graph & Schema ERD with 15 GraphiForge presets",
			attributes: {
				status: "approved",
				priority: 95,
				owner: "platform-team",
				release: "v1.2",
			},
		});

		const dependsOnType =
			await db.repositories.relationTypes.findByIdentifier("dependsOn");
		const implementedByType =
			await db.repositories.relationTypes.findByIdentifier("implementedBy");
		if (!dependsOnType || !implementedByType) {
			throw new Error("Expected product-spec relation types");
		}

		await db.createRelation({
			tableId: compsTableId,
			sourceNodeId: compBridge.node.id,
			targetNodeId: compExporter.node.id,
			relationTypeId: String(dependsOnType.getId()),
			strength: 1,
		});
		await db.createRelation({
			tableId: reqsTableId,
			sourceNodeId: req.node.id,
			targetNodeId: compExporter.node.id,
			relationTypeId: String(implementedByType.getId()),
			strength: 1,
		});

		// 1) Zero-dep DOT export for Schema ERD and Graph mode
		const erdDot = await db.ia.exportDiagramDot({
			mode: "erd",
			rankdir: "LR",
		});
		const graphDot = await db.ia.exportDiagramDot({
			mode: "graph",
			tableIdentifier: "spec_components",
			focusNodeId: compBridge.node.id,
			rankdir: "LR",
		});

		// 2) Inspect GraphiForge capabilities and render styled SVGs if available
		const caps = await getGraphiForgeCapabilities();
		let erdSvgBytes = 0;
		let graphSvgBytes = 0;
		let erdElapsedMs: number | null = null;
		let graphElapsedMs: number | null = null;

		if (caps.available) {
			const erdSvg = await renderStyledSvgWithGraphiForge(erdDot.dot, {
				theme: "enterprise-blueprint",
				routing: "erd-step",
				lineJump: true,
			});
			const graphSvg = await renderStyledSvgWithGraphiForge(graphDot.dot, {
				theme: "obsidian-emerald",
				routing: "ortho-rounded",
				lineJump: true,
			});
			erdSvgBytes = Buffer.byteLength(erdSvg.svg, "utf8");
			graphSvgBytes = Buffer.byteLength(graphSvg.svg, "utf8");
			erdElapsedMs = erdSvg.elapsedMs;
			graphElapsedMs = graphSvg.elapsedMs;

			if (writeSamples) {
				const outDir = resolve("tmp/diagram-samples");
				mkdirSync(outDir, { recursive: true });
				writeFileSync(resolve(outDir, "product-spec-erd.dot"), erdDot.dot, "utf8");
				writeFileSync(resolve(outDir, "product-spec-erd.svg"), erdSvg.svg, "utf8");
				writeFileSync(resolve(outDir, "components-graph.dot"), graphDot.dot, "utf8");
				writeFileSync(resolve(outDir, "components-graph.svg"), graphSvg.svg, "utf8");
			}
		}

		console.log(
			JSON.stringify(
				{
					role: "Role 5: Diagram Authoring & GraphiForge Styling",
					erdDot: {
						tableCount: erdDot.tableCount,
						nodeCount: erdDot.nodeCount,
						edgeCount: erdDot.edgeCount,
						dotLength: erdDot.dot.length,
					},
					graphDot: {
						tableIdentifier: "spec_components",
						nodeCount: graphDot.nodeCount,
						edgeCount: graphDot.edgeCount,
						dotLength: graphDot.dot.length,
					},
					graphiForge: {
						available: caps.available,
						dotAvailable: caps.dotAvailable,
						themeCount: caps.themes.length,
						routingCount: caps.routingModes.length,
						erdSvgBytes,
						erdElapsedMs,
						graphSvgBytes,
						graphElapsedMs,
					},
				},
				null,
				2,
			),
		);
	} finally {
		await db.dispose();
	}
}

await main();
