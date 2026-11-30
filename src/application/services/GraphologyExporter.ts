import type {
	DiagramSubgraph,
	ErdSchemaRelationInput,
	ErdSchemaTableInput,
} from "@/application/services/DiagramDotExporter.js";

export interface GraphologyNodeEntry<
	TAttributes extends Record<string, unknown> = Record<string, unknown>,
> {
	key: string;
	attributes: TAttributes;
}

export interface GraphologyEdgeEntry<
	TAttributes extends Record<string, unknown> = Record<string, unknown>,
> {
	key: string;
	source: string;
	target: string;
	attributes: TAttributes;
}

export interface SerializedGraphologyGraph {
	attributes: {
		name: string;
		mode: "schema" | "graph";
		hasCycles: boolean;
		topologicalOrder: string[];
		tableCount: number;
		edgeCount: number;
		generatedAt?: string;
	};
	options: {
		type: "directed";
		multi: boolean;
		allowSelfLoops: boolean;
	};
	nodes: GraphologyNodeEntry[];
	edges: GraphologyEdgeEntry[];
}

export interface GraphologySchemaExportOptions {
	name?: string;
	generatedAt?: string;
}

export interface GraphologySubgraphExportOptions {
	name?: string;
	generatedAt?: string;
}

const CLUSTER_PALETTE = [
	"#38bdf8",
	"#34d399",
	"#a78bfa",
	"#fbbf24",
	"#f472b6",
	"#fb7185",
	"#2dd4bf",
	"#60a5fa",
] as const;

function colorForIndex(index: number): string {
	return CLUSTER_PALETTE[Math.abs(index) % CLUSTER_PALETTE.length] ?? "#38bdf8";
}

function buildSchemaColumnSummary(table: ErdSchemaTableInput) {
	return table.columns.map((col) => ({
		identifier: col.identifier,
		name: col.name,
		type: col.attributeTypeId,
		role: col.config.role ?? null,
		isRequired: col.isRequired,
		enumValues: col.config.enumValues ?? null,
		foreignKeyTarget: col.config.reference?.targetTable ?? null,
		cardinality: col.config.reference?.cardinality ?? null,
		relationType: col.config.reference?.relationType ?? null,
	}));
}

/**
 * Exports all workspace tables and their foreign-key / observed relation dependencies
 * in standard `graphology` `SerializedGraph` JSON format without any external dependency.
 *
 * @doc [[SchemaFkGraphologySpec#REQ-GRAPH-001]]
 * @responsibility 워크스페이스 전체 테이블 스키마·FK 의존성을 Graphology SerializedGraph JSON으로 직렬화
 */
