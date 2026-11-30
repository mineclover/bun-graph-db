import { GraphTraversalService } from "@/application/services/GraphTraversalService.js";
import type {
	ColumnConfig,
	TableColumnProfile,
	TableColumnSummary,
} from "@/domain/value-objects/ColumnConfig.js";
import {
	buildSchemaErdRelations,
	computeDiagramSubgraph,
	exportGraphToDot,
	exportSchemaToErdDot,
} from "./DiagramDotExporter.js";
import {
	exportSchemaToGraphology,
	exportSubgraphToGraphology,
	type SerializedGraphologyGraph,
} from "./GraphologyExporter.js";
import type {
	AppliedBlueprintResult,
	ApplyBlueprintOptions,
	ArchitectureAuditOptions,
	ArchitectureAuditResult,
	ArchitectureInspectionResult,
	BlueprintDiffResult,
	ExportBlueprintOptions,
	IaContextPackInput,
	IaContextPackResult,
	IaDiagramDotOptions,
	IaDiagramDotResult,
	IaGraphologyOptions,
	IaOutlineOptions,
	IaOutlineResult,
	IaPathQueryInput,
	IaPathQueryResult,
	IaStructuredQuery,
	IaStructuredQueryResult,
	InformationArchitectureBlueprint,
	InformationArchitectureDeps,
} from "./InformationArchitectureTypes.js";
import { IaArchitectureAuditor } from "./ia/IaArchitectureAuditor.js";
import { IaBlueprintManager } from "./ia/IaBlueprintManager.js";
import { IaQueryEngine } from "./ia/IaQueryEngine.js";

export * from "./InformationArchitectureTypes.js";

/**
 * Facade coordinating declarative Information Architecture (IA) blueprints,
 * zero-embedding structured queries/outlines/paths/context packs, column configuration,
 * and architecture auditing across modular collaborator services.
 */
export class InformationArchitectureService {
	private readonly keyToNodeId = new Map<string, string>();
	private readonly graphTraversal: GraphTraversalService;
	private readonly blueprints: IaBlueprintManager;
	private readonly queries: IaQueryEngine;
	private readonly auditor: IaArchitectureAuditor;

	constructor(private readonly deps: InformationArchitectureDeps) {
		this.graphTraversal = new GraphTraversalService(
			deps.nodeRepository,
			deps.nodeRelationRepository,
		);
		this.blueprints = new IaBlueprintManager(this.deps, this.keyToNodeId);
		this.queries = new IaQueryEngine(
			this.deps,
			this.graphTraversal,
			this.blueprints,
		);
		this.auditor = new IaArchitectureAuditor(this.deps);
	}

	getNodeIdByKey(key: string): string | undefined {
		return this.blueprints.getNodeIdByKey(key);
	}

	async hydrateKeyIndex(): Promise<Map<string, string>> {
		return await this.blueprints.hydrateKeyIndex();
	}

	async resolveNodeIdByKey(key: string): Promise<string | undefined> {
		return await this.blueprints.resolveNodeIdByKey(key);
	}

	async applyBlueprint(
		blueprint: InformationArchitectureBlueprint,
		options: ApplyBlueprintOptions = {},
	): Promise<AppliedBlueprintResult> {
		return await this.blueprints.applyBlueprint(blueprint, options);
	}

	async diffBlueprint(
		blueprint: InformationArchitectureBlueprint,
	): Promise<BlueprintDiffResult> {
		return await this.blueprints.diffBlueprint(blueprint);
	}

	async exportBlueprint(
		options: ExportBlueprintOptions = {},
	): Promise<InformationArchitectureBlueprint> {
		return await this.blueprints.exportBlueprint(options);
	}

	async queryStructured(
		query: IaStructuredQuery,
	): Promise<IaStructuredQueryResult> {
		return await this.queries.queryStructured(query);
	}

	async getOutline(options: IaOutlineOptions): Promise<IaOutlineResult> {
		return await this.queries.getOutline(options);
	}

