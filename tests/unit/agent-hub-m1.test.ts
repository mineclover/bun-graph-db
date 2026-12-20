import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IgnoreMatcher } from "@/application/hub/IgnoreMatcher.js";
import {
	baseNameOf,
	escapeSqlLike,
	HubValidationError,
	isAbsolutePathString,
	isDescendantOrSelf,
	joinRelativePath,
	normalizeRelativePath,
	parentRelativePath,
	pathDepth,
	PathOutsideSpaceError,
	relativeFromRoot,
} from "@/application/hub/PathNormalization.js";
import {
	type HubSpaceRecord,
	PathIndexService,
	PathNotFoundError,
	SpaceAlreadyExistsError,
	SpaceNotFoundError,
	SUBTREE_NODE_EXACT_SQL,
	SUBTREE_NODE_RANGE_SQL,
} from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import {
	SpaceMirror,
	hashFile,
	readRegularFileNoFollow,
	resolveCanonicalRoot,
	resolveContainedPath,
} from "@/application/hub/SpaceMirror.js";
import { AccessControl, authorizeExternalRequest } from "@/application/security/AccessControl.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
} from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { handleHubRoute } from "@/presentation/http/routes/HubRoutes.js";

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];

function makeTempDir(prefix = "agent-hub-m1-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

async function makeEnv(): Promise<{
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
}> {
	const container = await createTestContainer();
	containers.push(container);
	const db = await container.resolve<ISqliteDatabase>(DatabaseTokens.DATABASE_CONNECTION);
	const pathIndex = await container.resolve<PathIndexService>(CommonTokens.PATH_INDEX_SERVICE);
	const bus = await container.resolve<WorkspaceEventBus>(CommonTokens.WORKSPACE_EVENT_BUS);
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 25 });
	mirrors.push(mirror);
	return { container, db, pathIndex, mirror, bus };
}