export function exportSchemaToGraphology(
	tables: readonly ErdSchemaTableInput[],
	relations: readonly ErdSchemaRelationInput[],
	options: GraphologySchemaExportOptions = {},
): SerializedGraphologyGraph {
	const tableSet = new Set(tables.map((t) => t.identifier));
	const edges: GraphologyEdgeEntry[] = [];
	const declaredFkPairs = new Set<string>();
	const adj = new Map<string, Set<string>>();
	const inDegree = new Map<string, number>();

	for (const table of tables) {
		adj.set(table.identifier, new Set());
		inDegree.set(table.identifier, 0);
	}

	const addDepEdge = (src: string, dst: string): void => {
		if (!tableSet.has(src) || !tableSet.has(dst) || src === dst) return;
		const neighbors = adj.get(src);
		if (neighbors && !neighbors.has(dst)) {
			neighbors.add(dst);
			inDegree.set(dst, (inDegree.get(dst) ?? 0) + 1);
		}
	};

	let edgeSeq = 0;
	for (const table of tables) {
		for (const col of table.columns) {
			const ref = col.config.reference;
			if (!ref?.targetTable || !tableSet.has(ref.targetTable)) continue;
			edgeSeq += 1;
			const relationType = ref.relationType?.trim() || `fk_${col.identifier}`;
			const card = ref.cardinality ? ` [${ref.cardinality}]` : "";
			edges.push({
				key: `fk:${table.identifier}:${col.identifier}->${ref.targetTable}:${edgeSeq}`,
				source: table.identifier,
				target: ref.targetTable,
				attributes: {
					edgeKind: "foreign-key",
					label: `${col.identifier}${card}`,
					sourceColumn: col.identifier,
					relationType,
					cardinality: ref.cardinality ?? "N:1",
					onDelete: ref.onDelete ?? "restrict",
					color: "#38bdf8",
					size: 2.2,
				},
			});
			declaredFkPairs.add(
				`${table.identifier}::${relationType}::${ref.targetTable}`,
			);
			addDepEdge(table.identifier, ref.targetTable);
		}
	}

	for (const rel of relations) {
		if (
			!tableSet.has(rel.sourceTableIdentifier) ||
			!tableSet.has(rel.targetTableIdentifier)
		) {
			continue;
		}
		if (
			declaredFkPairs.has(
				`${rel.sourceTableIdentifier}::${rel.relationType}::${rel.targetTableIdentifier}`,
			)
		) {
			continue;
		}
		edgeSeq += 1;
		edges.push({
			key: `rel:${rel.sourceTableIdentifier}:${rel.relationType}:${rel.targetTableIdentifier}:${edgeSeq}`,
			source: rel.sourceTableIdentifier,
			target: rel.targetTableIdentifier,
			attributes: {
				edgeKind: "observed-relation",
				label:
					rel.edgeCount > 1
						? `${rel.relationType} (${rel.edgeCount})`
						: rel.relationType,
				relationType: rel.relationType,
				edgeCount: rel.edgeCount,
				color: "#94a3b8",
				size: Math.min(3.5, 1.4 + Math.log2(rel.edgeCount + 1)),
			},
		});
		addDepEdge(rel.sourceTableIdentifier, rel.targetTableIdentifier);
	}

	// Kahn topological sort & layer computation
	const remainingIn = new Map(inDegree);
	const layerMap = new Map<string, number>();
	const topoOrder: string[] = [];
	const queue: string[] = [];

	for (const [id, deg] of remainingIn.entries()) {
		if (deg === 0) {
			queue.push(id);
			layerMap.set(id, 0);
		}
	}
	queue.sort();

	while (queue.length > 0) {
		const cur = queue.shift();
		if (!cur) continue;
		topoOrder.push(cur);
		const curLayer = layerMap.get(cur) ?? 0;
		for (const next of [...(adj.get(cur) ?? [])].sort()) {
			const candidateLayer = curLayer + 1;
			if ((layerMap.get(next) ?? 0) < candidateLayer) {
				layerMap.set(next, candidateLayer);
			}
			const nextDeg = (remainingIn.get(next) ?? 0) - 1;
			remainingIn.set(next, nextDeg);
			if (nextDeg === 0) {
				queue.push(next);
			}
		}
	}

	const cycleNodes = new Set<string>();
	const maxTopoLayer = Math.max(0, ...layerMap.values());
	for (const table of tables) {
		if (!topoOrder.includes(table.identifier)) {
			cycleNodes.add(table.identifier);
			layerMap.set(table.identifier, maxTopoLayer + 1);
			topoOrder.push(table.identifier);
		}
	}

	// Group by layer for deterministic card coordinates
	const byLayer = new Map<number, ErdSchemaTableInput[]>();
	for (const table of tables) {
		const layer = layerMap.get(table.identifier) ?? 0;
		const bucket = byLayer.get(layer) ?? [];
		bucket.push(table);
		byLayer.set(layer, bucket);
	}

	const nodes: GraphologyNodeEntry[] = [];
	for (const [layer, bucket] of [...byLayer.entries()].sort(
		(a, b) => a[0] - b[0],
	)) {
		bucket.sort((a, b) => a.identifier.localeCompare(b.identifier));
		const totalInLayer = bucket.length;
		bucket.forEach((table, idx) => {
			const cols = buildSchemaColumnSummary(table);
			const x = (idx - (totalInLayer - 1) / 2) * 340;
			const y = layer * 275;
			const fkCount = cols.filter((c) => c.foreignKeyTarget !== null).length;
			nodes.push({
				key: table.identifier,
				attributes: {
					label: table.identifier,
					kind: "table",
					tableId: table.id,
					tableIdentifier: table.identifier,
					description: table.description ?? null,
					nodeCount: table.nodeCount ?? 0,
					columnCount: cols.length,
					foreignKeyCount: fkCount,
					layer,
					inCycle: cycleNodes.has(table.identifier),
					columns: cols,
					x,
					y,
					size: Math.min(28, 14 + cols.length * 1.4),
					color: cycleNodes.has(table.identifier)
						? "#f59e0b"
						: colorForIndex(layer),
				},
			});
		});
	}

	return {
		attributes: {
			name: options.name ?? "Bun Graph DB Schema Architecture",
			mode: "schema",
			hasCycles: cycleNodes.size > 0,
			topologicalOrder: topoOrder,
			tableCount: nodes.length,
			edgeCount: edges.length,
			...(options.generatedAt ? { generatedAt: options.generatedAt } : {}),
		},
		options: {
			type: "directed",
			multi: true,
			allowSelfLoops: true,
		},
		nodes,
		edges,
	};
}

/**
 * Exports a node-level analyzed `DiagramSubgraph` into standard `graphology`
 * JSON format with deterministic force-seeded `(x, y)` coordinates, PageRank size, and SCC colors.
 */
