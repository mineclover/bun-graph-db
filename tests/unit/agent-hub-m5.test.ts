import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ExtractedAnchor,
	extractAnchorsFromContent,
	normalizeAnchorName,
} from "@/application/hub/AnchorExtractor.js";
import { HubValidationError } from "@/application/hub/PathNormalization.js";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type {
	AgentWorkspaceCrdtService,
	WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
} from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "@/presentation/http/routes/HubRoutes.js";
import { McpHttpServer } from "@/mcp/http-server/McpHttpServer.js";
import { sha256Hex } from "@/shared/utils/portableHash.js";

const T0 = "2026-12-20T00:00:00.000Z";
const T1 = "2026-12-20T00:01:00.000Z";

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];

function makeTempDir(prefix = "agent-hub-m5-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function writeFile(root: string, rel: string, content: string): string {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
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
		await sleep(20);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	concurrency: RowConcurrencyService;
	workspace: AgentWorkspaceCrdtService;
	occupancy: PathOccupancyService;
}

async function makeEnv(): Promise<TestEnv> {
	const container = await createTestContainer();
	containers.push(container);
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const pathIndex = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const bus = await container.resolve<WorkspaceEventBus>(
		CommonTokens.WORKSPACE_EVENT_BUS,
	);
	const concurrency = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 20, occupancy });
	mirrors.push(mirror);
	return {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		concurrency,
		workspace,
		occupancy,
	};
}

/**
 * macOS FSEvents streams opened when child watchers are promoted after the
 * owner root closes need a short warm-up before they deliver the first event.
 * Probe with a scratch file (retrying with fresh content if the initial event
 * lands before the stream is ready) until the promoted space observes it.
 */
async function waitForPromotedWatcher(
	env: TestEnv,
	space: HubSpaceRecord,
	root: string,
	probeName = "watcher-probe.md",
): Promise<void> {
	const probePath = join(root, probeName);
	const deadline = Date.now() + 5_000;
	let attempt = 0;
	while (Date.now() < deadline) {
		attempt += 1;
		const content = `# watcher probe ${attempt}\n`;
		writeFileSync(probePath, content, "utf8");
		const expectedHash = sha256Hex(content);
		const attemptDeadline = Date.now() + 350;
		while (Date.now() < attemptDeadline) {
			if (
				env.pathIndex.getNodeByPath(space.tableId, probeName)?.contentHash ===
				expectedHash
			) {
				return;
			}
			await sleep(15);
		}
		await sleep(40);
	}
	throw new Error(
		`Timed out waiting for promoted watcher on '${space.identifier}'`,
	);
}

interface SpaceOptions {
	identifier?: string;
	mode?: "advisory" | "enforce";
	requireLease?: boolean;
	ignoreGlobs?: readonly string[];
}

function registerSpace(
	env: TestEnv,
	root: string,
	files: Record<string, string>,
	options: SpaceOptions = {},
): HubSpaceRecord {
	for (const [rel, content] of Object.entries(files)) {
		writeFile(root, rel, content);
	}
	const { space } = env.mirror.registerAndScanSpace({
		identifier: options.identifier ?? "hub-space",
		rootPath: root,
		mode: options.mode,
		ignoreGlobs: options.ignoreGlobs,
		requireLease: options.requireLease,
		autoWatch: false,
	});
	return space;
}

function depsFor(env: TestEnv): HubRouteDependencies {
	return {
		pathIndex: env.pathIndex,
		mirror: env.mirror,
		events: env.bus,
		occupancy: env.occupancy,
	};
}

async function call(
	deps: HubRouteDependencies,
	method: string,
	url: string,
	body?: unknown,
): Promise<Response | null> {
	return handleHubRoute(
		new Request(`http://localhost${url}`, {
			method,
			headers:
				body !== undefined
					? { "Content-Type": "application/json" }
					: undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		}),
		new URL(`http://localhost${url}`),
		deps,
	);
}

