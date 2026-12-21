/**
 * Occupancy policy for raw node writes (GraphQL, REST, MCP): checks a write
 * against live workspace claims and row locks held by other agents before the
 * repository touches the row. Only writes made inside a request's
 * {@link NodeWriteContext} are checked; internal writes (restore, migrations,
 * the concurrency layer itself) run outside one and pass through.
 *
 * While someone listens on the workspace event feed, every write to an
 * existing node is also reported there with its outcome: `ok`, `warned`
 * (written over occupancy in advisory mode), or `blocked` (stopped by enforce).
 */

import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	createTableRootScope,
	type Scope,
} from "@/application/occupancy/core/index.js";
import type { LeaseToken } from "@/application/occupancy/store/index.js";
import {
	buildOccupancyReport,
	LeaseRequiredError,
	LeaseTokenInvalidError,
	type OccupancyCheckReport,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyViolation,
	OccupancyViolationError,
	WILDCARD_PROPERTY,
} from "./OccupancyPolicy.js";
import type { CheckOccupancyInput } from "./RowConcurrencyService.js";
import {
	type NodeWriteOutcome,
	SILENT_WORKSPACE_EVENTS,
	type WorkspaceEventSink,
} from "./WorkspaceEvents.js";

/** Who is writing and under which mode, for the duration of one request. */
export interface NodeWriteContext {
	/** Writer identity; claims and locks it holds itself never count. */
	actorId: string | null;
	/** Authenticated subject id, checked against lease holderSubjectId. */
	subjectId?: string | null;
	/** Requested mode; can only tighten the service mode. */
	occupancy: OccupancyMode | undefined;
	/** Presented lease tokens to verify for this request, when any. */
	leaseTokens?: readonly LeaseToken[];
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
	checkOccupancy(input: CheckOccupancyInput): OccupancyCheckReport;
	verifyLeaseTokens?(input: {
		leaseTokens: readonly LeaseToken[];
		actorId?: string | null;
		subjectId?: string | null;
		nowIso?: string;
	}): OccupancyCheckReport;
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

/** One existing node a write touches, as checked before the write. */
export interface NodeWriteEntry {
	nodeId: string;
	tableId: string;
	tableIdentifier: string | null;
	properties: string[];
	/** `null` when the write ran outside a request context and was not checked. */
	report: OccupancyCheckReport | null;
}

/** What a check saw; handed back after the write lands to report it. */
export interface NodeWriteReceipt {
	actorId: string | null;
	entries: NodeWriteEntry[];
}

export class NodeWriteOccupancyGuard {
	constructor(
		private readonly db: ISqliteDatabase,
		private readonly checker: NodeOccupancyChecker,
		private readonly contexts: NodeWriteContextSource,
		private readonly events: WorkspaceEventSink = SILENT_WORKSPACE_EVENTS,
	) {}

	/** A write to node columns; `fields` lists the columns it sets. */
	checkNodeFields(
		nodeId: string,
		fields: readonly string[],
	): NodeWriteReceipt | null {
		if (!this.observing() || fields.length === 0) return null;
		return this.checkScopes(new Map([[nodeId, new Set(fields)]]));
	}

	/** One update that sets node columns and attribute values together. */
	checkNodeUpdate(
		nodeId: string,
		fields: readonly string[],
		attributeIds: readonly string[],
	): NodeWriteReceipt | null {
		if (!this.observing()) return null;
		if (fields.length === 0 && attributeIds.length === 0) return null;
		const identifiers = this.attributeIdentifiers(attributeIds);
		const properties = [
			...fields,
			...attributeIds.map((id) => identifiers.get(id) ?? id),
		];
		return this.checkScopes(new Map([[nodeId, new Set(properties)]]));
	}

