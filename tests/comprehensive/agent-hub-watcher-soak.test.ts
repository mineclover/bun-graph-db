/**
 * QA-09: Multi-space shared watcher promotion/absorption soak test using real
 * OS watchers and bounded scratch-file readiness probes (no blind warm-up
 * sleeps) across repeated root and child unregister/re-register cycles.
 */

import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { SpaceMirror as SpaceMirrorImpl } from "@/application/hub/SpaceMirror.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import type { WorkspaceEvent } from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";

const ALL_SPACE_IDS = [
	"root",
	"child-a",
	"child-a-deep",
	"child-b",
	"child-c",
] as const;
const CHILD_SPACE_IDS = [
	"child-a",
	"child-a-deep",
	"child-b",
	"child-c",
] as const;

type SpaceId = (typeof ALL_SPACE_IDS)[number];

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];

interface TestEnv {
	container: DIContainer;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
}

interface SpaceSpec {
	id: SpaceId;
	root: string;
	tableId: string;
	targetAbs: string;
}

function makeTempDir(prefix = "agent-hub-watcher-soak-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function writeFile(absPath: string, content: string): void {
	mkdirSync(join(absPath, ".."), { recursive: true });
	writeFileSync(absPath, content, "utf8");
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function makeEnv(): Promise<TestEnv> {
	const container = await createTestContainer();
	containers.push(container);
	const pathIndex = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const bus = await container.resolve<WorkspaceEventBus>(
		CommonTokens.WORKSPACE_EVENT_BUS,
	);
	const mirror = new SpaceMirrorImpl(pathIndex, { debounceMs: 20 });
	mirrors.push(mirror);
	return { container, pathIndex, mirror, bus };
}

async function waitForHash(
	env: TestEnv,
	tableId: string,
	relPath: string,
	expectedHash: string,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const node = env.pathIndex.getNodeByPath(tableId, relPath);
		if (node?.contentHash === expectedHash) return;
		if (Date.now() > deadline) {
			throw new Error(
				`Timed out waiting for '${relPath}' in ${tableId} to hash ${expectedHash}`,
			);
		}
		await sleep(15);
	}
}

/**
 * Bounded scratch-file readiness probe for macOS FSEvents warm-up. Retries
 * with fresh content until the specific space observes a change.
 */
async function waitForSpaceWatcherReady(
	env: TestEnv,
	space: SpaceSpec,
	timeoutMs = 10_000,
): Promise<void> {
	const probeName = `watcher-probe-${space.id}.md`;
	const probePath = join(space.root, probeName);
	const deadline = Date.now() + timeoutMs;
	let attempt = 0;
	while (Date.now() < deadline) {
		attempt += 1;
		const content = `# probe ${space.id} attempt ${attempt} ${Date.now()}\n`;
		writeFile(probePath, content);
		const expectedHash = sha256(content);
		const attemptDeadline = Date.now() + 350;
		while (Date.now() < attemptDeadline) {
			const node = env.pathIndex.getNodeByPath(space.tableId, probeName);
			if (node?.contentHash === expectedHash) return;
			await sleep(15);
		}
		await sleep(40);
	}
	throw new Error(
		`Timed out waiting for watcher readiness on '${space.id}'`,
	);
}

function targetRelInSpace(space: SpaceSpec, targetAbs: string): string | null {
	if (!isInside(space.root, targetAbs)) return null;
	const rel = relative(space.root, targetAbs);
	if (rel === "") return "";
	return rel.split(sep).join("/");
}

