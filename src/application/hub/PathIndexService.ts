/**
 * Portable path index for the agent hub: one table per space, one node per
 * normalized relative path, `parentOf` edges for the directory tree, and node
 * attributes for mirror metadata. No Node built-ins are used.
 */

import {
	isOccupancyMode,
	type OccupancyMode,
	resolveOccupancyMode,
} from "@/application/services/OccupancyPolicy.js";
import { TableKeyResolver } from "@/application/services/TableKeyResolver.js";
import {
	SILENT_WORKSPACE_EVENTS,
	type WorkspaceEventPayload,
	type WorkspaceEventSink,
	type WorkspacePathEvent,
	type WorkspaceWriteEvent,
} from "@/application/services/WorkspaceEvents.js";
import {
	getMaxBindParams,
	type ISqliteDatabase,
} from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	baseNameOf,
	HubValidationError,
	isAbsolutePathString,
	isDescendantOrSelf,
	normalizeAbsolutePathForComparison,
	normalizeRelativePath,
	parentRelativePath,
	pathDepth,
	PathOutsideSpaceError,
	relativeFromRoot,
	subtreePathRange,
} from "./PathNormalization.js";

export type HubSpaceMode = OccupancyMode;

export interface HubSpaceRecord {
	tableId: string;
	identifier: string;
	rootPath: string;
	mode: HubSpaceMode;
	ignoreGlobs: string[];
	requireLease: boolean;
	createdAt: string;
}

export type PathNodeKind = "dir" | "file" | "pending";

export interface PathIndexNode {
	id: string;
	path: string;
	name: string;
	parentPath: string | null;
	kind: PathNodeKind;
	size: number;
	mtime: number;
	contentHash: string;
	lastWriter: string | null;
	lastWriteAt: string | null;
	depth: number;
	childCount: number;
}

export type PathNode = PathIndexNode;

export interface MirrorChange {
	op: "created" | "modified" | "deleted" | "moved";
	path: string;
	fromPath?: string;
	kind?: PathNodeKind;
	size?: number;
	mtime?: number;
	contentHash?: string;
	lastWriter?: string | null;
	lastWriteAt?: string | null;
}

export type PathMirrorChange = MirrorChange;

export interface ApplyMirrorOptions {
	/** Publish path/write events after the batch commits. Defaults to true. */
	emitEvents?: boolean;
	/**
	 * Non-pending indexed paths not present in this set are pruned. Pending
	 * nodes and their ancestor directories are never deleted.
	 */
	pruneMissingExcept?: ReadonlySet<string> | readonly string[];
}

export interface ApplyMirrorResult {
	created: number;
	modified: number;
	deleted: number;
	moved: number;
	pruned: number;
}

export interface CreateSpaceInput {
	identifier: string;
	rootPath: string;
	mode?: HubSpaceMode;
	ignoreGlobs?: readonly string[];
	requireLease?: boolean;
	/** Optional non-canonical spelling of rootPath used for in-process lookup. */
	sourceRootPath?: string;
}

export interface ListTreeInput {
	space: HubSpaceRecord | string;
	path?: string;
	depth?: number;
}

export interface ListTreeResult {
	space: HubSpaceRecord;
	path: string;
	depth: number;
	root: PathIndexNode;
	nodes: PathIndexNode[];
}

export interface HubScanSummary {
	id: string;
	space: string;
	status: "completed" | "failed";
	files: number;
	dirs: number;
	skipped: number;
	durationMs: number;
	startedAt: string;
	finishedAt: string;
}

export interface RegisterHubSpaceInput {
	identifier: string;
	rootPath: string;
	mode?: HubSpaceMode;
	ignoreGlobs?: readonly string[];
	requireLease?: boolean;
	autoWatch?: boolean;
}

export interface UpdateHubSpaceSettingsInput {
	mode?: HubSpaceMode;
	requireLease?: boolean;
	ignoreGlobs?: readonly string[];
}

export interface RegisterAndScanSpaceResult {
	space: HubSpaceRecord;
	scanJobId: string;
	scan: HubScanSummary;
}

export class SpaceAlreadyExistsError extends Error {
	readonly code = "SPACE_ALREADY_EXISTS" as const;
	readonly statusCode = 409;
	readonly identifier: string | null;
	readonly rootPath: string | null;

	constructor(
		message: string,
		details: { identifier?: string; rootPath?: string } = {},
	) {
		super(message);
		this.name = "SpaceAlreadyExistsError";
		this.identifier = details.identifier ?? null;
		this.rootPath = details.rootPath ?? null;
	}
}

export class SpaceNotFoundError extends Error {
	readonly code = "SPACE_NOT_FOUND" as const;
	readonly statusCode = 404;
	readonly spaceKey: string;

	constructor(spaceKey: string) {
		super(`Hub space not found: '${spaceKey}'`);
		this.name = "SpaceNotFoundError";
		this.spaceKey = spaceKey;
	}
}

export class PathNotFoundError extends Error {
	readonly code = "PATH_NOT_FOUND" as const;
	readonly statusCode = 404;
	readonly path: string;
	readonly spaceKey: string | null;

	constructor(path: string, spaceKey: string | null = null) {
		super(`Path not indexed: '${path}'`);
		this.name = "PathNotFoundError";
		this.path = path;
		this.spaceKey = spaceKey;
	}
}

export interface PathIndexServiceOptions {
	/** Service-wide occupancy floor; a space can only tighten it to enforce. */
	occupancyMode?: OccupancyMode;
	/** Receives path and watcher write events once their transaction commits. */
	events?: WorkspaceEventSink;
}

interface SpaceRow {
	table_id: number | bigint | string;
	identifier: string;
	root_path: string;
	source_root_path: string | null;
	mode: string;
	ignore_globs: string;
	require_lease: number | bigint | null;
	created_at: string;
}

interface TableRow {
	id: number | bigint | string;
	identifier: string;
}

interface ResolvedTable {
	id: string;
	numericId: number;
	identifier: string;
}

interface RawNodeRow {
	id: number | bigint | string;
	content: string;
}

/**
 * Exact-path lookup for subtree reads. Kept as a separate statement from the
 * descendant range query so SQLite can use the `(table_id, content)` index
 * range scan instead of scanning every row of the table.
 */
export const SUBTREE_NODE_EXACT_SQL =
	`SELECT id, content FROM nodes WHERE table_id = ? AND content = ? LIMIT 1`;

/** Descendant range query (half-open `[lower, upper)` under `table_id`). */
export const SUBTREE_NODE_RANGE_SQL =
	`SELECT id, content FROM nodes
	 WHERE table_id = ?
	   AND content COLLATE BINARY >= ?
	   AND content COLLATE BINARY < ?
	 ORDER BY content ASC`;

interface RawSubtreeRow {
	id: number | bigint | string;
	content: string;
	kind: string | null;
}

interface SpaceAttributeIds {
	kind: number;
	size: number;
	mtime: number;
	content_hash: number;
	last_writer: number;
	last_write_at: number;
}

interface NodeInfo {
	id: number;
	kind: PathNodeKind;
	size: number;
	mtime: number;
	contentHash: string;
}

interface NodeAttrs {
	kind?: string;
	size?: string;
	mtime?: string;
	contentHash?: string;
	lastWriter?: string;
	lastWriteAt?: string;
}

const ATTRIBUTE_DEFINITIONS: readonly {
	identifier: keyof SpaceAttributeIds;
	typeIdentifier: "string" | "integer";
}[] = [
	{ identifier: "kind", typeIdentifier: "string" },
	{ identifier: "size", typeIdentifier: "integer" },
	{ identifier: "mtime", typeIdentifier: "integer" },
	{ identifier: "content_hash", typeIdentifier: "string" },
	{ identifier: "last_writer", typeIdentifier: "string" },
	{ identifier: "last_write_at", typeIdentifier: "string" },
];

const ATTRIBUTE_IDENTIFIERS = [
	"kind",
	"size",
	"mtime",
	"content_hash",
	"last_writer",
	"last_write_at",
] as const;

/**
 * Legacy hub attribute identifiers created before identifiers were migrated to
 * snake_case for `Attribute.validateIdentifier()` compatibility.
 */
const LEGACY_ATTRIBUTE_IDENTIFIER_MIGRATIONS: readonly (readonly [
	legacy: string,
	canonical: string,
])[] = [
	["contentHash", "content_hash"],
	["lastWriter", "last_writer"],
	["lastWriteAt", "last_write_at"],
];

const HUB_SPACE_DDL = `CREATE TABLE IF NOT EXISTS hub_spaces (
  table_id     INTEGER PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
  root_path    TEXT NOT NULL UNIQUE,
  source_root_path TEXT,
  mode         TEXT NOT NULL DEFAULT 'advisory' CHECK (mode IN ('advisory','enforce')),
  ignore_globs TEXT NOT NULL DEFAULT '[]',
  require_lease INTEGER NOT NULL DEFAULT 0 CHECK (require_lease IN (0, 1)),
  created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`;

function isPathNodeKind(value: unknown): value is PathNodeKind {
	return value === "dir" || value === "file" || value === "pending";
}

function parseIgnoreGlobs(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (Array.isArray(parsed)) {
			return parsed.filter((item): item is string => typeof item === "string");
		}
	} catch {
		// Fall through to the default.
	}
	return [];
}