	/**
	 * A full save of node entities: only columns that differ from the stored
	 * row count. Nodes that do not exist yet are creations and pass.
	 */
	checkNodeSaves(
		nodes: readonly {
			id: string;
			tableId?: string;
			fields: StoredNodeFields;
		}[],
	): NodeWriteReceipt | null {
		if (!this.observing() || nodes.length === 0) return null;
		const scopes = new Map<string, Set<string>>();
		const creationTargets: Array<{ tableId: string; nodeId: string }> = [];
		const seenCreations = new Set<string>();
		for (const node of nodes) {
			const stored = this.db
				.query<StoredNodeFields, [string]>(
					`SELECT content, title, description, metadata FROM nodes WHERE id = ?`,
				)
				.get(node.id);
			if (!stored) {
				if (node.tableId !== undefined) {
					const nodeId =
						node.id.length > 0 && node.id !== "null"
							? node.id
							: `new:${node.tableId}`;
					const key = `${node.tableId}\u0000${nodeId}`;
					if (!seenCreations.has(key)) {
						seenCreations.add(key);
						creationTargets.push({ tableId: node.tableId, nodeId });
					}
				}
				continue;
			}
			const changed = NODE_FIELD_PROPERTIES.filter(
				(field) => (stored[field] ?? null) !== (node.fields[field] ?? null),
			);
			if (changed.length > 0) {
				addScope(scopes, node.id, changed);
			}
		}
		return this.checkScopes(scopes, { creationTargets });
	}

	/** Deleting nodes, or anything else that touches every property. */
	checkWholeNodes(nodeIds: readonly string[]): NodeWriteReceipt | null {
		if (!this.observing() || nodeIds.length === 0) return null;
		const scopes = new Map<string, Set<string>>();
		for (const nodeId of nodeIds) {
			addScope(scopes, nodeId, [WILDCARD_PROPERTY]);
		}
		return this.checkScopes(scopes, { includeTableRootRows: true });
	}

	/** Deleting every node of a table. */
	checkTableNodes(tableId: string): NodeWriteReceipt | null {
		if (!this.observing()) return null;
		const rows = this.db
			.query<NodeIdRow, [string]>(`SELECT id FROM nodes WHERE table_id = ?`)
			.all(tableId);
		const nodeIds = rows.map((row) => String(row.id));
		if (nodeIds.length === 0) {
			const context = this.contexts.current();
			if (!context?.leaseTokens || context.leaseTokens.length === 0) {
				return null;
			}
			const report = this.checker.checkOccupancy({
				tableId,
				nodeId: tableId,
				actorId: context.actorId,
				...(context.subjectId !== undefined
					? { subjectId: context.subjectId }
					: {}),
				properties: [WILDCARD_PROPERTY],
				occupancy: context.occupancy,
				leaseTokens: context.leaseTokens,
				requiredScopes: [createTableRootScope(tableId)],
				tokenScopes: [createTableRootScope(tableId)],
			});
			if (!report.allowed) {
				context.reports.push(report);
				if (report.leaseTokenError) {
					throw new LeaseTokenInvalidError({
						reason: report.leaseTokenError.reason,
						claimId: report.leaseTokenError.claimId,
						epoch: report.leaseTokenError.epoch,
						message: report.leaseTokenError.message,
					});
				}
				if (report.reason === "LEASE_REQUIRED") {
					throw new LeaseRequiredError({
						scopes: report.uncoveredScopes ?? [],
					});
				}
				throw new OccupancyViolationError(report);
			}
			return {
				actorId: context.actorId,
				entries: [
					{
						nodeId: tableId,
						tableId,
						tableIdentifier: null,
						properties: [WILDCARD_PROPERTY],
						report,
					},
				],
			};
		}
		if (!this.observing()) return null;
		const scopes = new Map<string, Set<string>>();
		for (const nodeId of nodeIds) {
			addScope(scopes, nodeId, [WILDCARD_PROPERTY]);
		}
		return this.checkScopes(scopes, { includeTableRootRows: true });
	}

	/** Attribute values set or removed; each attribute counts by its identifier. */
	checkAttributeWrites(
		targets: readonly AttributeWriteTarget[],
	): NodeWriteReceipt | null {
		if (!this.observing() || targets.length === 0) return null;
		const identifiers = this.attributeIdentifiers(
			targets.map((target) => target.attributeId),
		);
		const scopes = new Map<string, Set<string>>();
		for (const target of targets) {
			addScope(scopes, target.nodeId, [
				identifiers.get(target.attributeId) ?? target.attributeId,
			]);
		}
		return this.checkScopes(scopes);
	}

