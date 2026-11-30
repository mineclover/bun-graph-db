import type { TableColumnSummary } from "@/domain/value-objects/ColumnConfig.js";

export type DiagramMode = "graph" | "erd";

export type GraphiForgeRoutingMode =
	| "auto"
	| "ortho-rounded"
	| "ortho"
	| "bus"
	| "erd-step"
	| "spline"
	| "polyline"
	| "curved"
	| "straight";

export type GraphiForgeThemePresetId =
	| "cloud-light"
	| "cloud-dark"
	| "white-red"
	| "enterprise-blueprint"
	| "soft-pastel"
	| "editorial"
	| "high-contrast"
	| "cyberpunk-neon"
	| "presentation"
	| "nordic-frost"
	| "emerald-mint"
	| "lavender-indigo"
	| "amber-sand"
	| "rose-quartz"
	| "obsidian-emerald";

export interface GraphiForgeThemePresetMeta {
	id: GraphiForgeThemePresetId;
	name: string;
	mode: "light" | "dark";
	canvas: string;
	accent: string;
}

export const GRAPHIFORGE_THEME_PRESETS: readonly GraphiForgeThemePresetMeta[] = [
	{
		id: "cloud-light",
		name: "Cloud Light",
		mode: "light",
		canvas: "#F8FAFC",
		accent: "#3B82F6",
	},
	{
		id: "cloud-dark",
		name: "Cloud Dark",
		mode: "dark",
		canvas: "#0F172A",
		accent: "#0EA5E9",
	},
	{
		id: "white-red",
		name: "White & Red Modern",
		mode: "light",
		canvas: "#FFFFFF",
		accent: "#EF4444",
	},
	{
		id: "enterprise-blueprint",
		name: "Enterprise Blueprint",
		mode: "dark",
		canvas: "#0A192F",
		accent: "#38E5FF",
	},
	{
		id: "soft-pastel",
		name: "Soft Pastel / Minimal",
		mode: "light",
		canvas: "#FAF7F2",
		accent: "#D97706",
	},
	{
		id: "editorial",
		name: "Editorial",
		mode: "light",
		canvas: "#F5F5F5",
		accent: "#EB6C36",
	},
	{
		id: "high-contrast",
		name: "High Contrast / Monochrome",
		mode: "light",
		canvas: "#FFFFFF",
		accent: "#000000",
	},
	{
		id: "cyberpunk-neon",
		name: "Cyberpunk Neon",
		mode: "dark",
		canvas: "#0D0221",
		accent: "#00FF66",
	},
	{
		id: "presentation",
		name: "Presentation",
		mode: "light",
		canvas: "#F8FAFC",
		accent: "#3B82F6",
	},
	{
		id: "nordic-frost",
		name: "Nordic Frost",
		mode: "light",
		canvas: "#F8FAFC",
		accent: "#0EA5E9",
	},
	{
		id: "emerald-mint",
		name: "Emerald Mint",
		mode: "light",
		canvas: "#F8FAF9",
		accent: "#10B981",
	},
	{
		id: "lavender-indigo",
		name: "Lavender Indigo",
		mode: "light",
		canvas: "#FAFAFF",
		accent: "#6366F1",
	},
	{
		id: "amber-sand",
		name: "Amber Sand",
		mode: "light",
		canvas: "#FFFDF9",
		accent: "#EA580C",
	},
	{
		id: "rose-quartz",
		name: "Rose Quartz",
		mode: "light",
		canvas: "#FFFBFB",
		accent: "#F43F5E",
	},
	{
		id: "obsidian-emerald",
		name: "Obsidian Emerald",
		mode: "dark",
		canvas: "#09090B",
		accent: "#34D399",
	},
] as const;

export const GRAPHIFORGE_ROUTING_MODES: readonly GraphiForgeRoutingMode[] = [
	"auto",
	"ortho-rounded",
	"ortho",
	"bus",
	"erd-step",
	"spline",
	"polyline",
	"curved",
	"straight",
] as const;

export const GRAPHIFORGE_THEME_IDS: ReadonlySet<string> = new Set(
	GRAPHIFORGE_THEME_PRESETS.map((preset) => preset.id),
);