export function exportSubgraphToGraphology(
	subgraph: DiagramSubgraph,
	options: GraphologySubgraphExportOptions = {},
): SerializedGraphologyGraph {
	const count = subgraph.nodes.length;
	const pos = new Map<string, { x: number; y: number }>();
	subgraph.nodes.forEach((node, idx) => {
		const angle = count <= 1 ? 0 : (2 * Math.PI * idx) / count - Math.PI / 2;
		const radius = Math.max(120, count * 28);
		pos.set(node.id, {
			x: Math.cos(angle) * radius,
			y: Math.sin(angle) * radius,
		});
	});

	// 24 deterministic force-relaxation iterations so linked neighbors pull closer
	if (count > 1 && subgraph.edges.length > 0) {
		const k = 150;
		for (let iter = 0; iter < 24; iter += 1) {
			const disp = new Map<string, { dx: number; dy: number }>();
			for (const n of subgraph.nodes) disp.set(n.id, { dx: 0, dy: 0 });

			for (let i = 0; i < count; i += 1) {
				for (let j = i + 1; j < count; j += 1) {
					const u = subgraph.nodes[i];
					const v = subgraph.nodes[j];
					if (!u || !v) continue;
					const pu = pos.get(u.id);
					const pv = pos.get(v.id);
					if (!pu || !pv) continue;
					const dx = pu.x - pv.x;
					const dy = pu.y - pv.y;
					const dist = Math.hypot(dx, dy) || 0.01;
					const rep = (k * k) / dist;
					const fx = (dx / dist) * rep * 0.08;
					const fy = (dy / dist) * rep * 0.08;
					const du = disp.get(u.id);
					const dv = disp.get(v.id);
					if (du && dv) {
						du.dx += fx;
						du.dy += fy;
						dv.dx -= fx;
						dv.dy -= fy;
					}
				}
			}

			for (const e of subgraph.edges) {
				const pu = pos.get(e.sourceId);
				const pv = pos.get(e.targetId);
				if (!pu || !pv) continue;
				const dx = pu.x - pv.x;
				const dy = pu.y - pv.y;
				const dist = Math.hypot(dx, dy) || 0.01;
				const att = (dist * dist) / k;
				const fx = (dx / dist) * att * 0.05;
				const fy = (dy / dist) * att * 0.05;
				const du = disp.get(e.sourceId);
				const dv = disp.get(e.targetId);
				if (du && dv) {
					du.dx -= fx;
					du.dy -= fy;
					dv.dx += fx;
					dv.dy += fy;
				}
			}

			for (const n of subgraph.nodes) {
				const p = pos.get(n.id);
				const d = disp.get(n.id);
				if (!p || !d) continue;
				const mag = Math.hypot(d.dx, d.dy) || 0.01;
				const step = Math.min(mag, 24);
				p.x = Math.round(p.x + (d.dx / mag) * step);
				p.y = Math.round(p.y + (d.dy / mag) * step);
			}
		}
	}

	const nodes: GraphologyNodeEntry[] = subgraph.nodes.map((n) => {
		const p = pos.get(n.id) ?? { x: 0, y: 0 };
		return {
			key: n.id,
			attributes: {
				label: n.label,
				kind: "node",
				tableIdentifier: n.tableIdentifier,
				pageRank: n.pageRank,
				sccClusterId: n.sccClusterId,
				inImpactSet: n.inImpactSet,
				isFocus: subgraph.focusNodeId === n.id,
				degree: n.degree,
				x: p.x,
				y: p.y,
				size: Math.min(26, Math.max(10, Math.round(10 + n.pageRank * 28))),
				color: n.inImpactSet ? "#38bdf8" : colorForIndex(n.sccClusterId),
			},
		};
	});

	const impactSet = new Set(subgraph.impactNodeIds);
	const hasFocus = Boolean(subgraph.focusNodeId);
	const edges: GraphologyEdgeEntry[] = subgraph.edges.map((e) => {
		const isImpactEdge =
			hasFocus && impactSet.has(e.sourceId) && impactSet.has(e.targetId);
		return {
			key: e.id,
			source: e.sourceId,
			target: e.targetId,
			attributes: {
				edgeKind: "node-relation",
				label: e.relationType,
				relationType: e.relationType,
				strength: e.strength ?? null,
				inImpactSet: isImpactEdge,
				color: isImpactEdge ? "#38bdf8" : "#64748b",
				size: isImpactEdge ? 2.4 : 1.4,
			},
		};
	});

	return {
		attributes: {
			name: options.name ?? "Bun Graph DB Dependency Subgraph",
			mode: "graph",
			hasCycles: false,
			topologicalOrder: subgraph.nodes.map((n) => n.id),
			tableCount: 1,
			edgeCount: edges.length,
			...(options.generatedAt ? { generatedAt: options.generatedAt } : {}),
		},
		options: {
			type: "directed",
			multi: true,
			allowSelfLoops: true,
		},
		nodes,
		edges,
	};
}