	/** Removing one stored attribute value by its row id. */
	checkNodeAttributeRow(nodeAttributeId: string): NodeWriteReceipt | null {
		if (!this.observing()) return null;
		const row = this.db
			.query<NodeAttributeTargetRow, [string]>(
				`SELECT node_id, attribute_id FROM node_attributes WHERE id = ?`,
			)
			.get(nodeAttributeId);
		if (!row) return null;
		return this.checkAttributeWrites([
			{ nodeId: String(row.node_id), attributeId: String(row.attribute_id) },
		]);
	}

	/** Removing an attribute's value from every node that has one. */
	checkAttributeColumn(attributeId: string): NodeWriteReceipt | null {
		if (!this.observing()) return null;
		const rows = this.db
			.query<{ node_id: number | string }, [string]>(
				`SELECT node_id FROM node_attributes WHERE attribute_id = ?`,
			)
			.all(attributeId);
		return this.checkAttributeWrites(
			rows.map((row) => ({ nodeId: String(row.node_id), attributeId })),
		);
	}

	/** Reports a write that landed, with the outcome its check found. */
	settleWrite(receipt: NodeWriteReceipt | null): void {
		if (!receipt || !this.events.shouldPublish()) return;
		for (const entry of receipt.entries) {
			const occupied = entry.report !== null && entry.report.violations.length > 0;
			this.publishWrite(receipt.actorId, entry, occupied ? "warned" : "ok");
		}
	}

	/** Checked writes need a request context; reported ones need a listener. */
	private observing(): boolean {
		return (
			this.contexts.current() !== undefined || this.events.shouldPublish()
		);
	}

	/**
	 * Checks every node scope, records each report that found occupancy on the
	 * request context, and throws once if any of them is blocked, before the
	 * caller writes anything. Blocked nodes are reported right away, since the
	 * write never lands.
	 */
	private checkScopes(
		scopes: ReadonlyMap<string, ReadonlySet<string>>,
		options: {
			includeTableRootRows?: boolean;
			creationTargets?: readonly { tableId: string; nodeId: string }[];
		} = {},
	): NodeWriteReceipt | null {
		const context = this.contexts.current();
		const creationTargets = options.creationTargets ?? [];
		if (scopes.size === 0 && creationTargets.length === 0) {
			this.validateUnscopedTokens(context);
			return null;
		}
		const receipt: NodeWriteReceipt = {
			actorId: context?.actorId ?? null,
			entries: [],
		};
		const blocked: NodeWriteEntry[] = [];
		const evaluateEntry = (entry: NodeWriteEntry): void => {
			receipt.entries.push(entry);
			if (!context || !entry.report) {
				return;
			}
			const report = entry.report;
			if (
				report.violations.length === 0 &&
				report.allowed &&
				report.leaseTokenError === undefined &&
				report.reason !== "LEASE_REQUIRED"
			) {
				return;
			}
			context.reports.push(report);
			if (!report.allowed) blocked.push(entry);
		};
		for (const [nodeId, scope] of scopes) {
			const table = this.db
				.query<NodeTableRow, [string]>(
					`SELECT n.table_id, t.identifier
					 FROM nodes n LEFT JOIN tables t ON t.id = n.table_id
					 WHERE n.id = ?`,
				)
				.get(nodeId);
			// A node that does not exist yet has no occupancy and nothing to show.
			if (!table) continue;
			const properties = [...scope];
			const requiredScopes: Scope[] = [];
			if (options.includeTableRootRows) {
				requiredScopes.push(
					createTableRootScope(String(table.table_id)),
				);
			}
			const entry: NodeWriteEntry = {
				nodeId,
				tableId: String(table.table_id),
				tableIdentifier: table.identifier,
				properties,
				report: context
					? this.checkNode(
							context,
							nodeId,
							table,
							properties,
							requiredScopes,
						)
					: null,
			};
			evaluateEntry(entry);
		}
		for (const target of creationTargets) {
			const table = this.resolveTableRow(target.tableId);
			if (!table) continue;
			const properties = [WILDCARD_PROPERTY];
			const tableRootScopes = [createTableRootScope(String(table.table_id))];
			const entry: NodeWriteEntry = {
				nodeId: target.nodeId,
				tableId: String(table.table_id),
				tableIdentifier: table.identifier,
				properties,
				report: context
					? this.checkNode(
							context,
							target.nodeId,
							table,
							properties,
							tableRootScopes,
							tableRootScopes,
						)
					: null,
			};
			evaluateEntry(entry);
		}
		if (blocked.length > 0) {
			if (this.events.shouldPublish()) {
				for (const entry of blocked) {
					this.publishWrite(receipt.actorId, entry, "blocked");
				}
			}
			const tokenEntry = blocked.find(
				(entry) => entry.report?.leaseTokenError !== undefined,
			);
			if (tokenEntry?.report?.leaseTokenError) {
				const failure = tokenEntry.report.leaseTokenError;
				throw new LeaseTokenInvalidError({
					reason: failure.reason,
					claimId: failure.claimId,
					epoch: failure.epoch,
					message: failure.message,
				});
			}
			const leaseRequired = blocked.find(
				(entry) => entry.report?.reason === "LEASE_REQUIRED",
			);
			if (leaseRequired?.report) {
				throw new LeaseRequiredError({
					scopes: leaseRequired.report.uncoveredScopes ?? [],
				});
			}
			throw new OccupancyViolationError(
				mergeReports(blocked.map((entry) => entry.report as OccupancyReport)),
			);
		}
		if (receipt.entries.length === 0) {
			this.validateUnscopedTokens(context);
		}
		return receipt;
	}