export const GRAPHIFORGE_ROUTING_MODE_SET: ReadonlySet<string> = new Set(
	GRAPHIFORGE_ROUTING_MODES,
);

export interface DiagramSubgraphNode {
	id: string;
	label: string;
	tableIdentifier: string;
	pageRank: number;
	sccClusterId: number;
	inImpactSet: boolean;
	degree: number;
}

export interface DiagramSubgraphEdge {
	id: string;
	sourceId: string;
	targetId: string;
	relationType: string;
	strength?: number | null;
}

export interface DiagramSubgraph {
	nodes: DiagramSubgraphNode[];
	edges: DiagramSubgraphEdge[];
	focusNodeId?: string;
	impactNodeIds: string[];
	relationTypes: string[];
}

export interface DiagramRelationInput {
	id: string;
	tableId: string;
	sourceNodeId: string;
	targetNodeId: string;
	relationType: string;
	strength?: number | null;
}

export interface GraphDotExportOptions {
	title?: string;
	rankdir?: "LR" | "TB";
	clusterByScc?: boolean;
	includeMetricsLabel?: boolean;
}

export interface ErdSchemaTableInput {
	id: string;
	identifier: string;
	description?: string | null;
	nodeCount?: number;
	columns: readonly TableColumnSummary[];
}

export interface ErdSchemaRelationInput {
	sourceTableIdentifier: string;
	targetTableIdentifier: string;
	relationType: string;
	edgeCount: number;
	sourceColumn?: string;
	targetColumn?: string;
}

export interface ErdDotExportOptions {
	title?: string;
	rankdir?: "LR" | "TB";
	maxColumnsPerTable?: number;
}

export interface DiagramDotExportResult {
	mode: DiagramMode;
	dot: string;
	nodeCount: number;
	edgeCount: number;
	tableCount: number;
}

function escapeDotString(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\r?\n/g, "\\n");
}

function escapeHtmlText(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function toSafeDotId(prefix: string, raw: string): string {
	const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "");
	return `${prefix}_${cleaned || "item"}`;
}

function truncateLabel(value: string, max = 38): string {
	if (value.length <= max) return value;
	return `${value.slice(0, Math.max(4, max - 3))}...`;
}

