/**
 * QA-07: 50 concurrent logical agents exercising real SQLite, path indexing,
 * occupancy, and write-report services under mixed plan/claim/check/
 * report-write/complete/abort waves.
 */

import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PathClaimConflictError,
	type PathIndexService,
	type PathOccupancyService,
	type HubCheckResult,
} from "@/application/hub/index.js";
import type { HubSpaceRecord } from "@/application/hub/PathIndexService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import {
	type AgentWorkspaceCrdtService,
	WorkspaceClaimConflictError,
	type WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

const AGENT_COUNT = 50;
const DIRECTORY_COUNT = 10;
const FILES_PER_DIRECTORY = 20;
const HOT_FILE_COUNT = 5;
const TTL_MS = 600_000;

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const writeReportServices: WriteReportService[] = [];

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	workspace: AgentWorkspaceCrdtService;
	occupancy: PathOccupancyService;
	writeReports: WriteReportService;
}

interface AgentState {
	id: string;
	index: number;
	claims: WorkspaceClaimRecord[];
	claimCounter: number;
}

function makeTempDir(prefix = "agent-hub-load-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function write(root: string, rel: string, content: string): void {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function yieldTurn(): Promise<void> {
	return Promise.resolve();
}

function roundMs(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], fraction: number): number {
	if (sorted.length === 0) return 0;
	const index = Math.min(
		sorted.length - 1,
		Math.max(0, Math.ceil(fraction * sorted.length) - 1),
	);
	return sorted[index] ?? 0;
}

function claimPath(claim: WorkspaceClaimRecord): string {
	const path = claim.metadata?.path;
	return typeof path === "string" ? path : "";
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
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const writeReports = new WriteReportService(pathIndex, occupancy, bus, {
		untrackedDelayMs: 5_000,
	});
	writeReportServices.push(writeReports);
	const mirror = new SpaceMirror(pathIndex, {
		debounceMs: 20,
		writeReports,
		occupancy,
	});
	mirrors.push(mirror);
	return {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		workspace,
		occupancy,
		writeReports,
	};
}