function parseNumberValue(raw: string | undefined, fallback = 0): number {
	if (raw === undefined) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function parseNodeKind(
	raw: string | undefined,
	fallback: PathNodeKind,
): PathNodeKind {
	return isPathNodeKind(raw) ? raw : fallback;
}

function comparePaths(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function toNumericId(id: number | bigint | string): number {
	return typeof id === "number" ? id : Number(id);
}

function resolveProps(
	existing: NodeInfo | null,
	change: MirrorChange,
	defaultKind: PathNodeKind,
): { kind: PathNodeKind; size: number; mtime: number; contentHash: string } {
	if (change.kind !== undefined && !isPathNodeKind(change.kind)) {
		throw new HubValidationError(`Invalid path node kind: '${String(change.kind)}'`);
	}
	const kind =
		change.kind ??
		(existing && existing.kind !== "pending" ? existing.kind : defaultKind);
	if (change.size !== undefined && typeof change.size !== "number") {
		throw new HubValidationError("size must be a number");
	}
	if (change.mtime !== undefined && typeof change.mtime !== "number") {
		throw new HubValidationError("mtime must be a number");
	}
	if (change.contentHash !== undefined && typeof change.contentHash !== "string") {
		throw new HubValidationError("contentHash must be a string");
	}
	return {
		kind,
		size: change.size ?? existing?.size ?? 0,
		mtime: change.mtime ?? existing?.mtime ?? 0,
		contentHash: change.contentHash ?? existing?.contentHash ?? "",
	};
}

function validateOptionalString(
	value: unknown,
	field: string,
): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") {
		throw new HubValidationError(`${field} must be a string or null`);
	}
	return value;
}

export class PathIndexService {
	private readonly db: ISqliteDatabase;
	private readonly occupancyMode: OccupancyMode;
	private readonly events: WorkspaceEventSink;
	private readonly tableKeys: TableKeyResolver;
	private schemaReady = false;
	private readonly rootAliases = new Map<string, string[]>();

	constructor(db: ISqliteDatabase, options: PathIndexServiceOptions = {}) {
		this.db = db;
		this.tableKeys = new TableKeyResolver(db);
		const mode = options.occupancyMode ?? "advisory";
		if (!isOccupancyMode(mode)) {
			throw new RangeError("occupancyMode must be 'advisory' or 'enforce'");
		}
		this.occupancyMode = mode;
		this.events = options.events ?? SILENT_WORKSPACE_EVENTS;
	}

	ensureSchema(): void {
		if (this.schemaReady) return;
		this.db.transaction(() => {
			this.db.exec(HUB_SPACE_DDL);
			const columns = this.db
				.query<{ name: string }, []>("PRAGMA table_info(hub_spaces)")
				.all();
			if (!columns.some((column) => column.name === "require_lease")) {
				this.db.exec(
					`ALTER TABLE hub_spaces ADD COLUMN require_lease INTEGER NOT NULL DEFAULT 0 CHECK (require_lease IN (0, 1))`,
				);
			}
			if (!columns.some((column) => column.name === "source_root_path")) {
				this.db.exec(
					`ALTER TABLE hub_spaces ADD COLUMN source_root_path TEXT`,
				);
			}
			this.migrateLegacyAttributeIdentifiers();
			this.db.run(
				`INSERT OR IGNORE INTO relation_types (identifier, description, category)
				 VALUES ('parentOf', 'Parent-child relationship', 'hierarchy')`,
			);
		})();
		this.schemaReady = true;
		this.loadRootAliases();
	}

	/**
	 * Reloads persisted non-canonical root spellings so OS aliases such as
	 * `/tmp` versus `/private/tmp` keep resolving after a service restart.
	 */
	private loadRootAliases(): void {
		const rows = this.db
			.query<
				{
					table_id: number | bigint | string;
					root_path: string;
					source_root_path: string | null;
				},
				[]
			>(
				`SELECT table_id, root_path, source_root_path
				 FROM hub_spaces
				 ORDER BY table_id ASC`,
			)
			.all();
		this.rootAliases.clear();
		for (const row of rows) {
			if (typeof row.source_root_path !== "string") continue;
			const alias = row.source_root_path.trim();
			if (alias.length === 0 || alias === row.root_path) continue;
			this.rootAliases.set(String(row.table_id), [alias]);
		}
	}

	/**
	 * Idempotently renames pre-M6 camelCase hub attributes to snake_case for
	 * every registered hub space, but only when the canonical attribute does
	 * not already exist in that table.
	 */
	private migrateLegacyAttributeIdentifiers(): void {
		const spaces = this.db
			.query<{ table_id: number | bigint | string }, []>(
				`SELECT table_id FROM hub_spaces`,
			)
			.all();
		if (spaces.length === 0) return;
		const selectAttribute = this.db.query<
			{ id: number | bigint | string },
			[string, string]
		>(
			`SELECT id FROM attributes
			 WHERE table_id = ? AND identifier = ?
			 LIMIT 1`,
		);
		const renameAttribute = this.db.query<unknown, [string, string, string]>(
			`UPDATE attributes SET identifier = ?
			 WHERE table_id = ? AND identifier = ?`,
		);
		for (const space of spaces) {
			const tableId = String(space.table_id);
			for (const [legacy, canonical] of LEGACY_ATTRIBUTE_IDENTIFIER_MIGRATIONS) {
				if (selectAttribute.get(tableId, canonical)) continue;
				if (!selectAttribute.get(tableId, legacy)) continue;
				renameAttribute.run(canonical, tableId, legacy);
			}
		}
	}

	private rowToSpace(row: SpaceRow): HubSpaceRecord {
		const mode = row.mode === "enforce" ? "enforce" : "advisory";
		return {
			tableId: String(row.table_id),
			identifier: row.identifier,
			rootPath: row.root_path,
			mode,
			ignoreGlobs: parseIgnoreGlobs(row.ignore_globs),
			requireLease: Number(row.require_lease ?? 0) === 1,
			createdAt: row.created_at,
		};
	}

	listSpaces(): HubSpaceRecord[] {
		this.ensureSchema();
		this.loadRootAliases();
		const rows = this.db
			.query<SpaceRow, []>(
				`SELECT hs.table_id, t.identifier, hs.root_path, hs.source_root_path, hs.mode, hs.ignore_globs, hs.require_lease, hs.created_at
				 FROM hub_spaces hs
				 JOIN tables t ON t.id = hs.table_id
				 ORDER BY hs.table_id ASC`,
			)
			.all();
		return rows.map((row) => this.rowToSpace(row));
	}

	getSpace(spaceKey: string): HubSpaceRecord | null {
		this.ensureSchema();
		if (typeof spaceKey !== "string" || spaceKey.trim().length === 0) {
			return null;
		}
		const key = spaceKey.trim();
		const row = this.db
			.query<SpaceRow, [string, string]>(
				`SELECT hs.table_id, t.identifier, hs.root_path, hs.source_root_path, hs.mode, hs.ignore_globs, hs.require_lease, hs.created_at
				 FROM hub_spaces hs
				 JOIN tables t ON t.id = hs.table_id
				 WHERE CAST(hs.table_id AS TEXT) = ? OR t.identifier = ?
				 LIMIT 1`,
			)
			.get(key, key);
		return row ? this.rowToSpace(row) : null;
	}

	requireSpace(spaceKey: string): HubSpaceRecord {
		const space = this.getSpace(spaceKey);
		if (!space) {
			throw new SpaceNotFoundError(String(spaceKey));
		}
		return space;
	}

	findSpaceByRootPath(rootPath: string): HubSpaceRecord | null {
		this.ensureSchema();
		if (typeof rootPath !== "string" || rootPath.trim().length === 0) {
			return null;
		}
		let targetNormalized: string;
		try {
			targetNormalized = normalizeAbsolutePathForComparison(rootPath.trim());
		} catch {
			return null;
		}
		for (const space of this.listSpaces()) {
			const roots = [
				space.rootPath,
				...(this.rootAliases.get(space.tableId) ?? []),
			];
			for (const rootPath of roots) {
				try {
					if (normalizeAbsolutePathForComparison(rootPath) === targetNormalized) {
						return space;
					}
				} catch {
					// Ignore malformed stored paths when scanning for a match.
				}
			}
		}
		return null;
	}

	resolveSpaceForPath(absPath: string): HubSpaceRecord | null {
		this.ensureSchema();
		if (
			typeof absPath !== "string" ||
			absPath.length === 0 ||
			absPath.includes("\0") ||
			!isAbsolutePathString(absPath)
		) {
			return null;
		}
		let best: HubSpaceRecord | null = null;
		let bestLength = -1;
		for (const space of this.listSpaces()) {
			const roots = [
				space.rootPath,
				...(this.rootAliases.get(space.tableId) ?? []),
			];
			let matchedLength = -1;
			for (const rootPath of roots) {
				try {
					relativeFromRoot(rootPath, absPath);
				} catch (error) {
					if (error instanceof PathOutsideSpaceError) continue;
					throw error;
				}
				let rootLength: number;
				try {
					rootLength = normalizeAbsolutePathForComparison(rootPath).length;
				} catch {
					rootLength = rootPath.length;
				}
				if (rootLength > matchedLength) matchedLength = rootLength;
			}
			if (matchedLength > bestLength) {
				best = space;
				bestLength = matchedLength;
			}
		}
		return best;
	}