async function readJson(
	response: Response | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (!response) throw new Error("Expected a route response");
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function collectEvents(bus: WorkspaceEventBus): {
	events: WorkspaceEvent[];
	unsubscribe: () => void;
} {
	const events: WorkspaceEvent[] = [];
	const unsubscribe = bus.subscribe((event) => events.push(event));
	return { events, unsubscribe };
}

function anchorsByName(
	anchors: readonly ExtractedAnchor[],
): Map<string, ExtractedAnchor> {
	return new Map(anchors.map((anchor) => [anchor.name, anchor]));
}

function snapshotMap(
	anchors: readonly ExtractedAnchor[],
	names: readonly string[],
): Record<string, string> {
	const map = new Map(anchors.map((anchor) => [anchor.name, anchor.contentHash]));
	const result: Record<string, string> = {};
	for (const name of names) {
		result[name] = map.get(name) ?? "";
	}
	return result;
}

function findClaim(
	workspace: AgentWorkspaceCrdtService,
	space: HubSpaceRecord,
	claimId: string,
	nowIso = T1,
): WorkspaceClaimRecord {
	const claim = workspace
		.listClaims({ tableId: space.tableId, nowIso })
		.find((candidate) => candidate.claimId === claimId);
	if (!claim) throw new Error(`Claim not found: ${claimId}`);
	return claim;
}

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

describe("M5 anchor extraction", () => {
	it("extracts Markdown ATX headings with Unicode slugs, ignores fenced blocks, disambiguates duplicates, and fingerprints section bodies", () => {
		const markdown = [
			"# Intro",
			"",
			"Welcome   to",
			"the **hub**.",
			"",
			"```md",
			"# Not a heading in a fence",
			"```",
			"",
			"# 한글 제목",
			"",
			"본문 내용입니다.",
			"",
			"# Duplicate",
			"first section",
			"# Duplicate",
			"second section",
			"# Duplicate",
			"third section",
			"",
			"~~~",
			"# Also not a heading",
			"~~~",
			"",
			"# Empty",
			"",
			"# Tail",
			"tail body",
		].join("\n");
		const anchors = extractAnchorsFromContent("docs/guide.md", markdown);
		expect(anchors.map((anchor) => anchor.name)).toEqual([
			"md:intro",
			"md:한글-제목",
			"md:duplicate",
			"md:duplicate-2",
			"md:duplicate-3",
			"md:empty",
			"md:tail",
		]);
		expect(anchors.every((anchor) => anchor.kind === "heading")).toBe(true);
		expect(anchors[0]?.raw).toBe("Intro");
		expect(anchors[1]?.raw).toBe("한글 제목");
		const byName = anchorsByName(anchors);
		expect(byName.get("md:intro")?.contentHash).toBe(
			sha256Hex("Welcome to the **hub**. ```md # Not a heading in a fence ```"),
		);
		// An empty section body has no fingerprint and must not be paired on rename.
		expect(byName.get("md:empty")?.contentHash).toBe("");
		expect(byName.get("md:tail")?.contentHash).toBe(sha256Hex("tail body"));

		// Renaming the heading while preserving the section body keeps the hash.
		const renamed = extractAnchorsFromContent(
			"docs/guide.md",
			"# Overview\n\nWelcome   to\nthe **hub**.\n\n```md\n# Not a heading in a fence\n```\n\n# Tail\n\ntail body",
		);
		const renamedByName = anchorsByName(renamed);
		expect(renamedByName.get("md:overview")?.contentHash).toBe(
			byName.get("md:intro")?.contentHash,
		);
		// Headings of the same or higher level end a section; lower levels stay inside.
		const nested = extractAnchorsFromContent(
			"docs/nested.markdown",
			"# Parent\n\nparent body\n\n## Child\n\nchild body\n\n# Next\n\nnext body",
		);
		const nestedByName = anchorsByName(nested);
		expect(nestedByName.get("md:parent")?.contentHash).toBe(
			sha256Hex("parent body ## Child child body"),
		);
		expect(nestedByName.get("md:child")?.contentHash).toBe(
			sha256Hex("child body"),
		);
		expect(
			extractAnchorsFromContent(
				"docs/readme.mdx",
				"### Mixed Case 제목!\n\nbody",
			).map((anchor) => anchor.name),
		).toEqual(["md:mixed-case-제목"]);
		expect(extractAnchorsFromContent("notes.txt", "# Heading\nbody")).toEqual(
			[],
		);
	});

	it("normalizes anchor names without losing prefixes or Unicode", () => {
		expect(normalizeAnchorName("  md:한글 제목  ")).toBe("md:한글 제목");
		expect(normalizeAnchorName(" ts:Widget.render ")).toBe("ts:Widget.render");
		expect(normalizeAnchorName(" * ")).toBe("*");
		expect(normalizeAnchorName("summary")).toBe("summary");
	});

	it("extracts TypeScript/JavaScript symbols while ignoring comments, strings, and templates", () => {
		const source = [
			"// function hiddenComment() {}",
			"/* class HiddenBlock { run() {} } */",
			'const fakeString = "export function hiddenString() {}";',
			"const fakeTemplate = `",
			"  export class HiddenTemplate {}",
			"  $" + "{'nested string'}",
			"`;",
			"",
			"export function alpha(input: number): number {",
			'  const message = "function hiddenInner() {}";',
			"  return input + message.length;",
			"}",
			"",
			"export class Widget {",
			'  private label = "class HiddenProp {}";',
			"  render(value: string): string {",
			"    // method hiddenMethod() {}",
			"    return `$" + "{this.label}:$" + "{value}`;",
			"  }",
			"  reset(): void {",
			'    this.label = "";',
			"  }",
			"}",
			"",
			"export interface Config {",
			'  mode: "advisory" | "enforce";',
			"}",
			"",
			'export type Mode = Config["mode"];',
			"",
			"export enum Phase {",
			'  Planned = "planned",',
			'  Claimed = "claimed",',
			"}",
			"",
			"export const limit = 10;",
			"export const config: Record<string, number> = { retries: 3, timeoutMs: 100 };",
			"export const makeCounter = () => {",
			"  let count = 0;",
			"  return () => ++count;",
			"};",
		].join("\n");
		const anchors = extractAnchorsFromContent("src/sample.ts", source);
		const names = anchors.map((anchor) => anchor.name);
		expect(names).toEqual([
			"ts:fakeString",
			"ts:fakeTemplate",
			"ts:alpha",
			"ts:Widget",
			"ts:Widget.render",
			"ts:Widget.reset",
			"ts:Config",
			"ts:Mode",
			"ts:Phase",
			"ts:limit",
			"ts:config",
			"ts:makeCounter",
		]);
		expect(names).not.toContain("ts:hiddenComment");
		expect(names).not.toContain("ts:HiddenBlock");
		expect(names).not.toContain("ts:hiddenString");
		expect(names).not.toContain("ts:HiddenTemplate");
		expect(names).not.toContain("ts:hiddenInner");
		expect(names).not.toContain("ts:hiddenProp");
		expect(names).not.toContain("ts:hiddenMethod");
		expect(names).not.toContain("ts:number");
		expect(names).not.toContain("ts:retries");
		expect(anchors.every((anchor) => anchor.kind === "symbol")).toBe(true);
		expect(anchors.every((anchor) => anchor.contentHash.length > 0)).toBe(
			true,
		);
		expect(extractAnchorsFromContent("src/mixed.mjs", "function jsOnly() {}")).toHaveLength(
			1,
		);
		expect(extractAnchorsFromContent("src/view.tsx", "export const View = () => null;\n")).toHaveLength(
			1,
		);
		const semicolonless = extractAnchorsFromContent(
			"src/no-semis.ts",
			'export type Mode = "a" | "b"\n\nexport const limit = 10\n\nexport function run() {\n  return limit\n}\n',
		);
		expect(semicolonless.map((anchor) => anchor.name)).toEqual([
			"ts:Mode",
			"ts:limit",
			"ts:run",
		]);
		expect(
			anchorsByName(semicolonless).get("ts:Mode")?.contentHash,
		).toBe(sha256Hex('export type = "a" | "b"'));
		expect(
			anchorsByName(semicolonless).get("ts:limit")?.contentHash,
		).toBe(sha256Hex("export const = 10"));
	});

	it("keeps exact content hashes when symbols are renamed but bodies are preserved", () => {
		const originalFn = extractAnchorsFromContent(
			"a.ts",
			"export function alpha(x: number) {\n  return x + 1;\n}\n",
		);
		const renamedFn = extractAnchorsFromContent(
			"a.ts",
			"export function omega(x: number) {\n  return x + 1;\n}\n",
		);
		expect(anchorsByName(originalFn).get("ts:alpha")?.contentHash).toBe(
			anchorsByName(renamedFn).get("ts:omega")?.contentHash,
		);

		const originalClass = extractAnchorsFromContent(
			"a.ts",
			"export class Widget {\n  render() {\n    return 1;\n  }\n}\n",
		);
		const renamedClass = extractAnchorsFromContent(
			"a.ts",
			"export class Gadget {\n  render() {\n    return 1;\n  }\n}\n",
		);
		expect(anchorsByName(originalClass).get("ts:Widget")?.contentHash).toBe(
			anchorsByName(renamedClass).get("ts:Gadget")?.contentHash,
		);

		const originalMethod = extractAnchorsFromContent(
			"a.ts",
			"export class Widget {\n  render() {\n    return 1;\n  }\n}\n",
		);
		const renamedMethod = extractAnchorsFromContent(
			"a.ts",
			"export class Widget {\n  paint() {\n    return 1;\n  }\n}\n",
		);
		expect(
			anchorsByName(originalMethod).get("ts:Widget.render")?.contentHash,
		).toBe(
			anchorsByName(renamedMethod).get("ts:Widget.paint")?.contentHash,
		);

		const originalConst = extractAnchorsFromContent(
			"a.ts",
			"export const limit = 10;\n",
		);
		const renamedConst = extractAnchorsFromContent(
			"a.ts",
			"export const cap = 10;\n",
		);
		expect(anchorsByName(originalConst).get("ts:limit")?.contentHash).toBe(
			anchorsByName(renamedConst).get("ts:cap")?.contentHash,
		);

		const originalTypedConst = extractAnchorsFromContent(
			"a.ts",
			"export const config: Record<string, number> = { retries: 3 };\n",
		);
		const renamedTypedConst = extractAnchorsFromContent(
			"a.ts",
			"export const options: Record<string, number> = { retries: 3 };\n",
		);
		expect(originalTypedConst.map((anchor) => anchor.name)).toEqual([
			"ts:config",
		]);
		expect(anchorsByName(originalTypedConst).get("ts:config")?.contentHash).toBe(
			anchorsByName(renamedTypedConst).get("ts:options")?.contentHash,
		);
	});
});

describe("M5 anchor overlap rules", () => {
	it("allows disjoint anchors on the same file to be claimed simultaneously without row locks", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const docContent = "# Intro\n\nintro body\n\n# API\n\napi body";
		const codeContent =
			"export function alpha() {\n  return 1;\n}\n\nexport function beta() {\n  return 2;\n}\n";
		const space = registerSpace(env, root, {
			"doc.md": docContent,
			"src.ts": codeContent,
		});
		const docAnchors = anchorsByName(
			extractAnchorsFromContent("doc.md", docContent),
		);
		const codeAnchors = anchorsByName(
			extractAnchorsFromContent("src.ts", codeContent),
		);

		const intro = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			anchorSnapshots: {
				"md:intro": docAnchors.get("md:intro")?.contentHash ?? "",
			},
			nowIso: T0,
		});
		const api = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-b",
			anchors: ["md:api"],
			anchorSnapshots: {
				"md:api": docAnchors.get("md:api")?.contentHash ?? "",
			},
			nowIso: T0,
		});
		expect(intro.claims[0]).toMatchObject({
			properties: ["md:intro"],
			status: "claimed",
			metadata: {
				scope: "node",
				path: "doc.md",
				anchorSnapshots: {
					"md:intro": docAnchors.get("md:intro")?.contentHash,
				},
			},
		});
		expect(api.claims[0]).toMatchObject({
			properties: ["md:api"],
			status: "claimed",
		});
		const docNode = env.pathIndex.getNodeByPath(space.tableId, "doc.md");
		expect(docNode).toBeTruthy();
		expect(
			env.workspace.listClaims({
				tableId: space.tableId,
				nodeId: docNode?.id,
				nowIso: T0,
			}),
		).toHaveLength(2);
		// Anchor-only claims must not take whole-node row locks.
		expect(
			env.concurrency.listActiveLocks({ tableId: space.tableId, nowIso: T0 }),
		).toEqual([]);

		env.occupancy.claim({
			space,
			paths: ["src.ts"],
			agentId: "agent-a",
			anchors: ["ts:alpha"],
			anchorSnapshots: {
				"ts:alpha": codeAnchors.get("ts:alpha")?.contentHash ?? "",
			},
			nowIso: T0,
		});
		const beta = env.occupancy.claim({
			space,
			paths: ["src.ts"],
			agentId: "agent-b",
			anchors: ["ts:beta"],
			anchorSnapshots: {
				"ts:beta": codeAnchors.get("ts:beta")?.contentHash ?? "",
			},
			nowIso: T0,
		});
		expect(beta.claims[0]?.properties).toEqual(["ts:beta"]);
		expect(
			env.concurrency.listActiveLocks({ tableId: space.tableId, nowIso: T0 }),
		).toEqual([]);

		// Anchor alias works for check as well: matching own anchor is allowed,
		// foreign matching anchor warns, and an unclaimed anchor is untouched.
		expect(
			env.occupancy.check({
				space,
				path: "doc.md",
				agentId: "agent-a",
				op: "write",
				anchors: ["md:intro"],
				nowIso: T0,
			}).decision,
		).toBe("allow");
		const foreign = env.occupancy.check({
			space,
			path: "doc.md",
			agentId: "agent-c",
			op: "write",
			anchors: ["md:api"],
			nowIso: T0,
		});
		expect(foreign.decision).toBe("warn");
		expect(foreign.report.violations[0]).toMatchObject({
			holderId: "agent-b",
			overlappingProperties: ["md:api"],
		});
		expect(
			env.occupancy.check({
				space,
				path: "doc.md",
				agentId: "agent-c",
				op: "write",
				anchors: ["md:other"],
				nowIso: T0,
			}).decision,
		).toBe("allow");
	});

	it("rejects same-anchor, wildcard, and parent subtree conflicts", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const space = registerSpace(env, root, {
			"doc.md": "# Intro\n\nintro\n\n# API\n\napi",
			"other.md": "# Intro\n\nintro",
			"wild.md": "# Intro\n\nintro",
			"dir/child.md": "# Child\n\nchild",
			"dir/sub/inside.md": "# Inside\n\ninside",
			"lib/child.md": "# Lib\n\nlib",
		});

		env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			nowIso: T0,
		});
		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["doc.md"],
				agentId: "agent-b",
				anchors: ["md:intro"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts|claimed/i);
		try {
			env.occupancy.claim({
				space,
				paths: ["doc.md"],
				agentId: "agent-b",
				anchors: ["md:intro"],
				nowIso: T0,
			});
		} catch (error) {
			expect(error).toMatchObject({
				code: "WORKSPACE_CLAIM_CONFLICT",
				statusCode: 409,
			});
		}

		// "*" overlaps every anchor in both directions.
		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["doc.md"],
				agentId: "agent-wild",
				anchors: ["*"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts|claimed/i);

		env.occupancy.claim({
			space,
			paths: ["wild.md"],
			agentId: "agent-wild",
			nowIso: T0,
		});
		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["wild.md"],
				agentId: "agent-b",
				anchors: ["md:api"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts|claimed/i);

		env.occupancy.claim({
			space,
			paths: ["other.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			nowIso: T0,
		});
		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["other.md"],
				agentId: "agent-b",
				anchors: ["*"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts|claimed/i);

		// A parent directory subtree conflicts with an anchor descendant claim.
		env.occupancy.claim({
			space,
			paths: ["dir"],
			agentId: "agent-dir",
			nowIso: T0,
		});
		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["dir/child.md"],
				agentId: "agent-b",
				anchors: ["md:child"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts|claimed/i);

		// And an anchor claim conflicts with a parent subtree claimed afterwards.
		env.occupancy.claim({
			space,
			paths: ["lib/child.md"],
			agentId: "agent-a",
			anchors: ["md:lib"],
			nowIso: T0,
		});
		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["lib"],
				agentId: "agent-b",
				scope: "subtree",
				nowIso: T0,
			}),
		).toThrowError(/conflicts|claimed/i);

		// The REST claim route returns 409 for an anchor conflict.
		const deps = depsFor(env);
		const conflict = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: space.identifier,
				paths: ["doc.md"],
				agentId: "agent-route",
				anchors: ["md:intro"],
				nowIso: T0,
			}),
		);
		expect(conflict.status).toBe(409);
		expect(conflict.body.code).toBe("WORKSPACE_CLAIM_CONFLICT");
	});
});