function write(root: string, rel: string, content: string): string {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

async function waitFor<T>(
	read: () => T | null | undefined | false,
	timeoutMs = 3_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value) return value;
		if (Date.now() > deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectEvents(bus: WorkspaceEventBus): { events: WorkspaceEvent[]; unsubscribe: () => void } {
	const events: WorkspaceEvent[] = [];
	const unsubscribe = bus.subscribe((event) => events.push(event));
	return { events, unsubscribe };
}

beforeEach(() => {
	// Each test gets its own isolated container and temp directories.
});

afterEach(async () => {
	for (const mirror of mirrors.splice(0)) {
		mirror.dispose();
	}
	for (const container of containers.splice(0)) {
		await container.dispose();
	}
	for (const dir of tempDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("M1 hub space registry", () => {
	it("registers, lists, and validates spaces and keeps the occupancy mode floor", async () => {
		const { pathIndex, db, bus, mirror } = await makeEnv();
		const root = makeTempDir();
		const rootTwo = makeTempDir();

		const created = mirror.registerAndScanSpace({
			identifier: "space-a",
			rootPath: root,
			ignoreGlobs: ["*.log"],
		});
		expect(created.space).toMatchObject({
			identifier: "space-a",
			rootPath: resolveCanonicalRoot(root),
			mode: "advisory",
			ignoreGlobs: ["*.log"],
		});
		expect(created.scanJobId).toBe(created.scan.id);
		expect(created.scan).toMatchObject({
			space: "space-a",
			status: "completed",
			files: 0,
			dirs: 0,
		});
		expect(created.scan.durationMs).toBeGreaterThanOrEqual(0);
		expect(pathIndex.listSpaces()).toHaveLength(1);
		expect(pathIndex.getSpace("space-a")?.identifier).toBe("space-a");
		expect(pathIndex.getSpace(created.space.tableId)?.identifier).toBe("space-a");
		expect(pathIndex.requireSpace("space-a").rootPath).toBe(resolveCanonicalRoot(root));
		expect(pathIndex.findSpaceByRootPath(resolveCanonicalRoot(root))?.identifier).toBe("space-a");
		expect(pathIndex.resolveSpaceForPath(join(root, "nested/file.txt"))?.identifier).toBe("space-a");
		expect(pathIndex.resolveSpaceForPath(`${root}2/file.txt`)).toBeNull();

		expect(() =>
			pathIndex.createSpace({ identifier: "space-a", rootPath: rootTwo }),
		).toThrowError(SpaceAlreadyExistsError);
		try {
			pathIndex.createSpace({ identifier: "space-a", rootPath: rootTwo });
		} catch (error) {
			expect(error).toMatchObject({ code: "SPACE_ALREADY_EXISTS", statusCode: 409 });
		}
		expect(() =>
			pathIndex.createSpace({ identifier: "space-b", rootPath: resolveCanonicalRoot(root) }),
		).toThrowError(SpaceAlreadyExistsError);
		expect(() => pathIndex.createSpace({ identifier: "  ", rootPath: rootTwo })).toThrowError(
			HubValidationError,
		);
		expect(() => pathIndex.createSpace({ identifier: "space-c", rootPath: "  " })).toThrowError(
			HubValidationError,
		);
		expect(() =>
			pathIndex.createSpace({
				identifier: "space-c",
				rootPath: rootTwo,
				mode: "bogus" as "advisory",
			}),
		).toThrowError(HubValidationError);
		expect(() =>
			pathIndex.createSpace({
				identifier: "space-c",
				rootPath: rootTwo,
				ignoreGlobs: [42 as unknown as string],
			}),
		).toThrowError(HubValidationError);
		expect(() => pathIndex.requireSpace("missing")).toThrowError(SpaceNotFoundError);
		expect(() => mirror.registerAndScanSpace({ identifier: "bad-root", rootPath: join(root, "nope") })).toThrowError(
			HubValidationError,
		);

		const enforceSpace = pathIndex.createSpace({
			identifier: "space-enforce",
			rootPath: resolveCanonicalRoot(rootTwo),
			mode: "enforce",
		});
		expect(enforceSpace.mode).toBe("enforce");
		expect(pathIndex.getEffectiveMode(created.space)).toBe("advisory");
		expect(pathIndex.getEffectiveMode(enforceSpace)).toBe("enforce");

		const floorIndex = new PathIndexService(db, { events: bus, occupancyMode: "enforce" });
		expect(floorIndex.getEffectiveMode(created.space)).toBe("enforce");
		expect(floorIndex.getEffectiveMode(enforceSpace)).toBe("enforce");
	});
});

describe("M1 path normalization", () => {
	it("normalizes separators, dot segments, trailing slashes, unicode, and rejects escapes", () => {
		expect(normalizeRelativePath("")).toBe("");
		expect(normalizeRelativePath(".")).toBe("");
		expect(normalizeRelativePath("./src/./auth\\login.ts/")).toBe("src/auth/login.ts");
		expect(normalizeRelativePath("src//auth///login.ts")).toBe("src/auth/login.ts");
		expect(normalizeRelativePath("src/./auth/../index.ts")).toBe("src/index.ts");
		expect(normalizeRelativePath("한글/파일 이름.txt")).toBe("한글/파일 이름.txt");
		expect(normalizeRelativePath("a/%_\\b.txt")).toBe("a/%_/b.txt");

		expect(() => normalizeRelativePath("../outside")).toThrowError(PathOutsideSpaceError);
		expect(() => normalizeRelativePath("a/../../outside")).toThrowError(PathOutsideSpaceError);
		expect(() => normalizeRelativePath("/etc/passwd")).toThrowError(PathOutsideSpaceError);
		expect(() => normalizeRelativePath("\\server\\share\\x")).toThrowError(PathOutsideSpaceError);
		expect(() => normalizeRelativePath("C:/Windows/system32")).toThrowError(PathOutsideSpaceError);
		expect(() => normalizeRelativePath("a\0b")).toThrowError();

		expect(joinRelativePath("src", "auth/login.ts")).toBe("src/auth/login.ts");
		expect(joinRelativePath("", "a.txt")).toBe("a.txt");
		expect(joinRelativePath("a/b", "../c.txt")).toBe("a/c.txt");
		expect(() => joinRelativePath("a", "../../c.txt")).toThrowError(PathOutsideSpaceError);

		expect(parentRelativePath("")).toBeNull();
		expect(parentRelativePath("a")).toBe("");
		expect(parentRelativePath("a/b")).toBe("a");
		expect(baseNameOf("")).toBe("");
		expect(baseNameOf("a/b.ts")).toBe("b.ts");
		expect(pathDepth("")).toBe(0);
		expect(pathDepth("a")).toBe(1);
		expect(pathDepth("a/b")).toBe(2);

		expect(isDescendantOrSelf("", "a/b")).toBe(true);
		expect(isDescendantOrSelf("a", "a")).toBe(true);
		expect(isDescendantOrSelf("a", "a/b")).toBe(true);
		expect(isDescendantOrSelf("a", "ab")).toBe(false);
		expect(isDescendantOrSelf("a/b", "a/bc")).toBe(false);

		expect(isAbsolutePathString("/tmp/a")).toBe(true);
		expect(isAbsolutePathString("C:/tmp/a")).toBe(true);
		expect(isAbsolutePathString("src/a.ts")).toBe(false);
		expect(isAbsolutePathString("")).toBe(false);

		expect(escapeSqlLike("100%_a\\b")).toBe("100\\%\\_a\\\\b");

		expect(relativeFromRoot("/tmp/root", "/tmp/root")).toBe("");
		expect(relativeFromRoot("/tmp/root/", "/tmp/root/a/b.ts")).toBe("a/b.ts");
		expect(() => relativeFromRoot("/tmp/root", "/tmp/root2/a")).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => relativeFromRoot("/tmp/root", "/tmp/other")).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => relativeFromRoot("/tmp/root", "relative/a")).toThrowError(
			PathOutsideSpaceError,
		);
	});
});

describe("M1 ignore matcher", () => {
	it("supports gitignore syntax, nested base dirs, ignoreGlobs, and .git", () => {
		const matcher = new IgnoreMatcher({ ignoreGlobs: ["*.bak", "generated/**"] });
		expect(matcher.isIgnored(".git", true)).toBe(true);
		expect(matcher.isIgnored(".git/config", false)).toBe(true);
		expect(matcher.isIgnored("nested/.git/HEAD", false)).toBe(true);

		matcher.addRules("", [
			"# comment",
			"",
			"*.log",
			"!keep.log",
			"build/",
			"sub/anchored.txt",
			"/root-only.txt",
			"\\#literal-hash.txt",
			"name\\ with\\ space.txt",
			"docs/**/draft.md",
			"file[0-9].txt",
			"temp[!a].txt",
		]);
		expect(matcher.isIgnored("app.log", false)).toBe(true);
		expect(matcher.isIgnored("nested/app.log", false)).toBe(true);
		expect(matcher.isIgnored("keep.log", false)).toBe(false);
		expect(matcher.isIgnored("build", true)).toBe(true);
		expect(matcher.isIgnored("build/out.js", false)).toBe(true);
		expect(matcher.isIgnored("nested/build/out.js", false)).toBe(true);
		expect(matcher.isIgnored("sub/anchored.txt", false)).toBe(true);
		expect(matcher.isIgnored("other/anchored.txt", false)).toBe(false);
		expect(matcher.isIgnored("root-only.txt", false)).toBe(true);
		expect(matcher.isIgnored("nested/root-only.txt", false)).toBe(false);
		expect(matcher.isIgnored("#literal-hash.txt", false)).toBe(true);
		expect(matcher.isIgnored("name with space.txt", false)).toBe(true);
		expect(matcher.isIgnored("docs/draft.md", false)).toBe(true);
		expect(matcher.isIgnored("docs/a/draft.md", false)).toBe(true);
		expect(matcher.isIgnored("file1.txt", false)).toBe(true);
		expect(matcher.isIgnored("filex.txt", false)).toBe(false);
		expect(matcher.isIgnored("tempb.txt", false)).toBe(true);
		expect(matcher.isIgnored("tempa.txt", false)).toBe(false);
		expect(matcher.isIgnored("thing.bak", false)).toBe(true);
		expect(matcher.isIgnored("generated/x.ts", false)).toBe(true);

		matcher.addRules("sub", [
			"*.tmp",
			"!important.tmp",
			"/local-only.txt",
			"deep/**",
		]);
		expect(matcher.isIgnored("sub/temp.tmp", false)).toBe(true);
		expect(matcher.isIgnored("other/temp.tmp", false)).toBe(false);
		expect(matcher.isIgnored("sub/important.tmp", false)).toBe(false);
		expect(matcher.isIgnored("sub/local-only.txt", false)).toBe(true);
		expect(matcher.isIgnored("sub/deep/nested/a.txt", false)).toBe(true);
	});
});

describe("M1 scan, tree index, and SQLite shape", () => {
	it("indexes nested nodes with parentOf edges and attributes in SQLite", async () => {
		const { pathIndex, db, mirror } = await makeEnv();
		const root = makeTempDir();
		write(root, "README.md", "hello");
		write(root, "src/app.ts", "export const app = 1;\n");
		write(root, "src/util/format.ts", "export const format = 1;\n");

		const { space } = mirror.registerAndScanSpace({
			identifier: "tree-space",
			rootPath: root,
			autoWatch: false,
		});
		const tree = pathIndex.listTree({ space: space.tableId, path: "", depth: 2 });
		expect(tree.root.path).toBe("");
		expect(tree.root.kind).toBe("dir");
		expect(tree.nodes.map((node) => node.path)).toEqual([
			"",
			"README.md",
			"src",
			"src/app.ts",
			"src/util",
		]);
		expect(tree.nodes.find((node) => node.path === "src/app.ts")).toMatchObject({
			name: "app.ts",
			parentPath: "src",
			kind: "file",
			size: Buffer.byteLength("export const app = 1;\n"),
			contentHash: sha256("export const app = 1;\n"),
			lastWriter: null,
			lastWriteAt: null,
			depth: 2,
		});
		expect(tree.root.childCount).toBe(2);
		expect(tree.nodes.find((node) => node.path === "src")?.childCount).toBe(2);

		const rootNode = pathIndex.getNodeByPath(space.tableId, "");
		expect(rootNode?.path).toBe("");
		expect(rootNode?.name).toBe("");
		const appNode = pathIndex.getNodeByPath(space.tableId, "src/app.ts");
		expect(appNode).not.toBeNull();
		expect(appNode?.id).toBeTruthy();
		expect(pathIndex.getNodeByPath(space.tableId, "missing.ts")).toBeNull();

		const rawRoot = db
			.query<{ id: number; content: string; title: string }, [string, string]>(
				`SELECT id, content, title FROM nodes WHERE table_id = ? AND content = ?`,
			)
			.get(space.tableId, "");
		expect(rawRoot).toMatchObject({ content: "", title: "" });
		expect(rawRoot).toBeTruthy();

		const rawNodes = db
			.query<{ id: number; content: string; title: string }, [string]>(
				`SELECT id, content, title FROM nodes WHERE table_id = ? ORDER BY content`,
			)
			.all(space.tableId);
		expect(rawNodes.map((row) => row.content)).toEqual([
			"",
			"README.md",
			"src",
			"src/app.ts",
			"src/util",
			"src/util/format.ts",
		]);
		expect(rawNodes.find((row) => row.content === "src/app.ts")?.title).toBe("app.ts");

		const attributes = db
			.query<{ identifier: string }, [string]>(
				`SELECT identifier FROM attributes WHERE table_id = ? ORDER BY identifier`,
			)
			.all(space.tableId);
		expect(attributes.map((row) => row.identifier)).toEqual([
			"content_hash",
			"kind",
			"last_write_at",
			"last_writer",
			"mtime",
			"size",
		]);

		const values = db
			.query<{ identifier: string; value: string }, [string, string]>(
				`SELECT a.identifier, na.value
				 FROM node_attributes na
				 JOIN attributes a ON a.id = na.attribute_id
				 WHERE na.node_id = ? AND a.table_id = ?
				 ORDER BY a.identifier`,
			)
			.all(appNode?.id ?? "", space.tableId);
		const valueMap = Object.fromEntries(values.map((row) => [row.identifier, row.value]));
		expect(valueMap.kind).toBe("file");
		expect(Number(valueMap.size)).toBe(Buffer.byteLength("export const app = 1;\n"));
		expect(Number(valueMap.mtime)).toBeGreaterThan(0);
		expect(valueMap.content_hash).toBe(sha256("export const app = 1;\n"));
		expect(valueMap.last_writer).toBeUndefined();
		expect(valueMap.last_write_at).toBeUndefined();

		const relations = db
			.query<{ parent_content: string; child_content: string; rt: string }, [string]>(
				`SELECT p.content AS parent_content, c.content AS child_content, rt.identifier AS rt
				 FROM node_relations nr
				 JOIN nodes p ON p.id = nr.source_node_id
				 JOIN nodes c ON c.id = nr.target_node_id
				 JOIN relation_types rt ON rt.id = nr.relation_type_id
				 WHERE nr.table_id = ?
				 ORDER BY c.content`,
			)
			.all(space.tableId);
		expect(relations.every((row) => row.rt === "parentOf")).toBe(true);
		expect(relations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ parent_content: "", child_content: "README.md" }),
				expect.objectContaining({ parent_content: "", child_content: "src" }),
				expect.objectContaining({ parent_content: "src", child_content: "src/app.ts" }),
				expect.objectContaining({ parent_content: "src", child_content: "src/util" }),
			]),
		);

		const ancestors = pathIndex.getAncestors(space.tableId, "src/util/format.ts");
		expect(ancestors.map((node) => node.path)).toEqual(["", "src", "src/util"]);
		const descendants = pathIndex.getDescendants(space.tableId, "src");
		expect(descendants.map((node) => node.path)).toEqual([
			"src",
			"src/app.ts",
			"src/util",
			"src/util/format.ts",
		]);
		const allPaths = pathIndex.getDescendants(space.tableId, "");
		expect(allPaths).toHaveLength(6);
		expect(pathIndex.listIndexedPaths(space.tableId).map((node) => node.path)).toContain(
			"src/util/format.ts",
		);

		// lastWriter / lastWriteAt are stored only when provided.
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{
					op: "modified",
					path: "README.md",
					kind: "file",
					size: 5,
					mtime: 123,
					contentHash: sha256("hello"),
					lastWriter: "agent-1",
					lastWriteAt: "2030-01-01T00:00:00.000Z",
				},
			],
			{ emitEvents: false },
		);
		const updated = pathIndex.getNodeByPath(space.tableId, "README.md");
		expect(updated).toMatchObject({
			size: 5,
			mtime: 123,
			lastWriter: "agent-1",
			lastWriteAt: "2030-01-01T00:00:00.000Z",
		});

		expect(() => pathIndex.listTree({ space: "tree-space", path: "missing" })).toThrowError(
			PathNotFoundError,
		);
	});

	it("respects .gitignore, nested .gitignore, ignoreGlobs, .git, and maxHashBytes", async () => {
		const { pathIndex } = await makeEnv();
		const root = makeTempDir();
		write(root, ".git/config", "[core]\n");
		write(
			root,
			".gitignore",
			[
				"# root comment",
				"*.log",
				"!keep.log",
				"build/",
				"sub/anchored.txt",
				"\\#literal.txt",
				"",
			].join("\n"),
		);
		write(root, "sub/.gitignore", "*.tmp\n!important.tmp\n/only-here.txt\ndeep/**\n");
		write(root, "app.log", "ignored");
		write(root, "keep.log", "kept");
		write(root, "build/out.js", "ignored build");
		write(root, "#literal.txt", "ignored escaped hash");
		write(root, "# note.txt", "kept comment-like name");
		write(root, "sub/anchored.txt", "ignored anchored");
		write(root, "other/anchored.txt", "kept not anchored");
		write(root, "sub/temp.tmp", "ignored nested");
		write(root, "sub/important.tmp", "kept negated");
		write(root, "sub/only-here.txt", "ignored local");
		write(root, "sub/deep/a.txt", "ignored deep");
		write(root, "artifact.bak", "ignored glob");
		write(root, "generated/out.ts", "ignored glob");
		write(root, "visible.txt", "0123456789");

		const hashLimitedMirror = new SpaceMirror(pathIndex, {
			debounceMs: 10,
			maxHashBytes: 5,
		});
		mirrors.push(hashLimitedMirror);
		const { space, scan } = hashLimitedMirror.registerAndScanSpace({
			identifier: "ignore-space",
			rootPath: root,
			ignoreGlobs: ["*.bak", "generated/**"],
			autoWatch: false,
		});
		expect(scan.files).toBe(7);
		expect(scan.skipped).toBeGreaterThan(5);
		const indexed = pathIndex.listIndexedPaths(space.tableId).map((node) => node.path);
		for (const expected of [
			"",
			".gitignore",
			"keep.log",
			"# note.txt",
			"other/anchored.txt",
			"sub/.gitignore",
			"sub/important.tmp",
			"visible.txt",
		]) {
			expect(indexed).toContain(expected);
		}
		for (const forbidden of [
			".git",
			".git/config",
			"app.log",
			"build",
			"build/out.js",
			"#literal.txt",
			"sub/anchored.txt",
			"sub/temp.tmp",
			"sub/only-here.txt",
			"sub/deep/a.txt",
			"artifact.bak",
			"generated/out.ts",
		]) {
			expect(indexed).not.toContain(forbidden);
		}
		expect(pathIndex.getNodeByPath(space.tableId, "visible.txt")?.contentHash).toBe("");
		expect(pathIndex.getNodeByPath(space.tableId, "visible.txt")?.size).toBe(10);
	});

	it("reconciles deleted files on re-scan while preserving pending nodes", async () => {
		const { pathIndex, db, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		write(root, "keep.txt", "keep");
		write(root, "delete-me.txt", "bye");
		write(root, "dir/nested.txt", "nested");

		const { space } = mirror.registerAndScanSpace({
			identifier: "rescan-space",
			rootPath: root,
			autoWatch: false,
		});
		expect(pathIndex.getNodeByPath(space.tableId, "delete-me.txt")).not.toBeNull();

		// Simulate a pending path created by a later milestone (M2).
		const kindAttr = db
			.query<{ id: number }, [string, string]>(
				`SELECT id FROM attributes WHERE table_id = ? AND identifier = ?`,
			)
			.get(space.tableId, "kind");
		expect(kindAttr).toBeTruthy();
		const pendingResult = db.run(
			`INSERT INTO nodes (table_id, content, title) VALUES (?, ?, ?)`,
			[space.tableId, "planned/future.ts", "future.ts"],
		);
		const pendingNodeId = Number(pendingResult.lastInsertRowid);
		db.run(`INSERT INTO node_attributes (node_id, attribute_id, value) VALUES (?, ?, ?)`, [
			pendingNodeId,
			kindAttr?.id,
			"pending",
		]);

		unlinkSync(join(root, "delete-me.txt"));
		unlinkSync(join(root, "dir/nested.txt"));
		const { events } = collectEvents(bus);
		const scan = mirror.initialScan(space.identifier);
		expect(scan.status).toBe("completed");
		expect(pathIndex.getNodeByPath(space.tableId, "delete-me.txt")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "dir/nested.txt")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "keep.txt")).not.toBeNull();
		const pending = pathIndex.getNodeByPath(space.tableId, "planned/future.ts");
		expect(pending).toMatchObject({ kind: "pending", path: "planned/future.ts" });
		expect(events).toEqual([]);
	});

	it("rejects symlink escapes and outside-space paths", async () => {
		const { pathIndex, mirror } = await makeEnv();
		const root = makeTempDir();
		const outside = makeTempDir("agent-hub-outside-");
		const outsideFile = write(outside, "secret.txt", "secret");
		write(root, "inside.txt", "inside");
		symlinkSync(outsideFile, join(root, "link-file.txt"));
		symlinkSync(outside, join(root, "link-dir"));

		const { space } = mirror.registerAndScanSpace({
			identifier: "escape-space",
			rootPath: root,
			autoWatch: false,
		});
		const indexed = pathIndex.listIndexedPaths(space.tableId).map((node) => node.path);
		expect(indexed).toContain("inside.txt");
		expect(indexed).not.toContain("link-file.txt");
		expect(indexed).not.toContain("link-dir");
		expect(indexed).not.toContain("link-dir/secret.txt");

		expect(() =>
			mirror.resolveValidatedTreePath(space.identifier, "../outside"),
		).toThrowError(PathOutsideSpaceError);
		expect(() => mirror.resolveValidatedTreePath(space.identifier, outsideFile)).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() =>
			mirror.resolveValidatedTreePath(
				space.identifier,
				`${resolveCanonicalRoot(root)}2/a.txt`,
			),
		).toThrowError(PathOutsideSpaceError);
		expect(() => mirror.resolveValidatedTreePath(space.identifier, "link-file.txt")).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => mirror.resolveValidatedTreePath(space.identifier, "link-dir/secret.txt")).toThrowError(
			PathOutsideSpaceError,
		);
		expect(resolveContainedPath(root, "inside.txt")).toBe(join(resolveCanonicalRoot(root), "inside.txt"));
		expect(resolveContainedPath(root, "new/nested/file.txt")).toBe(
			join(resolveCanonicalRoot(root), "new/nested/file.txt"),
		);
		try {
			resolveContainedPath(root, "link-file.txt");
		} catch (error) {
			expect(error).toMatchObject({ code: "PATH_OUTSIDE_SPACE", statusCode: 400 });
		}
		expect(relativeFromRoot(resolveCanonicalRoot(root), join(resolveCanonicalRoot(root), "a"))).toBe("a");
		expect(() => resolveContainedPath(root, "../escape")).toThrowError(PathOutsideSpaceError);
		expect(() => resolveContainedPath(root, `${resolveCanonicalRoot(root)}2/x`)).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => mirror.resolveValidatedTreePath("missing-space", "a")).toThrowError(
			SpaceNotFoundError,
		);
	});

	it("rolls back the whole batch and drops events when a change fails", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		const { space } = mirror.registerAndScanSpace({
			identifier: "rollback-space",
			rootPath: root,
			autoWatch: false,
		});
		const { events, unsubscribe } = collectEvents(bus);
		expect(() =>
			pathIndex.applyMirrorChanges(
				space.tableId,
				[
					{
						op: "created",
						path: "good.txt",
						kind: "file",
						size: 1,
						mtime: 1,
						contentHash: "good",
					},
					{
						op: "created",
						path: "../escape.txt",
						kind: "file",
						size: 1,
						mtime: 1,
						contentHash: "bad",
					},
				],
				{ emitEvents: true },
			),
		).toThrowError(PathOutsideSpaceError);
		expect(events).toEqual([]);
		expect(pathIndex.getNodeByPath(space.tableId, "good.txt")).toBeNull();
		expect(pathIndex.listIndexedPaths(space.tableId).map((node) => node.path)).not.toContain(
			"../escape.txt",
		);

		// A valid batch emits only after commit.
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{
					op: "created",
					path: "good.txt",
					kind: "file",
					size: 1,
					mtime: 1,
					contentHash: "good",
				},
			],
			{ emitEvents: true },
		);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "path",
			op: "created",
			path: "good.txt",
			kind: "file",
			tableId: space.tableId,
			tableIdentifier: "rollback-space",
		});
		unsubscribe();
	});

	it("moves nodes while preserving IDs, including directory moves", async () => {
		const { pathIndex, mirror } = await makeEnv();
		const root = makeTempDir();
		const { space } = mirror.registerAndScanSpace({
			identifier: "move-space",
			rootPath: root,
			autoWatch: false,
		});
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{
					op: "created",
					path: "old/a.txt",
					kind: "file",
					size: 3,
					mtime: 1,
					contentHash: "abc",
				},
			],
			{ emitEvents: false },
		);
		const beforeFile = pathIndex.getNodeByPath(space.tableId, "old/a.txt");
		expect(beforeFile?.id).toBeTruthy();
		const beforeDir = pathIndex.getNodeByPath(space.tableId, "old");
		expect(beforeDir?.id).toBeTruthy();

		pathIndex.applyMirrorChanges(
			space.tableId,
			[{ op: "moved", fromPath: "old", path: "new", kind: "dir" }],
			{ emitEvents: false },
		);
		expect(pathIndex.getNodeByPath(space.tableId, "old")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "old/a.txt")).toBeNull();
		const afterDir = pathIndex.getNodeByPath(space.tableId, "new");
		const afterFile = pathIndex.getNodeByPath(space.tableId, "new/a.txt");
		expect(afterDir?.id).toBe(beforeDir?.id);
		expect(afterFile?.id).toBe(beforeFile?.id);
		expect(afterFile).toMatchObject({ path: "new/a.txt", name: "a.txt", kind: "file" });
		const parentOfNew = pathIndex.getAncestors(space.tableId, "new/a.txt").map((node) => node.path);
		expect(parentOfNew).toEqual(["", "new"]);
	});

	it("splits subtree reads into exact and range queries that use the content index (N-08)", async () => {
		const { pathIndex, db, mirror } = await makeEnv();
		const root = makeTempDir("agent-hub-n08-");
		write(root, "src/a.ts", "a");
		write(root, "src/b.ts", "b");
		write(root, "src2/c.ts", "c");
		const { space } = mirror.registerAndScanSpace({
			identifier: "n08-space",
			rootPath: root,
			autoWatch: false,
		});

		const rangePlan = db
			.query<{ detail: string }, [string, string, string]>(
				`EXPLAIN QUERY PLAN ${SUBTREE_NODE_RANGE_SQL}`,
			)
			.all(space.tableId, "src/", "src0")
			.map((row) => row.detail)
			.join("\n");
		expect(rangePlan).toMatch(
			/SEARCH nodes USING (?:COVERING )?INDEX .*\(table_id=\? AND content>\? AND content<\?\)/,
		);
		expect(rangePlan).not.toMatch(/\bSCAN nodes\b/);

		const exactPlan = db
			.query<{ detail: string }, [string, string]>(
				`EXPLAIN QUERY PLAN ${SUBTREE_NODE_EXACT_SQL}`,
			)
			.all(space.tableId, "src")
			.map((row) => row.detail)
			.join("\n");
		expect(exactPlan).toMatch(
			/SEARCH nodes USING (?:COVERING )?INDEX .*\(table_id=\? AND content=\?\)/,
		);
		expect(exactPlan).not.toMatch(/\bSCAN nodes\b/);

		expect(
			pathIndex
				.getDescendants(space.tableId, "src")
				.map((node) => node.path),
		).toEqual(["src", "src/a.ts", "src/b.ts"]);
	});

	it("ignores symlinked .gitignore files during scans and reconciliation (N-09)", async () => {
		const { pathIndex, mirror } = await makeEnv();
		const root = makeTempDir("agent-hub-n09-");
		const outside = makeTempDir("agent-hub-n09-outside-");
		write(outside, ".gitignore", "secret.txt\n");
		write(root, "keep.txt", "keep");
		write(root, "secret.txt", "secret");
		symlinkSync(join(outside, ".gitignore"), join(root, ".gitignore"));

		const { space } = mirror.registerAndScanSpace({
			identifier: "n09-space",
			rootPath: root,
			autoWatch: false,
		});
		expect(pathIndex.getNodeByPath(space.tableId, "keep.txt")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "secret.txt")).not.toBeNull();

		// A later edit through a symlinked nested .gitignore must also be ignored.
		const nested = "nested";
		write(root, `${nested}/visible.txt`, "visible");
		write(outside, "nested-ignore", "visible.txt\n");
		symlinkSync(
			join(outside, "nested-ignore"),
			join(root, nested, ".gitignore"),
		);
		mirror.initialScan(space.identifier);
		expect(
			pathIndex.getNodeByPath(space.tableId, `${nested}/visible.txt`),
		).not.toBeNull();
	});
});