afterEach(async () => {
	for (const mirror of mirrors.splice(0)) {
		try {
			mirror.dispose();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const writeReports of writeReportServices.splice(0)) {
		try {
			writeReports.close();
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

describe("QA-07 50 concurrent agents load and contention", () => {
	it("preserves claim atomicity, decision consistency, and SQLITE_BUSY-free latency under mixed waves", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		for (
			let directoryIndex = 0;
			directoryIndex < DIRECTORY_COUNT;
			directoryIndex += 1
		) {
			for (
				let fileIndex = 0;
				fileIndex < FILES_PER_DIRECTORY;
				fileIndex += 1
			) {
				const relPath = `dir-${String(directoryIndex).padStart(2, "0")}/file-${String(fileIndex).padStart(2, "0")}.ts`;
				write(
					root,
					relPath,
					`export const value = ${directoryIndex * 100 + fileIndex};\n`,
				);
			}
		}
		const space: HubSpaceRecord = env.mirror.registerAndScanSpace({
			identifier: "load-space",
			rootPath: root,
			mode: "advisory",
			autoWatch: false,
		}).space;
		const allFilePaths = env.pathIndex
			.listIndexedPaths(space.tableId)
			.filter((node) => node.kind === "file")
			.map((node) => node.path)
			.sort();
		expect(allFilePaths).toHaveLength(
			DIRECTORY_COUNT * FILES_PER_DIRECTORY,
		);
		const hotPaths = Array.from(
			{ length: HOT_FILE_COUNT },
			(_, index) => allFilePaths[index * 20] ?? allFilePaths[index] ?? "",
		);
		expect(new Set(hotPaths).size).toBe(HOT_FILE_COUNT);
		const hotSet = new Set(hotPaths);
		const nonHotPaths = allFilePaths.filter((path) => !hotSet.has(path));
		const disjointFor = (agentIndex: number): string => {
			const index = (agentIndex * 3) % nonHotPaths.length;
			return nonHotPaths[index] ?? allFilePaths[0] ?? "";
		};
		const hotFor = (agentIndex: number, offset: number): string =>
			hotPaths[(agentIndex + offset) % HOT_FILE_COUNT] ?? hotPaths[0] ?? "";
		const nodeIdByPath = new Map(
			env.pathIndex
				.listIndexedPaths(space.tableId)
				.map((node) => [node.path, node.id] as const),
		);

		const agents: AgentState[] = Array.from(
			{ length: AGENT_COUNT },
			(_, index) => ({
				id: `load-agent-${String(index).padStart(2, "0")}`,
				index,
				claims: [],
				claimCounter: 0,
			}),
		);
		const durations: number[] = [];
		let ops = 0;
		let conflicts = 0;
		const unexpectedErrors: unknown[] = [];
		const atomicityViolations: string[] = [];
		const partialClaimViolations: string[] = [];
		const consistencyViolations: string[] = [];
		const decisionCounts: Record<"allow" | "warn" | "deny", number> = {
			allow: 0,
			warn: 0,
			deny: 0,
		};

		type ActiveClaimEntry = {
			claimId: string;
			agentId: string;
			planId: string;
			properties: string[];
		};
		const activeClaimsByNode = new Map<
			string,
			Map<string, ActiveClaimEntry>
		>();
		let claimEventCount = 0;
		const unsubscribe = env.bus.subscribe((event) => {
			if (event.type !== "claim") return;
			claimEventCount += 1;
			const claim = event.claim;
			const key = `${claim.tableId}\u0000${claim.nodeId}`;
			let active = activeClaimsByNode.get(key);
			if (!active) {
				active = new Map();
				activeClaimsByNode.set(key, active);
			}
			if (claim.status === "claimed" || claim.status === "updating") {
				active.set(claim.claimId, {
					claimId: claim.claimId,
					agentId: claim.agentId,
					planId: claim.planId,
					properties: claim.properties,
				});
				const exclusive = [...active.values()].filter((entry) =>
					entry.properties.includes("*"),
				);
				if (exclusive.length > 1) {
					atomicityViolations.push(
						`node ${key} has multiple active exclusive claims: ${exclusive
							.map((entry) => `${entry.agentId}:${entry.claimId}`)
							.join(", ")}`,
					);
				}
			} else {
				active.delete(claim.claimId);
				if (active.size === 0) activeClaimsByNode.delete(key);
			}
		});

		const recordUnexpected = (
			agentId: string,
			label: string,
			error: unknown,
		): void => {
			unexpectedErrors.push({ agentId, label, error });
		};

		const measure = <T>(work: () => T): T => {
			const started = performance.now();
			try {
				return work();
			} finally {
				durations.push(performance.now() - started);
				ops += 1;
			}
		};

		const refreshAgentClaims = (agent: AgentState): void => {
			agent.claims = env.workspace
				.listClaims({ tableId: space.tableId })
				.filter((claim) => claim.agentId === agent.id);
		};

		const recordPlan = (
			agent: AgentState,
			path: string,
			wave: string,
		): void => {
			try {
				measure(() =>
					env.occupancy.plan({
						space,
						paths: [path],
						agentId: agent.id,
						planId: `plan-${agent.id}-${wave}`,
						notice: `${agent.id} planning ${path}`,
						ttlMs: TTL_MS,
					}),
				);
			} catch (error) {
				recordUnexpected(agent.id, "plan", error);
			}
		};

		const recordClaimAttempt = (
			agent: AgentState,
			paths: string[],
			label: string,
		): void => {
			const planId = `claim-${agent.id}-${label}-${agent.claimCounter++}`;
			const started = performance.now();
			try {
				env.occupancy.claim({
					space,
					paths,
					agentId: agent.id,
					planId,
					ttlMs: TTL_MS,
					notice: `${agent.id} claiming ${paths.join(",")}`,
				});
				refreshAgentClaims(agent);
			} catch (error) {
				if (
					error instanceof PathClaimConflictError ||
					error instanceof WorkspaceClaimConflictError
				) {
					conflicts += 1;
					const leaked = env.db
						.query<{ claim_id: string }, [string]>(
							`SELECT claim_id FROM agent_workspace_claims
							 WHERE plan_id = ? LIMIT 1`,
						)
						.get(planId);
					if (leaked) {
						partialClaimViolations.push(
							`rejected claim plan '${planId}' leaked claim '${leaked.claim_id}'`,
						);
					}
				} else {
					recordUnexpected(agent.id, `claim:${label}`, error);
				}
			} finally {
				durations.push(performance.now() - started);
				ops += 1;
			}
		};

		const recordCheck = (
			agentId: string,
			path: string,
			mode?: "enforce",
		): HubCheckResult | undefined => {
			const started = performance.now();
			try {
				const result = env.occupancy.check({
					space,
					path,
					agentId,
					op: "write",
					...(mode ? { mode } : {}),
				});
				decisionCounts[result.decision] += 1;
				const nodeId = nodeIdByPath.get(path);
				const active = nodeId
					? [
							...(activeClaimsByNode.get(
								`${space.tableId}\u0000${nodeId}`,
							)?.values() ?? []),
						].filter((entry) => entry.agentId !== agentId)
					: [];
				const expected =
					active.length === 0
						? "allow"
						: mode === "enforce"
							? "deny"
							: "warn";
				if (result.decision !== expected) {
					consistencyViolations.push(
						`check ${agentId} on ${path} expected ${expected} but got ${result.decision} (active: ${active
							.map((entry) => entry.agentId)
							.join(",")})`,
					);
				} else if (expected === "allow") {
					if (result.report.violations.length > 0) {
						consistencyViolations.push(
							`check ${agentId} on ${path} allowed with unexpected violations`,
						);
					}
				} else {
					const holderIds = new Set(
						result.report.violations.map((violation) => violation.holderId),
					);
					if (!active.some((entry) => holderIds.has(entry.agentId))) {
						consistencyViolations.push(
							`check ${agentId} on ${path} ${result.decision} missing live holder IDs (active: ${active
								.map((entry) => entry.agentId)
								.join(",")}; got: ${[...holderIds].join(",")})`,
						);
					}
				}
				return result;
			} catch (error) {
				recordUnexpected(agentId, "check", error);
				return undefined;
			} finally {
				durations.push(performance.now() - started);
				ops += 1;
			}
		};

		const recordReportWrite = (
			agent: AgentState,
			path: string,
			wave: string,
		): void => {
			try {
				const contentHash = sha256(`${agent.id}:${wave}:${path}`);
				measure(() =>
					env.writeReports.reportWrite({
						space,
						path,
						agentId: agent.id,
						contentHash,
						source: "hook",
					}),
				);
			} catch (error) {
				recordUnexpected(agent.id, "report-write", error);
			}
		};

		const recordComplete = (
			agent: AgentState,
			claimId: string,
		): void => {
			try {
				measure(() =>
					env.occupancy.complete({
						agentId: agent.id,
						claimIds: [claimId],
						handoffSummary: `${agent.id} completed ${claimId}`,
					}),
				);
			} catch (error) {
				recordUnexpected(agent.id, "complete", error);
			} finally {
				refreshAgentClaims(agent);
			}
		};

		const recordAbort = (agent: AgentState, claimId: string): void => {
			try {
				measure(() =>
					env.occupancy.abort({
						agentId: agent.id,
						claimIds: [claimId],
						reason: `${agent.id} aborted ${claimId}`,
					}),
				);
			} catch (error) {
				recordUnexpected(agent.id, "abort", error);
			} finally {
				refreshAgentClaims(agent);
			}
		};

		// Wave 1: concurrent plans and overlapping single/multi-path claims.
		await Promise.all(
			agents.map(async (agent) => {
				await yieldTurn();
				recordPlan(agent, disjointFor(agent.index), "wave1");
				await yieldTurn();
				const hotTarget = hotFor(agent.index, 0);
				if (agent.index % 4 === 0) {
					recordClaimAttempt(
						agent,
						[hotTarget, disjointFor(agent.index)],
						"wave1-multi",
					);
				} else {
					recordClaimAttempt(agent, [hotTarget], "wave1-single");
				}
				await yieldTurn();
				if (agent.index % 7 === 3) {
					recordClaimAttempt(
						agent,
						[hotFor(agent.index, 2)],
						"wave1-extra",
					);
				}
			}),
		);

		// Wave 2: checks against live holders, write reports, and mixed
		// complete/abort lifecycles.
		await Promise.all(
			agents.map(async (agent) => {
				await yieldTurn();
				recordCheck(
					agent.id,
					hotFor(agent.index, 0),
					agent.index % 7 === 0 ? "enforce" : undefined,
				);
				await yieldTurn();
				recordCheck(agent.id, disjointFor(agent.index));
				await yieldTurn();
				const heldClaim = agent.claims[0];
				const reportPath =
					(heldClaim ? claimPath(heldClaim) : "") ||
					disjointFor(agent.index);
				recordReportWrite(agent, reportPath, "wave2");
				await yieldTurn();
				if (agent.claims.length > 0) {
					const firstClaim = agent.claims[0];
					if (!firstClaim) return;
					if (agent.index % 2 === 0) {
						recordComplete(agent, firstClaim.claimId);
					} else if (agent.index % 3 === 0) {
						recordAbort(agent, firstClaim.claimId);
					}
				}
			}),
		);

		// Wave 3: new plans/claims on shifted hot files, checks, write reports,
		// and final release of every remaining claim.
		await Promise.all(
			agents.map(async (agent) => {
				await yieldTurn();
				recordPlan(agent, disjointFor(agent.index), "wave3");
				await yieldTurn();
				const hotTarget = hotFor(agent.index, 1);
				if (agent.index % 5 === 0) {
					recordClaimAttempt(
						agent,
						[
							hotTarget,
							disjointFor((agent.index + 7) % AGENT_COUNT),
						],
						"wave3-multi",
					);
				} else {
					recordClaimAttempt(agent, [hotTarget], "wave3-single");
				}
				await yieldTurn();
				recordCheck(
					agent.id,
					hotTarget,
					agent.index % 6 === 0 ? "enforce" : undefined,
				);
				await yieldTurn();
				recordReportWrite(agent, disjointFor(agent.index), "wave3");
				await yieldTurn();
				for (const claim of [...agent.claims]) {
					if (agent.index % 2 === 0) {
						recordComplete(agent, claim.claimId);
					} else {
						recordAbort(agent, claim.claimId);
					}
					await yieldTurn();
				}
			}),
		);

		// Ensure no live claims remain before deterministic verification.
		for (const agent of agents) {
			if (agent.claims.length > 0) {
				refreshAgentClaims(agent);
				if (agent.claims.length > 0) {
					try {
						measure(() =>
							env.occupancy.abort({
								agentId: agent.id,
								all: true,
								space,
								reason: "load wave cleanup",
							}),
						);
					} catch (error) {
						recordUnexpected(agent.id, "cleanup-abort", error);
					}
					refreshAgentClaims(agent);
				}
			}
		}
		expect(
			env.workspace.listClaims({ tableId: space.tableId }),
		).toHaveLength(0);

		// Deterministic holder/decision verification wave.
		const verifySingle = nonHotPaths[10] ?? disjointFor(0);
		const verifyMulti1 = nonHotPaths[11] ?? disjointFor(1);
		const verifyMulti2 = nonHotPaths[12] ?? disjointFor(2);
		const verifyFree = nonHotPaths[13] ?? disjointFor(3);
		measure(() => {
			env.occupancy.claim({
				space,
				paths: [verifySingle],
				agentId: "verify-holder-a",
				planId: "verify-plan-a",
				ttlMs: TTL_MS,
				notice: "verify single",
			});
			const multi = env.occupancy.claim({
				space,
				paths: [verifyMulti1, verifyMulti2],
				agentId: "verify-holder-b",
				planId: "verify-plan-b",
				ttlMs: TTL_MS,
				notice: "verify multi",
			});
			expect(multi.claims).toHaveLength(2);
		});
		const freeCheck = recordCheck("verify-checker-free", verifyFree);
		expect(freeCheck?.decision).toBe("allow");
		const warnCheck = recordCheck("verify-checker-warn", verifySingle);
		expect(warnCheck?.decision).toBe("warn");
		expect(
			warnCheck?.report.violations.some(
				(violation) => violation.holderId === "verify-holder-a",
			),
		).toBe(true);
		const denyCheck = recordCheck(
			"verify-checker-deny",
			verifySingle,
			"enforce",
		);
		expect(denyCheck?.decision).toBe("deny");
		expect(
			denyCheck?.report.violations.some(
				(violation) => violation.holderId === "verify-holder-a",
			),
		).toBe(true);
		expect(
			recordCheck("verify-holder-a", verifySingle)?.decision,
		).toBe("allow");
		expect(
			recordCheck("verify-checker-multi", verifyMulti1, "enforce")?.decision,
		).toBe("deny");
		expect(
			recordCheck("verify-checker-multi-warn", verifyMulti2)?.decision,
		).toBe("warn");

		// Multi-path claim conflict on a held path rolls back the free path too.
		const conflictPlanId = "verify-plan-conflict";
		let conflictError: unknown;
		const conflictStarted = performance.now();
		try {
			env.occupancy.claim({
				space,
				paths: [verifyMulti2, verifyFree],
				agentId: "verify-holder-c",
				planId: conflictPlanId,
				ttlMs: TTL_MS,
			});
		} catch (error) {
			conflictError = error;
		} finally {
			durations.push(performance.now() - conflictStarted);
			ops += 1;
		}
		expect(conflictError).toBeInstanceOf(PathClaimConflictError);
		conflicts += 1;
		const leakedConflict = env.db
			.query<{ claim_id: string }, [string]>(
				`SELECT claim_id FROM agent_workspace_claims WHERE plan_id = ? LIMIT 1`,
			)
			.get(conflictPlanId);
		if (leakedConflict) {
			partialClaimViolations.push(
				`deterministic multi-path conflict leaked claim '${leakedConflict.claim_id}'`,
			);
		}
		expect(recordCheck("verify-checker-after", verifyFree)?.decision).toBe(
			"allow",
		);
		measure(() => {
			env.occupancy.abort({
				agentId: "verify-holder-a",
				all: true,
				space,
				reason: "verify cleanup",
			});
			env.occupancy.abort({
				agentId: "verify-holder-b",
				all: true,
				space,
				reason: "verify cleanup",
			});
		});
		expect(
			env.workspace.listClaims({ tableId: space.tableId }),
		).toHaveLength(0);
		expect(activeClaimsByNode.size).toBe(0);
		unsubscribe();

		const sortedDurations = [...durations].sort((left, right) => left - right);
		const p50Ms = roundMs(percentile(sortedDurations, 0.5));
		const p95Ms = roundMs(percentile(sortedDurations, 0.95));
		const maxMs = roundMs(sortedDurations.at(-1) ?? 0);
		const summary = {
			agents: AGENT_COUNT,
			ops,
			conflicts,
			errors: unexpectedErrors.length,
			p50Ms,
			p95Ms,
			maxMs,
		};
		console.log(JSON.stringify(summary));
		console.log(
			`SLI-12 (p95 <= 100ms): ${p95Ms <= 100 ? "met" : "not met"} (p95=${p95Ms}ms)`,
		);

		expect(claimEventCount).toBeGreaterThan(0);
		expect(conflicts).toBeGreaterThan(0);
		expect(unexpectedErrors).toEqual([]);
		expect(
			unexpectedErrors.filter((entry) =>
				/SQLITE_BUSY|database is locked/i.test(
					String(
						(entry as { error?: { message?: string } }).error?.message ?? entry,
					),
				),
			),
		).toEqual([]);
		expect(atomicityViolations).toEqual([]);
		expect(partialClaimViolations).toEqual([]);
		expect(consistencyViolations).toEqual([]);
		expect(decisionCounts.allow).toBeGreaterThan(0);
		expect(decisionCounts.warn).toBeGreaterThan(0);
		expect(decisionCounts.deny).toBeGreaterThan(0);
		expect(summary.agents).toBe(50);
		expect(p95Ms).toBeLessThan(500);
	}, 60_000);
});