export function computeDiagramSubgraph(
	inputNodes: ReadonlyArray<{
		id: string;
		label: string;
		tableIdentifier: string;
	}>,
	inputRelations: readonly DiagramRelationInput[],
	focusNodeId?: string,
	allowedRelationTypes?: readonly string[],
): DiagramSubgraph {
	const availableRelationTypes = [
		...new Set(inputRelations.map((r) => r.relationType).filter(Boolean)),
	].sort();
	const typeFilter =
		allowedRelationTypes && allowedRelationTypes.length > 0
			? new Set(allowedRelationTypes)
			: null;

	const nodeMap = new Map<
		string,
		{ id: string; label: string; tableIdentifier: string }
	>();
	for (const n of inputNodes) {
		nodeMap.set(n.id, n);
	}

	const edges: DiagramSubgraphEdge[] = [];
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();
	const degreeMap = new Map<string, number>();

	const ensureNode = (id: string, fallbackTableId: string) => {
		if (!nodeMap.has(id)) {
			nodeMap.set(id, {
				id,
				label: `Node #${id}`,
				tableIdentifier: fallbackTableId,
			});
			outgoing.set(id, []);
			incoming.set(id, []);
			degreeMap.set(id, 0);
		}
	};

	for (const n of nodeMap.keys()) {
		outgoing.set(n, []);
		incoming.set(n, []);
		degreeMap.set(n, 0);
	}

	for (const rel of inputRelations) {
		if (typeFilter && !typeFilter.has(rel.relationType)) continue;
		ensureNode(rel.sourceNodeId, rel.tableId);
		ensureNode(rel.targetNodeId, rel.tableId);

		edges.push({
			id: rel.id,
			sourceId: rel.sourceNodeId,
			targetId: rel.targetNodeId,
			relationType: rel.relationType,
			strength: rel.strength ?? null,
		});
		outgoing.get(rel.sourceNodeId)?.push(rel.targetNodeId);
		incoming.get(rel.targetNodeId)?.push(rel.sourceNodeId);
		degreeMap.set(rel.sourceNodeId, (degreeMap.get(rel.sourceNodeId) ?? 0) + 1);
		degreeMap.set(rel.targetNodeId, (degreeMap.get(rel.targetNodeId) ?? 0) + 1);
	}

	const nodeIds = [...nodeMap.keys()];
	const count = nodeIds.length;

	// Iterative PageRank (damping = 0.85, 20 iterations)
	const rank = new Map<string, number>();
	if (count > 0) {
		const initial = 1 / count;
		for (const id of nodeIds) rank.set(id, initial);

		const damping = 0.85;
		for (let iter = 0; iter < 20; iter += 1) {
			const next = new Map<string, number>();
			let danglingSum = 0;
			for (const id of nodeIds) {
				if ((outgoing.get(id)?.length ?? 0) === 0) {
					danglingSum += rank.get(id) ?? 0;
				}
			}
			const baseRank = (1 - damping) / count + (damping * danglingSum) / count;
			for (const id of nodeIds) {
				let sum = baseRank;
				for (const src of incoming.get(id) ?? []) {
					const outDegree = outgoing.get(src)?.length ?? 1;
					sum += (damping * (rank.get(src) ?? 0)) / outDegree;
				}
				next.set(id, sum);
			}
			for (const [id, val] of next.entries()) {
				rank.set(id, val);
			}
		}
	}

	// Tarjan Strongly Connected Components
	const sccCluster = new Map<string, number>();
	let currentIndex = 0;
	let clusterCounter = 0;
	const indices = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];

	const strongConnect = (v: string): void => {
		indices.set(v, currentIndex);
		lowlink.set(v, currentIndex);
		currentIndex += 1;
		stack.push(v);
		onStack.add(v);

		for (const w of outgoing.get(v) ?? []) {
			if (!indices.has(w)) {
				strongConnect(w);
				lowlink.set(
					v,
					Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0),
				);
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
			}
		}

		if (lowlink.get(v) === indices.get(v)) {
			clusterCounter += 1;
			while (stack.length > 0) {
				const w = stack.pop();
				if (!w) break;
				onStack.delete(w);
				sccCluster.set(w, clusterCounter);
				if (w === v) break;
			}
		}
	};

	for (const id of nodeIds) {
		if (!indices.has(id)) {
			strongConnect(id);
		}
	}

	const impactSet = new Set<string>();
	if (focusNodeId && nodeMap.has(focusNodeId)) {
		const queue = [focusNodeId];
		impactSet.add(focusNodeId);
		while (queue.length > 0) {
			const cur = queue.shift();
			if (!cur) break;
			for (const nxt of [
				...(outgoing.get(cur) ?? []),
				...(incoming.get(cur) ?? []),
			]) {
				if (!impactSet.has(nxt)) {
					impactSet.add(nxt);
					queue.push(nxt);
				}
			}
		}
	}

	const nodes: DiagramSubgraphNode[] = nodeIds.map((id) => {
		const info = nodeMap.get(id);
		return {
			id,
			label: info?.label ?? id,
			tableIdentifier: info?.tableIdentifier ?? "",
			pageRank: Number((rank.get(id) ?? 0).toFixed(4)),
			sccClusterId: sccCluster.get(id) ?? 0,
			inImpactSet: impactSet.has(id),
			degree: degreeMap.get(id) ?? 0,
		};
	});

	return {
		nodes,
		edges,
		...(focusNodeId && nodeMap.has(focusNodeId) ? { focusNodeId } : {}),
		impactNodeIds: [...impactSet],
		relationTypes: availableRelationTypes,
	};
}

function formatEdgeStyleAttrs(
	relationType: string,
	isImpactEdge: boolean,
): string[] {
	const attrs = [`label="${escapeDotString(relationType || "relatesTo")}"`];
	const lower = relationType.toLowerCase();
	if (
		lower.includes("derived") ||
		lower.includes("supersed") ||
		lower.includes("reference") ||
		lower.includes("mention")
	) {
		attrs.push('style="dashed"');
	} else if (lower.includes("parent")) {
		attrs.push('arrowhead="vee"');
	}
	if (isImpactEdge) {
		attrs.push("penwidth=2.4");
	}
	return attrs;
}