	/**
	 * Lexically resolves `absPath` against a space root, including the original
	 * root spelling captured when the space was registered. Returns `null` when
	 * the path is outside every known spelling of the root.
	 */
	resolveRelativePath(
		space: HubSpaceRecord | string,
		absPath: string,
	): string | null {
		this.ensureSchema();
		this.loadRootAliases();
		const record = typeof space === "string" ? this.requireSpace(space) : space;
		if (
			typeof absPath !== "string" ||
			absPath.length === 0 ||
			absPath.includes("\0") ||
			!isAbsolutePathString(absPath)
		) {
			return null;
		}
		const roots = [
			record.rootPath,
			...(this.rootAliases.get(record.tableId) ?? []),
		];
		let best: string | null = null;
		let bestLength = -1;
		for (const rootPath of roots) {
			let relative: string;
			try {
				relative = relativeFromRoot(rootPath, absPath);
			} catch (error) {
				if (error instanceof PathOutsideSpaceError) continue;
				throw error;
			}
			let rootLength: number;
			try {
				rootLength = normalizeAbsolutePathForComparison(rootPath).length;
			} catch {
				rootLength = rootPath.length;
			}
			if (rootLength > bestLength) {
				best = relative;
				bestLength = rootLength;
			}
		}
		return best;
	}

	getEffectiveMode(space: HubSpaceRecord | string): HubSpaceMode {
		const record = typeof space === "string" ? this.requireSpace(space) : space;
		return resolveOccupancyMode(this.occupancyMode, record.mode);
	}

	/**
	 * Resolves a hub space record or alias key to its canonical table key (the
	 * numeric table id as a string) through {@link TableKeyResolver}.
	 */
	resolveCanonicalTableKey(spaceOrKey: HubSpaceRecord | string): string {
		if (typeof spaceOrKey === "string") {
			const key = spaceOrKey.trim();
			const space = this.getSpace(key);
			return this.tableKeys.resolve(space ? space.tableId : key);
		}
		return this.tableKeys.resolve(spaceOrKey.tableId);
	}

	createSpace(input: CreateSpaceInput): HubSpaceRecord {
		this.ensureSchema();
		if (typeof input?.identifier !== "string" || input.identifier.trim().length === 0) {
			throw new HubValidationError("identifier must be a non-empty string");
		}
		const identifier = input.identifier.trim();
		if (typeof input.rootPath !== "string" || input.rootPath.trim().length === 0) {
			throw new HubValidationError("rootPath must be a non-empty string");
		}
		const rootPath = input.rootPath.trim();
		if (rootPath.includes("\0")) {
			throw new HubValidationError("rootPath must not contain null bytes");
		}
		const mode = input.mode ?? "advisory";
		if (!isOccupancyMode(mode)) {
			throw new HubValidationError("mode must be one of: advisory, enforce");
		}
		const rawGlobs = input.ignoreGlobs ?? [];
		if (!Array.isArray(rawGlobs) || rawGlobs.some((glob) => typeof glob !== "string")) {
			throw new HubValidationError("ignoreGlobs must be an array of strings");
		}
		const ignoreGlobs = [...rawGlobs];
		const requireLease = input.requireLease ?? false;
		if (typeof requireLease !== "boolean") {
			throw new HubValidationError("requireLease must be a boolean");
		}
		const sourceRootPath =
			typeof input.sourceRootPath === "string" &&
			input.sourceRootPath.trim().length > 0 &&
			input.sourceRootPath.trim() !== rootPath
				? input.sourceRootPath.trim()
				: null;

		return this.db.transaction(() => {
			const existingTable = this.db
				.query<{ id: number | bigint | string }, [string]>(
					`SELECT id FROM tables WHERE identifier = ? LIMIT 1`,
				)
				.get(identifier);
			if (existingTable) {
				throw new SpaceAlreadyExistsError(
					`Hub space or table with identifier '${identifier}' already exists`,
					{ identifier, rootPath },
				);
			}
			const existingRoot = this.db
				.query<{ table_id: number | bigint | string }, [string]>(
					`SELECT table_id FROM hub_spaces WHERE root_path = ? LIMIT 1`,
				)
				.get(rootPath);
			if (existingRoot) {
				throw new SpaceAlreadyExistsError(
					`Hub space for rootPath '${rootPath}' already exists`,
					{ identifier, rootPath },
				);
			}

			const typeRows = this.db
				.query<{ id: number | bigint | string; identifier: string }, []>(
					`SELECT id, identifier FROM attribute_types
					 WHERE identifier IN ('string', 'integer')`,
				)
				.all();
			const typeIds = new Map(
				typeRows.map((row) => [row.identifier, Number(row.id)] as const),
			);
			const stringTypeId = typeIds.get("string");
			const integerTypeId = typeIds.get("integer");
			if (stringTypeId === undefined || integerTypeId === undefined) {
				throw new HubValidationError(
					"Built-in string and integer attribute types are required",
				);
			}

			const tableResult = this.db.run(
				`INSERT INTO tables (identifier, description) VALUES (?, ?)`,
				[identifier, null],
			);
			const tableIdNum = Number(tableResult.lastInsertRowid);
			const tableId = String(tableIdNum);

			const attributeIds = new Map<string, number>();
			for (const definition of ATTRIBUTE_DEFINITIONS) {
				const typeId = definition.typeIdentifier === "string" ? stringTypeId : integerTypeId;
				const result = this.db.run(
					`INSERT INTO attributes (table_id, identifier, attribute_type_id, is_required)
					 VALUES (?, ?, ?, 0)`,
					[tableIdNum, definition.identifier, typeId],
				);
				attributeIds.set(definition.identifier, Number(result.lastInsertRowid));
			}

			this.db.run(
				`INSERT INTO hub_spaces (table_id, root_path, source_root_path, mode, ignore_globs, require_lease)
				 VALUES (?, ?, ?, ?, ?, ?)`,
				[
					tableIdNum,
					rootPath,
					sourceRootPath,
					mode,
					JSON.stringify(ignoreGlobs),
					requireLease ? 1 : 0,
				],
			);
			if (sourceRootPath !== null) {
				this.rootAliases.set(tableId, [sourceRootPath]);
			}

			const rootResult = this.db.run(
				`INSERT INTO nodes (table_id, content, title) VALUES (?, '', '')`,
				[tableIdNum],
			);
			const rootId = Number(rootResult.lastInsertRowid);
			const kindId = attributeIds.get("kind");
			const sizeId = attributeIds.get("size");
			const mtimeId = attributeIds.get("mtime");
			const hashId = attributeIds.get("content_hash");
			if (
				kindId === undefined ||
				sizeId === undefined ||
				mtimeId === undefined ||
				hashId === undefined
			) {
				throw new HubValidationError("Failed to create hub space attributes");
			}
			this.db.run(
				`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES (?, ?, ?)`,
				[rootId, kindId, "dir"],
			);
			this.db.run(
				`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES (?, ?, ?)`,
				[rootId, sizeId, "0"],
			);
			this.db.run(
				`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES (?, ?, ?)`,
				[rootId, mtimeId, "0"],
			);
			this.db.run(
				`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES (?, ?, ?)`,
				[rootId, hashId, ""],
			);

			return this.requireSpace(tableId);
		})();
	}

	/**
	 * Updates mutable space settings (`mode`, `requireLease`, `ignoreGlobs`)
	 * without recreating the space table or its path index.
	 */
	updateSpaceSettings(
		spaceKey: string,
		settings: UpdateHubSpaceSettingsInput,
	): HubSpaceRecord {
		this.ensureSchema();
		if (
			typeof settings !== "object" ||
			settings === null ||
			Array.isArray(settings)
		) {
			throw new HubValidationError("space settings must be an object");
		}
		const current = this.requireSpace(spaceKey);
		let nextMode: HubSpaceMode = current.mode;
		if (settings.mode !== undefined) {
			if (!isOccupancyMode(settings.mode)) {
				throw new HubValidationError("mode must be one of: advisory, enforce");
			}
			nextMode = settings.mode;
		}
		let nextRequireLease = current.requireLease;
		if (settings.requireLease !== undefined) {
			if (typeof settings.requireLease !== "boolean") {
				throw new HubValidationError("requireLease must be a boolean");
			}
			nextRequireLease = settings.requireLease;
		}
		let nextIgnoreGlobs = current.ignoreGlobs;
		if (settings.ignoreGlobs !== undefined) {
			if (
				!Array.isArray(settings.ignoreGlobs) ||
				settings.ignoreGlobs.some((glob) => typeof glob !== "string")
			) {
				throw new HubValidationError("ignoreGlobs must be an array of strings");
			}
			nextIgnoreGlobs = [...settings.ignoreGlobs];
		}
		return this.db.transaction(() => {
			this.db.run(
				`UPDATE hub_spaces
				 SET mode = ?, require_lease = ?, ignore_globs = ?
				 WHERE table_id = ?`,
				[
					nextMode,
					nextRequireLease ? 1 : 0,
					JSON.stringify(nextIgnoreGlobs),
					Number(current.tableId),
				],
			);
			return this.requireSpace(current.tableId);
		})();
	}

	private resolveTable(tableKey: string): ResolvedTable | null {
		if (typeof tableKey !== "string" || tableKey.trim().length === 0) return null;
		const key = tableKey.trim();
		let row = this.db
			.query<TableRow, [string]>(
				`SELECT id, identifier FROM tables WHERE identifier = ? LIMIT 1`,
			)
			.get(key);
		if (!row) {
			row = this.db
				.query<TableRow, [string]>(
					`SELECT id, identifier FROM tables WHERE CAST(id AS TEXT) = ? LIMIT 1`,
				)
				.get(key);
		}
		if (!row) return null;
		return {
			id: String(row.id),
			numericId: Number(row.id),
			identifier: row.identifier,
		};
	}