	async queryPath(input: IaPathQueryInput): Promise<IaPathQueryResult> {
		return await this.queries.queryPath(input);
	}

	async assembleContextPack(
		input: IaContextPackInput,
	): Promise<IaContextPackResult> {
		return await this.queries.assembleContextPack(input);
	}

	async auditArchitecture(
		options: ArchitectureAuditOptions = {},
	): Promise<ArchitectureAuditResult> {
		return await this.auditor.auditArchitecture(options);
	}

	async inspectArchitecture(): Promise<ArchitectureInspectionResult> {
		return await this.auditor.inspectArchitecture();
	}

	async getTableColumns(tableIdentifier: string): Promise<TableColumnProfile> {
		return await this.blueprints.getTableColumns(tableIdentifier);
	}

	async configureColumn(
		tableIdentifier: string,
		attributeIdentifier: string,
		options: ColumnConfig,
	): Promise<TableColumnSummary> {
		return await this.blueprints.configureColumn(
			tableIdentifier,
			attributeIdentifier,
			options,
		);
	}

	private async collectDiagramContext(options: {
		includeAllTables: boolean;
		tableIdentifier?: string;
	}) {
		const inspection = await this.inspectArchitecture();
		const targetTables = inspection.tables.filter((t) => {
			if (t.identifier === "ui_views") return false;
			if (options.tableIdentifier) return t.identifier === options.tableIdentifier;
			return true;
		});

		const relTypePage = await this.deps.relationTypeRepository.findAll({
			limit: 500,
			offset: 0,
		});
		const relTypeMap = new Map<string, string>();
		for (const rt of relTypePage.data ?? relTypePage.nodes ?? []) {
			relTypeMap.set(String(rt.getId()), rt.getIdentifier());
		}

		const nodeTableById = new Map<string, string>();
		const graphNodes: Array<{
			id: string;
			label: string;
			tableIdentifier: string;
		}> = [];
		const relations: Array<{
			id: string;
			tableId: string;
			sourceNodeId: string;
			targetNodeId: string;
			relationType: string;
			strength?: number | null;
		}> = [];
		const seenRelIds = new Set<string>();

		const readNodesForTable = async (
			tableId: string,
			tableIdentifier: string,
		): Promise<void> => {
			let offset = 0;
			for (let pageNo = 0; pageNo < 10_000; pageNo += 1) {
				const page = await this.deps.nodeRepository.findByTableId(
					tableId as never,
					{ limit: 500, offset },
				);
				const items = page.data ?? page.nodes ?? [];
				for (const node of items) {
					const id = String(node.getId());
					nodeTableById.set(id, tableIdentifier);
					graphNodes.push({
						id,
						label:
							node.getTitle()?.trim() ||
							node.getContent().slice(0, 38) ||
							`#${id}`,
						tableIdentifier,
					});
				}
				if (!(page.hasNextPage || page.hasMore) || items.length === 0) break;
				offset += 500;
			}
		};

		const readRelationsForTable = async (tableId: string): Promise<void> => {
			let offset = 0;
			for (let pageNo = 0; pageNo < 10_000; pageNo += 1) {
				const page = await this.deps.nodeRelationRepository.findByTableId(
					tableId as never,
					{ limit: 500, offset },
				);
				const items = page.data ?? page.nodes ?? [];
				for (const rel of items) {
					const id = String(rel.getId());
					if (seenRelIds.has(id)) continue;
					seenRelIds.add(id);
					const srcId = String(rel.getSourceNodeId());
					const dstId = String(rel.getTargetNodeId());
					if (!srcId || !dstId || srcId === "null" || dstId === "null") {
						continue;
					}
					relations.push({
						id,
						tableId: String(rel.getTableId()),
						sourceNodeId: srcId,
						targetNodeId: dstId,
						relationType:
							relTypeMap.get(String(rel.getRelationTypeId())) ??
							String(rel.getRelationTypeId()),
						strength: rel.getStrength(),
					});
				}
				if (!(page.hasNextPage || page.hasMore) || items.length === 0) break;
				offset += 500;
			}
		};

		for (const table of inspection.tables) {
			if (table.identifier === "ui_views") continue;
			const shouldInclude =
				options.includeAllTables ||
				!options.tableIdentifier ||
				table.identifier === options.tableIdentifier;
			if (shouldInclude) {
				await readNodesForTable(table.id, table.identifier);
				await readRelationsForTable(table.id);
			}
		}

		const loadSchemaTablesWithTypes = async () => {
			const attrTypePage = await this.deps.attributeTypeRepository.findAll({
				limit: 200,
				offset: 0,
			});
			const attrTypeMap = new Map<string, string>();
			for (const at of attrTypePage.data ?? attrTypePage.nodes ?? []) {
				attrTypeMap.set(String(at.getId()), at.getIdentifier());
			}
			const erdTables = await Promise.all(
				targetTables.map(async (table) => {
					const profile = await this.getTableColumns(table.identifier);
					return {
						id: table.id,
						identifier: table.identifier,
						description: table.description,
						nodeCount: table.nodeCount,
						columns: profile.columns.map((col) => ({
							...col,
							attributeTypeId:
								attrTypeMap.get(col.attributeTypeId) ?? col.attributeTypeId,
						})),
					};
				}),
			);
			const erdRelations = buildSchemaErdRelations(
				erdTables,
				relations,
				nodeTableById,
			);
			return { erdTables, erdRelations };
		};

		return {
			targetTables,
			graphNodes,
			relations,
			loadSchemaTablesWithTypes,
		};
	}