	private validateUnscopedTokens(context: NodeWriteContext | undefined): void {
		if (
			!context?.leaseTokens ||
			context.leaseTokens.length === 0 ||
			typeof this.checker.verifyLeaseTokens !== "function"
		) {
			return;
		}
		const report = this.checker.verifyLeaseTokens({
			leaseTokens: context.leaseTokens,
			actorId: context.actorId,
			...(context.subjectId !== undefined
				? { subjectId: context.subjectId }
				: {}),
		});
		if (report.allowed) return;
		context.reports.push(report);
		if (report.leaseTokenError) {
			throw new LeaseTokenInvalidError({
				reason: report.leaseTokenError.reason,
				claimId: report.leaseTokenError.claimId,
				epoch: report.leaseTokenError.epoch,
				message: report.leaseTokenError.message,
			});
		}
		if (report.reason === "LEASE_REQUIRED") {
			throw new LeaseRequiredError({
				scopes: report.uncoveredScopes ?? [],
			});
		}
		throw new OccupancyViolationError(report);
	}

	private checkNode(
		context: NodeWriteContext,
		nodeId: string,
		table: NodeTableRow,
		properties: string[],
		requiredScopes: readonly Scope[] = [],
		tokenScopes?: readonly Scope[],
	): OccupancyReport {
		return this.checker.checkOccupancy({
			tableId: String(table.table_id),
			nodeId,
			actorId: context.actorId,
			...(context.subjectId !== undefined
				? { subjectId: context.subjectId }
				: {}),
			properties,
			occupancy: context.occupancy,
			...(context.leaseTokens !== undefined
				? { leaseTokens: context.leaseTokens }
				: {}),
			...(requiredScopes.length > 0 ? { requiredScopes } : {}),
			...(tokenScopes !== undefined && tokenScopes.length > 0
				? { tokenScopes }
				: {}),
		});
	}

	private resolveTableRow(tableKey: string): NodeTableRow | null {
		const row = this.db
			.query<NodeTableRow, [string, string]>(
				`SELECT id AS table_id, identifier FROM tables
				 WHERE CAST(id AS TEXT) = ? OR identifier = ?
				 LIMIT 1`,
			)
			.get(tableKey, tableKey);
		return row ?? null;
	}

	private publishWrite(
		actorId: string | null,
		entry: NodeWriteEntry,
		outcome: NodeWriteOutcome,
	): void {
		this.events.publish({
			type: "write",
			tableId: entry.tableId,
			tableIdentifier: entry.tableIdentifier,
			nodeId: entry.nodeId,
			actorId,
			properties: entry.properties,
			outcome,
			mode: entry.report?.mode ?? null,
			holders: (entry.report?.violations ?? []).map((violation) => ({
				holderId: violation.holderId,
				kind: violation.kind,
				properties: violation.overlappingProperties,
			})),
		});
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