describe("M1 filesystem mirror watcher", () => {
	it("watches real directories with debounce and emits created, write, deleted, and moved events", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		write(root, ".gitignore", "ignored.log\n");
		const { space } = mirror.registerAndScanSpace({
			identifier: "watch-space",
			rootPath: root,
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(40);

		const findEvent = (predicate: (event: WorkspaceEvent) => boolean) =>
			events.find(predicate);

		const createdPath = write(root, "created.txt", "create-content");
		const created = await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "path" &&
					event.op === "created" &&
					event.path === "created.txt",
			),
		);
		expect(created).toMatchObject({
			type: "path",
			op: "created",
			path: "created.txt",
			kind: "file",
			tableId: space.tableId,
			tableIdentifier: "watch-space",
		});
		expect(pathIndex.getNodeByPath(space.tableId, "created.txt")?.contentHash).toBe(
			sha256("create-content"),
		);
		expect(pathIndex.getNodeByPath(space.tableId, "created.txt")?.lastWriter).toBeNull();

		writeFileSync(createdPath, "modified-content-longer", "utf8");
		const writeEvent = await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "write" &&
					event.path === "created.txt" &&
					event.source === "watcher",
			),
		);
		expect(writeEvent).toMatchObject({
			type: "write",
			tableId: space.tableId,
			tableIdentifier: "watch-space",
			actorId: null,
			properties: ["*"],
			outcome: "ok",
			mode: null,
			holders: [],
			source: "watcher",
			path: "created.txt",
		});
		expect(
			writeEvent.type === "write" && typeof writeEvent.nodeId === "string",
		).toBe(true);
		expect(pathIndex.getNodeByPath(space.tableId, "created.txt")?.contentHash).toBe(
			sha256("modified-content-longer"),
		);
		expect(pathIndex.getNodeByPath(space.tableId, "created.txt")?.lastWriter).toBe(
			"unknown",
		);

		unlinkSync(createdPath);
		const deleted = await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "path" &&
					event.op === "deleted" &&
					event.path === "created.txt",
			),
		);
		expect(deleted).toMatchObject({ type: "path", op: "deleted", kind: "file" });
		expect(pathIndex.getNodeByPath(space.tableId, "created.txt")).toBeNull();

		const oldPath = write(root, "old.txt", "same-content-for-rename");
		await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "path" && event.op === "created" && event.path === "old.txt",
			),
		);
		const beforeMove = pathIndex.getNodeByPath(space.tableId, "old.txt");
		expect(beforeMove?.id).toBeTruthy();
		renameSync(oldPath, join(root, "new.txt"));
		const moved = await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "path" &&
					event.op === "moved" &&
					event.path === "new.txt",
			),
		);
		expect(moved).toMatchObject({
			type: "path",
			op: "moved",
			path: "new.txt",
			fromPath: "old.txt",
			kind: "file",
		});
		const afterMove = pathIndex.getNodeByPath(space.tableId, "new.txt");
		expect(afterMove?.id).toBe(beforeMove?.id);
		expect(pathIndex.getNodeByPath(space.tableId, "old.txt")).toBeNull();

		// Rapid mkdir + write is picked up recursively.
		mkdirSync(join(root, "fresh", "deep"), { recursive: true });
		writeFileSync(join(root, "fresh", "deep", "new.txt"), "fresh", "utf8");
		await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "path" &&
					event.op === "created" &&
					event.path === "fresh/deep/new.txt",
			),
		);
		expect(pathIndex.getNodeByPath(space.tableId, "fresh")?.kind).toBe("dir");
		expect(pathIndex.getNodeByPath(space.tableId, "fresh/deep")?.kind).toBe("dir");

		// Empty-file delete + create must never be paired as a move.
		const movedCountBeforeEmpty = events.filter(
			(event) => event.type === "path" && event.op === "moved",
		).length;
		write(root, "empty-old.txt", "");
		await waitFor(() =>
			findEvent(
				(event) =>
					event.type === "path" &&
					event.op === "created" &&
					event.path === "empty-old.txt",
			),
		);
		unlinkSync(join(root, "empty-old.txt"));
		write(root, "empty-new.txt", "");
		await waitFor(
			() =>
				findEvent(
					(event) =>
						event.type === "path" &&
						event.op === "created" &&
						event.path === "empty-new.txt",
				) &&
				findEvent(
					(event) =>
						event.type === "path" &&
						event.op === "deleted" &&
						event.path === "empty-old.txt",
				),
		);
		expect(
			events.filter((event) => event.type === "path" && event.op === "moved").length,
		).toBe(movedCountBeforeEmpty);

		// Ignored files never produce events or index entries.
		const eventCountBeforeIgnored = events.length;
		writeFileSync(join(root, "ignored.log"), "ignore me", "utf8");
		await sleep(220);
		expect(events.length).toBe(eventCountBeforeIgnored);
		expect(pathIndex.getNodeByPath(space.tableId, "ignored.log")).toBeNull();

		// .gitignore changes reload the rules.
		writeFileSync(join(root, ".gitignore"), "ignored.log\nadded-later.txt\n", "utf8");
		await sleep(160);
		writeFileSync(join(root, "added-later.txt"), "ignored after reload", "utf8");
		await sleep(220);
		expect(pathIndex.getNodeByPath(space.tableId, "added-later.txt")).toBeNull();

		unsubscribe();
	});

	it("marks watcher-detected modifications with lastWriter unknown and edits incrementally", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		write(root, "alpha.txt", "alpha-original");
		write(root, "beta.txt", "beta-original");
		const { space } = mirror.registerAndScanSpace({
			identifier: "writer-space",
			rootPath: root,
		});
		expect(pathIndex.getNodeByPath(space.tableId, "alpha.txt")?.lastWriter).toBeNull();
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(40);

		writeFileSync(join(root, "alpha.txt"), "alpha-modified-content", "utf8");
		const startedAt = Date.now();
		const writeEvent = await waitFor(() =>
			events.find(
				(event) =>
					event.type === "write" &&
					event.path === "alpha.txt" &&
					event.source === "watcher",
			),
		);
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(writeEvent).toMatchObject({
			type: "write",
			path: "alpha.txt",
			source: "watcher",
			actorId: null,
		});
		expect(pathIndex.getNodeByPath(space.tableId, "alpha.txt")).toMatchObject({
			contentHash: sha256("alpha-modified-content"),
			lastWriter: "unknown",
		});
		expect(pathIndex.getNodeByPath(space.tableId, "beta.txt")).toMatchObject({
			contentHash: sha256("beta-original"),
			lastWriter: null,
		});

		writeFileSync(join(root, "gamma.txt"), "gamma", "utf8");
		await waitFor(() =>
			events.find(
				(event) =>
					event.type === "path" &&
					event.op === "created" &&
					event.path === "gamma.txt",
			),
		);
		expect(pathIndex.getNodeByPath(space.tableId, "gamma.txt")?.lastWriter).toBeNull();
		unsubscribe();
	});

	it("ignores .git directory changes without indexing or emitting events", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		const { space } = mirror.registerAndScanSpace({
			identifier: "git-ignore-space",
			rootPath: root,
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(40);

		mkdirSync(join(root, ".git", "objects"), { recursive: true });
		writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
		writeFileSync(join(root, ".git", "objects", "blob"), "blob", "utf8");
		await sleep(220);
		expect(events).toEqual([]);
		expect(pathIndex.listIndexedPaths(space.tableId).map((node) => node.path)).toEqual([
			"",
		]);
		unsubscribe();
	});

	it("handles rapid mkdir + write in a new nested directory and directory renames", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		write(root, "old-one/nested/a.txt", "rename-content-a");
		write(root, "old-one/nested/b.txt", "rename-content-b");
		const { space } = mirror.registerAndScanSpace({
			identifier: "dir-watch-space",
			rootPath: root,
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(40);

		mkdirSync(join(root, "brand", "new", "deep"), { recursive: true });
		writeFileSync(
			join(root, "brand", "new", "deep", "file.txt"),
			"brand-new",
			"utf8",
		);
		await waitFor(() =>
			events.find(
				(event) =>
					event.type === "path" &&
					event.op === "created" &&
					event.path === "brand/new/deep/file.txt",
			),
		);
		expect(pathIndex.getNodeByPath(space.tableId, "brand")?.kind).toBe("dir");
		expect(pathIndex.getNodeByPath(space.tableId, "brand/new")?.kind).toBe("dir");
		expect(pathIndex.getNodeByPath(space.tableId, "brand/new/deep")?.kind).toBe(
			"dir",
		);
		expect(
			pathIndex.getNodeByPath(space.tableId, "brand/new/deep/file.txt")
				?.contentHash,
		).toBe(sha256("brand-new"));

		const beforeMoveA = pathIndex.getNodeByPath(space.tableId, "old-one/nested/a.txt");
		const beforeMoveB = pathIndex.getNodeByPath(space.tableId, "old-one/nested/b.txt");
		expect(beforeMoveA?.id).toBeTruthy();
		expect(beforeMoveB?.id).toBeTruthy();
		renameSync(join(root, "old-one"), join(root, "renamed-one"));
		const movedA = await waitFor(() =>
			events.find(
				(event) =>
					event.type === "path" &&
					event.op === "moved" &&
					event.path === "renamed-one/nested/a.txt" &&
					event.fromPath === "old-one/nested/a.txt",
			),
		);
		expect(movedA).toMatchObject({ kind: "file" });
		const movedB = await waitFor(() =>
			events.find(
				(event) =>
					event.type === "path" &&
					event.op === "moved" &&
					event.path === "renamed-one/nested/b.txt" &&
					event.fromPath === "old-one/nested/b.txt",
			),
		);
		expect(movedB).toMatchObject({ kind: "file" });
		expect(pathIndex.getNodeByPath(space.tableId, "old-one")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "old-one/nested/a.txt")).toBeNull();
		expect(
			pathIndex.getNodeByPath(space.tableId, "renamed-one/nested/a.txt")?.id,
		).toBe(beforeMoveA?.id);
		expect(
			pathIndex.getNodeByPath(space.tableId, "renamed-one/nested/b.txt")?.id,
		).toBe(beforeMoveB?.id);
		expect(
			pathIndex.getNodeByPath(space.tableId, "renamed-one/nested/b.txt")
				?.contentHash,
		).toBe(sha256("rename-content-b"));
		unsubscribe();
	});

	it("keeps directory and child claims and plans attached across a real filesystem rename (N-02)", async () => {
		const { container, pathIndex, mirror, bus } = await makeEnv();
		const occupancy = await container.resolve<PathOccupancyService>(
			CommonTokens.PATH_OCCUPANCY_SERVICE,
		);
		const root = makeTempDir("agent-hub-n02-watch-");
		write(root, "old/nested/a.ts", "payload-a");
		const { space } = mirror.registerAndScanSpace({
			identifier: "n02-watch-space",
			rootPath: root,
			mode: "enforce",
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(50);
		const beforeFile = pathIndex.getNodeByPath(
			space.tableId,
			"old/nested/a.ts",
		);
		expect(beforeFile?.id).toBeTruthy();
		const dirClaim = occupancy.claim({
			space,
			paths: ["old"],
			scope: "subtree",
			agentId: "agent-owner",
		}).claims[0];
		const fileClaim = occupancy.claim({
			space,
			paths: ["old/nested/a.ts"],
			agentId: "agent-owner",
		}).claims[0];
		const dirPlan = occupancy.plan({
			space,
			paths: ["old"],
			scope: "subtree",
			agentId: "agent-owner",
			planId: "plan-dir",
		}).plans[0];
		expect(dirClaim?.metadata?.path).toBe("old");
		expect(fileClaim?.metadata?.path).toBe("old/nested/a.ts");
		expect(dirPlan?.value?.path).toBe("old");

		renameSync(join(root, "old"), join(root, "new"));
		await waitFor(() =>
			events.find(
				(event) =>
					event.type === "path" &&
					event.op === "moved" &&
					event.path === "new/nested/a.ts" &&
					event.fromPath === "old/nested/a.ts",
			),
		);
		await waitFor(() =>
			pathIndex.getNodeByPath(space.tableId, "new/nested/a.ts"),
		);
		expect(pathIndex.getNodeByPath(space.tableId, "old")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "old/nested/a.ts")).toBeNull();
		expect(
			pathIndex.getNodeByPath(space.tableId, "new/nested/a.ts")?.id,
		).toBe(beforeFile?.id);

		const denied = occupancy.check({
			space,
			path: "new/nested/a.ts",
			agentId: "agent-check",
			op: "write",
		});
		expect(denied.decision).toBe("deny");
		expect(
			denied.report.violations.some(
				(violation) =>
					violation.path === "new" &&
					violation.holderId === "agent-owner",
			),
		).toBe(true);
		expect(
			occupancy.check({
				space,
				path: "old/nested/a.ts",
				agentId: "agent-check",
				op: "write",
			}).decision,
		).toBe("allow");
		const context = occupancy.context({ space, path: "new" });
		expect(
			context.activeClaims.some((claim) => claim.metadata?.path === "new"),
		).toBe(true);
		expect(
			context.plannedIntents.some((plan) => plan.value?.path === "new"),
		).toBe(true);
		unsubscribe();
	});

	it("reloads modified .gitignore via full reconciliation without spurious created events", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		write(root, ".gitignore", "*.log\n");
		write(root, "keep.txt", "keep");
		write(root, "will-ignore.txt", "will be ignored");
		const { space } = mirror.registerAndScanSpace({
			identifier: "ignore-reload-space",
			rootPath: root,
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(40);

		writeFileSync(
			join(root, ".gitignore"),
			"*.log\nwill-ignore.txt\nignored-now.txt\n",
			"utf8",
		);
		writeFileSync(join(root, "ignored-now.txt"), "ignored now", "utf8");
		await waitFor(() =>
			events.find(
				(event) =>
					event.type === "path" &&
					event.op === "deleted" &&
					event.path === "will-ignore.txt",
			),
		);
		await sleep(80);
		expect(
			events.some(
				(event) =>
					event.type === "path" &&
					event.op === "created" &&
					(event.path === "ignored-now.txt" || event.path === "will-ignore.txt"),
			),
		).toBe(false);
		expect(pathIndex.getNodeByPath(space.tableId, "will-ignore.txt")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "ignored-now.txt")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "keep.txt")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, ".gitignore")?.lastWriter).toBe(
			"unknown",
		);
		unsubscribe();
	});
});