	async exportDiagramDot(
		options: IaDiagramDotOptions = {},
	): Promise<IaDiagramDotResult> {
		const mode = options.mode === "erd" ? "erd" : "graph";
		const rankdir = options.rankdir === "TB" ? "TB" : "LR";
		const ctx = await this.collectDiagramContext({
			includeAllTables: mode === "erd",
			tableIdentifier: options.tableIdentifier,
		});

		if (mode === "erd") {
			const { erdTables, erdRelations } =
				await ctx.loadSchemaTablesWithTypes();
			const dot = exportSchemaToErdDot(erdTables, erdRelations, {
				rankdir,
				title: options.title,
			});
			return {
				mode: "erd",
				dot,
				nodeCount: erdTables.length,
				edgeCount: erdRelations.length,
				tableCount: erdTables.length,
			};
		}

		const subgraph = computeDiagramSubgraph(
			ctx.graphNodes,
			ctx.relations,
			options.focusNodeId,
			options.relationTypes,
		);
		const dot = exportGraphToDot(subgraph, {
			rankdir,
			title:
				options.title ??
				(options.tableIdentifier
					? `${options.tableIdentifier} Dependency Graph`
					: "Bun Graph DB Knowledge Graph"),
		});
		return {
			mode: "graph",
			dot,
			nodeCount: subgraph.nodes.length,
			edgeCount: subgraph.edges.length,
			tableCount: ctx.targetTables.length,
		};
	}

	async exportGraphology(
		options: IaGraphologyOptions = {},
	): Promise<SerializedGraphologyGraph> {
		const mode = options.mode === "graph" ? "graph" : "schema";
		const ctx = await this.collectDiagramContext({
			includeAllTables: mode === "schema",
			tableIdentifier: options.tableIdentifier,
		});

		if (mode === "schema") {
			const { erdTables, erdRelations } =
				await ctx.loadSchemaTablesWithTypes();
			return exportSchemaToGraphology(erdTables, erdRelations, {
				name: options.name,
			});
		}

		const subgraph = computeDiagramSubgraph(
			ctx.graphNodes,
			ctx.relations,
			options.focusNodeId,
			options.relationTypes,
		);
		return exportSubgraphToGraphology(subgraph, {
			name:
				options.name ??
				(options.tableIdentifier
					? `${options.tableIdentifier} Dependency Subgraph`
					: "Bun Graph DB Subgraph"),
		});
	}
}