/**
 * Serializes a graph subgraph (nodes, relations, PageRank, Tarjan SCC, impact highlight)
 * into GraphiForge-compatible Graphviz DOT syntax without any Node/external dependencies.
 */
export function exportGraphToDot(
	graph: DiagramSubgraph,
	options: GraphDotExportOptions = {},
): string {
	const rankdir = options.rankdir === "TB" ? "TB" : "LR";
	const clusterByScc = options.clusterByScc !== false;
	const includeMetricsLabel = options.includeMetricsLabel !== false;
	const graphTitle = options.title ?? "Bun Graph DB Dependency & Lineage Graph";

	const lines: string[] = [
		"digraph bun_graph_db {",
		`  graph [label="${escapeDotString(graphTitle)}", labelloc="t", rankdir=${rankdir}, pad=0.35, nodesep=0.5, ranksep=0.75, fontname="Inter"];`,
		'  node [shape="box", style="rounded,filled", fontname="Inter", fontsize=11];',
		'  edge [fontname="Inter", fontsize=9.5];',
		"",
	];

	const idMap = new Map<string, string>();
	for (const node of graph.nodes) {
		idMap.set(node.id, toSafeDotId("node", node.id));
	}

	const emitNodeLine = (node: DiagramSubgraphNode, indent: string): string => {
		const dotId = idMap.get(node.id) ?? toSafeDotId("node", node.id);
		const titleLine = truncateLabel(node.label || `#${node.id}`);
		const metricSuffix = includeMetricsLabel
			? `\\n#${node.id} · PR ${node.pageRank.toFixed(3)} · deg ${node.degree}`
			: "";
		const isFocus = graph.focusNodeId === node.id;
		const attrs = [
			`label="${escapeDotString(titleLine)}${metricSuffix}"`,
			`tooltip="${escapeDotString(`${node.tableIdentifier} #${node.id} (SCC #${node.sccClusterId})`)}"`,
		];
		if (isFocus) {
			attrs.push("peripheries=2", "penwidth=2.4");
		} else if (node.inImpactSet) {
			attrs.push("penwidth=1.8");
		}
		return `${indent}${dotId} [${attrs.join(", ")}];`;
	};

	const sccGroups = new Map<number, DiagramSubgraphNode[]>();
	for (const node of graph.nodes) {
		const list = sccGroups.get(node.sccClusterId) ?? [];
		list.push(node);
		sccGroups.set(node.sccClusterId, list);
	}

	const multiNodeClusters = new Set<number>();
	if (clusterByScc) {
		for (const [clusterId, members] of sccGroups.entries()) {
			if (members.length > 1) {
				multiNodeClusters.add(clusterId);
			}
		}
	}

	for (const [clusterId, members] of sccGroups.entries()) {
		if (!multiNodeClusters.has(clusterId)) continue;
		lines.push(`  subgraph cluster_scc_${clusterId} {`);
		lines.push(
			`    label="SCC Cluster #${clusterId} (${members.length} nodes)";`,
		);
		lines.push('    style="rounded";');
		for (const member of members) {
			lines.push(emitNodeLine(member, "    "));
		}
		lines.push("  }");
		lines.push("");
	}

	for (const node of graph.nodes) {
		if (multiNodeClusters.has(node.sccClusterId)) continue;
		lines.push(emitNodeLine(node, "  "));
	}

	if (graph.edges.length > 0) {
		lines.push("");
		const impactSet = new Set(graph.impactNodeIds);
		const hasFocus = Boolean(graph.focusNodeId);
		for (const edge of graph.edges) {
			const srcId = idMap.get(edge.sourceId);
			const dstId = idMap.get(edge.targetId);
			if (!srcId || !dstId) continue;
			const isImpactEdge =
				hasFocus && impactSet.has(edge.sourceId) && impactSet.has(edge.targetId);
			const attrs = formatEdgeStyleAttrs(edge.relationType, isImpactEdge);
			lines.push(`  ${srcId} -> ${dstId} [${attrs.join(", ")}];`);
		}
	}

	lines.push("}");
	return lines.join("\n");
}