describe("M5 anchor rename preservation rule", () => {
	it("migrates a claim on a unique content-hash match and emits an updated claim event", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const oldContent =
			"# Intro\n\nintro body\n\n# API\n\napi body\n\n# Stable\n\nstable body";
		const space = registerSpace(env, root, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const oldSnapshots = snapshotMap(oldAnchors, ["md:intro", "md:api"]);
		const claimed = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:intro", "md:api"],
			anchorSnapshots: oldSnapshots,
			nowIso: T0,
		});
		const claimId = claimed.claims[0]?.claimId ?? "";
		const { events, unsubscribe } = collectEvents(env.bus);

		// Heading text changes while the body stays identical; API heading stays.
		const nextContent =
			"# Introduction\n\nintro body\n\n# API\n\napi body\n\n# Stable\n\nstable body";
		const nextAnchors = extractAnchorsFromContent("doc.md", nextContent);
		const result = env.occupancy.reconcileAnchors(space, "doc.md", nextAnchors, {
			nowIso: T1,
		});
		unsubscribe();
		const updated = findClaim(env.workspace, space, claimId, T1);
		expect(updated.properties).toEqual(["md:api", "md:introduction"]);
		const metadata = updated.metadata as {
			anchorSnapshots?: Record<string, string>;
			renamedAnchors?: Array<{ from: string; to: string; reason: string }>;
			missingAnchors?: string[];
		};
		expect(metadata.renamedAnchors).toEqual([
			{
				from: "md:intro",
				to: "md:introduction",
				reason: "content-hash-match",
			},
		]);
		expect(metadata.missingAnchors).toBeUndefined();
		expect(metadata.anchorSnapshots?.["md:introduction"]).toBe(
			anchorsByName(nextAnchors).get("md:introduction")?.contentHash,
		);
		expect(metadata.anchorSnapshots?.["md:intro"]).toBeUndefined();
		expect(metadata.anchorSnapshots?.["md:api"]).toBe(
			anchorsByName(nextAnchors).get("md:api")?.contentHash,
		);
		expect(result.renamedAnchors).toEqual([
			{
				claimId,
				from: "md:intro",
				to: "md:introduction",
				reason: "content-hash-match",
			},
		]);
		const claimEvents = events.filter(
			(event): event is Extract<WorkspaceEvent, { type: "claim" }> =>
				event.type === "claim" && event.claim.claimId === claimId,
		);
		expect(claimEvents).toHaveLength(1);
		expect(claimEvents[0]?.claim.properties).toEqual([
			"md:api",
			"md:introduction",
		]);

		// Refreshes the snapshot for a still-present anchor when only its body changes.
		const bodyChanged =
			"# Introduction\n\nintro body v2\n\n# API\n\napi body v2\n\n# Stable\n\nstable body";
		const bodyChangedAnchors = extractAnchorsFromContent(
			"doc.md",
			bodyChanged,
		);
		env.occupancy.reconcileAnchors(space, "doc.md", bodyChangedAnchors, {
			nowIso: T1,
		});
		const refreshed = findClaim(env.workspace, space, claimId, T1);
		const refreshedMeta = refreshed.metadata as {
			anchorSnapshots?: Record<string, string>;
			renamedAnchors?: Array<{ from: string; to: string; reason: string }>;
			missingAnchors?: string[];
		};
		expect(refreshed.properties).toEqual(["md:api", "md:introduction"]);
		expect(refreshedMeta.anchorSnapshots?.["md:introduction"]).toBe(
			anchorsByName(bodyChangedAnchors).get("md:introduction")?.contentHash,
		);
		expect(refreshedMeta.missingAnchors).toBeUndefined();
		expect(refreshedMeta.renamedAnchors).toHaveLength(1);
	});

	it("keeps the old anchor and marks missingAnchors on ambiguous duplicate body hashes", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const oldContent = "# One\n\nsame body\n\n# Two\n\nunique body";
		const space = registerSpace(env, root, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const claimed = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:one"],
			anchorSnapshots: snapshotMap(oldAnchors, ["md:one"]),
			nowIso: T0,
		});
		const claimId = claimed.claims[0]?.claimId ?? "";
		const ambiguous = extractAnchorsFromContent(
			"doc.md",
			"# Alpha\n\nsame body\n\n# Beta\n\nsame body",
		);
		expect(ambiguous.filter((anchor) => anchor.contentHash.length > 0)).toHaveLength(
			2,
		);
		env.occupancy.reconcileAnchors(space, "doc.md", ambiguous, {
			nowIso: T1,
		});
		const updated = findClaim(env.workspace, space, claimId, T1);
		expect(updated.properties).toEqual(["md:one"]);
		expect(updated.metadata).toMatchObject({ missingAnchors: ["md:one"] });
		expect(updated.metadata?.renamedAnchors).toBeUndefined();

		// Two disappeared anchors with the same fingerprint cannot both claim one new anchor.
		const rootTwo = makeTempDir();
		const dupOld = "# First\n\nshared body\n\n# Second\n\nshared body";
		const dupSpace = registerSpace(
			env,
			rootTwo,
			{ "dup.md": dupOld },
			{ identifier: "dup-space" },
		);
		const dupOldAnchors = extractAnchorsFromContent("dup.md", dupOld);
		const dupClaimed = env.occupancy.claim({
			space: dupSpace,
			paths: ["dup.md"],
			agentId: "agent-a",
			anchors: ["md:first", "md:second"],
			anchorSnapshots: snapshotMap(dupOldAnchors, ["md:first", "md:second"]),
			nowIso: T0,
		});
		const dupClaimId = dupClaimed.claims[0]?.claimId ?? "";
		env.occupancy.reconcileAnchors(
			dupSpace,
			"dup.md",
			extractAnchorsFromContent("dup.md", "# Alpha\n\nshared body"),
			{ nowIso: T1 },
		);
		const dupUpdated = findClaim(
			env.workspace,
			dupSpace,
			dupClaimId,
			T1,
		);
		expect(dupUpdated.properties).toEqual(["md:first", "md:second"]);
		expect(dupUpdated.metadata).toMatchObject({
			missingAnchors: ["md:first", "md:second"],
		});
		expect(dupUpdated.metadata?.renamedAnchors).toBeUndefined();
	});

	it("never steals an anchor already claimed by another agent", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const oldContent = "# Old\n\nshared body";
		const space = registerSpace(env, root, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const claimed = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:old"],
			anchorSnapshots: snapshotMap(oldAnchors, ["md:old"]),
			nowIso: T0,
		});
		const claimId = claimed.claims[0]?.claimId ?? "";
		const blocker = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-b",
			anchors: ["md:target"],
			anchorSnapshots: {
				"md:target":
					oldAnchors.find((anchor) => anchor.name === "md:old")
						?.contentHash ?? "",
			},
			nowIso: T0,
		});
		const blockerId = blocker.claims[0]?.claimId ?? "";

		env.occupancy.reconcileAnchors(
			space,
			"doc.md",
			extractAnchorsFromContent("doc.md", "# Target\n\nshared body"),
			{ nowIso: T1 },
		);
		const updated = findClaim(env.workspace, space, claimId, T1);
		expect(updated.properties).toEqual(["md:old"]);
		expect(updated.metadata).toMatchObject({ missingAnchors: ["md:old"] });
		expect(updated.metadata?.renamedAnchors).toBeUndefined();
		const unchangedBlocker = findClaim(env.workspace, space, blockerId, T1);
		expect(unchangedBlocker.properties).toEqual(["md:target"]);
	});

	it("never pairs empty fingerprints or changed-and-renamed bodies", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const oldContent = "# Empty\n\n# Original\n\noriginal body";
		const space = registerSpace(env, root, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const emptyClaim = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:empty", "md:original"],
			anchorSnapshots: snapshotMap(oldAnchors, [
				"md:empty",
				"md:original",
			]),
			nowIso: T0,
		});
		const claimId = emptyClaim.claims[0]?.claimId ?? "";
		expect(
			anchorsByName(oldAnchors).get("md:empty")?.contentHash,
		).toBe("");
		const nextContent = "# Renamed\n\nchanged body";
		const nextAnchors = extractAnchorsFromContent("doc.md", nextContent);
		env.occupancy.reconcileAnchors(space, "doc.md", nextAnchors, {
			nowIso: T1,
		});
		const updated = findClaim(env.workspace, space, claimId, T1);
		expect(updated.properties).toEqual(["md:empty", "md:original"]);
		expect(updated.metadata).toMatchObject({
			missingAnchors: ["md:empty", "md:original"],
		});
		expect(updated.metadata?.renamedAnchors).toBeUndefined();

		// A brand new empty heading is not matched to a disappeared empty heading.
		const rootTwo = makeTempDir();
		const emptyOld = "# Empty\n\n# Other\n\nother body";
		const emptySpace = registerSpace(
			env,
			rootTwo,
			{ "empty.md": emptyOld },
			{ identifier: "empty-space" },
		);
		const emptyOldAnchors = extractAnchorsFromContent("empty.md", emptyOld);
		const secondClaim = env.occupancy.claim({
			space: emptySpace,
			paths: ["empty.md"],
			agentId: "agent-a",
			anchors: ["md:empty"],
			anchorSnapshots: snapshotMap(emptyOldAnchors, ["md:empty"]),
			nowIso: T0,
		});
		const secondClaimId = secondClaim.claims[0]?.claimId ?? "";
		env.occupancy.reconcileAnchors(
			emptySpace,
			"empty.md",
			extractAnchorsFromContent(
				"empty.md",
				"# Renamed\n\n# Another\n\na new body",
			),
			{ nowIso: T1 },
		);
		const secondUpdated = findClaim(
			env.workspace,
			emptySpace,
			secondClaimId,
			T1,
		);
		expect(secondUpdated.properties).toEqual(["md:empty"]);
		expect(secondUpdated.metadata).toMatchObject({
			missingAnchors: ["md:empty"],
		});
		expect(secondUpdated.metadata?.renamedAnchors).toBeUndefined();
	});

	it("reconciles anchors automatically when the mirror detects a tracked file change", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const oldContent = "# Intro\n\nstable body";
		const space = registerSpace(env, root, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const claimed = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			anchorSnapshots: snapshotMap(oldAnchors, ["md:intro"]),
		});
		const claimId = claimed.claims[0]?.claimId ?? "";
		env.mirror.startWatching(space.identifier);
		await sleep(40);
		writeFileSync(
			join(root, "doc.md"),
			"# Overview\n\nstable body",
			"utf8",
		);
		const migrated = await waitFor(() => {
			const claim = env.workspace
				.listClaims({ tableId: space.tableId })
				.find((candidate) => candidate.claimId === claimId);
			if (claim?.properties.includes("md:overview")) return claim;
			return null;
		});
		expect(migrated.properties).toEqual(["md:overview"]);
		expect(migrated.metadata).toMatchObject({
			renamedAnchors: [
				{
					from: "md:intro",
					to: "md:overview",
					reason: "content-hash-match",
				},
			],
		});
	});

	it("reconciles anchors on same-size hook-reported writes without reloading the board (F-08)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const oldContent = "# Alpha\n\nstable body";
		const newContent = "# Gamma\n\nstable body";
		expect(Buffer.byteLength(newContent, "utf8")).toBe(
			Buffer.byteLength(oldContent, "utf8"),
		);
		const space = registerSpace(env, root, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const claimed = env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:alpha"],
			anchorSnapshots: snapshotMap(oldAnchors, ["md:alpha"]),
			nowIso: T0,
		});
		const claimId = claimed.claims[0]?.claimId ?? "";
		writeFileSync(join(root, "doc.md"), newContent, "utf8");
		const writeReports = new WriteReportService(
			env.pathIndex,
			env.occupancy,
			env.bus,
			{ untrackedDelayMs: 1_000 },
		);
		try {
			const reported = writeReports.reportWrite({
				space,
				path: "doc.md",
				agentId: "agent-a",
				contentHash: sha256Hex(newContent),
				source: "hook",
				nowIso: T1,
			});
			expect(reported.contentHash).toBe(sha256Hex(newContent));
		} finally {
			writeReports.close();
		}
		const updated = findClaim(env.workspace, space, claimId, T1);
		expect(updated.properties).toEqual(["md:gamma"]);
		expect(updated.metadata).toMatchObject({
			renamedAnchors: [
				{
					from: "md:alpha",
					to: "md:gamma",
					reason: "content-hash-match",
				},
			],
		});
		expect(env.pathIndex.getNodeByPath(space.tableId, "doc.md")?.contentHash).toBe(
			sha256Hex(newContent),
		);
	});
});