afterEach(async () => {
	for (const mirror of mirrors.splice(0)) {
		try {
			mirror.dispose();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const container of containers.splice(0)) {
		try {
			await container.dispose();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const dir of tempDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("QA-09 multi-space watcher promotion, absorption, and soak", () => {
	it(
		"keeps shared watcher stats, routing, and isolation consistent through repeated promote/absorb cycles and closes cleanly",
		async () => {
			const env = await makeEnv();
			const pendingCounts: number[] = [];
			let skippedErrors = 0;
			let reconcileCount = 0;
			env.mirror.setTelemetry({
				onPendingPaths: (count) => pendingCounts.push(count),
				onReconcile: () => {
					reconcileCount += 1;
				},
				onSkipped: (reason, count) => {
					if (reason === "error") skippedErrors += count;
				},
			});

			const rootRaw = makeTempDir();
			mkdirSync(join(rootRaw, "a", "deep"), { recursive: true });
			mkdirSync(join(rootRaw, "b"), { recursive: true });
			mkdirSync(join(rootRaw, "c"), { recursive: true });
			writeFile(join(rootRaw, "root-target.md"), "# root target v0\n");
			writeFile(join(rootRaw, "a", "a-target.md"), "# a target v0\n");
			writeFile(
				join(rootRaw, "a", "deep", "deep-target.md"),
				"# deep target v0\n",
			);
			writeFile(join(rootRaw, "b", "b-target.md"), "# b target v0\n");
			writeFile(join(rootRaw, "c", "c-target.md"), "# c target v0\n");

			const registered = new Map<SpaceId, HubSpaceRecord>();
			const rootsById: Record<SpaceId, string> = {
				root: rootRaw,
				"child-a": join(rootRaw, "a"),
				"child-a-deep": join(rootRaw, "a", "deep"),
				"child-b": join(rootRaw, "b"),
				"child-c": join(rootRaw, "c"),
			};
			for (const id of ALL_SPACE_IDS) {
				const { space } = env.mirror.registerAndScanSpace({
					identifier: id,
					rootPath: rootsById[id],
					autoWatch: false,
				});
				registered.set(id, space);
			}
			const specs: Record<SpaceId, SpaceSpec> = {
				root: {
					id: "root",
					root: registered.get("root")?.rootPath ?? rootRaw,
					tableId: registered.get("root")?.tableId ?? "",
					targetAbs: "",
				},
				"child-a": {
					id: "child-a",
					root: registered.get("child-a")?.rootPath ?? rootsById["child-a"],
					tableId: registered.get("child-a")?.tableId ?? "",
					targetAbs: "",
				},
				"child-a-deep": {
					id: "child-a-deep",
					root:
						registered.get("child-a-deep")?.rootPath ??
						rootsById["child-a-deep"],
					tableId: registered.get("child-a-deep")?.tableId ?? "",
					targetAbs: "",
				},
				"child-b": {
					id: "child-b",
					root: registered.get("child-b")?.rootPath ?? rootsById["child-b"],
					tableId: registered.get("child-b")?.tableId ?? "",
					targetAbs: "",
				},
				"child-c": {
					id: "child-c",
					root: registered.get("child-c")?.rootPath ?? rootsById["child-c"],
					tableId: registered.get("child-c")?.tableId ?? "",
					targetAbs: "",
				},
			};
			specs.root.targetAbs = join(specs.root.root, "root-target.md");
			specs["child-a"].targetAbs = join(
				specs["child-a"].root,
				"a-target.md",
			);
			specs["child-a-deep"].targetAbs = join(
				specs["child-a-deep"].root,
				"deep-target.md",
			);
			specs["child-b"].targetAbs = join(
				specs["child-b"].root,
				"b-target.md",
			);
			specs["child-c"].targetAbs = join(
				specs["child-c"].root,
				"c-target.md",
			);

			const events: WorkspaceEvent[] = [];
			const unsubscribeEvents = env.bus.subscribe((event) =>
				events.push(event),
			);

			const applyEditsAndVerify = async (
				watchedIds: ReadonlySet<SpaceId>,
				editedSpaceIds: readonly SpaceId[],
				label: string,
				cycle: number,
			): Promise<Map<SpaceId, string>> => {
				const editedHashes = new Map<SpaceId, string>();
				for (const editedId of editedSpaceIds) {
					const content = `# ${editedId} ${label} cycle ${cycle} ${Date.now()}\n`;
					writeFile(specs[editedId].targetAbs, content);
					editedHashes.set(editedId, sha256(content));
				}
				const expectedNodes: Array<{
					spaceId: SpaceId;
					relPath: string;
					hash: string;
				}> = [];
				for (const editedId of editedSpaceIds) {
					const targetAbs = specs[editedId].targetAbs;
					const hash = editedHashes.get(editedId);
					if (!hash) continue;
					for (const spaceId of ALL_SPACE_IDS) {
						if (!watchedIds.has(spaceId)) continue;
						const relPath = targetRelInSpace(specs[spaceId], targetAbs);
						if (relPath === null || relPath === "") continue;
						expectedNodes.push({ spaceId, relPath, hash });
					}
				}
				await Promise.all(
					expectedNodes.map(async (entry) => {
						await waitForHash(
							env,
							specs[entry.spaceId].tableId,
							entry.relPath,
							entry.hash,
						);
					}),
				);
				for (const spaceId of ALL_SPACE_IDS) {
					const spec = specs[spaceId];
					for (const editedId of editedSpaceIds) {
						const hash = editedHashes.get(editedId);
						if (!hash) continue;
						const relPath = targetRelInSpace(
							spec,
							specs[editedId].targetAbs,
						);
						const shouldUpdate =
							watchedIds.has(spaceId) &&
							relPath !== null &&
							relPath !== "";
						if (shouldUpdate) {
							const updated = env.pathIndex.getNodeByPath(
								spec.tableId,
								relPath,
							);
							expect(
								updated?.contentHash,
								`${spaceId} must update ${relPath} (${label})`,
							).toBe(hash);
							continue;
						}
						const leaking = env.pathIndex
							.listIndexedPaths(spec.tableId)
							.filter((node) => node.contentHash === hash);
						expect(
							leaking,
							`${spaceId} must not receive ${editedId} edit (${label})`,
						).toHaveLength(0);
					}
				}
				return editedHashes;
			};

			// Root registered first, then children reuse the root OS watcher.
			env.mirror.startWatching("root");
			for (const childId of CHILD_SPACE_IDS) {
				env.mirror.startWatching(childId);
			}
			expect(env.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 5,
				activeOsWatchers: 1,
				reusedWatchers: 4,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});

			const allWatched = new Set<SpaceId>(ALL_SPACE_IDS);
			for (let cycle = 0; cycle < 6; cycle += 1) {
				// Promote children by stopping the owner root.
				env.mirror.stopWatching("root");
				expect(env.mirror.getWatcherStats()).toEqual({
					watchedSpaces: 4,
					activeOsWatchers: 3,
					reusedWatchers: 1,
					watcherErrors: 0,
					watcherRecoveries: 0,
					deadOsWatchers: 0,
				});
				for (const childId of CHILD_SPACE_IDS) {
					await waitForSpaceWatcherReady(env, specs[childId]);
				}
				const childWatched = new Set<SpaceId>(CHILD_SPACE_IDS);
				await applyEditsAndVerify(
					childWatched,
					[...CHILD_SPACE_IDS],
					"promoted-children",
					cycle,
				);

				// Re-registering root absorbs child watchers back into one owner.
				env.mirror.startWatching("root");
				expect(env.mirror.getWatcherStats()).toEqual({
					watchedSpaces: 5,
					activeOsWatchers: 1,
					reusedWatchers: 4,
					watcherErrors: 0,
					watcherRecoveries: 0,
					deadOsWatchers: 0,
				});
				for (const spaceId of ALL_SPACE_IDS) {
					await waitForSpaceWatcherReady(env, specs[spaceId]);
				}
				await applyEditsAndVerify(
					allWatched,
					[...ALL_SPACE_IDS],
					"absorbed-root",
					cycle,
				);

				// Unregister and re-register one child each cycle while the root
				// watcher stays active.
				const childId = CHILD_SPACE_IDS[cycle % CHILD_SPACE_IDS.length];
				if (!childId) continue;
				env.mirror.stopWatching(childId);
				expect(env.mirror.getWatcherStats()).toEqual({
					watchedSpaces: 4,
					activeOsWatchers: 1,
					reusedWatchers: 3,
					watcherErrors: 0,
					watcherRecoveries: 0,
					deadOsWatchers: 0,
				});
				const withoutChild = new Set<SpaceId>(
					ALL_SPACE_IDS.filter((id) => id !== childId),
				);
				await applyEditsAndVerify(
					withoutChild,
					[childId],
					"child-stopped",
					cycle,
				);
				env.mirror.startWatching(childId);
				expect(env.mirror.getWatcherStats()).toEqual({
					watchedSpaces: 5,
					activeOsWatchers: 1,
					reusedWatchers: 4,
					watcherErrors: 0,
					watcherRecoveries: 0,
					deadOsWatchers: 0,
				});
				await waitForSpaceWatcherReady(env, specs[childId]);
				await applyEditsAndVerify(
					allWatched,
					[childId],
					"child-reattached",
					cycle,
				);
			}
			expect(reconcileCount).toBeGreaterThan(0);
			expect(skippedErrors).toBe(0);

			events.length = 0;
			env.mirror.close();
			expect(env.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 0,
				activeOsWatchers: 0,
				reusedWatchers: 0,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});
			expect(pendingCounts.at(-1)).toBe(0);
			expect(env.pathIndex.listSpaces()).toHaveLength(5);
			expect(skippedErrors).toBe(0);
			env.mirror.dispose();
			expect(env.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 0,
				activeOsWatchers: 0,
				reusedWatchers: 0,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});
			// Negative leak check after close: a new edit must not reach the index.
			const closedContent = `# closed ${Date.now()}\n`;
			writeFile(specs.root.targetAbs, closedContent);
			await sleep(120);
			expect(events).toEqual([]);
			expect(
				env.pathIndex.getNodeByPath(specs.root.tableId, "root-target.md")
					?.contentHash,
			).not.toBe(sha256(closedContent));
			unsubscribeEvents();
		},
		180_000,
	);
});