describe("M1 HTTP hub routes", () => {
	function call(
		deps: { pathIndex: PathIndexService; mirror: SpaceMirror; events: WorkspaceEventBus },
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
	): Promise<Response | null> {
		const url = new URL(`http://localhost${path}`);
		const request = new Request(url, {
			method,
			signal,
			headers: body === undefined ? undefined : { "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return handleHubRoute(request, url, deps);
	}

	async function readJson(response: Response | null): Promise<{ status: number; body: Record<string, unknown> }> {
		if (!response) throw new Error("Expected a route response");
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	}

	it("registers spaces, lists spaces, and serves tree queries with error mapping", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const deps = { pathIndex, mirror, events: bus };
		const root = makeTempDir();
		write(root, "README.md", "root");
		write(root, "src/a.ts", "a");
		write(root, "src/deep/b.ts", "b");
		write(root, "other.txt", "o");

		const invalidRoot = await readJson(
			await call(deps, "POST", "/api/hub/spaces", {
				identifier: "bad",
				rootPath: join(root, "missing"),
			}),
		);
		expect(invalidRoot.status).toBe(400);
		expect(invalidRoot.body.code).toBe("VALIDATION_ERROR");

		const created = await readJson(
			await call(deps, "POST", "/api/hub/spaces", {
				identifier: "http-space",
				rootPath: root,
			}),
		);
		expect(created.status).toBe(201);
		expect(created.body.success).toBe(true);
		const data = created.body.data as {
			space: HubSpaceRecord;
			scanJobId: string;
			scan: { id: string; status: string; files: number; dirs: number };
		};
		expect(data.space.identifier).toBe("http-space");
		expect(data.scanJobId).toBe(data.scan.id);
		expect(data.scan).toMatchObject({ status: "completed", files: 4, dirs: 2 });

		const duplicate = await readJson(
			await call(deps, "POST", "/api/hub/spaces", {
				identifier: "http-space",
				rootPath: root,
			}),
		);
		expect(duplicate.status).toBe(409);
		expect(duplicate.body.code).toBe("SPACE_ALREADY_EXISTS");

		const spaces = await readJson(await call(deps, "GET", "/api/hub/spaces"));
		expect(spaces.status).toBe(200);
		expect((spaces.body.data as HubSpaceRecord[]).map((space) => space.identifier)).toEqual([
			"http-space",
		]);

		const rootTree = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=http-space"),
		);
		expect(rootTree.status).toBe(200);
		const rootData = rootTree.body.data as {
			space: HubSpaceRecord;
			path: string;
			depth: number;
			root: { path: string; depth: number };
			nodes: Array<{ path: string; depth: number }>;
		};
		expect(rootData.root.path).toBe("");
		expect(rootData.root.depth).toBe(0);
		expect(rootData.nodes.map((node) => node.path)).toEqual(
			expect.arrayContaining(["src", "src/a.ts", "src/deep/b.ts", "other.txt"]),
		);

		const shallowTree = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=http-space&path=src&depth=1"),
		);
		expect(shallowTree.status).toBe(200);
		const shallow = shallowTree.body.data as {
			path: string;
			depth: number;
			root: { path: string; depth: number };
			nodes: Array<{ path: string; depth: number }>;
		};
		expect(shallow.path).toBe("src");
		expect(shallow.depth).toBe(1);
		expect(shallow.root).toMatchObject({ path: "src", depth: 0 });
		expect(shallow.nodes.map((node) => [node.path, node.depth])).toEqual([
			["src", 0],
			["src/a.ts", 1],
			["src/deep", 1],
		]);

		const escaped = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=http-space&path=../escape"),
		);
		expect(escaped.status).toBe(400);
		expect(escaped.body.code).toBe("PATH_OUTSIDE_SPACE");

		const absolute = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=http-space&path=/etc/passwd"),
		);
		expect(absolute.status).toBe(400);
		expect(absolute.body.code).toBe("PATH_OUTSIDE_SPACE");

		const badDepth = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=http-space&depth=-1"),
		);
		expect(badDepth.status).toBe(400);
		expect(badDepth.body.code).toBe("VALIDATION_ERROR");

		const missingSpace = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=missing"),
		);
		expect(missingSpace.status).toBe(404);
		expect(missingSpace.body.code).toBe("SPACE_NOT_FOUND");

		const missingPath = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=http-space&path=not-indexed"),
		);
		expect(missingPath.status).toBe(404);
		expect(missingPath.body.code).toBe("PATH_NOT_FOUND");

		const symlinkRoot = makeTempDir();
		const outside = makeTempDir("agent-hub-route-outside-");
		const outsideFile = write(outside, "secret", "secret");
		symlinkSync(outsideFile, join(symlinkRoot, "escape.txt"));
		write(symlinkRoot, "ok.txt", "ok");
		const symlinkCreated = await readJson(
			await call(deps, "POST", "/api/hub/spaces", {
				identifier: "symlink-space",
				rootPath: symlinkRoot,
			}),
		);
		expect(symlinkCreated.status).toBe(201);
		const symlinkTree = await readJson(
			await call(deps, "GET", "/api/hub/tree?space=symlink-space&path=escape.txt"),
		);
		expect(symlinkTree.status).toBe(400);
		expect(symlinkTree.body.code).toBe("PATH_OUTSIDE_SPACE");
	});

	it("streams ready, path, and write events filtered by space", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const deps = { pathIndex, mirror, events: bus };
		const root = makeTempDir();
		const { space } = mirror.registerAndScanSpace({
			identifier: "sse-space",
			rootPath: root,
			autoWatch: false,
		});
		const otherRoot = makeTempDir();
		const { space: otherSpace } = mirror.registerAndScanSpace({
			identifier: "other-space",
			rootPath: otherRoot,
			autoWatch: false,
		});

		const abort = new AbortController();
		const url = new URL(
			`http://localhost/api/hub/events?space=sse-space`,
		);
		const response = await handleHubRoute(
			new Request(url, { signal: abort.signal }),
			url,
			deps,
		);
		expect(response?.status).toBe(200);
		expect(response?.headers.get("content-type")).toContain("text/event-stream");
		if (!response?.body) throw new Error("Expected SSE body");

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		async function nextFrame(): Promise<{ event?: string; data?: Record<string, unknown> }> {
			for (;;) {
				const end = buffer.indexOf("\n\n");
				if (end >= 0) {
					const raw = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					const frame: { event?: string; data?: Record<string, unknown> } = {};
					for (const line of raw.split("\n")) {
						if (line.startsWith("event: ")) frame.event = line.slice(7);
						if (line.startsWith("data: ")) {
							frame.data = JSON.parse(line.slice(6)) as Record<string, unknown>;
						}
					}
					if (frame.event) return frame;
					continue;
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("SSE stream ended unexpectedly");
				buffer += decoder.decode(value, { stream: true });
			}
		}

		const ready = await nextFrame();
		expect(ready).toMatchObject({
			event: "ready",
			data: { tableKeys: [space.tableId, "sse-space"] },
		});

		// Another space's events must be filtered out.
		bus.publish({
			type: "path",
			tableId: otherSpace.tableId,
			tableIdentifier: "other-space",
			op: "created",
			path: "filtered-out.txt",
			kind: "file",
		});
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{
					op: "created",
					path: "sse-created.txt",
					kind: "file",
					size: 3,
					mtime: 10,
					contentHash: "abc",
				},
			],
			{ emitEvents: true },
		);
		const pathFrame = await nextFrame();
		expect(pathFrame.event).toBe("path");
		expect(pathFrame.data).toMatchObject({
			op: "created",
			path: "sse-created.txt",
			kind: "file",
		});

		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{
					op: "modified",
					path: "sse-created.txt",
					kind: "file",
					size: 6,
					mtime: 11,
					contentHash: "abcdef",
				},
			],
			{ emitEvents: true },
		);
		const writeFrame = await nextFrame();
		expect(writeFrame.event).toBe("write");
		expect(writeFrame.data).toMatchObject({
			source: "watcher",
			path: "sse-created.txt",
			actorId: null,
			outcome: "ok",
		});

		abort.abort();
		await reader.cancel().catch(() => {});
		await sleep(10);

		const missingSpace = await readJson(
			await call(deps, "GET", "/api/hub/events?space=unknown"),
		);
		expect(missingSpace.status).toBe(404);
		expect(missingSpace.body.code).toBe("SPACE_NOT_FOUND");
	});
});