describe("M5 requireLease enforcement", () => {
	it("upgrades an existing pre-M5 hub_spaces table idempotently", async () => {
		const container = await createTestContainer();
		containers.push(container);
		const db = await container.resolve<ISqliteDatabase>(
			DatabaseTokens.DATABASE_CONNECTION,
		);
		db.exec(`DROP TABLE IF EXISTS hub_spaces`);
		db.exec(`CREATE TABLE hub_spaces (
			table_id     INTEGER PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
			root_path    TEXT NOT NULL UNIQUE,
			mode         TEXT NOT NULL DEFAULT 'advisory' CHECK (mode IN ('advisory','enforce')),
			ignore_globs TEXT NOT NULL DEFAULT '[]',
			created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`);
		const tableResult = db.run(
			`INSERT INTO tables (identifier, description) VALUES (?, ?)`,
			["legacy-space", null],
		);
		const tableId = Number(tableResult.lastInsertRowid);
		db.run(
			`INSERT INTO hub_spaces (table_id, root_path, mode, ignore_globs)
			 VALUES (?, ?, 'enforce', ?)`,
			[tableId, "/tmp/legacy-hub-root", JSON.stringify(["*.log"])],
		);
		const pathIndex = await container.resolve<PathIndexService>(
			CommonTokens.PATH_INDEX_SERVICE,
		);
		expect(() => pathIndex.ensureSchema()).not.toThrow();
		const columns = db
			.query<{ name: string; notnull: number; dflt_value: string | null }, []>(
				`PRAGMA table_info(hub_spaces)`,
			)
			.all();
		const requireLeaseColumn = columns.find(
			(column) => column.name === "require_lease",
		);
		expect(requireLeaseColumn).toBeTruthy();
		expect(Number(requireLeaseColumn?.notnull)).toBe(1);
		expect(requireLeaseColumn?.dflt_value).toBe("0");
		const sourceRootPathColumn = columns.find(
			(column) => column.name === "source_root_path",
		);
		expect(sourceRootPathColumn).toBeTruthy();
		expect(pathIndex.getSpace("legacy-space")).toMatchObject({
			rootPath: "/tmp/legacy-hub-root",
			mode: "enforce",
			ignoreGlobs: ["*.log"],
			requireLease: false,
		});
		expect(() => pathIndex.ensureSchema()).not.toThrow();
	});

	it("denies unoccupied writes with LEASE_REQUIRED in enforce mode and allows covering leases", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const space = registerSpace(
			env,
			root,
			{
				"free.ts": "free",
				"locked.ts": "locked",
				"doc.md": "# Intro\n\nbody",
				"dir/child.ts": "child",
			},
			{ mode: "enforce", requireLease: true },
		);
		expect(space.requireLease).toBe(true);
		const freeNode = env.pathIndex.getNodeByPath(space.tableId, "free.ts");
		expect(freeNode).toBeTruthy();

		const denied = env.occupancy.check({
			space,
			path: "free.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: T0,
		});
		expect(denied.decision).toBe("deny");
		expect(denied.report.allowed).toBe(false);
		expect(denied.report.mode).toBe("enforce");
		expect(denied.reason).toBe("LEASE_REQUIRED");
		expect(denied.report.reason).toBe("LEASE_REQUIRED");
		expect(denied.report.violations).toEqual([
			{
				kind: "workspace-claim",
				tableId: space.tableId,
				nodeId: freeNode?.id,
				holderId: "lease-required",
				holderClaimId: null,
				holderPlanId: null,
				path: "free.ts",
				requestedPath: "free.ts",
				scope: "node",
				overlappingProperties: ["*"],
				notice: "Space requires an active lease before writing",
				expiresAt: "",
			},
		]);

		// The check route exposes the same decision and reason.
		const deps = depsFor(env);
		const routeDenied = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: space.identifier,
				path: "free.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}),
		);
		expect(routeDenied.status).toBe(200);
		const routeData = routeDenied.body.data as {
			decision: string;
			reason?: string;
			report: { allowed: boolean };
		};
		expect(routeData.decision).toBe("deny");
		expect(routeData.reason).toBe("LEASE_REQUIRED");
		expect(routeData.report.allowed).toBe(false);

		// A matching whole-file claim covers the write.
		env.occupancy.claim({
			space,
			paths: ["free.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});
		expect(
			env.occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-a",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("allow");
		expect(
			env.occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("deny");

		// A matching anchor claim covers an anchor check but not a different anchor.
		env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			nowIso: T0,
		});
		const ownAnchor = env.occupancy.check({
			space,
			path: "doc.md",
			agentId: "agent-a",
			op: "write",
			anchors: ["md:intro"],
			nowIso: T0,
		});
		expect(ownAnchor.decision).toBe("allow");
		expect(ownAnchor.reason).toBeUndefined();
		const mismatchedAnchor = env.occupancy.check({
			space,
			path: "doc.md",
			agentId: "agent-a",
			op: "write",
			anchors: ["md:api"],
			nowIso: T0,
		});
		expect(mismatchedAnchor.decision).toBe("deny");
		expect(mismatchedAnchor.reason).toBe("LEASE_REQUIRED");

		// An ancestor subtree claim covers descendant writes.
		env.occupancy.claim({
			space,
			paths: ["dir"],
			agentId: "agent-a",
			nowIso: T0,
		});
		const subtreeAllowed = env.occupancy.check({
			space,
			path: "dir/child.ts",
			agentId: "agent-a",
			op: "write",
			nowIso: T0,
		});
		expect(subtreeAllowed.decision).toBe("allow");
		expect(
			env.occupancy.check({
				space,
				path: "dir/child.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("deny");

		// A row lock held by the agent also covers the write.
		const lockNode = env.pathIndex.getNodeByPath(space.tableId, "locked.ts");
		if (!lockNode) throw new Error("Expected locked.ts node");
		env.concurrency.claimLock({
			nodeId: lockNode.id,
			tableId: space.tableId,
			ownerId: "agent-lock",
			ttlMs: 600_000,
			nowIso: T0,
		});
		const lockCheck = env.occupancy.check({
			space,
			path: "locked.ts",
			agentId: "agent-lock",
			op: "write",
			nowIso: T0,
		});
		expect(lockCheck.decision).toBe("allow");
		expect(
			env.occupancy.check({
				space,
				path: "locked.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("deny");
	});

	it("keeps unoccupied writes allowed in advisory mode and when requireLease is false", async () => {
		const env = await makeEnv();
		const advisoryRoot = makeTempDir();
		const advisorySpace = registerSpace(
			env,
			advisoryRoot,
			{ "free.ts": "free" },
			{
				identifier: "advisory-lease-space",
				mode: "advisory",
				requireLease: true,
			},
		);
		const advisory = env.occupancy.check({
			space: advisorySpace,
			path: "free.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: T0,
		});
		expect(advisory.decision).toBe("allow");
		expect(advisory.report.allowed).toBe(true);
		expect(advisory.reason).toBeUndefined();

		const enforceRoot = makeTempDir();
		const enforceSpace = registerSpace(
			env,
			enforceRoot,
			{ "free.ts": "free" },
			{
				identifier: "enforce-no-lease-space",
				mode: "enforce",
				requireLease: false,
			},
		);
		const enforce = env.occupancy.check({
			space: enforceSpace,
			path: "free.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: T0,
		});
		expect(enforce.decision).toBe("allow");
		expect(enforce.report.allowed).toBe(true);
		expect(enforce.reason).toBeUndefined();

		// Foreign conflicts still decide before requireLease and never report LEASE_REQUIRED.
		env.occupancy.claim({
			space: advisorySpace,
			paths: ["free.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});
		const foreign = env.occupancy.check({
			space: advisorySpace,
			path: "free.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: T0,
		});
		expect(foreign.decision).toBe("warn");
		expect(foreign.reason).toBeUndefined();
	});

	it("updates space settings through updateSpaceSettings and PATCH /api/hub/spaces/:space (admin only)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const space = registerSpace(env, root, { "free.ts": "free" }, {
			mode: "enforce",
			requireLease: false,
		});
		expect(
			env.occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("allow");

		const updated = env.pathIndex.updateSpaceSettings(space.identifier, {
			requireLease: true,
			mode: "enforce",
			ignoreGlobs: ["*.log"],
		});
		expect(updated).toMatchObject({
			requireLease: true,
			mode: "enforce",
			ignoreGlobs: ["*.log"],
		});
		expect(
			env.occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).reason,
		).toBe("LEASE_REQUIRED");

		env.pathIndex.updateSpaceSettings(space.identifier, {
			mode: "advisory",
		});
		expect(
			env.occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("allow");
		expect(() =>
			env.pathIndex.updateSpaceSettings(space.identifier, {
				mode: "bogus" as "advisory",
			}),
		).toThrowError(/mode must be one of/);
		expect(() =>
			env.pathIndex.updateSpaceSettings("missing-space", {
				requireLease: true,
			}),
		).toThrowError(/Hub space not found/);

		const deps = depsFor(env);
		const patched = await readJson(
			await call(
				deps,
				"PATCH",
				`/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{
					mode: "enforce",
					requireLease: true,
					ignoreGlobs: ["dist/**"],
				},
			),
		);
		expect(patched.status).toBe(200);
		const patchedData = patched.body.data as HubSpaceRecord;
		expect(patchedData).toMatchObject({
			mode: "enforce",
			requireLease: true,
			ignoreGlobs: ["dist/**"],
		});
		const listed = await readJson(await call(deps, "GET", "/api/hub/spaces"));
		const spaces = listed.body.data as HubSpaceRecord[];
		expect(
			spaces.find((candidate) => candidate.identifier === space.identifier),
		).toMatchObject({ mode: "enforce", requireLease: true });

		const invalid = await readJson(
			await call(
				deps,
				"PATCH",
				`/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{ requireLease: "yes" },
			),
		);
		expect(invalid.status).toBe(400);
		expect(invalid.body.code).toBe("VALIDATION_ERROR");
		const missing = await readJson(
			await call(deps, "PATCH", "/api/hub/spaces/missing-space", {
				requireLease: true,
			}),
		);
		expect(missing.status).toBe(404);
		expect(missing.body.code).toBe("SPACE_NOT_FOUND");

		// POST /api/hub/spaces accepts requireLease directly.
		const createRoot = makeTempDir();
		const created = await readJson(
			await call(deps, "POST", "/api/hub/spaces", {
				identifier: "created-lease-space",
				rootPath: createRoot,
				mode: "enforce",
				requireLease: true,
				autoWatch: false,
			}),
		);
		expect(created.status).toBe(201);
		expect(
			(created.body.data as { space: HubSpaceRecord }).space.requireLease,
		).toBe(true);

		const control = AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				admin: { id: "admin", role: "admin", tableIds: ["*"] },
				writerX: {
					id: "writer-x",
					role: "writer",
					tableIds: [space.identifier],
				},
				readerX: {
					id: "reader-x",
					role: "reader",
					tableIds: [space.identifier],
				},
			}),
		});
		const patchWriter = await authorizeExternalRequest(
			control,
			new Request(
				`http://localhost/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{
					method: "PATCH",
					headers: {
						Authorization: "Bearer writerX",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ requireLease: true }),
				},
			),
		);
		expect(patchWriter).toMatchObject({
			allowed: false,
			status: 403,
			code: "forbidden",
		});
		const patchReader = await authorizeExternalRequest(
			control,
			new Request(
				`http://localhost/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{
					method: "PATCH",
					headers: {
						Authorization: "Bearer readerX",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ requireLease: true }),
				},
			),
		);
		expect(patchReader).toMatchObject({
			allowed: false,
			status: 403,
			code: "forbidden",
		});
		const patchAdmin = await authorizeExternalRequest(
			control,
			new Request(
				`http://localhost/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{
					method: "PATCH",
					headers: {
						Authorization: "Bearer admin",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ requireLease: true }),
				},
			),
		);
		expect(patchAdmin.allowed).toBe(true);
	});
});

describe("M5 multi-space watch consolidation", () => {
	it("shares one OS watcher for nested spaces, routes events to matching spaces, and promotes children when the root stops", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const aRoot = join(root, "a");
		const deepRoot = join(root, "a", "deep");
		const bRoot = join(root, "b");
		mkdirSync(deepRoot, { recursive: true });
		mkdirSync(bRoot, { recursive: true });
		writeFile(root, "root.md", "# Root\n\nroot body");
		writeFile(root, "a/alpha.md", "# Alpha\n\nalpha body");
		writeFile(root, "a/deep/target.ts", "export function one() {\n  return 1;\n}\n");
		writeFile(root, "b/beta.md", "# Beta\n\nbeta body");

		const rootSpace = registerSpace(env, root, {}, {
			identifier: "root-space",
		});
		const spaceA = registerSpace(env, aRoot, {}, {
			identifier: "child-a",
		});
		const spaceDeep = registerSpace(env, deepRoot, {}, {
			identifier: "child-deep",
		});
		const spaceB = registerSpace(env, bRoot, {}, {
			identifier: "child-b",
		});

		env.mirror.startWatching(rootSpace.identifier);
		env.mirror.startWatching(spaceA.identifier);
		env.mirror.startWatching(spaceDeep.identifier);
		env.mirror.startWatching(spaceB.identifier);
		expect(env.mirror.getWatcherStats()).toEqual({
			watchedSpaces: 4,
			activeOsWatchers: 1,
			reusedWatchers: 3,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});
		await sleep(40);

		const { events, unsubscribe } = collectEvents(env.bus);
		const nextAlpha = "# Alpha\n\nalpha body v2";
		writeFileSync(join(aRoot, "alpha.md"), nextAlpha, "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(rootSpace.tableId, "a/alpha.md")
					?.contentHash === sha256Hex(nextAlpha) &&
				env.pathIndex.getNodeByPath(spaceA.tableId, "alpha.md")
					?.contentHash === sha256Hex(nextAlpha),
		);
		await sleep(120);
		expect(
			events.some(
				(event) =>
					event.type === "write" &&
					event.tableId === spaceA.tableId &&
					event.path === "alpha.md",
			),
		).toBe(true);
		expect(
			events.some(
				(event) =>
					event.type === "write" &&
					event.tableId === rootSpace.tableId &&
					event.path === "a/alpha.md",
			),
		).toBe(true);
		expect(
			events.filter((event) => {
				if (event.type === "write") return event.tableId === spaceB.tableId;
				if (event.type === "path") return event.tableId === spaceB.tableId;
				return false;
			}),
		).toEqual([]);
		expect(
			env.pathIndex.getNodeByPath(spaceB.tableId, "beta.md")?.contentHash,
		).toBe(sha256Hex("# Beta\n\nbeta body"));

		// New files created in an already-indexed nested child also reach both
		// the root and the child, and never the sibling space.
		const nextCreated = "# Created\n\ncreated body";
		writeFileSync(join(aRoot, "created.md"), nextCreated, "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(rootSpace.tableId, "a/created.md")
					?.contentHash === sha256Hex(nextCreated) &&
				env.pathIndex.getNodeByPath(spaceA.tableId, "created.md")
					?.contentHash === sha256Hex(nextCreated),
		);
		await sleep(120);
		expect(
			events.some(
				(event) =>
					event.type === "path" &&
					event.tableId === spaceB.tableId &&
					event.path === "created.md",
			),
		).toBe(false);

		// Stopping the owner root closes its OS watcher and promotes the remaining
		// spaces (a covers a/deep, b stands alone) without losing events.
		env.mirror.stopWatching(rootSpace.identifier);
		expect(env.mirror.getWatcherStats()).toEqual({
			watchedSpaces: 3,
			activeOsWatchers: 2,
			reusedWatchers: 1,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});
		await waitForPromotedWatcher(env, spaceA, aRoot);
		await waitForPromotedWatcher(env, spaceB, bRoot);
		const rootTargetBefore = env.pathIndex.getNodeByPath(
			rootSpace.tableId,
			"a/deep/target.ts",
		)?.contentHash;
		const nextTarget = "export function one() {\n  return 2;\n}\n";
		writeFileSync(join(deepRoot, "target.ts"), nextTarget, "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(spaceDeep.tableId, "target.ts")
					?.contentHash === sha256Hex(nextTarget) &&
				env.pathIndex.getNodeByPath(spaceA.tableId, "deep/target.ts")
					?.contentHash === sha256Hex(nextTarget),
		);
		await sleep(120);
		expect(
			env.pathIndex.getNodeByPath(rootSpace.tableId, "a/deep/target.ts")
				?.contentHash,
		).toBe(rootTargetBefore);

		const nextBeta = "# Beta\n\nbeta body v2";
		writeFileSync(join(bRoot, "beta.md"), nextBeta, "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(spaceB.tableId, "beta.md")
					?.contentHash === sha256Hex(nextBeta),
		);
		unsubscribe();
	});

	it("absorbs child watchers when a parent starts later and clears stats on close/dispose", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const xRoot = join(root, "x");
		const yRoot = join(root, "y");
		const zRoot = join(root, "z");
		for (const dir of [xRoot, yRoot, zRoot]) {
			mkdirSync(dir, { recursive: true });
		}
		writeFile(root, "x/a.md", "# A\n\na body");
		writeFile(root, "y/b.md", "# B\n\nb body");
		writeFile(root, "z/c.md", "# C\n\nc body");

		const spaceX = registerSpace(env, xRoot, {}, { identifier: "space-x" });
		const spaceY = registerSpace(env, yRoot, {}, { identifier: "space-y" });
		const spaceZ = registerSpace(env, zRoot, {}, { identifier: "space-z" });
		env.mirror.startWatching(spaceX.identifier);
		env.mirror.startWatching(spaceY.identifier);
		env.mirror.startWatching(spaceZ.identifier);
		expect(env.mirror.getWatcherStats()).toEqual({
			watchedSpaces: 3,
			activeOsWatchers: 3,
			reusedWatchers: 0,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});

		const parentSpace = registerSpace(env, root, {}, {
			identifier: "parent-space",
		});
		env.mirror.startWatching(parentSpace.identifier);
		expect(env.mirror.getWatcherStats()).toEqual({
			watchedSpaces: 4,
			activeOsWatchers: 1,
			reusedWatchers: 3,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});
		await sleep(40);

		const nextY = "# B\n\nb body changed";
		writeFileSync(join(yRoot, "b.md"), nextY, "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(spaceY.tableId, "b.md")?.contentHash ===
					sha256Hex(nextY) &&
				env.pathIndex.getNodeByPath(parentSpace.tableId, "y/b.md")
					?.contentHash === sha256Hex(nextY),
		);

		env.mirror.close();
		expect(env.mirror.getWatcherStats()).toEqual({
			watchedSpaces: 0,
			activeOsWatchers: 0,
			reusedWatchers: 0,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});
		env.mirror.dispose();
		expect(env.mirror.getWatcherStats()).toEqual({
			watchedSpaces: 0,
			activeOsWatchers: 0,
			reusedWatchers: 0,
			watcherErrors: 0,
			watcherRecoveries: 0,
			deadOsWatchers: 0,
		});
	});
});

describe("M5 portability and HTTP surface", () => {
	it("keeps portable hub modules free of node:* imports and re-exports AnchorExtractor", () => {
		const files = [
			"src/application/hub/AnchorExtractor.ts",
			"src/application/hub/PathIndexService.ts",
			"src/application/hub/PathOccupancyService.ts",
			"src/presentation/http/routes/HubRoutes.ts",
		];
		for (const file of files) {
			const source = readFileSync(join(process.cwd(), file), "utf8");
			expect(source).not.toMatch(/from\s+["']node:/);
			expect(source).not.toMatch(/import\s*\(\s*["']node:/);
		}
		const anchorSource = readFileSync(
			join(process.cwd(), "src/application/hub/AnchorExtractor.ts"),
			"utf8",
		);
		expect(anchorSource).toContain("@/shared/utils/portableHash.js");

		const indexSource = readFileSync(
			join(process.cwd(), "src/application/hub/index.ts"),
			"utf8",
		);
		expect(indexSource).not.toContain("SpaceMirror");
		expect(indexSource).toContain("AnchorExtractor");
	});

	it("exposes GET /api/hub/anchors and captures anchor snapshots on claim through the mirror", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const content = "# Intro\n\nstable body\n\n# API\n\napi body";
		const space = registerSpace(env, root, { "doc.md": content });
		const deps = depsFor(env);
		const extracted = await readJson(
			await call(
				deps,
				"GET",
				`/api/hub/anchors?space=${encodeURIComponent(space.identifier)}&path=doc.md`,
			),
		);
		expect(extracted.status).toBe(200);
		const data = extracted.body.data as {
			path: string;
			anchors: ExtractedAnchor[];
		};
		expect(data.path).toBe("doc.md");
		expect(data.anchors.map((anchor) => anchor.name)).toEqual([
			"md:intro",
			"md:api",
		]);

		const claimed = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: space.identifier,
				paths: ["doc.md"],
				agentId: "agent-a",
				anchors: ["md:intro"],
				nowIso: T0,
			}),
		);
		expect(claimed.status).toBe(200);
		const claimData = claimed.body.data as {
			claims: WorkspaceClaimRecord[];
		};
		expect(claimData.claims[0]?.metadata).toMatchObject({
			anchorSnapshots: {
				"md:intro": anchorsByName(
					extractAnchorsFromContent("doc.md", content),
				).get("md:intro")?.contentHash,
			},
		});
	});
});

describe("M5 Wave 1 regressions (F-12, F-19)", () => {
	it("applies PATCH ignoreGlobs and settings immediately to an active watcher (F-12)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const space = registerSpace(
			env,
			root,
			{
				"keep.ts": "keep",
				"drop.log": "drop",
				"sub/other.log": "other",
			},
			{ identifier: "f12-space" },
		);
		env.mirror.startWatching(space.identifier);
		await sleep(40);
		expect(env.pathIndex.getNodeByPath(space.tableId, "drop.log")).not.toBeNull();
		const deps = depsFor(env);

		const patched = await readJson(
			await call(
				deps,
				"PATCH",
				`/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{
					ignoreGlobs: ["*.log"],
					mode: "enforce",
					requireLease: true,
				},
			),
		);
		expect(patched.status).toBe(200);
		expect(env.pathIndex.getNodeByPath(space.tableId, "drop.log")).toBeNull();
		expect(env.pathIndex.getNodeByPath(space.tableId, "sub/other.log")).toBeNull();
		expect(env.pathIndex.getNodeByPath(space.tableId, "keep.ts")).not.toBeNull();
		expect(env.pathIndex.getNodeByPath(space.tableId, "sub")).not.toBeNull();

		writeFileSync(join(root, "new.log"), "new", "utf8");
		await sleep(120);
		expect(env.pathIndex.getNodeByPath(space.tableId, "new.log")).toBeNull();
		expect(
			env.occupancy.check({
				space: env.pathIndex.requireSpace(space.identifier),
				path: "keep.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).reason,
		).toBe("LEASE_REQUIRED");

		const unpatched = await readJson(
			await call(
				deps,
				"PATCH",
				`/api/hub/spaces/${encodeURIComponent(space.identifier)}`,
				{ ignoreGlobs: [] },
			),
		);
		expect(unpatched.status).toBe(200);
		expect(env.pathIndex.getNodeByPath(space.tableId, "drop.log")).not.toBeNull();
		expect(env.pathIndex.getNodeByPath(space.tableId, "sub/other.log")).not.toBeNull();
	});

	it("keeps per-path anchor snapshots for multi-path claims and flat snapshots for single-path callers (F-19)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const aContent = "# Intro\n\nbody A";
		const bContent = "# Intro\n\nbody B";
		const space = registerSpace(env, root, {
			"a.md": aContent,
			"b.md": bContent,
		});
		const aHash = anchorsByName(
			extractAnchorsFromContent("a.md", aContent),
		).get("md:intro")?.contentHash;
		const bHash = anchorsByName(
			extractAnchorsFromContent("b.md", bContent),
		).get("md:intro")?.contentHash;
		expect(aHash).toBeTruthy();
		expect(bHash).toBeTruthy();
		expect(aHash).not.toBe(bHash);

		const routeClaim = await readJson(
			await call(depsFor(env), "POST", "/api/hub/claim", {
				space: space.identifier,
				paths: ["a.md", "b.md"],
				agentId: "agent-a",
				anchors: ["md:intro"],
				nowIso: T0,
			}),
		);
		expect(routeClaim.status).toBe(200);
		const routeClaims = (
			routeClaim.body.data as { claims: WorkspaceClaimRecord[] }
		).claims;
		const claimA = routeClaims.find(
			(claim) => claim.metadata?.path === "a.md",
		);
		const claimB = routeClaims.find(
			(claim) => claim.metadata?.path === "b.md",
		);
		expect(claimA?.metadata).toMatchObject({
			anchorSnapshots: { "md:intro": aHash },
		});
		expect(claimB?.metadata).toMatchObject({
			anchorSnapshots: { "md:intro": bHash },
		});

		env.occupancy.abort({
			agentId: "agent-a",
			all: true,
			space,
			nowIso: T0,
		});
		const direct = env.occupancy.claim({
			space,
			paths: ["a.md", "b.md"],
			agentId: "agent-b",
			anchors: ["md:intro"],
			anchorSnapshotsByPath: {
				"a.md": { "md:intro": aHash ?? "" },
				"b.md": { "md:intro": bHash ?? "" },
			},
			nowIso: T0,
		});
		expect(
			direct.claims.find((claim) => claim.metadata?.path === "a.md")?.metadata,
		).toMatchObject({ anchorSnapshots: { "md:intro": aHash } });
		expect(
			direct.claims.find((claim) => claim.metadata?.path === "b.md")?.metadata,
		).toMatchObject({ anchorSnapshots: { "md:intro": bHash } });

		env.occupancy.abort({
			agentId: "agent-b",
			all: true,
			space,
			nowIso: T0,
		});
		const flat = env.occupancy.claim({
			space,
			paths: ["a.md"],
			agentId: "agent-c",
			anchors: ["md:intro"],
			anchorSnapshots: { "md:intro": aHash ?? "" },
			nowIso: T0,
		});
		expect(flat.claims[0]?.metadata).toMatchObject({
			anchorSnapshots: { "md:intro": aHash },
		});
	});

	it("exposes and forwards MCP anchor fields, snapshots, and per-path snapshots (F-15)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const aContent = "# Intro\n\nbody A\n\n# API\n\napi A";
		const bContent = "# Intro\n\nbody B\n\n# API\n\napi B";
		const space = registerSpace(
			env,
			root,
			{ "a.md": aContent, "b.md": bContent },
			{ identifier: "mcp-anchor-space", mode: "enforce" },
		);
		const aAnchors = anchorsByName(
			extractAnchorsFromContent("a.md", aContent),
		);
		const bAnchors = anchorsByName(
			extractAnchorsFromContent("b.md", bContent),
		);
		const aIntro = aAnchors.get("md:intro")?.contentHash;
		const bIntro = bAnchors.get("md:intro")?.contentHash;
		expect(aIntro).toBeTruthy();
		expect(bIntro).toBeTruthy();

		const mcpServer = new McpHttpServer(
			"http://127.0.0.1:1/graphql",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
			},
		);
		const audience = {
			id: "mcp-anchor-agent",
			role: "writer" as const,
			tableIds: ["*"],
		};
		interface McpResponseBody {
			result?: {
				isError?: boolean;
				content?: Array<{ text?: string }>;
				structuredContent?: Record<string, unknown>;
				tools?: Array<{
					name: string;
					inputSchema: { properties?: Record<string, unknown> };
				}>;
			};
			error?: { code?: number; message?: string };
		}
		const mcpRequest = async (
			method: string,
			params?: Record<string, unknown>,
		): Promise<McpResponseBody> => {
			const response = await mcpServer.handleRequest(
				new Request("http://localhost/mcp", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method,
						...(params ? { params } : {}),
					}),
				}),
				audience,
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as McpResponseBody;
			expect(body.error).toBeUndefined();
			return body;
		};
		const callTool = async (
			name: string,
			args: Record<string, unknown>,
		): Promise<Record<string, unknown>> => {
			const body = await mcpRequest("tools/call", {
				name,
				arguments: args,
			});
			expect(body.result?.isError, name).toBe(false);
			const structured = body.result?.structuredContent;
			expect(structured, name).toBeDefined();
			expect(JSON.parse(body.result?.content?.[0]?.text ?? "{}")).toEqual(
				structured,
			);
			return structured ?? {};
		};

		try {
			const listed = await mcpRequest("tools/list");
			const tools = listed.result?.tools ?? [];
			const propertiesFor = (name: string): Record<string, unknown> =>
				tools.find((tool) => tool.name === name)?.inputSchema.properties ??
				{};
			expect(propertiesFor("hub_plan")).toHaveProperty("anchors");
			expect(propertiesFor("hub_claim")).toMatchObject({
				anchors: expect.anything(),
				anchorSnapshots: expect.anything(),
				anchorSnapshotsByPath: expect.anything(),
			});
			expect(propertiesFor("hub_check")).toHaveProperty("anchors");

			const plan = await callTool("hub_plan", {
				space: space.identifier,
				paths: ["a.md"],
				anchors: ["md:intro"],
			});
			const plans = plan.plans as Array<{
				targetProperties: string[];
			}>;
			expect(plans[0]?.targetProperties).toEqual(["md:intro"]);

			const claimed = await callTool("hub_claim", {
				space: space.identifier,
				paths: ["a.md", "b.md"],
				anchors: ["md:intro"],
				agentId: "mcp-anchor-agent",
			});
			const claims = claimed.claims as WorkspaceClaimRecord[];
			expect(
				claims.find((claim) => claim.metadata?.path === "a.md")?.metadata,
			).toMatchObject({
				anchorSnapshots: { "md:intro": aIntro },
			});
			expect(
				claims.find((claim) => claim.metadata?.path === "b.md")?.metadata,
			).toMatchObject({
				anchorSnapshots: { "md:intro": bIntro },
			});

			const foreign = await callTool("hub_check", {
				space: space.identifier,
				path: "a.md",
				agentId: "other-agent",
				op: "write",
				anchors: ["md:intro"],
			});
			expect(foreign.decision).toBe("deny");
			const foreignReport = foreign.report as {
				violations: Array<{ overlappingProperties: string[] }>;
			};
			expect(foreignReport.violations[0]?.overlappingProperties).toEqual([
				"md:intro",
			]);
			const otherAnchor = await callTool("hub_check", {
				space: space.identifier,
				path: "a.md",
				agentId: "other-agent",
				op: "write",
				anchors: ["md:api"],
			});
			expect(otherAnchor.decision).toBe("allow");

			env.occupancy.abort({
				agentId: "mcp-anchor-agent",
				all: true,
				space,
			});
			const perPath = await callTool("hub_claim", {
				space: space.identifier,
				paths: ["a.md", "b.md"],
				anchors: ["md:intro"],
				anchorSnapshotsByPath: {
					"a.md": { "md:intro": "explicit-a" },
					"b.md": { "md:intro": "explicit-b" },
				},
				agentId: "mcp-explicit-agent",
			});
			const perPathClaims = perPath.claims as WorkspaceClaimRecord[];
			expect(
				perPathClaims.find((claim) => claim.metadata?.path === "a.md")
					?.metadata,
			).toMatchObject({
				anchorSnapshots: { "md:intro": "explicit-a" },
			});
			expect(
				perPathClaims.find((claim) => claim.metadata?.path === "b.md")
					?.metadata,
			).toMatchObject({
				anchorSnapshots: { "md:intro": "explicit-b" },
			});

			env.occupancy.abort({
				agentId: "mcp-explicit-agent",
				all: true,
				space,
			});
			const flat = await callTool("hub_claim", {
				space: space.identifier,
				paths: ["a.md"],
				anchors: ["md:api"],
				anchorSnapshots: { "md:api": "explicit-flat" },
				agentId: "mcp-flat-agent",
			});
			const flatClaims = flat.claims as WorkspaceClaimRecord[];
			expect(flatClaims[0]?.metadata).toMatchObject({
				anchorSnapshots: { "md:api": "explicit-flat" },
			});
		} finally {
			await mcpServer.close();
		}
	});
});

