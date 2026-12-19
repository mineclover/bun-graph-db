/**
 * Occupancy policy for raw node writes (GraphQL, REST, MCP): checks a write
 * against live workspace claims and row locks held by other agents before the
 * repository touches the row. Only writes made inside a request's
 * {@link NodeWriteContext} are checked; internal writes (restore, migrations,
 * the concurrency layer itself) run outside one and pass through.
 */

import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	buildOccupancyReport,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyViolation,
	OccupancyViolationError,
	WILDCARD_PROPERTY,
} from "./OccupancyPolicy.js";
import type { CheckOccupancyInput } from "./RowConcurrencyService.js";

/** Who is writing and under which mode, for the duration of one request. */
export interface NodeWriteContext {
	/** Writer identity; claims and locks it holds itself never count. */
	actorId: string | null;
	/** Requested mode; can only tighten the service mode. */
	occupancy: OccupancyMode | undefined;
	/** Every check that found occupancy, allowed or blocked, in request order. */
	readonly reports: OccupancyReport[];
}

export interface NodeWriteContextSource {
	current(): NodeWriteContext | undefined;
}

/**
 * Source for runtimes without request scopes (embedded, workers): no write is
 * ever inside a context, so the guard never checks.
 */
export const UNSCOPED_NODE_WRITES: NodeWriteContextSource = {
	current: () => undefined,
};

export interface NodeOccupancyChecker {
	checkOccupancy(input: CheckOccupancyInput): OccupancyReport;
}

/** Node columns a write can change, named as occupancy properties. */
export const NODE_FIELD_PROPERTIES = [
	"content",
	"title",
	"description",
	"metadata",
] as const;

export type NodeFieldProperty = (typeof NODE_FIELD_PROPERTIES)[number];

/** Stored node columns, compared against an entity before a full save. */
export interface StoredNodeFields {
	content: string;
	title: string | null;
	description: string | null;
	metadata: string | null;
}

interface NodeTableRow {
	table_id: number | string;
	identifier: string | null;
}

interface NodeAttributeTargetRow {
	node_id: number | string;
	attribute_id: number | string;
}

interface AttributeIdentifierRow {
	id: number | string;
	identifier: string;
}

interface NodeIdRow {
	id: number | string;
}

export interface AttributeWriteTarget {
	nodeId: string;
	attributeId: string;
}

export class NodeWriteOccupancyGuard {
	constructor(
		private readonly db: ISqliteDatabase,
		private readonly checker: NodeOccupancyChecker,
		private readonly contexts: NodeWriteContextSource,
	) {}

	/** A write to node columns; `fields` lists the columns it sets. */
	checkNodeFields(nodeId: string, fields: readonly string[]): void {
		if (!this.contexts.current() || fields.length === 0) return;
		this.checkScopes(new Map([[nodeId, new Set(fields)]]));
	}

	/** One update that sets node columns and attribute values together. */
	checkNodeUpdate(
		nodeId: string,
		fields: readonly string[],
		attributeIds: readonly string[],
	): void {
		if (!this.contexts.current()) return;
		if (fields.length === 0 && attributeIds.length === 0) return;
		const identifiers = this.attributeIdentifiers(attributeIds);
		const properties = [
			...fields,
			...attributeIds.map((id) => identifiers.get(id) ?? id),
		];
		this.checkScopes(new Map([[nodeId, new Set(properties)]]));
	}

	/**
	 * A full save of node entities: only columns that differ from the stored
	 * row count. Nodes that do not exist yet are creations and pass.
	 */
	checkNodeSaves(
		nodes: readonly { id: string; fields: StoredNodeFields }[],
	): void {
		if (!this.contexts.current() || nodes.length === 0) return;
		const scopes = new Map<string, Set<string>>();
		for (const node of nodes) {
			const stored = this.db
				.query<StoredNodeFields, [string]>(
					`SELECT content, title, description, metadata FROM nodes WHERE id = ?`,
				)
				.get(node.id);
			if (!stored) continue;
			const changed = NODE_FIELD_PROPERTIES.filter(
				(field) => (stored[field] ?? null) !== (node.fields[field] ?? null),
			);
			if (changed.length > 0) {
				addScope(scopes, node.id, changed);
			}
		}
		this.checkScopes(scopes);
	}

	/** Deleting nodes, or anything else that touches every property. */
	checkWholeNodes(nodeIds: readonly string[]): void {
		if (!this.contexts.current() || nodeIds.length === 0) return;
		const scopes = new Map<string, Set<string>>();
		for (const nodeId of nodeIds) {
			addScope(scopes, nodeId, [WILDCARD_PROPERTY]);
		}
		this.checkScopes(scopes);
	}

	/** Deleting every node of a table. */
	checkTableNodes(tableId: string): void {
		if (!this.contexts.current()) return;
		const rows = this.db
			.query<NodeIdRow, [string]>(`SELECT id FROM nodes WHERE table_id = ?`)
			.all(tableId);
		this.checkWholeNodes(rows.map((row) => String(row.id)));
	}