describe("M1 access control classification", () => {
	it("requires admin for POST /api/hub/spaces and table scope for space query/body", async () => {
		const control = AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				admin: { id: "admin", role: "admin", tableIds: ["*"] },
				readerX: { id: "reader-x", role: "reader", tableIds: ["X"] },
				writerX: { id: "writer-x", role: "writer", tableIds: ["X"] },
				readerY: { id: "reader-y", role: "reader", tableIds: ["Y"] },
			}),
		});

		const postSpacesReader = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/spaces", {
				method: "POST",
				headers: { Authorization: "Bearer readerX", "Content-Type": "application/json" },
				body: JSON.stringify({ identifier: "X", rootPath: "/tmp/x" }),
			}),
		);
		expect(postSpacesReader).toMatchObject({ allowed: false, status: 403, code: "forbidden" });

		const postSpacesWriter = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/spaces", {
				method: "POST",
				headers: { Authorization: "Bearer writerX", "Content-Type": "application/json" },
				body: JSON.stringify({ identifier: "X", rootPath: "/tmp/x" }),
			}),
		);
		expect(postSpacesWriter).toMatchObject({ allowed: false, status: 403, code: "forbidden" });

		const postSpacesAdmin = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/spaces", {
				method: "POST",
				headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
				body: JSON.stringify({ identifier: "X", rootPath: "/tmp/x" }),
			}),
		);
		expect(postSpacesAdmin.allowed).toBe(true);

		const treeOwn = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/tree?space=X", {
				headers: { Authorization: "Bearer readerX" },
			}),
		);
		expect(treeOwn.allowed).toBe(true);
		const treeOther = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/tree?space=Y", {
				headers: { Authorization: "Bearer readerX" },
			}),
		);
		expect(treeOther).toEqual({ allowed: false, status: 404, code: "not_found" });

		const eventsOwn = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/events?space=X", {
				headers: { Authorization: "Bearer readerX" },
			}),
		);
		expect(eventsOwn.allowed).toBe(true);
		const eventsOther = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/events?space=Y", {
				headers: { Authorization: "Bearer readerX" },
			}),
		);
		expect(eventsOther).toEqual({ allowed: false, status: 404, code: "not_found" });

		const bodySpaceOwn = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/plan", {
				method: "POST",
				headers: { Authorization: "Bearer writerX", "Content-Type": "application/json" },
				body: JSON.stringify({ space: "X", paths: ["a.txt"], agentId: "agent" }),
			}),
		);
		expect(bodySpaceOwn.allowed).toBe(true);
		const bodySpaceOther = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/plan", {
				method: "POST",
				headers: { Authorization: "Bearer writerX", "Content-Type": "application/json" },
				body: JSON.stringify({ space: "Y", paths: ["a.txt"], agentId: "agent" }),
			}),
		);
		expect(bodySpaceOther).toEqual({ allowed: false, status: 404, code: "not_found" });

		expect(
			await authorizeExternalRequest(
				control,
				new Request("http://localhost/api/hub/tree?space=Y", {
					headers: { Authorization: "Bearer readerY" },
				}),
			),
		).toMatchObject({ allowed: true });
	});
});

