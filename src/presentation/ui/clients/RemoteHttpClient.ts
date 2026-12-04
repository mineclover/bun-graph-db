import type { PresetBlueprintName } from "@/application/blueprints/PresetBlueprints.js";
import type { NodeDto } from "@/application/dtos/NodeDto.js";
import type {
	ConsolidateInput,
	ConsolidateOutput,
	MemoryStatsOutput,
	RecallInput,
	RecallOutput,
	RememberInput,
	RememberOutput,
} from "@/application/services/AiMemoryService.js";
import type {
	AppliedBlueprintResult,
	ArchitectureAuditResult,
	BlueprintDiffResult,
	IaOutlineOptions,
	IaOutlineResult,
	IaStructuredQuery,
	IaStructuredQueryResult,
	InformationArchitectureBlueprint,
} from "@/application/services/InformationArchitectureTypes.js";
import type { SerializedGraphologyGraph } from "@/application/services/GraphologyExporter.js";
import type {
	ColumnConfig,
	TableColumnProfile,
	TableColumnSummary,
} from "@/domain/value-objects/ColumnConfig.js";
import { LATEST_LEGACY_MCP_PROTOCOL_VERSION } from "@/mcp/http-server/modern-protocol.js";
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
	DiagramRenderRequest,
	DiagramRenderResult,
	GraphQLRunResult,
	GraphSubgraph,
	IGraphPlatformClient,
	KeyRuleSummary,
	MoveHierarchyCommand,
	PlatformDocCategory,
	PlatformMode,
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

export interface RemoteHttpClientOptions {
	baseUrl?: string;
	token?: string;
	mode?: Extract<PlatformMode, "remote-http" | "cloudflare-do">;
	fetchImpl?: typeof fetch;
}

interface ApiEnvelope<T = unknown> {
	success?: boolean;
	data?: T;
	error?: string;
}