	/** Attribute values set or removed; each attribute counts by its identifier. */
	checkAttributeWrites(targets: readonly AttributeWriteTarget[]): void {
		if (!this.contexts.current() || targets.length === 0) return;
		const identifiers = this.attributeIdentifiers(
			targets.map((target) => target.attributeId),
		);
		const scopes = new Map<string, Set<string>>();
		for (const target of targets) {
			addScope(scopes, target.nodeId, [
				identifiers.get(target.attributeId) ?? target.attributeId,
			]);
		}
		this.checkScopes(scopes);
	}

	/** Removing one stored attribute value by its row id. */
	checkNodeAttributeRow(nodeAttributeId: string): void {
		if (!this.contexts.current()) return;
		const row = this.db
			.query<NodeAttributeTargetRow, [string]>(
				`SELECT node_id, attribute_id FROM node_attributes WHERE id = ?`,
			)
			.get(nodeAttributeId);
		if (!row) return;
		this.checkAttributeWrites([
			{ nodeId: String(row.node_id), attributeId: String(row.attribute_id) },
		]);
	}

	/** Removing an attribute's value from every node that has one. */
	checkAttributeColumn(attributeId: string): void {
		if (!this.contexts.current()) return;
		const rows = this.db
			.query<{ node_id: number | string }, [string]>(
				`SELECT node_id FROM node_attributes WHERE attribute_id = ?`,
			)
			.all(attributeId);
		this.checkAttributeWrites(
			rows.map((row) => ({ nodeId: String(row.node_id), attributeId })),
		);
	}

	/**
	 * Checks every node scope, records each report that found occupancy on the
	 * request context, and throws once if any of them is blocked, before the
	 * caller writes anything.
	 */
	private checkScopes(scopes: ReadonlyMap<string, ReadonlySet<string>>): void {
		const context = this.contexts.current();
		if (!context || scopes.size === 0) return;
		const blocked: OccupancyReport[] = [];
		for (const [nodeId, properties] of scopes) {
			const report = this.checkNode(context, nodeId, [...properties]);
			if (!report || report.violations.length === 0) continue;
			context.reports.push(report);
			if (!report.allowed) blocked.push(report);
		}
		if (blocked.length > 0) {
			throw new OccupancyViolationError(mergeReports(blocked));
		}
	}

	/**
	 * Claims may name a table by numeric id or by identifier, so a node is
	 * checked under both; a node that does not exist yet has no occupancy.
	 */
	private checkNode(
		context: NodeWriteContext,
		nodeId: string,
		properties: string[],
	): OccupancyReport | null {
		const table = this.db
			.query<NodeTableRow, [string]>(
				`SELECT n.table_id, t.identifier
				 FROM nodes n LEFT JOIN tables t ON t.id = n.table_id
				 WHERE n.id = ?`,
			)
			.get(nodeId);
		if (!table) return null;
		const tableKeys = new Set([String(table.table_id)]);
		if (table.identifier) tableKeys.add(table.identifier);
		const reports = [...tableKeys].map((tableId) =>
			this.checker.checkOccupancy({
				tableId,
				nodeId,
				actorId: context.actorId ?? undefined,
				properties,
				occupancy: context.occupancy,
			}),
		);
		return mergeReports(reports);
	}

	private attributeIdentifiers(
		attributeIds: readonly string[],
	): Map<string, string> {
		const unique = [...new Set(attributeIds)];
		if (unique.length === 0) return new Map();
		const rows = this.db
			.query<AttributeIdentifierRow, string[]>(
				`SELECT id, identifier FROM attributes WHERE id IN (${unique.map(() => "?").join(", ")})`,
			)
			.all(...unique);
		return new Map(rows.map((row) => [String(row.id), row.identifier]));
	}
}

function addScope(
	scopes: Map<string, Set<string>>,
	nodeId: string,
	properties: readonly string[],
): void {
	const scope = scopes.get(nodeId) ?? new Set<string>();
	for (const property of properties) scope.add(property);
	scopes.set(nodeId, scope);
}

function violationKey(violation: OccupancyViolation): string {
	return [
		violation.kind,
		violation.tableId,
		violation.nodeId,
		violation.holderId,
		violation.holderClaimId ?? "",
	].join("\u0000");
}

/**
 * Folds reports for one write into one: the strictest mode, the union of
 * properties, and each violation once.
 */
export function mergeReports(
	reports: readonly OccupancyReport[],
): OccupancyReport {
	const violations = new Map<string, OccupancyViolation>();
	const properties = new Set<string>();
	let mode: OccupancyMode = "advisory";
	for (const report of reports) {
		if (report.mode === "enforce") mode = "enforce";
		for (const property of report.properties) properties.add(property);
		for (const violation of report.violations) {
			violations.set(violationKey(violation), violation);
		}
	}
	return buildOccupancyReport({
		mode,
		dryRun: false,
		properties: [...properties].sort(),
		violations: [...violations.values()],
	});
}