describe("M1 portability and lifecycle", () => {
	it("keeps the portable hub modules free of node:* imports and SpaceMirror out of hub/index", () => {
		const files = [
			"src/application/hub/PathNormalization.ts",
			"src/application/hub/IgnoreMatcher.ts",
			"src/application/hub/PathIndexService.ts",
			"src/presentation/http/routes/HubRoutes.ts",
		];
		for (const file of files) {
			const source = readFileSync(join(process.cwd(), file), "utf8");
			expect(source).not.toMatch(/from\s+["']node:/);
			expect(source).not.toMatch(/import\s*\(\s*["']node:/);
		}
		const indexSource = readFileSync(
			join(process.cwd(), "src/application/hub/index.ts"),
			"utf8",
		);
		expect(indexSource).not.toContain("SpaceMirror");
		expect(indexSource).toContain("PathIndexService");
		expect(indexSource).toContain("PathNormalization");
		expect(indexSource).toContain("IgnoreMatcher");
	});

	it("closes watchers and timers cleanly through close(), dispose(), and container.dispose()", async () => {
		const { container, pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir();
		const { space } = mirror.registerAndScanSpace({
			identifier: "lifecycle-space",
			rootPath: root,
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(30);
		mirror.close();
		mirror.close();
		mirror.dispose();
		writeFileSync(join(root, "after-close.txt"), "after close", "utf8");
		await sleep(100);
		expect(events).toEqual([]);
		expect(pathIndex.getNodeByPath(space.tableId, "after-close.txt")).toBeNull();
		unsubscribe();

		const containerRoot = makeTempDir();
		const containerMirror = await container.resolve<SpaceMirror>(
			CommonTokens.SPACE_MIRROR_SERVICE,
		);
		expect(containerMirror).toBeTruthy();
		const otherContainer = await createTestContainer();
		containers.push(otherContainer);
		const otherMirror = await otherContainer.resolve<SpaceMirror>(
			CommonTokens.SPACE_MIRROR_SERVICE,
		);
		const otherBus = await otherContainer.resolve<WorkspaceEventBus>(
			CommonTokens.WORKSPACE_EVENT_BUS,
		);
		const registered = otherMirror.registerAndScanSpace({
			identifier: "dispose-space",
			rootPath: containerRoot,
		});
		expect(pathIndex).toBeTruthy();
		expect(registered.space.identifier).toBe("dispose-space");
		const seen: WorkspaceEvent[] = [];
		const stop = otherBus.subscribe((event) => seen.push(event));
		await otherContainer.dispose();
		writeFileSync(join(containerRoot, "after-dispose.txt"), "after dispose", "utf8");
		await sleep(100);
		expect(seen).toEqual([]);
		stop();

		expect(existsSync(containerRoot)).toBe(true);
	});
});

describe("M1 P0/P1 regressions (F-01, F-02)", () => {
	it("rejects a space root replaced by a symlink across all mirror containment entry points (F-01)", async () => {
		const { mirror, pathIndex } = await makeEnv();
		const parent = makeTempDir("agent-hub-f01-");
		const spaceRoot = join(parent, "space");
		const movedOrig = join(parent, "space-orig");
		const outside = join(parent, "outside");
		mkdirSync(spaceRoot, { recursive: true });
		mkdirSync(outside, { recursive: true });
		write(spaceRoot, "inside.md", "# Inside\n");
		write(outside, "secret.md", "# Outside Secret\n");

		const { space } = mirror.registerAndScanSpace({
			identifier: "f01-space",
			rootPath: spaceRoot,
			autoWatch: false,
		});
		const canonicalSpaceRoot = space.rootPath;

		renameSync(canonicalSpaceRoot, movedOrig);
		symlinkSync(outside, canonicalSpaceRoot);

		expect(() =>
			resolveContainedPath(canonicalSpaceRoot, "secret.md"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			resolveContainedPath(`${canonicalSpaceRoot}/`, "secret.md"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			mirror.resolveValidatedTreePath(space, "secret.md"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			mirror.resolveSpaceForValidatedPath(join(canonicalSpaceRoot, "secret.md")),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			mirror.extractAnchors(space, "secret.md"),
		).toThrowError(PathOutsideSpaceError);
		expect(() => mirror.initialScan(space.identifier)).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => mirror.startWatching(space.identifier)).toThrowError(
			PathOutsideSpaceError,
		);
		expect(pathIndex.getNodeByPath(space.tableId, "secret.md")).toBeNull();
	});

	it("keeps SQLite subtree lookup, delete, and move case-sensitive and wildcard-safe (F-02)", async () => {
		const { pathIndex } = await makeEnv();
		const root = makeTempDir("agent-hub-f02-");
		const space = pathIndex.createSpace({
			identifier: "f02-space",
			rootPath: resolveCanonicalRoot(root),
		});
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "created", path: "src", kind: "dir" },
				{ op: "created", path: "src/a.ts", kind: "file", size: 1, mtime: 1 },
				{ op: "created", path: "SRC", kind: "dir" },
				{ op: "created", path: "SRC/b.ts", kind: "file", size: 2, mtime: 1 },
				{ op: "created", path: "src0", kind: "dir" },
				{ op: "created", path: "src0/c.ts", kind: "file", size: 3, mtime: 1 },
				{ op: "created", path: "a%b_c", kind: "dir" },
				{ op: "created", path: "a%b_c/real.ts", kind: "file", size: 4, mtime: 1 },
				{ op: "created", path: "aXbYc", kind: "dir" },
				{ op: "created", path: "aXbYc/other.ts", kind: "file", size: 5, mtime: 1 },
			],
			{ emitEvents: false },
		);

		expect(
			pathIndex.getDescendants(space.tableId, "src").map((node) => node.path),
		).toEqual(["src", "src/a.ts"]);
		expect(
			pathIndex.listTree({ space, path: "src", depth: 5 }).nodes.map((node) => node.path),
		).toEqual(["src", "src/a.ts"]);
		expect(
			pathIndex.getDescendants(space.tableId, "a%b_c").map((node) => node.path),
		).toEqual(["a%b_c", "a%b_c/real.ts"]);

		pathIndex.applyMirrorChanges(
			space.tableId,
			[{ op: "moved", fromPath: "src", path: "moved", kind: "dir" }],
			{ emitEvents: false },
		);
		expect(pathIndex.getNodeByPath(space.tableId, "moved/a.ts")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "SRC/b.ts")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "src0/c.ts")).not.toBeNull();

		pathIndex.applyMirrorChanges(
			space.tableId,
			[{ op: "deleted", path: "moved" }],
			{ emitEvents: false },
		);
		expect(pathIndex.getNodeByPath(space.tableId, "moved/a.ts")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "SRC/b.ts")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "src0/c.ts")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "a%b_c/real.ts")).not.toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "aXbYc/other.ts")).not.toBeNull();
	});
});

