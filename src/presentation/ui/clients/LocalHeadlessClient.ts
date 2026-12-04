import {
	getPresetBlueprint,
	type PresetBlueprintName,
} from "@/application/blueprints/PresetBlueprints.js";
import type {
	ConsolidateInput,
	MemoryStatsOutput,
	RecallInput,
	RememberInput,
} from "@/application/services/AiMemoryService.js";
import {
	GRAPHIFORGE_ROUTING_MODES,
	GRAPHIFORGE_THEME_PRESETS,
} from "@/application/services/DiagramDotExporter.js";
import type {
	IaOutlineOptions,
	IaStructuredQuery,
	InformationArchitectureBlueprint,
} from "@/application/services/InformationArchitectureTypes.js";
import type { HeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import type {
	AttributeId,
	DocId,
	NodeRelationId,
	TableId,
} from "@/core/types/CommonTypes.js";
import { Doc, DocCategory } from "@/domain/entities/Doc.js";
import { RelationType } from "@/domain/entities/RelationType.js";
import type {
	ColumnConfig,
	TableColumnProfile,
	TableColumnSummary,
} from "@/domain/value-objects/ColumnConfig.js";
import type { SafeJsonValue } from "@/shared/utils/safeJson.js";
import {
	computeGraphAnalytics,
	synthesizeSchemaTemplates,
	UI_VIEWS_TABLE_IDENTIFIER,
	validateRowDraft,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type {
	AllocatedKeySummary,
	AutoQueryTemplateSummary,
	ChangeScope,
	CreateRowCommand,
	CreateTableSchemaInput,
	DependencyGraphQuery,
	DiagramRendererCapabilities,
	GraphQLRunResult,
	GraphSubgraph,
	IGraphPlatformClient,
	KeyRuleSummary,
	MoveHierarchyCommand,
	PlatformDocCategory,
	PlatformRelation,
	PlatformRelationType,
	PlatformRow,
	PlatformTableDoc,
	PlatformTableSummary,
	RelationCommand,
	SavedViewConfig,
	SaveTableDocCommand,
	SchemaColumnDraft,
	UpdateRowCommand,
} from "@/presentation/ui/contracts.js";

export interface LocalHeadlessClientOptions {
	onSaveSnapshot?: (key: string) => Promise<{ key: string; bytes: number }>;
	onRestoreSnapshot?: (key: string) => Promise<void>;
}

export function createLocalHeadlessClient(
	db: HeadlessGraphDb,
	options: LocalHeadlessClientOptions = {},
): IGraphPlatformClient {
	const listeners = new Set<
		(event: { scope: ChangeScope; tableId?: string }) => void
	>();

	const notify = (scope: ChangeScope, tableId?: string): void => {
		for (const listener of listeners) {
			listener(tableId ? { scope, tableId } : { scope });
		}
	};

	const ensureUiViewsTable = async (): Promise<string> => {
		const existing = await db.getTable(UI_VIEWS_TABLE_IDENTIFIER);
		if (existing) return existing.id;
		const created = await db.createTable({
			identifier: UI_VIEWS_TABLE_IDENTIFIER,
			description: "Platform Saved View definitions (SSOT)",
		});
		return created.table.id;
	};

	return {
		mode: "local-headless",

		async inspectArchitecture(): Promise<PlatformTableSummary[]> {
			const inspection = await db.ia.inspectArchitecture();
			return inspection.tables.map((t) => ({
				id: t.id,
				identifier: t.identifier,
				description: t.description,
				attributeCount: t.attributeCount,
				nodeCount: t.nodeCount,
				treeValidation: t.treeValidation,
				dagValidation: t.dagValidation,
			}));
		},

		async getTableColumns(
			tableIdOrIdentifier: string,
		): Promise<TableColumnProfile> {
			const table = await db.getTable(tableIdOrIdentifier);
			const identifier = table?.identifier ?? tableIdOrIdentifier;
			return await db.ia.getTableColumns(identifier);
		},

		async configureColumn(
			tableIdOrIdentifier: string,
			attributeIdentifier: string,
			config: ColumnConfig,
		): Promise<void> {
			const table = await db.getTable(tableIdOrIdentifier);
			const identifier = table?.identifier ?? tableIdOrIdentifier;
			await db.ia.configureColumn(identifier, attributeIdentifier, config);
			notify("schema", identifier);
		},

		async applyPreset(preset: PresetBlueprintName) {
			const res = await db.applyPresetBlueprint(preset);
			notify("schema");
			notify("rows");
			return res;
		},

		async applyBlueprint(bp: InformationArchitectureBlueprint) {
			const res = await db.ia.applyBlueprint(bp);
			notify("schema");
			notify("rows");
			return res;
		},

		async diffBlueprint(bp: InformationArchitectureBlueprint) {
			return await db.ia.diffBlueprint(bp);
		},

		async validateRow(columns, draft, isCreate = false) {
			return validateRowDraft(columns, draft, isCreate);
		},

		async createRow(input: CreateRowCommand) {
			const resolved =
				(await db.getTable(input.tableIdentifier ?? input.tableId)) ?? null;
			const tableId = resolved?.id ?? input.tableId;
			const created = await db.createNode({
				tableId,
				content: input.content,
				title: input.title ?? undefined,
				description: input.description ?? undefined,
				attributes: input.attributes,
			});
			notify("rows", resolved?.identifier ?? tableId);
			return created.node;
		},

		async updateRow(nodeId: string, patch: UpdateRowCommand) {
			const updated = await db.updateNode(nodeId, {
				tableId: patch.tableId,
				tableIdentifier: patch.tableIdentifier,
				content: patch.content,
				title: patch.title ?? undefined,
				description: patch.description ?? undefined,
				attributes: patch.attributes,
			});
			notify("rows", patch.tableIdentifier ?? updated.node.tableId);
			return updated.node;
		},

		async deleteRow(nodeId: string): Promise<void> {
			await db.deleteNode(nodeId);
			notify("rows");
		},

		async listRelationTypes(): Promise<PlatformRelationType[]> {
			const page = await db.repositories.relationTypes.findAll({
				limit: 500,
				offset: 0,
			});
			const items = page.data ?? page.nodes ?? [];
			return items.map((rt) => ({
				id: String(rt.getId()),
				identifier: rt.getIdentifier(),
				description: rt.getDescription(),
				category: rt.getCategory(),
			}));
		},

		async listRelations(
			tableIdOrIdentifier?: string,
		): Promise<PlatformRelation[]> {
			const relTypes = await this.listRelationTypes();
			const typeById = new Map(relTypes.map((rt) => [rt.id, rt.identifier]));

			const tablesToRead: string[] = [];
			if (tableIdOrIdentifier) {
				const resolved = await db.getTable(tableIdOrIdentifier);
				if (resolved) tablesToRead.push(resolved.id);
			} else {
				let offset = 0;
				for (let pageNo = 0; pageNo < 10_000; pageNo += 1) {
					const page = await db.listTables({ limit: 100, offset });
					const items = page.data ?? page.nodes ?? [];
					for (const t of items) tablesToRead.push(t.id);
					if (!(page.hasNextPage || page.hasMore) || items.length === 0) break;
					offset += 100;
				}
			}

			const collected: PlatformRelation[] = [];
			const seenIds = new Set<string>();
			for (const tid of tablesToRead) {
				let offset = 0;
				for (let pageNo = 0; pageNo < 10_000; pageNo += 1) {
				const page = await db.repositories.nodeRelations.findByTableId(tid as TableId, { limit: 500, offset });
				const items = page.data ?? page.nodes ?? [];
				for (const rel of items) {
					const id = String(rel.getId());
					if (seenIds.has(id)) continue;
					seenIds.add(id);
					collected.push({
						id,
						tableId: String(rel.getTableId()),
						sourceNodeId: String(rel.getSourceNodeId()),
						targetNodeId: String(rel.getTargetNodeId()),
						relationType:
							typeById.get(String(rel.getRelationTypeId())) ??
							String(rel.getRelationTypeId()),
						strength: rel.getStrength(),
						confidence: rel.getConfidence(),
						properties: rel.getProperties() ?? null,
					});
				}
				if (!(page.hasNextPage || page.hasMore) || items.length === 0) break;
				offset += 500;
				}
			}
			return collected;
		},

		async upsertRelation(
			input: RelationCommand,
		): Promise<PlatformRelation | null> {
			let relType = await db.repositories.relationTypes.findByIdentifier(
				input.relationType,
			);
			if (!relType) {
				const entity = RelationType.create(
					input.relationType,
					`Relation ${input.relationType}`,
					"ui",
				);
				await db.repositories.relationTypes.save(entity);
				relType = await db.repositories.relationTypes.findByIdentifier(
					input.relationType,
				);
			}
			const relationTypeId = String(relType?.getId() ?? input.relationType);
			const created = await db.createRelation({
				tableId: input.tableId,
				sourceNodeId: input.sourceNodeId,
				targetNodeId: input.targetNodeId,
				relationTypeId,
				strength: input.strength,
				confidence: input.confidence,
				properties: input.properties as never,
			});
			notify("relations", input.tableId);
			return {
				id: created.relation.id,
				tableId: created.relation.tableId,
				sourceNodeId: created.relation.sourceNodeId ?? input.sourceNodeId,
				targetNodeId: created.relation.targetNodeId ?? input.targetNodeId,
				relationType: input.relationType,
				strength: created.relation.strength ?? null,
				confidence: created.relation.confidence ?? null,
				properties:
					(created.relation.properties as Record<string, unknown> | null) ??
					null,
			};
		},

		async deleteRelation(relationId: string): Promise<void> {
			await db.repositories.nodeRelations.delete(relationId as NodeRelationId);
			notify("relations");
		},

		async moveHierarchyNode(input: MoveHierarchyCommand): Promise<void> {
			const result = await db.hierarchy.moveHierarchyNode(
				input.nodeId,
				input.newParentId,
				input.relationType ?? "parentOf",
			);
			if (!result.success) {
				const reason = result.errors.map((e) => e.message).join("; ");
				throw new Error(reason || "Failed to reparent node");
			}
			notify("relations");
		},

		async queryTable(query: IaStructuredQuery) {
			return await db.ia.queryStructured({
				...query,
				facets: query.facets ?? "auto",
				includeBreadcrumbs: query.includeBreadcrumbs ?? true,
				includeTopicBreadcrumbs: query.includeTopicBreadcrumbs ?? true,
			});
		},

		async getOutline(opts: IaOutlineOptions) {
			return await db.ia.getOutline(opts);
		},

		async getDependencyGraph(
			opts: DependencyGraphQuery,
		): Promise<GraphSubgraph> {
			const queryRes = await db.ia.queryStructured({
				tableIdentifier: opts.tableIdentifier,
				limit: opts.limit ?? 100,
			});
			const relations = await this.listRelations(opts.tableIdentifier);
			const rows: PlatformRow[] = queryRes.hits.map((hit) => ({
				id: hit.node.id,
				tableId: hit.node.tableId,
				tableIdentifier: queryRes.tableIdentifier,
				title: hit.node.title ?? null,
				content: hit.node.content,
				attributes: hit.node.attributes ?? {},
			}));

			return computeGraphAnalytics(
				rows.map((r) => ({
					id: r.id,
					label: r.title || r.content.slice(0, 32) || `#${r.id}`,
					tableIdentifier: r.tableIdentifier,
				})),
				relations,
				opts.focusNodeId,
				opts.relationTypes,
			);
		},

		async auditArchitecture() {
			return await db.ia.auditArchitecture();
		},

		async remember(input: RememberInput) {
			const res = await db.aiMemory.remember(input);
			notify("memory");
			notify("rows", "ai_memories");
			return res;
		},

		async recall(input: RecallInput) {
			return await db.aiMemory.recall(input);
		},

		async consolidate(input: ConsolidateInput) {
			const res = await db.aiMemory.consolidate(input);
			notify("memory");
			notify("rows", "ai_memories");
			return res;
		},

		async getMemoryStats(namespace?: string): Promise<MemoryStatsOutput> {
			return await db.aiMemory.getStats(namespace);
		},

		async listSavedViews(): Promise<SavedViewConfig[]> {
			const table = await db.getTable(UI_VIEWS_TABLE_IDENTIFIER);
			if (!table) return [];
			const views: SavedViewConfig[] = [];
			let offset = 0;
			for (let pageNo = 0; pageNo < 10_000; pageNo += 1) {
				const page = await db.repositories.nodes.findByTableId(table.id as TableId, { limit: 100, offset });
				const items = page.data ?? page.nodes ?? [];
				for (const node of items) {
				const meta = node.getParsedMetadata() as {
					savedView?: SavedViewConfig;
				} | null;
				if (meta?.savedView) {
					views.push({
						...meta.savedView,
						id: String(node.getId()),
					});
				}
			}
				if (!(page.hasNextPage || page.hasMore) || items.length === 0) break;
				offset += 100;
			}
			return views;
		},

		async saveView(view: SavedViewConfig): Promise<SavedViewConfig> {
			const tableId = await ensureUiViewsTable();
			const payload: SavedViewConfig = {
				...view,
				createdAt: view.createdAt ?? new Date().toISOString(),
			};
			const metadata = JSON.parse(
				JSON.stringify({ savedView: payload }),
			) as SafeJsonValue;
			const summaryContent = `Saved view: ${payload.name} (${payload.tableIdentifier}/${payload.viewType})`;
			const existing =
				view.id && !view.id.startsWith("tmp-") && (await db.getNode(view.id))
					? view.id
					: undefined;
			if (existing) {
				await db.updateNode(existing, {
					title: payload.name,
					content: summaryContent,
					metadata,
				});
				notify("views");
				return { ...payload, id: existing };
			}
			const created = await db.createNode({
				tableId,
				title: payload.name,
				content: summaryContent,
				metadata,
			});
			notify("views");
			return { ...payload, id: created.node.id };
		},

		async deleteSavedView(viewId: string): Promise<void> {
			await db.deleteNode(viewId);
			notify("views");
		},

		async saveSnapshot(key: string) {
			if (options.onSaveSnapshot) {
				const res = await options.onSaveSnapshot(key);
				notify("snapshot");
				return res;
			}
			const res = await db.saveSnapshot(key);
			notify("snapshot");
			return res;
		},

		...(options.onRestoreSnapshot
			? {
					async restoreSnapshot(key: string): Promise<void> {
						await options.onRestoreSnapshot?.(key);
						notify("schema");
						notify("rows");
						notify("relations");
						notify("memory");
						notify("snapshot");
					},
				}
			: {}),

		async getDiagramCapabilities(): Promise<DiagramRendererCapabilities> {
			return {
				available: false,
				dotAvailable: false,
				themes: GRAPHIFORGE_THEME_PRESETS,
				routingModes: GRAPHIFORGE_ROUTING_MODES,
				reason:
					"GraphiForge styled SVG rendering requires Node HTTP Studio server; built-in SVG, Graphology JSON, and DOT export work offline.",
			};
		},

		async getGraphologyGraph(opts: {
			mode: "schema" | "graph";
			tableIdentifier?: string;
			focusNodeId?: string;
			relationTypes?: string[];
		}) {
			return await db.ia.exportGraphology(opts);
		},

		async createTableSchema(
			input: CreateTableSchemaInput,
		): Promise<PlatformTableSummary> {
			const created = await db.createTable({
				identifier: input.identifier,
				description: input.description,
			});
			for (let idx = 0; idx < input.columns.length; idx += 1) {
				const col = input.columns[idx];
				if (!col) continue;
				const colCfg: ColumnConfig = {
					...(col.role ? { role: col.role } : {}),
					...(col.enumValues && col.enumValues.length > 0
						? { enumValues: col.enumValues }
						: {}),
					...(col.defaultValue !== undefined
						? { defaultValue: col.defaultValue }
						: {}),
					...(col.reference ? { reference: col.reference, role: col.role ?? "reference" } : {}),
					searchable: col.typeIdentifier === "string",
					facetable: Boolean(col.enumValues?.length || col.role === "status" || col.role === "category"),
					filterable: true,
					sortable: true,
					displayOrder: idx + 1,
				};
				await db.createAttribute({
					tableId: created.table.id,
					identifier: col.identifier,
					name: col.name?.trim() || col.identifier,
					...(col.description?.trim()
						? { description: col.description.trim() }
						: {}),
					attributeTypeId: col.typeIdentifier || "string",
					isRequired: Boolean(col.isRequired),
					metadata: { columnConfig: colCfg },
				});
			}
			notify("schema");
			const tables = await this.inspectArchitecture();
			return (
				tables.find((t) => t.identifier === created.table.identifier) ?? {
					id: created.table.id,
					identifier: created.table.identifier,
					description: created.table.description ?? null,
					attributeCount: input.columns.length,
					nodeCount: 0,
				}
			);
		},

		async addColumnToTable(
			tableId: string,
			tableIdentifier: string,
			column: SchemaColumnDraft,
		): Promise<TableColumnSummary> {
			const colCfg: ColumnConfig = {
				...(column.role ? { role: column.role } : {}),
				...(column.enumValues && column.enumValues.length > 0
					? { enumValues: column.enumValues }
					: {}),
				...(column.defaultValue !== undefined
					? { defaultValue: column.defaultValue }
					: {}),
				...(column.reference
					? { reference: column.reference, role: column.role ?? "reference" }
					: {}),
				searchable: column.typeIdentifier === "string",
				facetable: Boolean(
					column.enumValues?.length ||
						column.role === "status" ||
						column.role === "category",
				),
				filterable: true,
				sortable: true,
			};
			const res = await db.createAttribute({
				tableId,
				identifier: column.identifier,
				name: column.name?.trim() || column.identifier,
				...(column.description?.trim()
					? { description: column.description.trim() }
					: {}),
				attributeTypeId: column.typeIdentifier || "string",
				isRequired: Boolean(column.isRequired),
				metadata: { columnConfig: colCfg },
			});
			notify("schema", tableIdentifier);
			return {
				id: res.attribute.id,
				identifier: res.attribute.identifier,
				name: res.attribute.name,
				description: res.attribute.description ?? null,
				attributeTypeId: res.attribute.attributeTypeId,
				isRequired: res.attribute.isRequired,
				config: colCfg,
			};
		},

		async listAutoTemplates(
			tableIdentifier: string,
		): Promise<AutoQueryTemplateSummary[]> {
			const profile = await this.getTableColumns(tableIdentifier);
			return synthesizeSchemaTemplates(
				profile.tableId,
				tableIdentifier,
				profile.columns,
			);
		},

		async executeGraphQL(
			query: string,
			variables: Record<string, unknown> = {},
		): Promise<GraphQLRunResult> {
			const t0 = performance.now();
			const inputVar = (variables.input ?? {}) as Record<string, unknown>;
			if (query.includes("createNode") && inputVar.tableId && inputVar.content) {
				let normalizedAttrs: Record<string, unknown> = {};
				if (Array.isArray(inputVar.attributes)) {
					const profile = await this.getTableColumns(String(inputVar.tableId));
					const byId = new Map(profile.columns.map((c) => [c.id, c]));
					const byIdent = new Map(
						profile.columns.map((c) => [c.identifier, c]),
					);
					for (const item of inputVar.attributes) {
						if (!item || typeof item !== "object") continue;
						const rec = item as { attributeId?: unknown; value?: unknown };
						const rawKey = String(rec.attributeId ?? "");
						const col = byId.get(rawKey) ?? byIdent.get(rawKey);
						const valStr =
							rec.value === undefined || rec.value === null
								? ""
								: String(rec.value);
						if (!col || (valStr === "" && !col.isRequired)) continue;
						normalizedAttrs[col.identifier] = valStr;
					}
				} else if (
					inputVar.attributes &&
					typeof inputVar.attributes === "object"
				) {
					normalizedAttrs = inputVar.attributes as Record<string, unknown>;
				}
				const created = await this.createRow({
					tableId: String(inputVar.tableId),
					title: typeof inputVar.title === "string" ? inputVar.title : null,
					content: String(inputVar.content),
					attributes: normalizedAttrs,
				});
				return {
					data: { createNode: { success: true, node: created, errors: [] } },
					elapsedMs: Math.round(performance.now() - t0),
				};
			}
			const filterVar = (variables.filter ?? {}) as Record<string, unknown>;
			if (
				(query.includes("searchNodes") || query.includes("nodes(")) &&
				filterVar.tableId
			) {
				const table = await db.getTable(String(filterVar.tableId));
				const res = await this.queryTable({
					tableIdentifier: table?.identifier ?? String(filterVar.tableId),
					limit: Number((variables.pagination as { limit?: number })?.limit ?? 25),
				});
				const payload = {
					nodes: res.hits.map((h) => h.node),
					totalCount: res.total,
					hasNextPage: res.hasMore,
				};
				return {
					data: query.includes("searchNodes")
						? { searchNodes: payload }
						: { nodes: payload },
					elapsedMs: Math.round(performance.now() - t0),
				};
			}
			return {
				data: {
					info: "Local headless GraphQL fallback supports schema-synthesized createNode & nodes/searchNodes templates.",
					tables: await this.inspectArchitecture(),
				},
				elapsedMs: Math.round(performance.now() - t0),
			};
		},

		async updateTableDescription(
			tableId: string,
			description: string,
		): Promise<PlatformTableSummary> {
			const trimmed = description.trim();
			await db.repositories.tables.update(tableId as TableId, {
				description: trimmed.length > 0 ? trimmed : null,
			});
			notify("schema", tableId);
			const tables = await this.inspectArchitecture();
			const updated = tables.find((t) => t.id === tableId);
			if (!updated) {
				throw new Error(`Table not found after update: ${tableId}`);
			}
			return updated;
		},

		async updateColumnDescription(
			attributeId: string,
			patch: { description?: string; name?: string; isRequired?: boolean },
		): Promise<void> {
			const updatePayload: {
				description?: string | null;
				name?: string;
				isRequired?: boolean;
			} = {};
			if (patch.description !== undefined) {
				const trimmed = patch.description.trim();
				updatePayload.description = trimmed.length > 0 ? trimmed : null;
			}
			if (patch.name !== undefined) {
				updatePayload.name = patch.name;
			}
			if (patch.isRequired !== undefined) {
				updatePayload.isRequired = patch.isRequired;
			}
			await db.repositories.attributes.update(
				attributeId as AttributeId,
				updatePayload,
			);
			notify("schema");
		},

		async listTableDocs(
			tableId: string,
			category?: PlatformDocCategory,
		): Promise<PlatformTableDoc[]> {
			const categoryMap: Record<PlatformDocCategory, DocCategory> = {
				usage: DocCategory.USAGE,
				guide: DocCategory.GUIDE,
				example: DocCategory.EXAMPLE,
				spec: DocCategory.SPEC,
				general: DocCategory.GENERAL,
			};
			const page = await db.repositories.docs.findAll({
				tableId: tableId as TableId,
				...(category ? { category: categoryMap[category] } : {}),
				limit: 100,
			});
			return (page.items ?? page.nodes ?? [])
				.map((doc) => ({
					id: doc.id,
					tableId: doc.tableId,
					category: doc.category as PlatformDocCategory,
					content: doc.content,
					version: doc.version,
					isActive: doc.isActive,
					createdAt: doc.createdAt.toISOString(),
					updatedAt: doc.updatedAt.toISOString(),
				}))
				.sort((a, b) => {
					if (a.category !== b.category) {
						return a.category.localeCompare(b.category);
					}
					if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
					return b.version - a.version;
				});
		},

		async saveTableDoc(
			command: SaveTableDocCommand,
		): Promise<PlatformTableDoc> {
			const trimmed = command.content.trim();
			if (!trimmed) {
				throw new Error("문서 내용은 비어 있을 수 없습니다.");
			}
			const categoryMap: Record<PlatformDocCategory, DocCategory> = {
				usage: DocCategory.USAGE,
				guide: DocCategory.GUIDE,
				example: DocCategory.EXAMPLE,
				spec: DocCategory.SPEC,
				general: DocCategory.GENERAL,
			};
			const domainCategory = categoryMap[command.category];
			if (command.docId && !command.asNewVersion) {
				const existing = await db.repositories.docs.findById(
					command.docId as DocId,
				);
				if (existing) {
					existing.updateContent(trimmed);
					await db.repositories.docs.save(existing);
					notify("schema", existing.tableId);
					return {
						id: existing.id,
						tableId: existing.tableId,
						category: existing.category as PlatformDocCategory,
						content: existing.content,
						version: existing.version,
						isActive: existing.isActive,
						createdAt: existing.createdAt.toISOString(),
						updatedAt: existing.updatedAt.toISOString(),
					};
				}
			}
			const latestVersion = await db.repositories.docs.getLatestVersion(
				command.tableId as TableId,
				domainCategory,
			);
			const nextVersion = latestVersion + 1;
			const doc = Doc.create(
				command.tableId as TableId,
				domainCategory,
				trimmed,
				nextVersion,
			);
			await db.repositories.docs.deactivateOthersInCategory(
				command.tableId as TableId,
				domainCategory,
			);
			await db.repositories.docs.save(doc);
			const savedList = await db.repositories.docs.findByTableAndCategory(
				command.tableId as TableId,
				domainCategory,
			);
			const saved = savedList.find((item) => item.version === nextVersion);
			if (!saved) {
				throw new Error("저장된 문서를 다시 불러오지 못했습니다.");
			}
			notify("schema", command.tableId);
			return {
				id: saved.id,
				tableId: saved.tableId,
				category: saved.category as PlatformDocCategory,
				content: saved.content,
				version: saved.version,
				isActive: saved.isActive,
				createdAt: saved.createdAt.toISOString(),
				updatedAt: saved.updatedAt.toISOString(),
			};
		},

		async activateTableDoc(docId: string): Promise<PlatformTableDoc> {
			const doc = await db.repositories.docs.findById(docId as DocId);
			if (!doc) {
				throw new Error(`문서를 찾을 수 없습니다: ${docId}`);
			}
			await db.repositories.docs.deactivateOthersInCategory(
				doc.tableId,
				doc.category,
				doc.id,
			);
			doc.activate();
			await db.repositories.docs.save(doc);
			notify("schema", doc.tableId);
			return {
				id: doc.id,
				tableId: doc.tableId,
				category: doc.category as PlatformDocCategory,
				content: doc.content,
				version: doc.version,
				isActive: doc.isActive,
				createdAt: doc.createdAt.toISOString(),
				updatedAt: doc.updatedAt.toISOString(),
			};
		},

		async deleteTableDoc(docId: string): Promise<void> {
			await db.repositories.docs.delete(docId as DocId);
			notify("schema");
		},

		async listKeyRules(
			filter?: { targetTable?: string },
		): Promise<KeyRuleSummary[]> {
			const rules = await db.keyIssuance.listRules(
				filter?.targetTable ? { targetTable: filter.targetTable } : undefined,
			);
			return rules.map((r) => ({
				ruleCode: r.ruleCode,
				archetype: r.archetype,
				prefix: r.prefix,
				scope: r.scope,
				idPattern: r.idPattern,
				targetTable: r.targetTable ?? null,
				targetColumn: r.targetColumn ?? null,
				description: r.description,
			}));
		},

		async allocateKey(input: {
			ruleCode: string;
			domainKey?: string;
			idempotencyKey?: string;
			targetTable?: string;
			targetColumn?: string;
		}): Promise<AllocatedKeySummary> {
			const res = await db.keyIssuance.allocateKey(input);
			return {
				issuedKey: res.record.issuedKey,
				ruleCode: res.record.ruleCode,
				sequenceNo: res.record.sequenceNo,
				idempotentReplay: res.idempotentReplay,
			};
		},

		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

export { getPresetBlueprint };
