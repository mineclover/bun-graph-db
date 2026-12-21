/**
 * Canonical table key resolution for the occupancy and workspace layer.
 *
 * A table can be named by its numeric id (as a string) or by its identifier.
 * Everything stored and published by the workspace and concurrency services
 * uses one key: the numeric table id as a string. A key that names no known
 * table is returned unchanged so services keep working with synthetic tables.
 */

import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

interface TableKeyRow {
	id: number | string;
}

/**
 * Resolves table keys against the `tables` table, remembering once the table
 * exists so repeated calls skip the schema probe. Unknown keys pass through.
 */
export class TableKeyResolver {
	private tablesAvailable = false;

	constructor(private readonly db: ISqliteDatabase) {}

	resolve(tableKey: string): string {
		const key = tableKey.trim();
		if (key.length === 0) return tableKey;
		if (!this.tablesAvailable) {
			this.tablesAvailable = this.tablesTableExists();
			if (!this.tablesAvailable) return tableKey;
		}
		const row = this.db
			.query<TableKeyRow, [string, string, string]>(
				`SELECT id FROM tables
				 WHERE CAST(id AS TEXT) = ? OR identifier = ?
				 ORDER BY CASE WHEN CAST(id AS TEXT) = ? THEN 0 ELSE 1 END
				 LIMIT 1`,
			)
			.get(key, key, key);
		return row ? String(row.id) : tableKey;
	}

	private tablesTableExists(): boolean {
		return Boolean(
			this.db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tables' LIMIT 1`,
				)
				.get(),
		);
	}
}

/** Resolves one table key with a short-lived resolver. */
export function resolveTableKey(
	db: ISqliteDatabase,
	tableKey: string,
): string {
	return new TableKeyResolver(db).resolve(tableKey);
}