	private loadAttributeIds(tableId: string): SpaceAttributeIds {
		const rows = this.db
			.query<{ id: number | bigint | string; identifier: string }, Array<string>>(
				`SELECT id, identifier FROM attributes
				 WHERE table_id = ? AND identifier IN (${ATTRIBUTE_IDENTIFIERS.map(() => "?").join(", ")})
				 LIMIT 32`,
			)
			.all(tableId, ...ATTRIBUTE_IDENTIFIERS);
		const map = new Map(
			rows.map((row) => [row.identifier, Number(row.id)] as const),
		);
		const get = (identifier: keyof SpaceAttributeIds): number => {
			const value = map.get(identifier);
			if (value === undefined) {
				throw new HubValidationError(
					`Table '${tableId}' is not a hub space (missing '${identifier}' attribute)`,
				);
			}
			return value;
		};
		return {
			kind: get("kind"),
			size: get("size"),
			mtime: get("mtime"),
			content_hash: get("content_hash"),
			last_writer: get("last_writer"),
			last_write_at: get("last_write_at"),
		};
	}

	private loadAttrsByNodeIds(
		tableId: string,
		nodeIds: number[],
	): Map<number, NodeAttrs> {
		const result = new Map<number, NodeAttrs>();
		if (nodeIds.length === 0) return result;
		const chunkSize = Math.max(1, getMaxBindParams(this.db, 2));
		for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
			const chunk = nodeIds.slice(offset, offset + chunkSize);
			const placeholders = chunk.map(() => "?").join(", ");
			const rows = this.db
				.query<{ node_id: number | bigint | string; identifier: string; value: string }, Array<string | number>>(
					`SELECT na.node_id, a.identifier, na.value
					 FROM node_attributes na
					 JOIN attributes a ON a.id = na.attribute_id
					 WHERE a.table_id = ? AND na.node_id IN (${placeholders})`,
				)
				.all(tableId, ...chunk);
			for (const row of rows) {
				const nodeId = toNumericId(row.node_id);
				const attrs = result.get(nodeId) ?? {};
				switch (row.identifier) {
					case "kind":
						attrs.kind = row.value;
						break;
					case "size":
						attrs.size = row.value;
						break;
					case "mtime":
						attrs.mtime = row.value;
						break;
					case "content_hash":
						attrs.contentHash = row.value;
						break;
					case "last_writer":
						attrs.lastWriter = row.value;
						break;
					case "last_write_at":
						attrs.lastWriteAt = row.value;
						break;
					default:
						break;
				}
				result.set(nodeId, attrs);
			}
		}
		return result;
	}

	private computeChildCounts(paths: readonly string[]): Map<string, number> {
		const counts = new Map<string, number>();
		for (const path of paths) {
			counts.set(path, counts.get(path) ?? 0);
		}
		for (const path of paths) {
			if (path === "") continue;
			const parent = parentRelativePath(path);
			if (parent === null) continue;
			counts.set(parent, (counts.get(parent) ?? 0) + 1);
		}
		return counts;
	}

	private countChildren(nodeId: number): number {
		const row = this.db
			.query<{ count: number | bigint }, [number]>(
				`SELECT COUNT(*) AS count
				 FROM node_relations nr
				 JOIN relation_types rt ON rt.id = nr.relation_type_id
				 WHERE nr.source_node_id = ? AND rt.identifier = 'parentOf'`,
			)
			.get(nodeId);
		return Number(row?.count ?? 0);
	}

	private hydrateNodes(
		tableId: string,
		rawRows: readonly RawNodeRow[],
		options: {
			depthBase?: number;
			childCounts?: Map<string, number>;
			sqlChildCounts?: boolean;
		} = {},
	): PathIndexNode[] {
		if (rawRows.length === 0) return [];
		const attributemap = this.loadAttrsByNodeIds(
			tableId,
			rawRows.map((row) => toNumericId(row.id)),
		);
		const counts =
			options.childCounts ??
			this.computeChildCounts(rawRows.map((row) => row.content));
		const depthBase = options.depthBase ?? 0;
		return rawRows.map((row) => {
			const idNum = toNumericId(row.id);
			const attrs = attributemap.get(idNum) ?? {};
			const path = row.content;
			const kind = parseNodeKind(
				attrs.kind,
				path === "" ? "dir" : "file",
			);
			return {
				id: String(row.id),
				path,
				name: baseNameOf(path),
				parentPath: parentRelativePath(path),
				kind,
				size: parseNumberValue(attrs.size),
				mtime: parseNumberValue(attrs.mtime),
				contentHash: attrs.contentHash ?? "",
				lastWriter: attrs.lastWriter ?? null,
				lastWriteAt: attrs.lastWriteAt ?? null,
				depth: pathDepth(path) - depthBase,
				childCount: options.sqlChildCounts
					? this.countChildren(idNum)
					: (counts.get(path) ?? 0),
			};
		});
	}

	private querySubtreeRows(tableId: string, relPath: string): RawNodeRow[] {
		if (relPath === "") {
			return this.db
				.query<RawNodeRow, [string]>(
					`SELECT id, content FROM nodes WHERE table_id = ? ORDER BY content ASC`,
				)
				.all(tableId);
		}
		const { lower, upper } = subtreePathRange(relPath);
		const exact = this.db
			.query<RawNodeRow, [string, string]>(SUBTREE_NODE_EXACT_SQL)
			.get(tableId, relPath);
		const descendants = this.db
			.query<RawNodeRow, [string, string, string]>(SUBTREE_NODE_RANGE_SQL)
			.all(tableId, lower, upper);
		return exact ? [exact, ...descendants] : descendants;
	}

	getNodeByPath(tableId: string, relPath: string): PathIndexNode | null {
		this.ensureSchema();
		const table = this.resolveTable(tableId);
		if (!table) return null;
		const normalized = normalizeRelativePath(relPath);
		const raw = this.db
			.query<RawNodeRow, [string, string]>(
				`SELECT id, content FROM nodes WHERE table_id = ? AND content = ? LIMIT 1`,
			)
			.get(table.id, normalized);
		if (!raw) return null;
		const hydrated = this.hydrateNodes(table.id, [raw], {
			sqlChildCounts: true,
		});
		return hydrated[0] ?? null;
	}

	/**
	 * Returns the path node for `relPath`, creating a `pending` node and any
	 * missing ancestor nodes with `parentOf` edges inside one transaction when
	 * the path is not indexed yet. Existing nodes are returned unchanged.
	 */
	ensurePendingNode(tableId: string, relPath: string): PathIndexNode {
		this.ensureSchema();
		const table = this.resolveTable(tableId);
		if (!table) {
			throw new SpaceNotFoundError(String(tableId));
		}
		const normalized = normalizeRelativePath(relPath);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				const selectNodeStmt = this.db.query<RawNodeRow, [string, string]>(
					`SELECT id, content FROM nodes WHERE table_id = ? AND content = ? LIMIT 1`,
				);
				const existing = selectNodeStmt.get(table.id, normalized);
				if (existing) {
					const hydrated = this.hydrateNodes(table.id, [existing], {
						sqlChildCounts: true,
					});
					const node = hydrated[0];
					if (!node) {
						throw new HubValidationError(
							`Failed to load path node '${normalized}'`,
						);
					}
					return node;
				}

				const attributeIds = this.loadAttributeIds(table.id);
				const relationTypeRow = this.db
					.query<{ id: number | bigint | string }, []>(
						`SELECT id FROM relation_types WHERE identifier = 'parentOf' LIMIT 1`,
					)
					.get();
				if (!relationTypeRow) {
					throw new HubValidationError("parentOf relation type is missing");
				}
				const relationTypeId = Number(relationTypeRow.id);

				const missing: string[] = [];
				let current: string | null = normalized;
				while (current !== null) {
					const row = selectNodeStmt.get(table.id, current);
					if (row) break;
					missing.push(current);
					current = parentRelativePath(current);
				}
				missing.reverse();

				const createdPendingEvents: WorkspacePathEvent[] = [];
				const nodeIdsByPath = new Map<string, number>();
				for (const path of missing) {
					const kind: PathNodeKind = path === "" ? "dir" : "pending";
					const insertResult = this.db.run(
						`INSERT INTO nodes (table_id, content, title) VALUES (?, ?, ?)`,
						[table.numericId, path, path === "" ? "" : baseNameOf(path)],
					);
					const nodeId = Number(insertResult.lastInsertRowid);
					this.db.run(
						`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES
					 (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?)`,
						[
							nodeId,
							attributeIds.kind,
							kind,
							nodeId,
							attributeIds.size,
							"0",
							nodeId,
							attributeIds.mtime,
							"0",
							nodeId,
							attributeIds.content_hash,
							"",
						],
					);
					nodeIdsByPath.set(path, nodeId);
					if (path !== "") {
						const parentPath = parentRelativePath(path) ?? "";
						let parentId = nodeIdsByPath.get(parentPath);
						if (parentId === undefined) {
							const parentRow = selectNodeStmt.get(table.id, parentPath);
							if (!parentRow) {
								throw new HubValidationError(
									`Missing parent path node '${parentPath}'`,
								);
							}
							parentId = toNumericId(parentRow.id);
							nodeIdsByPath.set(parentPath, parentId);
						}
						this.db.run(
							`INSERT OR IGNORE INTO node_relations (
								table_id, source_node_id, source_external_id,
								target_node_id, target_external_id, relation_type_id
							 ) VALUES (?, ?, 'internal', ?, 'internal', ?)`,
							[table.numericId, parentId, nodeId, relationTypeId],
						);
					}
					if (kind === "pending") {
						createdPendingEvents.push({
							type: "path",
							tableId: table.id,
							tableIdentifier: table.identifier,
							op: "created",
							path,
							kind,
							nodeId: String(nodeId),
						});
					}
				}

				const createdRow = selectNodeStmt.get(table.id, normalized);
				if (!createdRow) {
					throw new HubValidationError(
						`Failed to create path node '${normalized}'`,
					);
				}
				const hydrated = this.hydrateNodes(table.id, [createdRow], {
					sqlChildCounts: true,
				});
				const node = hydrated[0];
				if (!node) {
					throw new HubValidationError(
						`Failed to load path node '${normalized}'`,
					);
				}
				for (const event of createdPendingEvents) {
					this.events.publish(event);
				}
				return node;
			})(),
		);
	}

	getAncestors(tableId: string, relPath: string): PathIndexNode[] {
		this.ensureSchema();
		const table = this.resolveTable(tableId);
		if (!table) return [];
		const normalized = normalizeRelativePath(relPath);
		if (normalized === "") return [];
		const chain: string[] = [];
		let current = parentRelativePath(normalized);
		while (current !== null) {
			chain.push(current);
			current = parentRelativePath(current);
		}
		chain.reverse();
		const rawRows: RawNodeRow[] = [];
		for (const prefix of chain) {
			const row = this.db
				.query<RawNodeRow, [string, string]>(
					`SELECT id, content FROM nodes WHERE table_id = ? AND content = ? LIMIT 1`,
				)
				.get(table.id, prefix);
			if (row) rawRows.push(row);
		}
		return this.hydrateNodes(table.id, rawRows, { sqlChildCounts: true });
	}

	getDescendants(
		tableId: string,
		relPath: string,
		options: {
			depth?: number;
			maxDepth?: number;
			includeSelf?: boolean;
		} = {},
	): PathIndexNode[] {
		this.ensureSchema();
		const table = this.resolveTable(tableId);
		if (!table) return [];
		const normalized = normalizeRelativePath(relPath);
		const depthLimit = options.depth ?? options.maxDepth;
		const rawRows = this.querySubtreeRows(table.id, normalized);
		const baseDepth = pathDepth(normalized);
		const hydrated = this.hydrateNodes(table.id, rawRows);
		return hydrated
			.filter((node) => {
				if (options.includeSelf === false && node.path === normalized) return false;
				if (depthLimit !== undefined && node.depth - baseDepth > depthLimit) {
					return false;
				}
				return true;
			})
			.sort((a, b) => comparePaths(a.path, b.path));
	}

	listIndexedPaths(tableId: string): PathIndexNode[] {
		this.ensureSchema();
		const table = this.resolveTable(tableId);
		if (!table) return [];
		const rawRows = this.querySubtreeRows(table.id, "");
		return this.hydrateNodes(table.id, rawRows);
	}

	listTree(input: ListTreeInput): ListTreeResult {
		this.ensureSchema();
		const space =
			typeof input.space === "string" ? this.requireSpace(input.space) : input.space;
		const targetPath = normalizeRelativePath(input.path ?? "");
		if (
			input.depth !== undefined &&
			(typeof input.depth !== "number" ||
				!Number.isInteger(input.depth) ||
				input.depth < 0)
		) {
			throw new HubValidationError("depth must be a non-negative integer");
		}
		const rawRows = this.querySubtreeRows(space.tableId, targetPath);
		const targetRow = rawRows.find((row) => row.content === targetPath);
		if (!targetRow) {
			throw new PathNotFoundError(targetPath, space.identifier);
		}
		const baseDepth = pathDepth(targetPath);
		const childCounts = this.computeChildCounts(rawRows.map((row) => row.content));
		const allNodes = this.hydrateNodes(space.tableId, rawRows, {
			depthBase: baseDepth,
			childCounts,
		}).sort((a, b) => comparePaths(a.path, b.path));
		const maxDepth = input.depth ?? Number.POSITIVE_INFINITY;
		const nodes = allNodes.filter((node) => node.depth <= maxDepth);
		const root = nodes.find((node) => node.path === targetPath);
		if (!root) {
			throw new PathNotFoundError(targetPath, space.identifier);
		}
		const effectiveDepth =
			input.depth ?? nodes.reduce((max, node) => Math.max(max, node.depth), 0);
		return {
			space,
			path: targetPath,
			depth: effectiveDepth,
			root,
			nodes,
		};
	}

	applyMirrorChanges(
		tableId: string,
		changes: readonly MirrorChange[],
		options: ApplyMirrorOptions = {},
	): ApplyMirrorResult {
		this.ensureSchema();
		const table = this.resolveTable(tableId);
		if (!table) {
			throw new SpaceNotFoundError(String(tableId));
		}
		const emitEvents = options.emitEvents !== false;

		return this.events.atomically(() => {
			const outcome = this.db.transaction(() => {
				const result: ApplyMirrorResult = {
					created: 0,
					modified: 0,
					deleted: 0,
					moved: 0,
					pruned: 0,
				};
				const pendingEvents: WorkspaceEventPayload[] = [];
				const attributeIds = this.loadAttributeIds(table.id);
				const relationTypeRow = this.db
					.query<{ id: number | bigint | string }, []>(
						`SELECT id FROM relation_types WHERE identifier = 'parentOf' LIMIT 1`,
					)
					.get();
				if (!relationTypeRow) {
					throw new HubValidationError("parentOf relation type is missing");
				}
				const relationTypeId = Number(relationTypeRow.id);

				const selectNodeStmt = this.db.query<{ id: number | bigint | string }, [number, string]>(
					`SELECT id FROM nodes WHERE table_id = ? AND content = ? LIMIT 1`,
				);
				const selectAttrsStmt = this.db.query<
					{ identifier: string; value: string },
					[number]
				>(
					`SELECT a.identifier, na.value
					 FROM node_attributes na
					 JOIN attributes a ON a.id = na.attribute_id
					 WHERE na.node_id = ?`,
				);
				const insertNodeStmt = this.db.query<unknown, [number, string, string]>(
					`INSERT INTO nodes (table_id, content, title) VALUES (?, ?, ?)`,
				);
				const insertNodeAttrsStmt = this.db.query<
					unknown,
					[
						number,
						number,
						string,
						number,
						number,
						string,
						number,
						number,
						string,
						number,
						number,
						string,
					]
				>(
					`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES
					 (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?)`,
				);
				const upsertAttrStmt = this.db.query<unknown, [number, number, string]>(
					`INSERT INTO node_attributes (node_id, attribute_id, value)
					 VALUES (?, ?, ?)
					 ON CONFLICT(node_id, attribute_id) DO UPDATE SET
					 value = excluded.value,
					 updated_at = CURRENT_TIMESTAMP`,
				);
				const deleteAttrStmt = this.db.query<unknown, [number, number]>(
					`DELETE FROM node_attributes WHERE node_id = ? AND attribute_id = ?`,
				);
				const updateTitleStmt = this.db.query<unknown, [string, number]>(
					`UPDATE nodes SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
				);
				const insertEdgeStmt = this.db.query<unknown, [number, number, number, number]>(
					`INSERT OR IGNORE INTO node_relations (
						table_id, source_node_id, source_external_id,
						target_node_id, target_external_id, relation_type_id
					 ) VALUES (?, ?, 'internal', ?, 'internal', ?)`,
				);
				const deleteTargetEdgesStmt = this.db.query<unknown, [number, number, number]>(
					`DELETE FROM node_relations
					 WHERE table_id = ? AND target_node_id = ? AND relation_type_id = ?`,
				);
				const deleteNodeStmt = this.db.query<unknown, [number]>(
					`DELETE FROM nodes WHERE id = ?`,
				);
				const updateMovedRootStmt = this.db.query<unknown, [string, string, number]>(
					`UPDATE nodes SET content = ?, title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
				);
				const updateMovedDescendantsStmt = this.db.query<
					unknown,
					[string, string, number, string, string]
				>(
					`UPDATE nodes
					 SET content = ? || substr(content, length(?) + 1),
					     updated_at = CURRENT_TIMESTAMP
					 WHERE table_id = ?
					   AND content COLLATE BINARY >= ?
					   AND content COLLATE BINARY < ?`,
				);
				const selectSubtreeDescendantsStmt = this.db.query<
					RawNodeRow,
					[number, string, string]
				>(
					`SELECT id, content
					 FROM nodes
					 WHERE table_id = ?
					   AND content COLLATE BINARY >= ?
					   AND content COLLATE BINARY < ?`,
				);
				const selectSubtreeWithKindStmt = this.db.query<
					RawSubtreeRow,
					[number, string, string, string]
				>(
					`SELECT n.id, n.content, na.value AS kind
					 FROM nodes n
					 LEFT JOIN attributes a
					   ON a.table_id = n.table_id AND a.identifier = 'kind'
					 LEFT JOIN node_attributes na
					   ON na.node_id = n.id AND na.attribute_id = a.id
					 WHERE n.table_id = ?
					   AND (n.content = ? OR (n.content COLLATE BINARY >= ? AND n.content COLLATE BINARY < ?))`,
				);
				const selectAllWithKindStmt = this.db.query<RawSubtreeRow, [number]>(
					`SELECT n.id, n.content, na.value AS kind
					 FROM nodes n
					 LEFT JOIN attributes a
					   ON a.table_id = n.table_id AND a.identifier = 'kind'
					 LEFT JOIN node_attributes na
					   ON na.node_id = n.id AND na.attribute_id = a.id
					 WHERE n.table_id = ?`,
				);

				const pathCache = new Map<string, NodeInfo | null>();
				const appliedDirMoves: Array<{ fromPath: string; toPath: string }> =
					[];
				let allExistingLoaded = false;
				{
					const countRow = this.db
						.query<{ count: number | bigint }, [number]>(
							`SELECT COUNT(*) AS count FROM nodes WHERE table_id = ?`,
						)
						.get(table.numericId);
					const existingCount = Number(countRow?.count ?? 0);
					if (
						existingCount === 0 ||
						existingCount <= Math.max(1_000, changes.length * 2)
					) {
						if (existingCount > 0) {
							const rows = this.db
								.query<{ id: number | bigint | string; content: string }, [number]>(
									`SELECT id, content FROM nodes WHERE table_id = ?`,
								)
								.all(table.numericId);
							const attrMap = this.loadAttrsByNodeIds(
								table.id,
								rows.map((row) => toNumericId(row.id)),
							);
							for (const row of rows) {
								const id = toNumericId(row.id);
								const attrs = attrMap.get(id) ?? {};
								pathCache.set(row.content, {
									id,
									kind: parseNodeKind(
										attrs.kind,
										row.content === "" ? "dir" : "pending",
									),
									size: parseNumberValue(attrs.size),
									mtime: parseNumberValue(attrs.mtime),
									contentHash: attrs.contentHash ?? "",
								});
							}
						}
						allExistingLoaded = true;
					}
				}

				const setAttr = (nodeId: number, attributeId: number, value: string): void => {
					upsertAttrStmt.run(nodeId, attributeId, value);
				};

				const lookupNode = (path: string): NodeInfo | null => {
					if (pathCache.has(path)) return pathCache.get(path) ?? null;
					if (allExistingLoaded) return null;
					const row = selectNodeStmt.get(table.numericId, path);
					if (!row) {
						pathCache.set(path, null);
						return null;
					}
					const id = toNumericId(row.id);
					const attrRows = selectAttrsStmt.all(id);
					const attrs: NodeAttrs = {};
					for (const attr of attrRows) {
						switch (attr.identifier) {
							case "kind":
								attrs.kind = attr.value;
								break;
							case "size":
								attrs.size = attr.value;
								break;
							case "mtime":
								attrs.mtime = attr.value;
								break;
							case "content_hash":
								attrs.contentHash = attr.value;
								break;
							case "last_writer":
								attrs.lastWriter = attr.value;
								break;
							case "last_write_at":
								attrs.lastWriteAt = attr.value;
								break;
							default:
								break;
						}
					}
					const info: NodeInfo = {
						id,
						kind: parseNodeKind(attrs.kind, path === "" ? "dir" : "pending"),
						size: parseNumberValue(attrs.size),
						mtime: parseNumberValue(attrs.mtime),
						contentHash: attrs.contentHash ?? "",
					};
					pathCache.set(path, info);
					return info;
				};

				const writeProps = (
					nodeId: number,
					props: { kind: PathNodeKind; size: number; mtime: number; contentHash: string },
				): void => {
					setAttr(nodeId, attributeIds.kind, props.kind);
					setAttr(nodeId, attributeIds.size, String(props.size));
					setAttr(nodeId, attributeIds.mtime, String(props.mtime));
					setAttr(nodeId, attributeIds.content_hash, props.contentHash);
				};

				const writeOptionalAttrs = (nodeId: number, change: MirrorChange): void => {
					const lastWriter = validateOptionalString(change.lastWriter, "lastWriter");
					if (lastWriter === null) {
						deleteAttrStmt.run(nodeId, attributeIds.last_writer);
					} else if (lastWriter !== undefined) {
						setAttr(nodeId, attributeIds.last_writer, lastWriter);
					}
					const lastWriteAt = validateOptionalString(change.lastWriteAt, "lastWriteAt");
					if (lastWriteAt === null) {
						deleteAttrStmt.run(nodeId, attributeIds.last_write_at);
					} else if (lastWriteAt !== undefined) {
						setAttr(nodeId, attributeIds.last_write_at, lastWriteAt);
					}
				};

				const insertNode = (
					path: string,
					kind: PathNodeKind,
					props: { kind: PathNodeKind; size: number; mtime: number; contentHash: string },
				): NodeInfo => {
					const insertResult = insertNodeStmt.run(
						table.numericId,
						path,
						path === "" ? "" : baseNameOf(path),
					);
					const id = Number(insertResult.lastInsertRowid);
					insertNodeAttrsStmt.run(
						id,
						attributeIds.kind,
						kind,
						id,
						attributeIds.size,
						String(props.size),
						id,
						attributeIds.mtime,
						String(props.mtime),
						id,
						attributeIds.content_hash,
						props.contentHash,
					);
					const info: NodeInfo = {
						id,
						kind,
						size: props.size,
						mtime: props.mtime,
						contentHash: props.contentHash,
					};
					pathCache.set(path, info);
					return info;
				};

				const ensureDirNode = (path: string): NodeInfo => {
					const existing = lookupNode(path);
					if (existing) {
						if (existing.kind !== "dir") {
							existing.kind = "dir";
							setAttr(existing.id, attributeIds.kind, "dir");
							if (path !== "") {
								const parentPath = parentRelativePath(path) ?? "";
								const parent = ensureDirNode(parentPath);
								insertEdgeStmt.run(table.numericId, parent.id, existing.id, relationTypeId);
							}
						}
						return existing;
					}
					if (path === "") {
						const info = insertNode("", "dir", {
							kind: "dir",
							size: 0,
							mtime: 0,
							contentHash: "",
						});
						return info;
					}
					const parentPath = parentRelativePath(path) ?? "";
					const parent = ensureDirNode(parentPath);
					const info = insertNode(path, "dir", {
						kind: "dir",
						size: 0,
						mtime: 0,
						contentHash: "",
					});
					insertEdgeStmt.run(table.numericId, parent.id, info.id, relationTypeId);
					return info;
				};

				const ensureParent = (parentPath: string | null): NodeInfo | null =>
					parentPath === null ? null : ensureDirNode(parentPath);

				const deleteNodeById = (id: number, path: string): void => {
					deleteNodeStmt.run(id);
					pathCache.delete(path);
				};

				const deleteSubtreeAll = (
					path: string,
				): Array<{ id: string; path: string; kind: PathNodeKind }> => {
					const { lower, upper } = subtreePathRange(path);
					const rows = selectSubtreeWithKindStmt.all(
						table.numericId,
						path,
						lower,
						upper,
					);
					const deleted: Array<{
						id: string;
						path: string;
						kind: PathNodeKind;
					}> = [];
					for (const row of rows) {
						const id = toNumericId(row.id);
						deleted.push({
							id: String(id),
							path: row.content,
							kind: parseNodeKind(row.kind ?? undefined, "file"),
						});
						deleteNodeById(id, row.content);
					}
					return deleted;
				};

				const deleteStaleDescendantsPreservingPending = (
					path: string,
				): Array<{ id: string; path: string; kind: PathNodeKind }> => {
					const { lower, upper } = subtreePathRange(path);
					const rows = selectSubtreeWithKindStmt
						.all(table.numericId, path, lower, upper)
						.filter((row) => row.content !== path);
					if (rows.length === 0) return [];
					const pendingPaths = new Set<string>();
					const preservedAncestors = new Set<string>();
					for (const row of rows) {
						if (parseNodeKind(row.kind ?? undefined, "file") !== "pending") {
							continue;
						}
						pendingPaths.add(row.content);
						let ancestor = parentRelativePath(row.content);
						while (ancestor !== null) {
							preservedAncestors.add(ancestor);
							ancestor = parentRelativePath(ancestor);
						}
					}
					const removed: Array<{
						id: string;
						path: string;
						kind: PathNodeKind;
					}> = [];
					for (const row of rows) {
						if (pendingPaths.has(row.content)) continue;
						if (preservedAncestors.has(row.content)) continue;
						const kind = parseNodeKind(row.kind ?? undefined, "file");
						const id = toNumericId(row.id);
						deleteNodeById(id, row.content);
						removed.push({ id: String(id), path: row.content, kind });
					}
					return removed;
				};

				const applyCreated = (change: MirrorChange): void => {
					const path = normalizeRelativePath(change.path);
					const parentPath = parentRelativePath(path);
					const existing = lookupNode(path);
					const props = resolveProps(
						existing,
						change,
						path === "" ? "dir" : "file",
					);
					if (existing?.kind === "dir" && props.kind === "file") {
						const removed = deleteStaleDescendantsPreservingPending(path);
						result.deleted += removed.length;
						if (emitEvents) {
							for (const removedDescendant of removed) {
								pendingEvents.push({
									type: "path",
									tableId: table.id,
									tableIdentifier: table.identifier,
									op: "deleted",
									path: removedDescendant.path,
									kind: removedDescendant.kind,
									nodeId: removedDescendant.id,
								});
							}
						}
					}
					let info: NodeInfo;
					if (existing) {
						info = {
							id: existing.id,
							kind: props.kind,
							size: props.size,
							mtime: props.mtime,
							contentHash: props.contentHash,
						};
						pathCache.set(path, info);
						updateTitleStmt.run(path === "" ? "" : baseNameOf(path), info.id);
						writeProps(info.id, props);
						writeOptionalAttrs(info.id, change);
					} else {
						info = insertNode(path, props.kind, props);
						writeOptionalAttrs(info.id, change);
					}
					if (parentPath !== null) {
						const parent = ensureParent(parentPath);
						if (parent) {
							insertEdgeStmt.run(
								table.numericId,
								parent.id,
								info.id,
								relationTypeId,
							);
						}
					}
					result.created += 1;
					if (emitEvents) {
						pendingEvents.push({
							type: "path",
							tableId: table.id,
							tableIdentifier: table.identifier,
							op: "created",
							path,
							kind: info.kind,
							nodeId: String(info.id),
						});
					}
				};

				const applyModified = (change: MirrorChange): void => {
					const path = normalizeRelativePath(change.path);
					const parentPath = parentRelativePath(path);
					const existing = lookupNode(path);
					const props = resolveProps(
						existing,
						change,
						path === "" ? "dir" : "file",
					);
					let info: NodeInfo;
					if (existing) {
						info = {
							id: existing.id,
							kind: props.kind,
							size: props.size,
							mtime: props.mtime,
							contentHash: props.contentHash,
						};
						pathCache.set(path, info);
						updateTitleStmt.run(path === "" ? "" : baseNameOf(path), info.id);
						writeProps(info.id, props);
						writeOptionalAttrs(info.id, change);
					} else {
						info = insertNode(path, props.kind, props);
						writeOptionalAttrs(info.id, change);
					}
					if (parentPath !== null) {
						const parent = ensureParent(parentPath);
						if (parent) {
							insertEdgeStmt.run(
								table.numericId,
								parent.id,
								info.id,
								relationTypeId,
							);
						}
					}
					result.modified += 1;
					if (emitEvents) {
						const writeEvent: WorkspaceWriteEvent = {
							type: "write",
							tableId: table.id,
							tableIdentifier: table.identifier,
							nodeId: String(info.id),
							actorId: null,
							properties: ["*"],
							outcome: "ok",
							mode: null,
							holders: [],
							source: "watcher",
							path,
						};
						pendingEvents.push(writeEvent);
					}
				};

				const applyDeleted = (change: MirrorChange): void => {
					const path = normalizeRelativePath(change.path);
					const existing = lookupNode(path);
					if (!existing || existing.kind === "pending") {
						pathCache.delete(path);
						return;
					}
					const { lower, upper } = subtreePathRange(path);
					const rows = selectSubtreeWithKindStmt.all(
						table.numericId,
						path,
						lower,
						upper,
					);
					// Keep ancestor nodes of preserved pending paths so their
					// parentOf hierarchy stays reachable after a delete.
					const preservedAncestors = new Set<string>();
					for (const row of rows) {
						if (parseNodeKind(row.kind ?? undefined, "file") !== "pending") {
							continue;
						}
						let ancestor = parentRelativePath(row.content);
						while (ancestor !== null) {
							preservedAncestors.add(ancestor);
							ancestor = parentRelativePath(ancestor);
						}
					}
					for (const row of rows) {
						if (parseNodeKind(row.kind ?? undefined, "file") === "pending") {
							continue;
						}
						if (preservedAncestors.has(row.content)) {
							continue;
						}
						deleteNodeById(toNumericId(row.id), row.content);
					}
					result.deleted += 1;
					if (emitEvents) {
						const event: WorkspacePathEvent = {
							type: "path",
							tableId: table.id,
							tableIdentifier: table.identifier,
							op: "deleted",
							path,
							kind: existing.kind,
							nodeId: String(existing.id),
						};
						pendingEvents.push(event);
					}
				};

				const applyMoved = (change: MirrorChange): void => {
					if (typeof change.fromPath !== "string") {
						throw new HubValidationError("moved change requires fromPath");
					}
					const fromPath = normalizeRelativePath(change.fromPath);
					const toPath = normalizeRelativePath(change.path);
					if (fromPath === toPath) return;
					if (fromPath === "" || isDescendantOrSelf(fromPath, toPath)) {
						throw new HubValidationError(
							`Cannot move path '${fromPath}' into itself ('${toPath}')`,
						);
					}
					if (isDescendantOrSelf(toPath, fromPath)) {
						throw new HubValidationError(
							`Cannot replace ancestor path '${toPath}' with '${fromPath}'`,
						);
					}
					const ancestorDirMove = appliedDirMoves.find((dirMove) => {
						if (!fromPath.startsWith(`${dirMove.fromPath}/`)) {
							return false;
						}
						return (
							`${dirMove.toPath}${fromPath.slice(dirMove.fromPath.length)}` ===
							toPath
						);
					});
					const movedDestination = lookupNode(toPath);
					if (
						ancestorDirMove &&
						lookupNode(fromPath) === null &&
						movedDestination !== null
					) {
						result.moved += 1;
						if (emitEvents) {
							const event: WorkspacePathEvent = {
								type: "path",
								tableId: table.id,
								tableIdentifier: table.identifier,
								op: "moved",
								path: toPath,
								fromPath,
								kind: change.kind ?? "file",
								nodeId: String(movedDestination.id),
							};
							pendingEvents.push(event);
						}
						return;
					}
					const source = lookupNode(fromPath);
					if (!source) {
						throw new PathNotFoundError(fromPath, table.identifier);
					}
					const destinationParent = parentRelativePath(toPath);
					const parent = ensureParent(destinationParent);
					let overwritten: Array<{
						id: string;
						path: string;
						kind: PathNodeKind;
					}> = [];
					if (lookupNode(toPath)) {
						overwritten = deleteSubtreeAll(toPath);
					}
					if (overwritten.length > 0) {
						this.cleanupOverwrittenOccupancy(
							table,
							overwritten.map((entry) => entry.id),
						);
					}
					const props = resolveProps(
						source.kind === "pending" ? null : source,
						change,
						source.kind === "pending" ? "file" : source.kind,
					);
					const movedKind = props.kind;
					const { lower: fromLower, upper: fromUpper } = subtreePathRange(fromPath);
					const movedPathById = new Map<string, string>([
						[String(source.id), toPath],
					]);
					const movedDescendants =
						source.kind === "dir" || source.kind === "pending"
							? selectSubtreeDescendantsStmt.all(
									table.numericId,
									fromLower,
									fromUpper,
								)
							: [];
					for (const descendant of movedDescendants) {
						movedPathById.set(
							String(descendant.id),
							`${toPath}${descendant.content.slice(fromPath.length)}`,
						);
					}
					updateMovedRootStmt.run(toPath, baseNameOf(toPath), source.id);
					if (movedDescendants.length > 0) {
						updateMovedDescendantsStmt.run(
							toPath,
							fromPath,
							table.numericId,
							fromLower,
							fromUpper,
						);
					}
					this.syncMovedOccupancyPaths(table, movedPathById);
					writeProps(source.id, props);
					writeOptionalAttrs(source.id, change);
					deleteTargetEdgesStmt.run(table.numericId, source.id, relationTypeId);
					if (parent) {
						insertEdgeStmt.run(
							table.numericId,
							parent.id,
							source.id,
							relationTypeId,
						);
					}
					for (const cachedPath of [...pathCache.keys()]) {
						if (
							cachedPath === fromPath ||
							cachedPath.startsWith(`${fromPath}/`) ||
							cachedPath === toPath ||
							cachedPath.startsWith(`${toPath}/`)
						) {
							pathCache.delete(cachedPath);
						}
					}
					pathCache.set(toPath, {
						id: source.id,
						kind: movedKind,
						size: props.size,
						mtime: props.mtime,
						contentHash: props.contentHash,
					});
					if (movedDescendants.length > 0 || movedKind === "dir") {
						allExistingLoaded = false;
					}
					if (source.kind === "dir" || movedKind === "dir") {
						appliedDirMoves.push({ fromPath, toPath });
					}
					result.moved += 1;
					if (emitEvents) {
						const event: WorkspacePathEvent = {
							type: "path",
							tableId: table.id,
							tableIdentifier: table.identifier,
							op: "moved",
							path: toPath,
							fromPath,
							kind: movedKind,
							nodeId: String(source.id),
						};
						pendingEvents.push(event);
					}
				};

				for (const change of changes) {
					if (!change || typeof change !== "object") {
						throw new HubValidationError("Mirror change must be an object");
					}
					switch (change.op) {
						case "created":
							applyCreated(change);
							break;
						case "modified":
							applyModified(change);
							break;
						case "deleted":
							applyDeleted(change);
							break;
						case "moved":
							applyMoved(change);
							break;
						default:
							throw new HubValidationError(
								`Unsupported mirror change op: '${String((change as { op?: unknown }).op)}'`,
							);
					}
				}

				if (options.pruneMissingExcept !== undefined) {
					const keep = new Set<string>([""]);
					const addWithAncestors = (rawPath: string): void => {
						const normalized = normalizeRelativePath(rawPath);
						if (normalized === "") return;
						let current: string | null = normalized;
						while (current !== null && current !== "") {
							keep.add(current);
							current = parentRelativePath(current);
						}
					};
					for (const keepPath of options.pruneMissingExcept) {
						addWithAncestors(String(keepPath));
					}
					const allRows = selectAllWithKindStmt.all(table.numericId);
					for (const row of allRows) {
						const kind = parseNodeKind(row.kind ?? undefined, "file");
						if (kind === "pending") {
							addWithAncestors(row.content);
						}
					}
					const stale = allRows
						.filter((row) => {
							if (row.content === "" || keep.has(row.content)) return false;
							return parseNodeKind(row.kind ?? undefined, "file") !== "pending";
						})
						.sort((a, b) => {
							const depthDiff = pathDepth(b.content) - pathDepth(a.content);
							return depthDiff !== 0 ? depthDiff : comparePaths(a.content, b.content);
						});
					for (const row of stale) {
						const kind = parseNodeKind(row.kind ?? undefined, "file");
						deleteNodeById(toNumericId(row.id), row.content);
						result.pruned += 1;
						if (emitEvents) {
							pendingEvents.push({
								type: "path",
								tableId: table.id,
								tableIdentifier: table.identifier,
								op: "deleted",
								path: row.content,
								kind,
								nodeId: String(row.id),
							});
						}
					}
				}

				return { result, pendingEvents };
			})();

			if (emitEvents) {
				for (const event of outcome.pendingEvents) {
					this.events.publish(event);
				}
			}
			return outcome.result;
		});
	}

	private hasTable(tableName: string): boolean {
		const row = this.db
			.query<{ found: number }, [string]>(
				`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
			)
			.get(tableName);
		return Boolean(row);
	}

	/**
	 * Keeps active workspace claim metadata and live CRDT intent path values
	 * aligned with moved node IDs inside the same SQLite transaction.
	 */
	private syncMovedOccupancyPaths(
		table: { id: string; identifier: string },
		movedPathById: ReadonlyMap<string, string>,
	): void {
		if (movedPathById.size === 0) return;
		const tableKey = this.tableKeys.resolve(table.id);
		const nodeIds = [...movedPathById.keys()];
		const chunkSize = Math.max(1, getMaxBindParams(this.db) - 2);

		if (this.hasTable("leases")) {
			const updateLeaseStmt = this.db.query<unknown, [string, string]>(
				`UPDATE leases SET metadata_json = ? WHERE lease_id = ?`,
			);
			for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
				const chunk = nodeIds.slice(offset, offset + chunkSize);
				const pathValues = chunk.map((nodeId) => JSON.stringify([nodeId]));
				const placeholders = pathValues.map(() => "?").join(", ");
				const rows = this.db
					.query<
						{
							lease_id: string;
							path_json: string;
							metadata_json: string | null;
						},
						string[]
					>(
						`SELECT lease_id, path_json, metadata_json
						 FROM leases
						 WHERE space = ?
						   AND kind = 'claim'
						   AND status IN ('claimed', 'updating')
						   AND path_json IN (${placeholders})`,
					)
					.all(tableKey, ...pathValues);
				for (const row of rows) {
					let nodeId: string | undefined;
					try {
						const parsed = JSON.parse(row.path_json) as unknown;
						if (
							Array.isArray(parsed) &&
							typeof parsed[0] === "string"
						) {
							nodeId = parsed[0];
						}
					} catch {
						// Ignore malformed stored paths.
					}
					if (nodeId === undefined) continue;
					const nextPath = movedPathById.get(nodeId);
					if (nextPath === undefined || !row.metadata_json) continue;
					const updatedJson = rewriteJsonPathField(
						row.metadata_json,
						nextPath,
					);
					if (updatedJson !== null) {
						updateLeaseStmt.run(updatedJson, row.lease_id);
					}
				}
			}
		} else if (this.hasTable("agent_workspace_claims")) {
			const updateClaimStmt = this.db.query<unknown, [string, string]>(
				`UPDATE agent_workspace_claims SET metadata_json = ? WHERE claim_id = ?`,
			);
			for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
				const chunk = nodeIds.slice(offset, offset + chunkSize);
				const placeholders = chunk.map(() => "?").join(", ");
				const rows = this.db
					.query<
						{ claim_id: string; node_id: string; metadata_json: string | null },
						string[]
					>(
						`SELECT claim_id, node_id, metadata_json
						 FROM agent_workspace_claims
						 WHERE table_id = ?
						   AND status IN ('claimed', 'updating')
						   AND node_id IN (${placeholders})`,
					)
					.all(tableKey, ...chunk);
				for (const row of rows) {
					const nextPath = movedPathById.get(String(row.node_id));
					if (nextPath === undefined || !row.metadata_json) continue;
					const updatedJson = rewriteJsonPathField(row.metadata_json, nextPath);
					if (updatedJson !== null) {
						updateClaimStmt.run(updatedJson, row.claim_id);
					}
				}
			}
		}

		if (this.hasTable("agent_crdt_intents")) {
			const updateIntentStmt = this.db.query<
				unknown,
				[string, string, string, string, string]
			>(
				`UPDATE agent_crdt_intents
				 SET value_json = ?
				 WHERE table_id = ? AND node_id = ? AND agent_id = ? AND plan_id = ?`,
			);
			for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
				const chunk = nodeIds.slice(offset, offset + chunkSize);
				const placeholders = chunk.map(() => "?").join(", ");
				const rows = this.db
					.query<
						{
							table_id: string;
							node_id: string;
							agent_id: string;
							plan_id: string;
							value_json: string | null;
						},
						string[]
					>(
						`SELECT table_id, node_id, agent_id, plan_id, value_json
						 FROM agent_crdt_intents
						 WHERE table_id = ?
						   AND deleted = 0
						   AND phase IN ('planned', 'claimed', 'updating')
						   AND node_id IN (${placeholders})`,
					)
					.all(tableKey, ...chunk);
				for (const row of rows) {
					const nextPath = movedPathById.get(String(row.node_id));
					if (nextPath === undefined || !row.value_json) continue;
					const updatedJson = rewriteJsonPathField(row.value_json, nextPath);
					if (updatedJson !== null) {
						updateIntentStmt.run(
							updatedJson,
							row.table_id,
							row.node_id,
							row.agent_id,
							row.plan_id,
						);
					}
				}
			}
		}
	}

	/**
	 * Aborts active workspace claims and tombstones live CRDT intents owned by
	 * destination nodes that a move overwrote, inside the enclosing transaction.
	 */
	private cleanupOverwrittenOccupancy(
		table: { id: string; identifier: string },
		rawNodeIds: readonly string[],
	): void {
		const nodeIds = [...new Set(rawNodeIds.filter(Boolean))];
		if (nodeIds.length === 0) return;
		const tableKey = this.tableKeys.resolve(table.id);
		const nowIso = new Date().toISOString();
		const reason = "Path overwritten by move";
		const chunkSize = Math.max(1, getMaxBindParams(this.db) - 4);

		if (this.hasTable("leases")) {
			const leaseChunkSize = Math.max(1, getMaxBindParams(this.db) - 6);
			for (let offset = 0; offset < nodeIds.length; offset += leaseChunkSize) {
				const chunk = nodeIds.slice(offset, offset + leaseChunkSize);
				const pathValues = chunk.map((nodeId) => JSON.stringify([nodeId]));
				const placeholders = pathValues.map(() => "?").join(", ");
				const statement = this.db.query<
					unknown,
					[string, string, string, string, string, ...string[]]
				>(
					`UPDATE leases
					 SET status = 'aborted',
					     notice = ?,
					     handoff_summary = ?,
					     updated_at = ?,
					     released_at = ?
					 WHERE space = ?
					   AND kind = 'claim'
					   AND status IN ('claimed', 'updating')
					   AND path_json IN (${placeholders})`,
				);
				statement.run(
					reason,
					reason,
					nowIso,
					nowIso,
					tableKey,
					...pathValues,
				);
			}
		} else if (this.hasTable("agent_workspace_claims")) {
			for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
				const chunk = nodeIds.slice(offset, offset + chunkSize);
				const placeholders = chunk.map(() => "?").join(", ");
				const statement = this.db.query<
					unknown,
					[string, string, string, string, string, ...string[]]
				>(
					`UPDATE agent_workspace_claims
					 SET status = 'aborted',
					     notice = ?,
					     handoff_summary = ?,
					     updated_at = ?,
					     released_at = ?
					 WHERE table_id = ?
					   AND status IN ('claimed', 'updating')
					   AND node_id IN (${placeholders})`,
				);
				statement.run(
					reason,
					reason,
					nowIso,
					nowIso,
					tableKey,
					...chunk,
				);
			}
		}

		if (this.hasTable("agent_crdt_intents")) {
			for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
				const chunk = nodeIds.slice(offset, offset + chunkSize);
				const placeholders = chunk.map(() => "?").join(", ");
				const statement = this.db.query<
					unknown,
					[string, string, ...string[]]
				>(
					`UPDATE agent_crdt_intents
					 SET deleted = 1,
					     phase = 'aborted',
					     expires_at = NULL,
					     hlc_ts = ?
					 WHERE table_id = ?
					   AND deleted = 0
					   AND phase IN ('planned', 'claimed', 'updating')
					   AND node_id IN (${placeholders})`,
				);
				statement.run(nowIso, tableKey, ...chunk);
			}
		}

		if (this.hasTable("leases")) {
			const leaseChunkSize = Math.max(1, getMaxBindParams(this.db) - 4);
			for (let offset = 0; offset < nodeIds.length; offset += leaseChunkSize) {
				const chunk = nodeIds.slice(offset, offset + leaseChunkSize);
				const pathValues = chunk.map((nodeId) => JSON.stringify([nodeId]));
				const placeholders = pathValues.map(() => "?").join(", ");
				const statement = this.db.query<
					unknown,
					[string, ...string[]]
				>(
					`DELETE FROM leases
					 WHERE space = ?
					   AND kind = 'lock'
					   AND path_json IN (${placeholders})`,
				);
				statement.run(tableKey, ...pathValues);
			}
		} else if (this.hasTable("node_locks")) {
			for (let offset = 0; offset < nodeIds.length; offset += chunkSize) {
				const chunk = nodeIds.slice(offset, offset + chunkSize);
				const placeholders = chunk.map(() => "?").join(", ");
				const statement = this.db.query<
					unknown,
					[string, ...string[]]
				>(
					`DELETE FROM node_locks
					 WHERE table_id = ?
					   AND node_id IN (${placeholders})`,
				);
				statement.run(tableKey, ...chunk);
			}
		}
	}
}

function rewriteJsonPathField(rawJson: string, nextPath: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.path !== "string" || record.path === nextPath) {
		return null;
	}
	return JSON.stringify({ ...record, path: nextPath });
}