/**
 * Aggregates node-level relations into deduplicated table-level ERD links.
 */
export function buildSchemaErdRelations(
	tables: readonly ErdSchemaTableInput[],
	relations: readonly DiagramRelationInput[],
	nodeTableById: ReadonlyMap<string, string>,
): ErdSchemaRelationInput[] {
	const tableIdToIdentifier = new Map<string, string>();
	for (const table of tables) {
		tableIdToIdentifier.set(table.id, table.identifier);
	}

	const aggregated = new Map<string, ErdSchemaRelationInput>();
	for (const rel of relations) {
		const srcTable =
			nodeTableById.get(rel.sourceNodeId) ??
			tableIdToIdentifier.get(rel.tableId);
		const dstTable =
			nodeTableById.get(rel.targetNodeId) ??
			tableIdToIdentifier.get(rel.tableId);
		if (!srcTable || !dstTable) continue;
		const relType = rel.relationType || "relatesTo";
		const key = `${srcTable}::${relType}::${dstTable}`;
		const existing = aggregated.get(key);
		if (existing) {
			existing.edgeCount += 1;
		} else {
			aggregated.set(key, {
				sourceTableIdentifier: srcTable,
				targetTableIdentifier: dstTable,
				relationType: relType,
				edgeCount: 1,
			});
		}
	}

	return [...aggregated.values()].sort((a, b) =>
		`${a.sourceTableIdentifier}:${a.relationType}:${a.targetTableIdentifier}`.localeCompare(
			`${b.sourceTableIdentifier}:${b.relationType}:${b.targetTableIdentifier}`,
		),
	);
}

/**
 * Emits a GraphiForge ERD DOT `<TABLE>` diagram from Typed EAV table schemas
 * and cross-table relation metadata (compatible with GraphiForge `optimizeErdPortsAndCardinality` & `erd-step`).
 */