describe("M5 watcher and input validation regressions (N-10, N-13)", () => {
	it("reconciles offline edits when startWatching requests reconcile and tears down cleanly (N-10)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const space = registerSpace(
			env,
			root,
			{ "doc.md": "v1" },
			{ identifier: "n10-offline-space" },
		);

		writeFileSync(join(root, "doc.md"), "v2", "utf8");
		writeFile(root, "new.md", "new");
		const { events, unsubscribe } = collectEvents(env.bus);
		try {
			env.mirror.startWatching(space.identifier, { reconcile: true });
			expect(
				env.pathIndex.getNodeByPath(space.tableId, "doc.md")?.contentHash,
			).toBe(sha256Hex("v2"));
			expect(
				env.pathIndex.getNodeByPath(space.tableId, "new.md")?.contentHash,
			).toBe(sha256Hex("new"));
			expect(
				events.some(
					(event) =>
						event.type === "path" &&
						event.op === "created" &&
						event.path === "new.md",
				),
			).toBe(true);
			expect(
				events.some(
					(event) =>
						event.type === "write" &&
						event.path === "doc.md" &&
						event.source === "watcher",
				),
			).toBe(true);
			env.mirror.stopWatching(space.identifier);
			expect(env.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 0,
				activeOsWatchers: 0,
				reusedWatchers: 0,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});
			env.mirror.close();
			env.mirror.dispose();
		} finally {
			unsubscribe();
		}
	});

	it("rejects explicit empty or blank properties/anchors across service, REST, and MCP (N-13)", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const space = registerSpace(
			env,
			root,
			{ "doc.md": "# Intro\n\nbody" },
			{ identifier: "n13-space", mode: "enforce" },
		);
		const deps = depsFor(env);
		const invalidInputs: Array<Record<string, unknown>> = [
			{ anchors: [] },
			{ anchors: [" "] },
			{ anchors: [""] },
			{ properties: [] },
			{ properties: ["   "] },
		];

		for (const input of invalidInputs) {
			const label = JSON.stringify(input);
			expect(
				() =>
					env.occupancy.plan({
						space,
						paths: ["doc.md"],
						agentId: "service-agent",
						...input,
					}),
				`plan ${label}`,
			).toThrowError(HubValidationError);
			expect(
				() =>
					env.occupancy.claim({
						space,
						paths: ["doc.md"],
						agentId: "service-agent",
						...input,
					}),
				`claim ${label}`,
			).toThrowError(HubValidationError);
			expect(
				() =>
					env.occupancy.check({
						space,
						path: "doc.md",
						agentId: "service-agent",
						op: "write",
						...input,
					}),
				`check ${label}`,
			).toThrowError(HubValidationError);
		}

		const restRoutes: Array<{
			path: string;
			body: Record<string, unknown>;
		}> = [
			{
				path: "/api/hub/plan",
				body: {
					space: space.identifier,
					paths: ["doc.md"],
					agentId: "rest-agent",
				},
			},
			{
				path: "/api/hub/claim",
				body: {
					space: space.identifier,
					paths: ["doc.md"],
					agentId: "rest-agent",
				},
			},
			{
				path: "/api/hub/check",
				body: {
					space: space.identifier,
					path: "doc.md",
					agentId: "rest-agent",
					op: "write",
				},
			},
		];
		for (const route of restRoutes) {
			for (const input of invalidInputs) {
				const response = await readJson(
					await call(deps, "POST", route.path, {
						...route.body,
						...input,
					}),
				);
				expect(
					response.status,
					`${route.path} ${JSON.stringify(input)}`,
				).toBe(400);
				expect(
					response.body.code,
					`${route.path} ${JSON.stringify(input)}`,
				).toBe("VALIDATION_ERROR");
			}
		}

		const mcpServer = new McpHttpServer(
			"http://127.0.0.1:1/graphql",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
			},
		);
		interface McpBody {
			result?: {
				isError?: boolean;
				content?: Array<{ text?: string }>;
				tools?: Array<{
					name: string;
					inputSchema: {
						properties?: Record<
							string,
							{ minItems?: number; items?: { minLength?: number } }
						>;
					};
				}>;
			};
			error?: { code?: number; message?: string };
		}
		const mcpCall = async (
			method: string,
			params?: Record<string, unknown>,
		): Promise<McpBody> => {
			const response = await mcpServer.handleRequest(
				new Request("http://localhost/mcp", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method,
						...(params ? { params } : {}),
					}),
				}),
				{ id: "mcp-n13", role: "writer", tableIds: ["*"] },
			);
			expect(response.status).toBe(200);
			return (await response.json()) as McpBody;
		};
		try {
			const listed = await mcpCall("tools/list");
			const tools = listed.result?.tools ?? [];
			for (const name of ["hub_plan", "hub_claim", "hub_check"]) {
				const tool = tools.find((candidate) => candidate.name === name);
				const properties = tool?.inputSchema.properties ?? {};
				expect(properties.properties?.minItems, name).toBe(1);
				expect(properties.properties?.items?.minLength, name).toBe(1);
				expect(properties.anchors?.minItems, name).toBe(1);
				expect(properties.anchors?.items?.minLength, name).toBe(1);
			}

			const mcpCases: Array<{
				name: string;
				arguments: Record<string, unknown>;
			}> = [
				{
					name: "hub_plan",
					arguments: {
						space: space.identifier,
						paths: ["doc.md"],
						agentId: "mcp-agent",
					},
				},
				{
					name: "hub_claim",
					arguments: {
						space: space.identifier,
						paths: ["doc.md"],
						agentId: "mcp-agent",
					},
				},
				{
					name: "hub_check",
					arguments: {
						space: space.identifier,
						path: "doc.md",
						agentId: "mcp-agent",
						op: "write",
					},
				},
			];
			for (const testCase of mcpCases) {
				for (const input of invalidInputs) {
					const body = await mcpCall("tools/call", {
						name: testCase.name,
						arguments: { ...testCase.arguments, ...input },
					});
					const label = `${testCase.name} ${JSON.stringify(input)}`;
					const schemaRejected = body.error?.code === -32602;
					const executionRejected = body.result?.isError === true;
					expect(
						schemaRejected || executionRejected,
						label,
					).toBe(true);
					if (executionRejected) {
						const payload = JSON.parse(
							body.result?.content?.[0]?.text ?? "{}",
						) as { code?: string };
						expect(payload.code, label).toBe("VALIDATION_ERROR");
					}
				}
			}
		} finally {
			await mcpServer.close();
		}
	});
});