export function createRemoteHttpClient(
	options: RemoteHttpClientOptions = {},
): IGraphPlatformClient {
	const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
	let authToken = options.token ?? "";
	const fetchImpl: typeof fetch =
		options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
	const listeners = new Set<
		(event: { scope: ChangeScope; tableId?: string }) => void
	>();
	let rpcId = 0;

	const CACHE_TTL_MS = 1500;
	type CachedTableItem = { id: string; identifier: string; description: string | null };
	let cachedTables: { value: CachedTableItem[]; expiresAt: number } | null = null;
	let inFlightTables: Promise<CachedTableItem[]> | null = null;
	let cachedAudit: { value: ArchitectureAuditResult | null; expiresAt: number } | null = null;
	let inFlightAudit: Promise<ArchitectureAuditResult | null> | null = null;
	let cachedRelationTypes: { value: PlatformRelationType[]; expiresAt: number } | null = null;
	let inFlightRelationTypes: Promise<PlatformRelationType[]> | null = null;

	const invalidateReadCache = (): void => {
		cachedTables = null;
		inFlightTables = null;
		cachedAudit = null;
		inFlightAudit = null;
		cachedRelationTypes = null;
		inFlightRelationTypes = null;
	};

	const notify = (scope: ChangeScope, tableId?: string): void => {
		invalidateReadCache();
		for (const listener of listeners) {
			listener(tableId ? { scope, tableId } : { scope });
		}
	};

	const buildHeaders = (
		extra: Record<string, string> = {},
	): Record<string, string> => {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...extra,
		};
		if (authToken) {
			headers.Authorization = `Bearer ${authToken}`;
		}
		return headers;
	};

	const urlFor = (path: string): string =>
		baseUrl ? `${baseUrl}${path}` : path;

	const callApi = async <T = unknown>(
		method: string,
		path: string,
		body?: unknown,
	): Promise<T> => {
		const res = await fetchImpl(urlFor(path), {
			method,
			headers: buildHeaders(),
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
		const json = (await res.json()) as ApiEnvelope<T> & T;
		if (!res.ok || json.success === false) {
			throw new Error(
				json.error || `HTTP ${res.status} on ${method} ${path}`,
			);
		}
		return (json.data !== undefined ? json.data : json) as T;
	};

	const callMcp = async <T = unknown>(
		toolName: string,
		args: Record<string, unknown> = {},
	): Promise<T> => {
		rpcId += 1;
		const res = await fetchImpl(urlFor("/mcp"), {
			method: "POST",
			headers: buildHeaders({
				"MCP-Protocol-Version": LATEST_LEGACY_MCP_PROTOCOL_VERSION,
			}),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: rpcId,
				method: "tools/call",
				params: {
					name: toolName,
					arguments: args,
				},
			}),
		});
		const payload = (await res.json()) as {
			result?: {
				isError?: boolean;
				structuredContent?: T;
				content?: Array<{ text?: string }>;
			};
			error?: { message?: string };
		};
		if (!res.ok || payload.error || payload.result?.isError) {
			const text = payload.result?.content?.[0]?.text;
			throw new Error(
				payload.error?.message || text || `MCP ${toolName} failed`,
			);
		}
		if (payload.result?.structuredContent !== undefined) {
			return payload.result.structuredContent;
		}
		const text = payload.result?.content?.[0]?.text;
		return (text ? JSON.parse(text) : {}) as T;
	};

	const callGraphql = async <T = unknown>(
		query: string,
		variables: Record<string, unknown> = {},
	): Promise<T> => {
		const res = await fetchImpl(urlFor("/graphql"), {
			method: "POST",
			headers: buildHeaders(),
			body: JSON.stringify({ query, variables }),
		});
		const json = (await res.json()) as {
			data?: T;
			errors?: Array<{ message: string }>;
		};
		if (!res.ok || json.errors?.length) {
			throw new Error(
				json.errors?.[0]?.message || `GraphQL error (${res.status})`,
			);
		}
		return json.data as T;
	};

	const fetchAllTables = async (): Promise<CachedTableItem[]> => {
		const now = Date.now();
		if (cachedTables && cachedTables.expiresAt > now) {
			return cachedTables.value;
		}
		if (inFlightTables) {
			return await inFlightTables;
		}
		const pending = (async () => {
			let tableItems: CachedTableItem[] = [];
			for (let offset = 0, pageNo = 0; pageNo < 10_000; pageNo += 1) {
				const page = await callApi<{
					tables?: CachedTableItem[];
					hasNextPage?: boolean;
					hasMore?: boolean;
				}>("GET", `/api/tables?limit=100&offset=${offset}`);
				const items = page.tables ?? [];
				tableItems = tableItems.concat(items);
				if (!(page.hasNextPage || page.hasMore) || items.length === 0) break;
				offset += 100;
			}
			cachedTables = { value: tableItems, expiresAt: Date.now() + CACHE_TTL_MS };
			return tableItems;
		})();
		inFlightTables = pending;
		try {
			return await pending;
		} finally {
			if (inFlightTables === pending) inFlightTables = null;
		}
	};

	const fetchAuditCached = async (): Promise<ArchitectureAuditResult | null> => {
		const now = Date.now();
		if (cachedAudit && cachedAudit.expiresAt > now) {
			return cachedAudit.value;
		}
		if (inFlightAudit) {
			return await inFlightAudit;
		}
		const pending = (async () => {
			const result = await callMcp<ArchitectureAuditResult>("ia-audit", {}).catch(
				() => null,
			);
			cachedAudit = { value: result, expiresAt: Date.now() + CACHE_TTL_MS };
			return result;
		})();
		inFlightAudit = pending;
		try {
			return await pending;
		} finally {
			if (inFlightAudit === pending) inFlightAudit = null;
		}
	};

	const fetchRelationTypesCached = async (): Promise<PlatformRelationType[]> => {
		const now = Date.now();
		if (cachedRelationTypes && cachedRelationTypes.expiresAt > now) {
			return cachedRelationTypes.value;
		}
		if (inFlightRelationTypes) {
			return await inFlightRelationTypes;
		}
		const pending = (async () => {
			const res = await callApi<{
				relationTypes?: PlatformRelationType[];
			}>("GET", "/api/relation-types?limit=200");
			const list = res.relationTypes ?? [];
			cachedRelationTypes = { value: list, expiresAt: Date.now() + CACHE_TTL_MS };
			return list;
		})();
		inFlightRelationTypes = pending;
		try {
			return await pending;
		} finally {
			if (inFlightRelationTypes === pending) inFlightRelationTypes = null;
		}
	};

	const ensureUiViewsTable = async (): Promise<string> => {
		const allTables = await fetchAllTables();
		const existing = allTables.find(
			(t) => t.identifier === UI_VIEWS_TABLE_IDENTIFIER,
		);
		if (existing) return existing.id;
		const created = await callApi<{ table?: { id: string }; id?: string }>(
			"POST",
			"/api/tables",
			{
				identifier: UI_VIEWS_TABLE_IDENTIFIER,
				description: "Platform Saved View definitions (SSOT)",
			},
		);
		invalidateReadCache();
		return created.table?.id ?? created.id ?? UI_VIEWS_TABLE_IDENTIFIER;
	};

	const inspectArchInternal = async (): Promise<PlatformTableSummary[]> => {
		const [tableItems, auditRes] = await Promise.all([
			fetchAllTables(),
			fetchAuditCached(),
		]);

		const auditById = new Map(
			(auditRes?.tables ?? []).map((t) => [t.identifier, t]),
		);
		return tableItems.map((t) => {
			const audited = auditById.get(t.identifier);
			return {
				id: t.id,
				identifier: t.identifier,
				description: t.description ?? null,
				attributeCount: audited?.attributeCount ?? 0,
				nodeCount: audited?.nodeCount ?? 0,
				treeValidation: audited?.hierarchyValidation,
			};
		});
	};

	const configureColumnInternal = async (
		tableIdOrIdentifier: string,
		attributeIdentifier: string,
		config: ColumnConfig,
	): Promise<void> => {
		await callApi(
			"PUT",
			`/api/tables/${encodeURIComponent(tableIdOrIdentifier)}/columns/${encodeURIComponent(attributeIdentifier)}`,
			{ config },
		);
		notify("schema", tableIdOrIdentifier);
	};

	const addColumnInternal = async (
		tableId: string,
		tableIdentifier: string,
		column: SchemaColumnDraft,
		displayOrder?: number,
	): Promise<TableColumnSummary> => {
		const typeData = await callGraphql<{
			attributeTypes?: { nodes?: Array<{ id: string; identifier: string }> };
		}>("query { attributeTypes { nodes { id identifier } } }").catch(
			() => ({ attributeTypes: { nodes: [] } }),
		);
		const typeList = typeData?.attributeTypes?.nodes ?? [];
		const wanted = (column.typeIdentifier || "string").trim().toLowerCase();
		const matchedType =
			typeList.find((t) => t.identifier.toLowerCase() === wanted) ??
			typeList.find((t) => t.id === column.typeIdentifier) ??
			typeList[0];
		const attributeTypeId = matchedType?.id ?? "1";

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
			searchable: wanted === "string",
			facetable: Boolean(
				column.enumValues?.length ||
					column.role === "status" ||
					column.role === "category",
			),
			filterable: true,
			sortable: true,
			...(displayOrder !== undefined ? { displayOrder } : {}),
		};

		const trimmedDesc = column.description?.trim();
		const created = await callApi<{
			id: string;
			identifier: string;
			name: string;
			description?: string | null;
			attributeTypeId: string;
			isRequired: boolean;
		}>("POST", "/api/attributes", {
			tableId,
			identifier: column.identifier,
			name: column.name?.trim() || column.identifier,
			...(trimmedDesc ? { description: trimmedDesc } : {}),
			attributeTypeId,
			isRequired: Boolean(column.isRequired),
			columnConfig: colCfg,
		});
		if (trimmedDesc && created.description !== trimmedDesc) {
			await callApi("PUT", `/api/attributes/${encodeURIComponent(created.id)}`, {
				description: trimmedDesc,
			}).catch(() => undefined);
		}
		await configureColumnInternal(tableIdentifier, column.identifier, colCfg);
		notify("schema", tableIdentifier);
		return {
			id: created.id,
			identifier: created.identifier,
			name: created.name,
			description: trimmedDesc ?? created.description ?? null,
			attributeTypeId: created.attributeTypeId,
			isRequired: created.isRequired,
			config: colCfg,
		};
	};

	const executeGraphQLInternal = async (
		query: string,
		variables: Record<string, unknown> = {},
	): Promise<GraphQLRunResult> => {
		const t0 = performance.now();
		const res = await fetchImpl(urlFor("/graphql"), {
			method: "POST",
			headers: buildHeaders(),
			body: JSON.stringify({ query, variables }),
		});
		const json = (await res.json()) as {
			data?: unknown;
			errors?: Array<{ message: string }>;
		};
		return {
			data: json.data,
			errors: json.errors,
			elapsedMs: Math.round(performance.now() - t0),
		};
	};

	const listTableDocsInternal = async (
		tableId: string,
		category?: PlatformDocCategory,
	): Promise<PlatformTableDoc[]> => {
		const res = await executeGraphQLInternal(
			`query ListTableDocs($tableId: ID!, $category: DocCategory) {
				getDocs(
					tableId: $tableId
					category: $category
					pagination: { limit: 100, offset: 0 }
				) {
					docs {
						id
						category
						version
						content
						isActive
						createdAt
						updatedAt
					}
				}
			}`,
			{ tableId, ...(category ? { category } : {}) },
		);
		if (res.errors?.length) {
			throw new Error(
				res.errors[0]?.message ?? "문서 목록을 불러오지 못했습니다.",
			);
		}
		const docs =
			(
				res.data as {
					getDocs?: {
						docs?: Array<{
							id: string;
							category: PlatformDocCategory;
							version: number;
							content: string;
							isActive: boolean;
							createdAt?: string;
							updatedAt?: string;
						}>;
					};
				} | undefined
			)?.getDocs?.docs ?? [];
		return docs
			.map((doc) => ({
				id: doc.id,
				tableId,
				category: doc.category,
				content: doc.content,
				version: doc.version,
				isActive: doc.isActive,
				createdAt: doc.createdAt,
				updatedAt: doc.updatedAt,
			}))
			.sort((a, b) => {
				if (a.category !== b.category) {
					return a.category.localeCompare(b.category);
				}
				if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
				return b.version - a.version;
			});
	};

	return {
		mode: options.mode ?? "remote-http",

		setAuthToken(token: string) {
			authToken = token.trim();
			invalidateReadCache();
		},

		getAuthToken() {
			return authToken;
		},

		async inspectArchitecture(): Promise<PlatformTableSummary[]> {
			return await inspectArchInternal();
		},

		async getTableColumns(
			tableIdOrIdentifier: string,
		): Promise<TableColumnProfile> {
			try {
				return await callApi<TableColumnProfile>(
					"GET",
					`/api/tables/${encodeURIComponent(tableIdOrIdentifier)}/columns`,
				);
			} catch {
				return await callMcp<TableColumnProfile>("ia-get-columns", {
					tableIdentifier: tableIdOrIdentifier,
				});
			}
		},

		async configureColumn(
			tableIdOrIdentifier: string,
			attributeIdentifier: string,
			config: ColumnConfig,
		): Promise<void> {
			await callApi(
				"PUT",
				`/api/tables/${encodeURIComponent(tableIdOrIdentifier)}/columns/${encodeURIComponent(attributeIdentifier)}`,
				{ config },
			);
			notify("schema", tableIdOrIdentifier);
		},

		async applyPreset(
			preset: PresetBlueprintName,
		): Promise<AppliedBlueprintResult> {
			const res = await callMcp<AppliedBlueprintResult>("ia-apply-blueprint", {
				preset,
			});
			notify("schema");
			notify("rows");
			return res;
		},

		async applyBlueprint(
			bp: InformationArchitectureBlueprint,
		): Promise<AppliedBlueprintResult> {
			const res = await callMcp<AppliedBlueprintResult>("ia-apply-blueprint", {
				blueprint: bp,
			});
			notify("schema");
			notify("rows");
			return res;
		},

		async diffBlueprint(
			_bp: InformationArchitectureBlueprint,
		): Promise<BlueprintDiffResult> {
			throw new Error(
				"diffBlueprint over Remote HTTP is not yet exposed by MCP tools",
			);
		},

		async validateRow(columns, draft, isCreate = false) {
			return validateRowDraft(columns, draft, isCreate);
		},

	async createRow(input: CreateRowCommand): Promise<NodeDto> {
			let resolvedTableId = input.tableId;
			if (!resolvedTableId && input.tableIdentifier) {
				const tables = await fetchAllTables();
				const match = tables.find(
					(t) => t.identifier === input.tableIdentifier,
				);
				if (match) resolvedTableId = match.id;
			}
			const created = await callApi<NodeDto>("POST", "/api/nodes", {
				tableId: resolvedTableId,
				content: input.content,
				title: input.title ?? undefined,
				description: input.description ?? undefined,
				...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
				attributes: input.attributes,
			});
			notify("rows", input.tableIdentifier ?? resolvedTableId);
			return created;
		},

		async updateRow(nodeId: string, patch: UpdateRowCommand): Promise<NodeDto> {
			const updated = await callApi<NodeDto>(
				"PUT",
				`/api/nodes/${encodeURIComponent(nodeId)}`,
				{
					tableId: patch.tableId,
					tableIdentifier: patch.tableIdentifier,
					content: patch.content,
					title: patch.title ?? undefined,
					description: patch.description ?? undefined,
					...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
					attributes: patch.attributes,
				},
			);
			notify("rows", patch.tableIdentifier ?? updated.tableId);
			return updated;
		},

		async deleteRow(nodeId: string): Promise<void> {
			await callApi("DELETE", `/api/nodes/${encodeURIComponent(nodeId)}`);
			notify("rows");
		},

		async listRelationTypes(): Promise<PlatformRelationType[]> {
			return await fetchRelationTypesCached();
		},

		async listRelations(
			tableIdOrIdentifier?: string,
		): Promise<PlatformRelation[]> {
			const [relTypes, tables] = await Promise.all([
				fetchRelationTypesCached(),
				fetchAllTables(),
			]);
			const typeById = new Map(relTypes.map((rt) => [rt.id, rt.identifier]));
			const targetTables = tableIdOrIdentifier
				? tables.filter(
						(t) =>
							t.id === tableIdOrIdentifier ||
							t.identifier === tableIdOrIdentifier,
					)
				: tables;

			const seen = new Set<string>();
			const relations: PlatformRelation[] = [];
			for (const t of targetTables) {
				for (let offset = 0, pageNo = 0; pageNo < 10_000; pageNo += 1) {
				const res = await callApi<{
					relations?: Array<{
						id: string;
						sourceNodeId: string;
						targetNodeId: string;
						relationTypeId: string;
						tableId: string;
						strength?: number | null;
						confidence?: number | null;
						properties?: Record<string, unknown> | null;
					}>;
					hasNextPage?: boolean;
					hasMore?: boolean;
				}>(
					"GET",
					`/api/relations/search?tableId=${encodeURIComponent(t.id)}&limit=500&offset=${offset}`,
				);
				const items = res.relations ?? [];
				for (const rel of items) {
					if (seen.has(rel.id)) continue;
					seen.add(rel.id);
					relations.push({
						id: String(rel.id),
						tableId: String(rel.tableId),
						sourceNodeId: String(rel.sourceNodeId),
						targetNodeId: String(rel.targetNodeId),
						relationType:
							typeById.get(String(rel.relationTypeId)) ??
							String(rel.relationTypeId),
						strength: rel.strength ?? null,
						confidence: rel.confidence ?? null,
						properties: rel.properties ?? null,
					});
				}
				if (!(res.hasNextPage || res.hasMore) || items.length === 0) break;
				offset += 500;
				}
			}
			return relations;
		},

		async upsertRelation(
			input: RelationCommand,
		): Promise<PlatformRelation | null> {
			const types = await this.listRelationTypes();
			let match = types.find((rt) => rt.identifier === input.relationType);
			if (!match) {
				match = await callApi<PlatformRelationType>(
					"POST",
					"/api/relation-types",
					{
						identifier: input.relationType,
						description: `Relation ${input.relationType}`,
						category: "ui",
					},
				);
			}
			const created = await callApi<{
				id: string;
				tableId: string;
				sourceNodeId: string;
				targetNodeId: string;
				relationType?: string;
				strength?: number | null;
				confidence?: number | null;
				properties?: Record<string, unknown> | null;
			}>("POST", "/api/relations", {
				tableId: input.tableId,
				sourceNodeId: input.sourceNodeId,
				targetNodeId: input.targetNodeId,
				relationTypeId: match.id,
				strength: input.strength,
				confidence: input.confidence,
				properties: input.properties,
			});
			notify("relations", input.tableId);
			return {
				id: String(created.id),
				tableId: String(created.tableId),
				sourceNodeId: String(created.sourceNodeId),
				targetNodeId: String(created.targetNodeId),
				relationType: created.relationType ?? input.relationType,
				strength: created.strength ?? null,
				confidence: created.confidence ?? null,
				properties: created.properties ?? null,
			};
		},

		async deleteRelation(relationId: string): Promise<void> {
			await callApi(
				"DELETE",
				`/api/relations/${encodeURIComponent(relationId)}`,
			);
			notify("relations");
		},

		async moveHierarchyNode(input: MoveHierarchyCommand): Promise<void> {
			const data = await callGraphql<{
				moveHierarchyNode: {
					success: boolean;
					errors?: Array<{ message: string }>;
				};
			}>(
				`mutation MoveNode($input: MoveHierarchyNodeInput!) {
					moveHierarchyNode(input: $input) {
						success
						errors { message }
					}
				}`,
				{
					input: {
						nodeId: input.nodeId,
						newParentId: input.newParentId,
						relationTypeId: input.relationType ?? "parentOf",
					},
				},
			);
			if (!data.moveHierarchyNode.success) {
				const msg = (data.moveHierarchyNode.errors ?? [])
					.map((e) => e.message)
					.join("; ");
				throw new Error(msg || "Failed to move hierarchy node");
			}
			notify("relations");
		},

		async queryTable(
			query: IaStructuredQuery,
		): Promise<IaStructuredQueryResult> {
			const { facets, ...rest } = query;
			return await callMcp<IaStructuredQueryResult>("ia-query-structured", {
				...rest,
				...(Array.isArray(facets)
					? { facets }
					: facets === "auto" || facets === undefined
						? { autoFacets: true }
						: {}),
				includeBreadcrumbs: query.includeBreadcrumbs ?? true,
				includeTopicBreadcrumbs: query.includeTopicBreadcrumbs ?? true,
			});
		},

		async getOutline(opts: IaOutlineOptions): Promise<IaOutlineResult> {
			return await callMcp<IaOutlineResult>(
				"ia-get-outline",
				opts as unknown as Record<string, unknown>,
			);
		},

		async getDependencyGraph(
			opts: DependencyGraphQuery,
		): Promise<GraphSubgraph> {
			const [queryRes, relations] = await Promise.all([
				this.queryTable({
					tableIdentifier: opts.tableIdentifier,
					limit: opts.limit ?? 100,
				}),
				this.listRelations(opts.tableIdentifier),
			]);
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

		async auditArchitecture(): Promise<ArchitectureAuditResult> {
			const now = Date.now();
			if (cachedAudit && cachedAudit.expiresAt > now && cachedAudit.value) {
				return cachedAudit.value;
			}
			if (inFlightAudit) {
				const waited = await inFlightAudit;
				if (waited) return waited;
			}
			const result = await callMcp<ArchitectureAuditResult>("ia-audit", {});
			cachedAudit = { value: result, expiresAt: Date.now() + CACHE_TTL_MS };
			return result;
		},

		async remember(input: RememberInput): Promise<RememberOutput> {
			const res = await callMcp<RememberOutput>(
				"memory-remember",
				input as unknown as Record<string, unknown>,
			);
			notify("memory");
			notify("rows", "ai_memories");
			return res;
		},

		async recall(input: RecallInput): Promise<RecallOutput> {
			return await callMcp<RecallOutput>(
				"memory-recall",
				input as unknown as Record<string, unknown>,
			);
		},

		async consolidate(input: ConsolidateInput): Promise<ConsolidateOutput> {
			const res = await callMcp<ConsolidateOutput>(
				"memory-consolidate",
				input as unknown as Record<string, unknown>,
			);
			notify("memory");
			notify("rows", "ai_memories");
			return res;
		},

		async getMemoryStats(namespace?: string): Promise<MemoryStatsOutput> {
			return await callMcp<MemoryStatsOutput>("memory-stats", namespace ? { namespace } : {});
		},

		async listSavedViews(): Promise<SavedViewConfig[]> {
			const tables = await fetchAllTables();
			const viewTable = tables.find(
				(t) => t.identifier === UI_VIEWS_TABLE_IDENTIFIER,
			);
			if (!viewTable) return [];
			const views: SavedViewConfig[] = [];
			for (let offset = 0, pageNo = 0; pageNo < 10_000; pageNo += 1) {
			const res = await this.queryTable({ tableIdentifier: UI_VIEWS_TABLE_IDENTIFIER, limit: 100, offset });
			for (const hit of res.hits ?? []) {
				const meta = hit.node.metadata as {
					savedView?: SavedViewConfig;
				} | null;
				if (meta?.savedView) {
					views.push({ ...meta.savedView, id: hit.node.id });
				}
			}
			if (!res.hasMore || (res.hits ?? []).length === 0) break;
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
			) as Record<string, unknown>;
			const summaryContent = `Saved view: ${payload.name} (${payload.tableIdentifier}/${payload.viewType})`;
			if (view.id && !view.id.startsWith("tmp-")) {
				try {
					const updated = await this.updateRow(view.id, {
						title: payload.name,
						content: summaryContent,
						metadata,
					});
					notify("views");
					return { ...payload, id: updated.id };
				} catch {
					// Fall through to create
				}
			}
			const created = await this.createRow({
				tableId,
				tableIdentifier: UI_VIEWS_TABLE_IDENTIFIER,
				title: payload.name,
				content: summaryContent,
				metadata,
			});
			notify("views");
			return { ...payload, id: created.id };
		},

		async deleteSavedView(viewId: string): Promise<void> {
			await this.deleteRow(viewId);
			notify("views");
		},

		async getHealth() {
			return await callApi<Record<string, unknown>>("GET", "/health");
		},

		async getMetricsJson() {
			return await callApi<Record<string, unknown>>(
				"GET",
				"/metrics?format=json",
			);
		},

		async getAuditLog(limit = 50) {
			return await callApi<Record<string, unknown>>(
				"GET",
				`/api/audit-log?limit=${limit}`,
			);
		},

		async getDiagramCapabilities(): Promise<DiagramRendererCapabilities> {
			return await callApi<DiagramRendererCapabilities>(
				"GET",
				"/api/diagrams/themes",
			);
		},

		async renderStyledDiagram(
			req: DiagramRenderRequest,
		): Promise<DiagramRenderResult> {
			return await callApi<DiagramRenderResult>(
				"POST",
				"/api/diagrams/render-svg",
				req,
			);
		},

		async getGraphologyGraph(opts: {
			mode: "schema" | "graph";
			tableIdentifier?: string;
			focusNodeId?: string;
			relationTypes?: string[];
		}): Promise<SerializedGraphologyGraph> {
			const params = new URLSearchParams({ mode: opts.mode });
			if (opts.tableIdentifier) params.set("table", opts.tableIdentifier);
			if (opts.focusNodeId) params.set("focus", opts.focusNodeId);
			if (opts.relationTypes && opts.relationTypes.length > 0) {
				params.set("relationTypes", opts.relationTypes.join(","));
			}
			return await callApi<SerializedGraphologyGraph>(
				"GET",
				`/api/diagrams/graphology?${params.toString()}`,
			);
		},

		createTableSchema: async (
			input: CreateTableSchemaInput,
		): Promise<PlatformTableSummary> => {
			const created = await callApi<{
				id: string;
				identifier: string;
				description?: string | null;
			}>("POST", "/api/tables", {
				identifier: input.identifier,
				description: input.description,
			});
			for (let idx = 0; idx < input.columns.length; idx += 1) {
				const col = input.columns[idx];
				if (!col) continue;
				await addColumnInternal(created.id, created.identifier, col, idx + 1);
			}
			notify("schema", created.identifier);
			const tables = await inspectArchInternal();
			return (
				tables.find((t) => t.identifier === created.identifier) ?? {
					id: created.id,
					identifier: created.identifier,
					description: created.description ?? null,
					attributeCount: input.columns.length,
					nodeCount: 0,
				}
			);
		},

		addColumnToTable: async (
			tableId: string,
			tableIdentifier: string,
			column: SchemaColumnDraft,
		): Promise<TableColumnSummary> =>
			await addColumnInternal(tableId, tableIdentifier, column),

		async listAutoTemplates(
			tableIdentifier: string,
		): Promise<AutoQueryTemplateSummary[]> {
			const profile = await this.getTableColumns(tableIdentifier);
			const synthesized = synthesizeSchemaTemplates(
				profile.tableId,
				tableIdentifier,
				profile.columns ?? [],
			);
			const synthesizedById = new Map(
				synthesized.map((s) => [s.identifier, s]),
			);
			const remote = await callApi<{
				templates?: Array<{
					identifier: string;
					name: string;
					description?: string;
					queryText?: string;
					query?: string;
				}>;
			}>(
				"GET",
				`/api/templates/search?tags=${encodeURIComponent(tableIdentifier)}&limit=30`,
			).catch(() => ({ templates: [] }));

			const merged: AutoQueryTemplateSummary[] = [];
			const seen = new Set<string>();
			for (const s of synthesized) {
				seen.add(s.identifier);
				merged.push(s);
			}
			for (const tpl of remote.templates ?? []) {
				const queryText = tpl.query ?? tpl.queryText ?? "";
				if (!queryText.trim() || seen.has(tpl.identifier)) continue;
				const fallback = synthesizedById.get(tpl.identifier);
				seen.add(tpl.identifier);
				merged.push({
					identifier: tpl.identifier,
					name: tpl.name || tpl.identifier,
					description: tpl.description || "",
					query: queryText,
					operationType: queryText.trimStart().startsWith("mutation")
						? "mutation"
						: "query",
					...(fallback?.defaultVariables
						? { defaultVariables: fallback.defaultVariables }
						: {}),
				});
			}
			return merged;
		},

		async executeGraphQL(
			query: string,
			variables: Record<string, unknown> = {},
		): Promise<GraphQLRunResult> {
			return await executeGraphQLInternal(query, variables);
		},

		async updateTableDescription(
			tableId: string,
			description: string,
		): Promise<PlatformTableSummary> {
			const trimmed = description.trim();
			const res = await executeGraphQLInternal(
				`mutation UpdateTableDescription($id: ID!, $input: UpdateTableInput!) {
					updateTable(id: $id, input: $input) {
						success
						table { id identifier description }
						errors { message }
					}
				}`,
				{
					id: tableId,
					input: { description: trimmed.length > 0 ? trimmed : null },
				},
			);
			const payload = (
				res.data as {
					updateTable?: {
						success?: boolean;
						table?: { id: string; identifier: string; description?: string | null };
						errors?: Array<{ message: string }>;
					};
				} | undefined
			)?.updateTable;
			if (res.errors?.length || !payload?.success) {
				const msg =
					res.errors?.[0]?.message ||
					payload?.errors?.[0]?.message ||
					"테이블 설명을 저장하지 못했습니다.";
				throw new Error(msg);
			}
			notify("schema", tableId);
			const tables = await this.inspectArchitecture();
			return (
				tables.find((t) => t.id === tableId) ?? {
					id: payload.table?.id ?? tableId,
					identifier: payload.table?.identifier ?? tableId,
					description: payload.table?.description ?? (trimmed || null),
					attributeCount: 0,
					nodeCount: 0,
				}
			);
		},

		async updateColumnDescription(
			attributeId: string,
			patch: { description?: string; name?: string; isRequired?: boolean },
		): Promise<void> {
			const input: Record<string, unknown> = {};
			if (patch.description !== undefined) {
				const trimmed = patch.description.trim();
				input.description = trimmed.length > 0 ? trimmed : null;
			}
			if (patch.name !== undefined) input.name = patch.name;
			if (patch.isRequired !== undefined) input.isRequired = patch.isRequired;

			const res = await executeGraphQLInternal(
				`mutation UpdateColumnDescription($id: ID!, $input: UpdateAttributeInput!) {
					updateAttribute(id: $id, input: $input) {
						success
						attribute { id identifier name description required }
						errors { message }
					}
				}`,
				{ id: attributeId, input },
			);
			const payload = (
				res.data as {
					updateAttribute?: {
						success?: boolean;
						errors?: Array<{ message: string }>;
					};
				} | undefined
			)?.updateAttribute;
			if (res.errors?.length || !payload?.success) {
				const msg =
					res.errors?.[0]?.message ||
					payload?.errors?.[0]?.message ||
					"컬럼 설명을 저장하지 못했습니다.";
				throw new Error(msg);
			}
			notify("schema");
		},

		async listTableDocs(
			tableId: string,
			category?: PlatformDocCategory,
		): Promise<PlatformTableDoc[]> {
			return await listTableDocsInternal(tableId, category);
		},

		async saveTableDoc(
			command: SaveTableDocCommand,
		): Promise<PlatformTableDoc> {
			const trimmed = command.content.trim();
			if (!trimmed) {
				throw new Error("문서 내용은 비어 있을 수 없습니다.");
			}
			if (command.docId && !command.asNewVersion) {
				const res = await executeGraphQLInternal(
					`mutation UpdateTableDoc($id: ID!, $input: UpdateDocInput!) {
						updateDoc(id: $id, input: $input) {
							success
							doc {
								id
								category
								version
								content
								isActive
								createdAt
								updatedAt
							}
							errors { message }
						}
					}`,
					{ id: command.docId, input: { content: trimmed } },
				);
				const payload = (
					res.data as {
						updateDoc?: {
							success?: boolean;
							doc?: Omit<PlatformTableDoc, "tableId">;
							errors?: Array<{ message: string }>;
						};
					} | undefined
				)?.updateDoc;
				if (res.errors?.length || !payload?.success || !payload.doc) {
					throw new Error(
						res.errors?.[0]?.message ||
							payload?.errors?.[0]?.message ||
							"문서를 수정하지 못했습니다.",
					);
				}
				notify("schema", command.tableId);
				return { ...payload.doc, tableId: command.tableId };
			}

			const existing = await listTableDocsInternal(
				command.tableId,
				command.category,
			);
			const nextVersion =
				existing.reduce((max, doc) => Math.max(max, doc.version), 0) + 1;
			const res = await executeGraphQLInternal(
				`mutation CreateTableDoc($input: CreateDocInput!) {
					createDoc(input: $input) {
						success
						doc {
							id
							category
							version
							content
							isActive
							createdAt
							updatedAt
						}
						errors { message }
					}
				}`,
				{
					input: {
						tableId: command.tableId,
						category: command.category,
						content: trimmed,
						version: nextVersion,
					},
				},
			);
			const payload = (
				res.data as {
					createDoc?: {
						success?: boolean;
						doc?: Omit<PlatformTableDoc, "tableId">;
						errors?: Array<{ message: string }>;
					};
				} | undefined
			)?.createDoc;
			if (res.errors?.length || !payload?.success || !payload.doc) {
				throw new Error(
					res.errors?.[0]?.message ||
						payload?.errors?.[0]?.message ||
						"새 버전 문서를 저장하지 못했습니다.",
				);
			}
			notify("schema", command.tableId);
			return { ...payload.doc, tableId: command.tableId };
		},

		async activateTableDoc(docId: string): Promise<PlatformTableDoc> {
			const res = await executeGraphQLInternal(
				`mutation ActivateTableDoc($id: ID!) {
					activateDoc(id: $id) {
						success
						doc {
							id
							category
							version
							content
							isActive
							createdAt
							updatedAt
							table { id }
						}
						errors { message }
					}
				}`,
				{ id: docId },
			);
			const payload = (
				res.data as {
					activateDoc?: {
						success?: boolean;
						doc?: {
							id: string;
							category: PlatformDocCategory;
							version: number;
							content: string;
							isActive: boolean;
							createdAt?: string;
							updatedAt?: string;
							table?: { id: string };
						};
						errors?: Array<{ message: string }>;
					};
				} | undefined
			)?.activateDoc;
			if (res.errors?.length || !payload?.success || !payload.doc) {
				throw new Error(
					res.errors?.[0]?.message ||
						payload?.errors?.[0]?.message ||
						"문서 버전을 활성화하지 못했습니다.",
				);
			}
			const tableId = payload.doc.table?.id ?? "";
			notify("schema", tableId || undefined);
			return {
				id: payload.doc.id,
				tableId,
				category: payload.doc.category,
				content: payload.doc.content,
				version: payload.doc.version,
				isActive: payload.doc.isActive,
				createdAt: payload.doc.createdAt,
				updatedAt: payload.doc.updatedAt,
			};
		},

		async deleteTableDoc(docId: string): Promise<void> {
			const res = await executeGraphQLInternal(
				`mutation DeleteTableDoc($id: ID!) {
					deleteDoc(id: $id) {
						success
						errors { message }
					}
				}`,
				{ id: docId },
			);
			const payload = (
				res.data as {
					deleteDoc?: {
						success?: boolean;
						errors?: Array<{ message: string }>;
					};
				} | undefined
			)?.deleteDoc;
			if (res.errors?.length || !payload?.success) {
				throw new Error(
					res.errors?.[0]?.message ||
						payload?.errors?.[0]?.message ||
						"문서를 삭제하지 못했습니다.",
				);
			}
			notify("schema");
		},

		async listKeyRules(
			filter?: { targetTable?: string },
		): Promise<KeyRuleSummary[]> {
			const params = new URLSearchParams();
			if (filter?.targetTable) params.set("targetTable", filter.targetTable);
			const qs = params.toString();
			return await callApi<KeyRuleSummary[]>(
				"GET",
				`/api/keys/rules${qs ? `?${qs}` : ""}`,
			);
		},

		async allocateKey(input: {
			ruleCode: string;
			domainKey?: string;
			idempotencyKey?: string;
			targetTable?: string;
			targetColumn?: string;
		}): Promise<AllocatedKeySummary> {
			const res = await callApi<{
				record: { issuedKey: string; ruleCode: string; sequenceNo: number };
				idempotentReplay: boolean;
			}>("POST", "/api/keys/allocate", input);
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