describe("M1 final polish regressions (R-01, R-07)", () => {
	it("persists root aliases and rejects in-root and escaping symlinks after restart, including fallback aliases (R-01)", async () => {
		const { db, mirror } = await makeEnv();
		const realParent = makeTempDir("agent-hub-r01-real-");
		const spaceRoot = join(realParent, "space");
		mkdirSync(spaceRoot, { recursive: true });
		const outside = makeTempDir("agent-hub-r01-outside-");
		const outsideFile = write(outside, "secret.txt", "secret");
		write(spaceRoot, "target.txt", "target");
		write(spaceRoot, "nested/inside.txt", "inside");
		symlinkSync("target.txt", join(spaceRoot, "inside-link.txt"));
		symlinkSync(outsideFile, join(spaceRoot, "escape-link.txt"));
		symlinkSync("nested", join(spaceRoot, "inside-dir-link"));
		symlinkSync(outside, join(spaceRoot, "escape-dir-link"));

		const aliasParent = join(
			makeTempDir("agent-hub-r01-alias-"),
			"parent",
		);
		symlinkSync(realParent, aliasParent);
		const aliasSpaceRoot = join(aliasParent, "space");

		const { space } = mirror.registerAndScanSpace({
			identifier: "r01-alias-space",
			rootPath: aliasSpaceRoot,
			autoWatch: false,
		});
		expect(space.rootPath).toBe(resolveCanonicalRoot(spaceRoot));
		expect(space.rootPath).not.toBe(aliasSpaceRoot);

		const freshIndex = new PathIndexService(db);
		const freshMirror = new SpaceMirror(freshIndex, { debounceMs: 25 });
		mirrors.push(freshMirror);
		const restartedSpace = freshIndex.requireSpace(space.identifier);
		expect(restartedSpace.rootPath).toBe(space.rootPath);
		expect(
			freshIndex.resolveSpaceForPath(join(aliasSpaceRoot, "target.txt"))
				?.identifier,
		).toBe(space.identifier);
		expect(
			freshIndex.resolveRelativePath(
				restartedSpace,
				join(aliasSpaceRoot, "target.txt"),
			),
		).toBe("target.txt");
		expect(
			freshMirror.resolveSpaceForValidatedPath(
				join(aliasSpaceRoot, "target.txt"),
			),
		).toMatchObject({
			space: { identifier: space.identifier },
			path: "target.txt",
		});

		const symlinkPaths = [
			"inside-link.txt",
			"escape-link.txt",
			"inside-dir-link",
			"escape-dir-link",
			"inside-dir-link/inside.txt",
			"escape-dir-link/secret.txt",
		];
		for (const relPath of symlinkPaths) {
			expect(() =>
				freshMirror.resolveSpaceForValidatedPath(
					join(aliasSpaceRoot, relPath),
				),
			).toThrowError(PathOutsideSpaceError);
		}

		const fallbackAliasParent = join(
			makeTempDir("agent-hub-r01-fallback-"),
			"parent",
		);
		symlinkSync(realParent, fallbackAliasParent);
		const fallbackAliasRoot = join(fallbackAliasParent, "space");
		expect(
			freshMirror.resolveSpaceForValidatedPath(
				join(fallbackAliasRoot, "target.txt"),
			),
		).toMatchObject({
			space: { identifier: space.identifier },
			path: "target.txt",
		});
		for (const relPath of symlinkPaths) {
			expect(() =>
				freshMirror.resolveSpaceForValidatedPath(
					join(fallbackAliasRoot, relPath),
				),
			).toThrowError(PathOutsideSpaceError);
		}
	});

	it("cleans up the watcher when startWatching reconcile fails (R-07)", async () => {
		const { db, mirror } = await makeEnv();
		const root = makeTempDir("agent-hub-r07-");
		write(root, "existing.txt", "existing");
		const { space } = mirror.registerAndScanSpace({
			identifier: "r07-space",
			rootPath: root,
			autoWatch: false,
		});
		write(root, "added.txt", "added");
		db.run(`DELETE FROM relation_types WHERE identifier = 'parentOf'`);

		expect(() =>
			mirror.startWatching(space.identifier, { reconcile: true }),
		).toThrowError(/parentOf relation type is missing/);
		expect(mirror.getWatcherStats()).toEqual({
			watchedSpaces: 0,
			activeOsWatchers: 0,
			reusedWatchers: 0,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});
	});
});

