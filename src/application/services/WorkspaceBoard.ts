/**
 * Read model for watching a table being edited: its rows and attribute values
 * page by page, plus every live plan, workspace claim, and row lock on it, in
 * one snapshot. Claims, plans, locks, and events all use the table's canonical
 * numeric id.
 */

import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	type AgentWorkspaceCrdtService,
	type CrdtRegisterRecord,
	isRegisterActive,
	type WorkspaceClaimRecord,
} from "./AgentWorkspaceCrdtService.js";
import type {
	RowConcurrencyService,
	RowLockRecord,
} from "./RowConcurrencyService.js";
import { resolveTableKey } from "./TableKeyResolver.js";

export const MAX_BOARD_PAGE_SIZE = 1_000;
export const DEFAULT_BOARD_PAGE_SIZE = 500;
/** Rows one `rows()` call may name. */
export const MAX_BOARD_ROW_IDS = 500;

export interface WorkspaceBoardTable {
	id: string;
	identifier: string;
	description: string | null;
}

export interface WorkspaceBoardColumn {
	id: string;
	identifier: string;
	name: string | null;
}

export interface WorkspaceBoardRow {
	id: string;
	title: string | null;
	content: string;
	/** Attribute values by attribute identifier. */
	values: Record<string, string>;
}

export interface WorkspaceBoardSnapshot {
	table: WorkspaceBoardTable;
	/** Canonical table key events and occupancy for this table carry. */
	tableKeys: string[];
	columns: WorkspaceBoardColumn[];
	totalRows: number;
	offset: number;
	limit: number;
	rows: WorkspaceBoardRow[];
	claims: WorkspaceClaimRecord[];
	locks: RowLockRecord[];
	/** Live registers still in the `planned` phase; claimed plans appear as claims. */
	plans: CrdtRegisterRecord[];
	serverTime: string;
	/**
	 * Id of the last workspace event this snapshot already reflects; feed
	 * events up to it are stale for this snapshot. `0` without an event feed.
	 */
	eventCursor: number;
}

export class WorkspaceBoardNotFoundError extends Error {
	constructor(readonly tableKey: string) {
		super(`Table not found: '${tableKey}'`);
		this.name = "WorkspaceBoardNotFoundError";
	}
}

interface TableRow {
	id: number | string;
	identifier: string;
	description: string | null;
}

interface ColumnRow {
	id: number | string;
	identifier: string;
	name: string | null;
}

interface NodeRow {
	id: number | string;
	title: string | null;
	content: string;
}

interface ValueRow {
	node_id: number | string;
	identifier: string;
	value: string;
}

export class WorkspaceBoardService {
	private readonly resolveEventCursor: () => number;

	constructor(
		private readonly db: ISqliteDatabase,
		private readonly workspace: AgentWorkspaceCrdtService,
		private readonly concurrency: RowConcurrencyService,
		eventCursor: WorkspaceBoardEventCursor = () => 0,
		eventBus?: WorkspaceBoardEventCursor,
	) {
		this.resolveEventCursor = resolveEventCursorSource(eventBus ?? eventCursor);
	}

	snapshot(input: {
		tableKey: string;
		offset?: number;
		limit?: number;
		nowIso?: string;
	}): WorkspaceBoardSnapshot {
		const table = this.requireTable(input.tableKey);
		const offset = clampInteger(input.offset, 0, Number.MAX_SAFE_INTEGER, 0);
		const limit = clampInteger(
			input.limit,
			0,
			MAX_BOARD_PAGE_SIZE,
			DEFAULT_BOARD_PAGE_SIZE,
		);
		const nowIso = input.nowIso ?? new Date().toISOString();
		const nowMs = Date.parse(nowIso);
		// Read before the queries; they run synchronously, so no event slips between.
		const eventCursor = this.resolveEventCursor();
		const total = this.db
			.query<{ total: number }, [string]>(
				`SELECT COUNT(*) AS total FROM nodes WHERE table_id = ?`,
			)
			.get(table.id);
		const pageRows = this.db
			.query<NodeRow, [string, number, number]>(
				`SELECT id, title, content FROM nodes
				 WHERE table_id = ? ORDER BY id ASC LIMIT ? OFFSET ?`,
			)
			.all(table.id, limit, offset);

		return {
			table,
			tableKeys: [table.id],
			columns: this.columns(table.id),
			totalRows: Number(total?.total ?? 0),
			offset,
			limit,
			rows: this.withValues(pageRows),
			claims: this.workspace.listClaims({ tableId: table.id, nowIso }),
			locks: this.concurrency.listActiveLocks({
				tableId: table.id,
				nowIso,
			}),
			plans: this.workspace
				.exportCrdtSnapshot({ tableId: table.id })
				.registers.filter(
					(register) =>
						register.phase === "planned" && isRegisterActive(register, nowMs),
				),
			serverTime: nowIso,
			eventCursor,
		};
	}