export function exportSchemaToErdDot(
	tables: readonly ErdSchemaTableInput[],
	relations: readonly ErdSchemaRelationInput[],
	options: ErdDotExportOptions = {},
): string {
	const rankdir = options.rankdir === "TB" ? "TB" : "LR";
	const maxColumns = options.maxColumnsPerTable ?? 14;
	const title = options.title ?? "Bun Graph DB Schema ERD";

	const lines: string[] = [
		"digraph bun_graph_db_erd {",
		`  graph [label="${escapeDotString(title)}", labelloc="t", rankdir=${rankdir}, pad=0.4, nodesep=0.65, ranksep=0.9, fontname="Inter"];`,
		'  node [shape="plain", fontname="Inter", fontsize=10.5];',
		'  edge [fontname="Inter", fontsize=9.5];',
		"",
	];

	const tableDotIds = new Map<string, string>();
	for (const table of tables) {
		const dotId = toSafeDotId("tbl", table.identifier);
		tableDotIds.set(table.identifier, dotId);

		const headerSub =
			table.nodeCount !== undefined ? ` (${table.nodeCount} rows)` : "";
		const shownCols = table.columns.slice(0, maxColumns);
		const hiddenCount = Math.max(0, table.columns.length - shownCols.length);

		const rows: string[] = [
			`<TR><TD PORT="header" COLSPAN="3" ALIGN="LEFT"><B>${escapeHtmlText(table.identifier)}</B>${escapeHtmlText(headerSub)}</TD></TR>`,
		];

		if (shownCols.length === 0) {
			rows.push(
				'<TR><TD ALIGN="LEFT" COLSPAN="3"><I>No typed attributes (content-only nodes)</I></TD></TR>',
			);
		} else {
			for (const col of shownCols) {
				const portId = toSafeDotId("col", col.identifier);
				const roleTag = col.config.role ? `:${col.config.role}` : "";
				const typeText = `${col.attributeTypeId}${roleTag}`;
				const badges: string[] = [];
				if (col.isRequired) badges.push("REQ");
				if (col.config.reference?.targetTable) {
					const card = col.config.reference.cardinality
						? ` [${col.config.reference.cardinality}]`
						: "";
					badges.push(`FK->${col.config.reference.targetTable}${card}`);
				} else if (col.config.role === "reference") {
					badges.push("REF");
				} else if (col.config.enumValues && col.config.enumValues.length > 0) {
					badges.push(`ENUM(${col.config.enumValues.length})`);
				} else if (col.config.embedding?.enabled) {
					badges.push("VEC");
				}
				const badgeText = badges.join(" ");
				rows.push(
					`<TR><TD PORT="${portId}_l" ALIGN="LEFT">${escapeHtmlText(col.identifier)}</TD><TD ALIGN="LEFT">${escapeHtmlText(typeText)}</TD><TD PORT="${portId}_r" ALIGN="RIGHT">${escapeHtmlText(badgeText || "-")}</TD></TR>`,
				);
			}
			if (hiddenCount > 0) {
				rows.push(
					`<TR><TD ALIGN="LEFT" COLSPAN="3"><I>+${hiddenCount} more attributes</I></TD></TR>`,
				);
			}
		}

		const htmlLabel = `<<TABLE BORDER="0" CELLBORDER="1" CELLSPACING="0" CELLPADDING="6">${rows.join("")}</TABLE>>`;
		lines.push(`  ${dotId} [label=${htmlLabel}];`);
	}

	const edgeLines: string[] = [];
	const declaredFkPairs = new Set<string>();

	// Emit declared column foreign-key edges (even when tables have 0 rows)
	for (const table of tables) {
		const srcDotId = tableDotIds.get(table.identifier);
		if (!srcDotId) continue;
		for (const col of table.columns) {
			const ref = col.config.reference;
			if (!ref?.targetTable) continue;
			const dstDotId = tableDotIds.get(ref.targetTable);
			if (!dstDotId) continue;
			const srcPort = `${toSafeDotId("col", col.identifier)}_r`;
			const cardSuffix = ref.cardinality ? ` [${ref.cardinality}]` : "";
			const edgeLabel = `FK: ${col.identifier}${cardSuffix}`;
			edgeLines.push(
				`  ${srcDotId}:${srcPort} -> ${dstDotId}:header [label="${escapeDotString(edgeLabel)}", penwidth=1.8];`,
			);
			const syncedRelType = ref.relationType?.trim() || `fk_${col.identifier}`;
			declaredFkPairs.add(
				`${table.identifier}::${syncedRelType}::${ref.targetTable}`,
			);
		}
	}

	// Emit observed table-to-table relation edges
	for (const rel of relations) {
		const srcDotId = tableDotIds.get(rel.sourceTableIdentifier);
		const dstDotId = tableDotIds.get(rel.targetTableIdentifier);
		if (!srcDotId || !dstDotId) continue;
		if (
			declaredFkPairs.has(
				`${rel.sourceTableIdentifier}::${rel.relationType}::${rel.targetTableIdentifier}`,
			)
		) {
			continue;
		}
		const srcRef = rel.sourceColumn
			? `${srcDotId}:${toSafeDotId("col", rel.sourceColumn)}_r`
			: `${srcDotId}:header`;
		const dstRef = rel.targetColumn
			? `${dstDotId}:${toSafeDotId("col", rel.targetColumn)}_l`
			: `${dstDotId}:header`;
		const labelText =
			rel.edgeCount > 1
				? `${rel.relationType} (${rel.edgeCount})`
				: rel.relationType;
		const isSemantic =
			rel.relationType.includes("derived") ||
			rel.relationType.includes("supersed");
		const attrs = [
			`label="${escapeDotString(labelText)}"`,
			...(isSemantic ? ['style="dashed"'] : []),
		];
		edgeLines.push(`  ${srcRef} -> ${dstRef} [${attrs.join(", ")}];`);
	}

	if (edgeLines.length > 0) {
		lines.push("");
		lines.push(...edgeLines);
	}

	lines.push("}");
	return lines.join("\n");
}