describe("M1 Wave 1 regressions (F-11, F-13)", () => {
	it("closes symlink check-then-read races with O_NOFOLLOW and regular-file checks (F-13)", async () => {
		const root = makeTempDir("agent-hub-f13-");
		const outside = makeTempDir("agent-hub-f13-outside-");
		const content = "# Hello\n\nbody";
		const regular = write(root, "note.md", content);
		const outsideFile = write(outside, "secret.md", "# Secret\n\nbody");
		const outsideLink = join(root, "outside-link.md");
		const insideLink = join(root, "inside-link.md");
		const folder = join(root, "folder");
		symlinkSync(outsideFile, outsideLink);
		symlinkSync(regular, insideLink);
		mkdirSync(folder);

		const read = readRegularFileNoFollow(regular, 1024);
		expect(read).toMatchObject({
			ok: true,
			size: Buffer.byteLength(content, "utf8"),
		});
		if (read.ok) {
			expect(read.content?.toString("utf8")).toBe(content);
		}
		expect(readRegularFileNoFollow(outsideLink, 1024)).toEqual({
			ok: false,
			reason: "symlink",
		});
		expect(readRegularFileNoFollow(insideLink, 1024)).toEqual({
			ok: false,
			reason: "symlink",
		});
		expect(readRegularFileNoFollow(folder, 1024)).toEqual({
			ok: false,
			reason: "not-regular",
		});
		expect(readRegularFileNoFollow(join(root, "missing.md"), 1024)).toEqual({
			ok: false,
			reason: "missing",
		});
		expect(hashFile(outsideLink)).toBe("");
		expect(hashFile(regular)).toBe(sha256(content));

		const oversized = write(root, "oversized.md", "0123456789");
		expect(readRegularFileNoFollow(oversized, 5)).toMatchObject({
			ok: true,
			size: 10,
			content: null,
		});

		const { mirror, pathIndex } = await makeEnv();
		const { space } = mirror.registerAndScanSpace({
			identifier: "f13-space",
			rootPath: root,
			autoWatch: false,
		});
		expect(mirror.extractAnchors(space, "inside-link.md")).toEqual([]);
		expect(mirror.extractAnchors(space, "note.md").map((a) => a.name)).toEqual([
			"md:hello",
		]);
		expect(pathIndex.getNodeByPath(space.tableId, "outside-link.md")).toBeNull();
	});

	it("reads zero-byte and bounded files without the 64 KiB buffer allocation (readFdUpTo)", () => {
		const root = makeTempDir("agent-hub-readfd-");
		const outside = makeTempDir("agent-hub-readfd-outside-");
		const empty = write(root, "empty.bin", "");
		const smallContent = "small-file-content";
		const small = write(root, "small.bin", smallContent);
		const exactContent = "0123456789";
		const exact = write(root, "exact.bin", exactContent);
		const over = write(root, "over.bin", `${exactContent}!`);
		const outsideFile = write(outside, "secret.txt", "secret");
		const link = join(root, "link.bin");
		symlinkSync(outsideFile, link);
		const dir = join(root, "folder");
		mkdirSync(dir);

		const emptyRead = readRegularFileNoFollow(empty, 0);
		expect(emptyRead).toMatchObject({ ok: true, size: 0 });
		if (!emptyRead.ok) throw new Error("Expected empty file read to succeed");
		expect(Buffer.isBuffer(emptyRead.content)).toBe(true);
		expect(emptyRead.content?.length).toBe(0);

		const smallRead = readRegularFileNoFollow(small, 1024);
		expect(smallRead).toMatchObject({
			ok: true,
			size: Buffer.byteLength(smallContent),
		});
		if (!smallRead.ok) throw new Error("Expected small file read to succeed");
		expect(smallRead.content?.toString("utf8")).toBe(smallContent);

		const exactRead = readRegularFileNoFollow(
			exact,
			Buffer.byteLength(exactContent),
		);
		expect(exactRead).toMatchObject({
			ok: true,
			size: Buffer.byteLength(exactContent),
		});
		if (!exactRead.ok) throw new Error("Expected exact-limit read to succeed");
		expect(exactRead.content?.toString("utf8")).toBe(exactContent);

		expect(
			readRegularFileNoFollow(over, Buffer.byteLength(exactContent)),
		).toMatchObject({
			ok: true,
			size: Buffer.byteLength(exactContent) + 1,
			content: null,
		});
		expect(readRegularFileNoFollow(join(root, "missing.bin"), 10)).toEqual({
			ok: false,
			reason: "missing",
		});
		expect(readRegularFileNoFollow(dir, 10)).toEqual({
			ok: false,
			reason: "not-regular",
		});
		expect(readRegularFileNoFollow(link, 10)).toEqual({
			ok: false,
			reason: "symlink",
		});
	});

	it("removes indexed nodes and subtrees when a watcher candidate becomes a symlink (F-11)", async () => {
		const { pathIndex, mirror, bus } = await makeEnv();
		const root = makeTempDir("agent-hub-f11-symlink-");
		write(root, "file.txt", "file");
		write(root, "dir/child.txt", "child");
		const { space } = mirror.registerAndScanSpace({
			identifier: "f11-symlink-space",
			rootPath: root,
		});
		const { events, unsubscribe } = collectEvents(bus);
		await sleep(40);

		const outside = makeTempDir("agent-hub-f11-outside-");
		const outsideFile = write(outside, "target.txt", "target");
		rmSync(join(root, "file.txt"));
		symlinkSync(outsideFile, join(root, "file.txt"));
		await waitFor(
			() =>
				pathIndex.getNodeByPath(space.tableId, "file.txt") === null &&
				events.some(
					(event) =>
						event.type === "path" &&
						event.op === "deleted" &&
						event.path === "file.txt",
				),
		);

		rmSync(join(root, "dir"), { recursive: true, force: true });
		symlinkSync(outside, join(root, "dir"));
		await waitFor(
			() =>
				pathIndex.getNodeByPath(space.tableId, "dir") === null &&
				pathIndex.getNodeByPath(space.tableId, "dir/child.txt") === null,
		);
		unsubscribe();
	});

	it("removes stale non-pending descendants when a directory becomes a file and preserves pending nodes (F-11)", async () => {
		const { pathIndex } = await makeEnv();
		const root = makeTempDir("agent-hub-f11-dirfile-");
		write(root, "folder/child.txt", "child");
		const space = pathIndex.createSpace({
			identifier: "f11-dirfile-space",
			rootPath: resolveCanonicalRoot(root),
		});
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "created", path: "folder", kind: "dir" },
				{ op: "created", path: "folder/child.txt", kind: "file", size: 5, mtime: 1 },
				{ op: "created", path: "Folder", kind: "dir" },
				{ op: "created", path: "Folder/keep.txt", kind: "file", size: 4, mtime: 1 },
			],
			{ emitEvents: false },
		);
		pathIndex.ensurePendingNode(space.tableId, "folder/future.ts");
		pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{
					op: "created",
					path: "folder",
					kind: "file",
					size: 8,
					mtime: 2,
					contentHash: "filehash",
				},
			],
			{ emitEvents: false },
		);
		expect(pathIndex.getNodeByPath(space.tableId, "folder")).toMatchObject({
			kind: "file",
			contentHash: "filehash",
		});
		expect(pathIndex.getNodeByPath(space.tableId, "folder/child.txt")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "folder/future.ts")?.kind).toBe(
			"pending",
		);
		expect(pathIndex.getNodeByPath(space.tableId, "Folder/keep.txt")).not.toBeNull();
	});
});