	/**
	 * Current values of the named rows of a table; ids that are not (or no
	 * longer) rows of it are left out, which is how a client learns of deletes.
	 */
	rows(input: { tableKey: string; nodeIds: readonly string[] }): WorkspaceBoardRow[] {
		const table = this.requireTable(input.tableKey);
		const ids = [...new Set(input.nodeIds)].slice(0, MAX_BOARD_ROW_IDS);
		if (ids.length === 0) return [];
		const rows = this.db
			.query<NodeRow, string[]>(
				`SELECT id, title, content FROM nodes
				 WHERE table_id = ? AND id IN (${ids.map(() => "?").join(", ")})
				 ORDER BY id ASC`,
			)
			.all(table.id, ...ids);
		return this.withValues(rows);
	}

	private requireTable(tableKey: string): WorkspaceBoardTable {
		const tableId = resolveTableKey(this.db, tableKey);
		const row = this.db
			.query<TableRow, [string]>(
				`SELECT id, identifier, description FROM tables
				 WHERE CAST(id AS TEXT) = ? LIMIT 1`,
			)
			.get(tableId);
		if (!row) throw new WorkspaceBoardNotFoundError(tableKey);
		return {
			id: String(row.id),
			identifier: row.identifier,
			description: row.description,
		};
	}

	private columns(tableId: string): WorkspaceBoardColumn[] {
		return this.db
			.query<ColumnRow, [string]>(
				`SELECT id, identifier, name FROM attributes
				 WHERE table_id = ? ORDER BY id ASC`,
			)
			.all(tableId)
			.map((row) => ({
				id: String(row.id),
				identifier: row.identifier,
				name: row.name,
			}));
	}

	private withValues(nodes: readonly NodeRow[]): WorkspaceBoardRow[] {
		if (nodes.length === 0) return [];
		const ids = nodes.map((node) => String(node.id));
		const values = this.db
			.query<ValueRow, string[]>(
				`SELECT na.node_id, a.identifier, na.value
				 FROM node_attributes na JOIN attributes a ON a.id = na.attribute_id
				 WHERE na.node_id IN (${ids.map(() => "?").join(", ")})`,
			)
			.all(...ids);
		const byNode = new Map<string, Record<string, string>>();
		for (const value of values) {
			const nodeId = String(value.node_id);
			const record = byNode.get(nodeId) ?? {};
			record[value.identifier] = value.value;
			byNode.set(nodeId, record);
		}
		return nodes.map((node) => ({
			id: String(node.id),
			title: node.title,
			content: node.content,
			values: byNode.get(String(node.id)) ?? {},
		}));
	}
}

function clampInteger(
	value: number | undefined,
	min: number,
	max: number,
	fallback: number,
): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

export interface WorkspaceBoardEventCursorSource {
	getHeadId?: () => number;
	lastEventId?: () => number;
}

export type WorkspaceBoardEventCursor =
	| (() => number)
	| WorkspaceBoardEventCursorSource;

function resolveEventCursorSource(
	source: WorkspaceBoardEventCursor,
): () => number {
	if (typeof source === "function") {
		return () => normalizeCursorValue(source());
	}
	const getHeadId = source.getHeadId;
	if (typeof getHeadId === "function") {
		return () => normalizeCursorValue(getHeadId.call(source));
	}
	const lastEventId = source.lastEventId;
	if (typeof lastEventId === "function") {
		return () => normalizeCursorValue(lastEventId.call(source));
	}
	return () => 0;
}

function normalizeCursorValue(value: number): number {
	return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
