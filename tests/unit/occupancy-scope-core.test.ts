import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	covers,
	createTableCellScope,
	createTableLockScope,
	createTableRootScope,
	createTableRowLockScope,
	createTableRowScope,
	intersectsFacets,
	isPrefix,
	normalizeFacets,
	normalizeScope,
	overlappingFacets,
	overlaps,
	type Scope,
	ScopeValidationError,
	type ScopeFacets,
	TABLE_ROWS_FACET,
	WILDCARD_FACET,
} from "@/application/occupancy/core/index.js";
import {
	findPropertyOverlap,
	normalizePropertyScope,
} from "@/application/services/OccupancyPolicy.js";

function scope(
	space: string,
	path: readonly string[],
	depth: "self" | "subtree" = "self",
	facets?: ScopeFacets,
): Scope {
	return normalizeScope({ space, path, depth, facets });
}

function expectValidationError(run: () => unknown): void {
	let thrown: unknown;
	try {
		run();
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(ScopeValidationError);
	expect((thrown as ScopeValidationError).code).toBe("VALIDATION_ERROR");
}

describe("normalizeFacets truth table", () => {
	it("trims, deduplicates, sorts, and collapses wildcards", () => {
		const cases: Array<{
			name: string;
			input: ScopeFacets | undefined;
			expected: ScopeFacets;
		}> = [
			{
				name: "omitted facets default to the wildcard",
				input: undefined,
				expected: "*",
			},
			{ name: "explicit scalar wildcard", input: "*", expected: "*" },
			{
				name: "single wildcard collapses to scalar wildcard",
				input: ["*"],
				expected: "*",
			},
			{
				name: "wildcard absorbs a list",
				input: ["*", "owner"],
				expected: "*",
			},
			{
				name: "wildcard absorbed regardless of position",
				input: ["owner", "*"],
				expected: "*",
			},
			{
				name: "trims, dedupes, and sorts facet names",
				input: [" status ", "owner", "owner", "status"],
				expected: ["owner", "status"],
			},
			{
				name: "facet names are case-sensitive",
				input: ["z", "A", "a"],
				expected: ["A", "a", "z"],
			},
			{
				name: "table rows facet is an ordinary opaque name",
				input: [TABLE_ROWS_FACET],
				expected: ["rows"],
			},
		];
		for (const testCase of cases) {
			expect(normalizeFacets(testCase.input), testCase.name).toEqual(
				testCase.expected,
			);
		}
	});

	it("rejects empty lists, empty names, and non-string input", () => {
		const invalid: Array<{ name: string; input: ScopeFacets }> = [
			{ name: "empty list", input: [] },
			{ name: "empty name", input: [""] },
			{ name: "empty name beside a valid name", input: ["owner", ""] },
			{ name: "whitespace-only name", input: ["   "] },
			{
				name: "non-string name",
				input: [42 as unknown as string],
			},
			{
				name: "non-list string",
				input: "owner" as unknown as ScopeFacets,
			},
		];
		for (const testCase of invalid) {
			expectValidationError(() => {
				normalizeFacets(testCase.input);
			});
		}
	});
});

describe("normalizeScope truth table", () => {
	it("validates and canonicalizes complete scopes", () => {
		expect(
			normalizeScope({
				space: "7",
				path: ["src", "login.ts"],
				depth: "self",
				facets: [" content ", "meta", "content"],
			}),
		).toEqual({
			space: "7",
			path: ["src", "login.ts"],
			depth: "self",
			facets: ["content", "meta"],
		});
		expect(normalizeScope({ space: "7" })).toEqual({
			space: "7",
			path: [],
			depth: "self",
			facets: "*",
		});
		expect(
			normalizeScope({
				space: "7",
				path: ["R1"],
				depth: "self",
				facets: ["*"],
			}),
		).toEqual({
			space: "7",
			path: ["R1"],
			depth: "self",
			facets: "*",
		});
		expect(
			normalizeScope({ space: "7", path: [], depth: "subtree" }),
		).toEqual({
			space: "7",
			path: [],
			depth: "subtree",
			facets: "*",
		});
		expect(
			normalizeScope({
				space: "7",
				path: ["src"],
				depth: "subtree",
				facets: "*",
			}),
		).toEqual({
			space: "7",
			path: ["src"],
			depth: "subtree",
			facets: "*",
		});
		const inputPath = ["src", "auth"];
		const normalized = normalizeScope({
			space: "7",
			path: inputPath,
			depth: "self",
			facets: ["owner"],
		});
		expect(normalized.path).not.toBe(inputPath);
	});

	it("rejects invalid segments, spaces, depths, and subtree facet lists", () => {
		expectValidationError(() =>
			normalizeScope({ space: "", path: [], depth: "self" }),
		);
		expectValidationError(() =>
			normalizeScope({ space: "   ", path: [], depth: "self" }),
		);
		for (const segment of ["", ".", "..", "src/a.ts", "a\0b"]) {
			expectValidationError(() =>
				normalizeScope({
					space: "7",
					path: ["src", segment],
					depth: "self",
				}),
			);
		}
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["src", 42 as unknown as string],
				depth: "self",
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: "src/login.ts" as unknown as string[],
				depth: "self",
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: [],
				depth: "subtree2" as unknown as "self",
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["R1"],
				depth: "self",
				facets: [],
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["R1"],
				depth: "self",
				facets: ["owner", " "],
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["src"],
				depth: "subtree",
				facets: ["content"],
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["src"],
				depth: "subtree",
				facets: ["*"],
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["src"],
				depth: "subtree",
				facets: [],
			}),
		);
		expectValidationError(() =>
			normalizeScope({
				space: "7",
				path: ["src"],
				depth: "subtree",
				facets: "content" as unknown as ScopeFacets,
			}),
		);
	});
});

describe("isPrefix truth table", () => {
	it("compares path segments rather than string prefixes", () => {
		const cases: Array<{
			prefix: readonly string[];
			path: readonly string[];
			expected: boolean;
		}> = [
			{ prefix: [], path: [], expected: true },
			{ prefix: [], path: ["src"], expected: true },
			{ prefix: ["src"], path: ["src"], expected: true },
			{ prefix: ["src"], path: ["src", "a.ts"], expected: true },
			{ prefix: ["src", "a.ts"], path: ["src"], expected: false },
			{ prefix: ["src"], path: ["src2"], expected: false },
			{ prefix: ["src2"], path: ["src"], expected: false },
			{ prefix: ["src", "a"], path: ["src", "b"], expected: false },
			{ prefix: ["Src"], path: ["src"], expected: false },
			{
				prefix: ["src", "auth"],
				path: ["src", "auth2"],
				expected: false,
			},
		];
		for (const testCase of cases) {
			expect(
				isPrefix(testCase.prefix, testCase.path),
				`${JSON.stringify(testCase.prefix)} prefix of ${JSON.stringify(testCase.path)}`,
			).toBe(testCase.expected);
		}
	});
});

describe("facet intersection truth table", () => {
	it("handles wildcard, overlap, disjoint, and empty sets", () => {
		const cases: Array<{
			a: ScopeFacets;
			b: ScopeFacets;
			expected: boolean;
		}> = [
			{ a: "*", b: "*", expected: true },
			{ a: "*", b: ["owner"], expected: true },
			{ a: ["owner"], b: "*", expected: true },
			{ a: ["a", "b"], b: ["b", "c"], expected: true },
			{ a: ["a"], b: ["a"], expected: true },
			{ a: ["a"], b: ["A"], expected: false },
			{ a: ["a"], b: ["b"], expected: false },
			{ a: [], b: ["a"], expected: false },
		];
		for (const testCase of cases) {
			expect(
				intersectsFacets(testCase.a, testCase.b),
				`${JSON.stringify(testCase.a)} vs ${JSON.stringify(testCase.b)}`,
			).toBe(testCase.expected);
			expect(intersectsFacets(testCase.b, testCase.a)).toBe(
				testCase.expected,
			);
		}
	});

	it("reports canonical, symmetric overlapping facets", () => {
		const cases: Array<{
			a: ScopeFacets;
			b: ScopeFacets;
			expected: string[];
		}> = [
			{ a: "*", b: "*", expected: ["*"] },
			{ a: "*", b: ["b", "c"], expected: ["b", "c"] },
			{ a: ["b", "c"], b: "*", expected: ["b", "c"] },
			{ a: "*", b: ["c", "b", "b"], expected: ["b", "c"] },
			{ a: ["a", "b"], b: ["b", "c"], expected: ["b"] },
			{ a: ["b", "a"], b: ["a", "b"], expected: ["a", "b"] },
			{ a: ["a"], b: ["a", "a"], expected: ["a"] },
			{ a: ["a"], b: ["b"], expected: [] },
			{ a: ["a"], b: [], expected: [] },
		];
		for (const testCase of cases) {
			expect(
				overlappingFacets(testCase.a, testCase.b),
				`${JSON.stringify(testCase.a)} ∩ ${JSON.stringify(testCase.b)}`,
			).toEqual(testCase.expected);
			expect(overlappingFacets(testCase.b, testCase.a)).toEqual(
				testCase.expected,
			);
		}
	});
});

describe("overlaps truth table", () => {
	it("matches the protocol v1 predicate symmetrically", () => {
		const cases: Array<{
			name: string;
			left: Scope;
			right: Scope;
			expected: boolean;
		}> = [
			{
				name: "same path wildcard overlaps facet list",
				left: scope("s", ["src", "a"], "self", "*"),
				right: scope("s", ["src", "a"], "self", ["content"]),
				expected: true,
			},
			{
				name: "same path intersecting facet lists overlap",
				left: scope("s", ["src", "a"], "self", ["content", "meta"]),
				right: scope("s", ["src", "a"], "self", ["meta", "anchor"]),
				expected: true,
			},
			{
				name: "same path disjoint facet lists do not overlap",
				left: scope("s", ["src", "a"], "self", ["content"]),
				right: scope("s", ["src", "a"], "self", ["meta"]),
				expected: false,
			},
			{
				name: "same path both wildcards overlap",
				left: scope("s", [], "self", "*"),
				right: scope("s", [], "self", "*"),
				expected: true,
			},
			{
				name: "subtree prefix covers descendant self",
				left: scope("s", ["src"], "subtree", "*"),
				right: scope("s", ["src", "a.ts"], "self", ["content"]),
				expected: true,
			},
			{
				name: "self descendant overlaps subtree ancestor",
				left: scope("s", ["src", "a.ts"], "self", ["content"]),
				right: scope("s", ["src"], "subtree", "*"),
				expected: true,
			},
			{
				name: "segment prefix does not match string prefix src2",
				left: scope("s", ["src"], "subtree", "*"),
				right: scope("s", ["src2"], "self", "*"),
				expected: false,
			},
			{
				name: "string prefix src2 does not match segment prefix src",
				left: scope("s", ["src2"], "self", "*"),
				right: scope("s", ["src"], "subtree", "*"),
				expected: false,
			},
			{
				name: "self ancestor does not overlap descendant self",
				left: scope("s", ["src"], "self", "*"),
				right: scope("s", ["src", "a"], "self", "*"),
				expected: false,
			},
			{
				name: "nested subtrees on the same branch overlap",
				left: scope("s", ["src"], "subtree", "*"),
				right: scope("s", ["src", "auth"], "subtree", "*"),
				expected: true,
			},
			{
				name: "sibling subtrees do not overlap",
				left: scope("s", ["src"], "subtree", "*"),
				right: scope("s", ["lib"], "subtree", "*"),
				expected: false,
			},
			{
				name: "descendant subtree does not overlap ancestor self",
				left: scope("s", ["src", "a"], "subtree", "*"),
				right: scope("s", ["src"], "self", "*"),
				expected: false,
			},
			{
				name: "root whole-space subtree overlaps any descendant",
				left: scope("s", [], "subtree", "*"),
				right: scope("s", ["src", "a.ts"], "self", ["content"]),
				expected: true,
			},
			{
				name: "root whole-space subtree overlaps table root rows",
				left: scope("7", [], "subtree", "*"),
				right: createTableRootScope("7"),
				expected: true,
			},
			{
				name: "different spaces never overlap even at the same path",
				left: scope("s", ["src", "a"], "self", "*"),
				right: scope("t", ["src", "a"], "self", "*"),
				expected: false,
			},
			{
				name: "different spaces never overlap for root subtrees",
				left: scope("s", [], "subtree", "*"),
				right: scope("t", [], "subtree", "*"),
				expected: false,
			},
			{
				name: "table root rows facet does not overlap a row",
				left: createTableRootScope("7"),
				right: createTableRowScope("7", "R1"),
				expected: false,
			},
			{
				name: "table root rows facet does not overlap a cell",
				left: createTableRootScope("7"),
				right: createTableCellScope("7", "R1", "owner"),
				expected: false,
			},
			{
				name: "table root rows facet overlaps another rows scope",
				left: createTableRootScope("7"),
				right: createTableRootScope("7"),
				expected: true,
			},
			{
				name: "table lock overlaps the table root rows scope",
				left: createTableLockScope("7"),
				right: createTableRootScope("7"),
				expected: true,
			},
		];
		for (const testCase of cases) {
			expect(overlaps(testCase.left, testCase.right), testCase.name).toBe(
				testCase.expected,
			);
			expect(overlaps(testCase.right, testCase.left), testCase.name).toBe(
				testCase.expected,
			);
		}
	});
});

describe("covers truth table", () => {
	it("requires subtree lease prefix with wildcard for subtree targets", () => {
		const subtreeTarget = scope("s", ["src", "auth"], "subtree", "*");
		const narrowFacetLease: Scope = {
			space: "s",
			path: ["src"],
			depth: "subtree",
			facets: ["content"],
		};
		expect(
			covers(scope("s", ["src"], "subtree", "*"), subtreeTarget),
		).toBe(true);
		expect(
			covers(scope("s", ["src", "auth"], "subtree", "*"), subtreeTarget),
		).toBe(true);
		expect(
			covers(scope("s", ["src"], "self", "*"), subtreeTarget),
		).toBe(false);
		expect(
			covers(
				scope("s", ["src", "auth", "deep"], "subtree", "*"),
				subtreeTarget,
			),
		).toBe(false);
		expect(covers(narrowFacetLease, subtreeTarget)).toBe(false);
		expect(
			covers(scope("t", [], "subtree", "*"), subtreeTarget),
		).toBe(false);
	});

	it("covers self targets by subtree prefix or same-path facet superset", () => {
		const cell = createTableCellScope("7", "R1", "owner");
		const cases: Array<{
			name: string;
			lease: Scope;
			target: Scope;
			expected: boolean;
		}> = [
			{
				name: "table lock covers every cell",
				lease: createTableLockScope("7"),
				target: cell,
				expected: true,
			},
			{
				name: "row lock covers cells and row writes on its row",
				lease: createTableRowLockScope("7", "R1"),
				target: cell,
				expected: true,
			},
			{
				name: "row lock does not cover another row",
				lease: createTableRowLockScope("7", "R1"),
				target: createTableCellScope("7", "R2", "owner"),
				expected: false,
			},
			{
				name: "subtree prefix lease covers descendant self target",
				lease: scope("s", ["src"], "subtree", "*"),
				target: scope("s", ["src", "a", "b"], "self", ["content"]),
				expected: true,
			},
			{
				name: "subtree prefix does not cover string-prefix sibling",
				lease: scope("s", ["src"], "subtree", "*"),
				target: scope("s", ["src2"], "self", "*"),
				expected: false,
			},
			{
				name: "descendant subtree lease does not cover ancestor self",
				lease: scope("s", ["src", "auth"], "subtree", "*"),
				target: scope("s", ["src"], "self", "*"),
				expected: false,
			},
			{
				name: "same-path wildcard lease covers facet target",
				lease: scope("s", ["src"], "self", "*"),
				target: scope("s", ["src"], "self", ["content"]),
				expected: true,
			},
			{
				name: "same-path wildcard lease covers wildcard target",
				lease: scope("s", ["src"], "self", "*"),
				target: scope("s", ["src"], "self", "*"),
				expected: true,
			},
			{
				name: "same-path facet superset covers subset target",
				lease: scope("s", ["src"], "self", ["content", "meta"]),
				target: scope("s", ["src"], "self", ["content"]),
				expected: true,
			},
			{
				name: "same-path identical facets cover",
				lease: scope("s", ["src"], "self", ["content", "meta"]),
				target: scope("s", ["src"], "self", ["meta", "content"]),
				expected: true,
			},
			{
				name: "same-path narrower facet list does not cover superset",
				lease: scope("s", ["src"], "self", ["content"]),
				target: scope("s", ["src"], "self", ["content", "meta"]),
				expected: false,
			},
			{
				name: "same-path specific facets do not cover wildcard target",
				lease: scope("s", ["src"], "self", ["content"]),
				target: scope("s", ["src"], "self", "*"),
				expected: false,
			},
			{
				name: "same-path disjoint facets do not cover",
				lease: scope("s", ["src"], "self", ["content"]),
				target: scope("s", ["src"], "self", ["meta"]),
				expected: false,
			},
			{
				name: "self ancestor lease does not cover child self target",
				lease: scope("s", ["src"], "self", "*"),
				target: scope("s", ["src", "a"], "self", "*"),
				expected: false,
			},
			{
				name: "different space never covers",
				lease: scope("s", ["src"], "subtree", "*"),
				target: scope("t", ["src", "a"], "self", ["content"]),
				expected: false,
			},
			{
				name: "table lock covers table root rows membership",
				lease: createTableLockScope("7"),
				target: createTableRootScope("7"),
				expected: true,
			},
			{
				name: "table root rows lease does not cover a row write",
				lease: createTableRootScope("7"),
				target: createTableRowScope("7", "R1"),
				expected: false,
			},
			{
				name: "table root rows lease covers another rows write",
				lease: createTableRootScope("7"),
				target: createTableRootScope("7"),
				expected: true,
			},
		];
		for (const testCase of cases) {
			expect(
				covers(testCase.lease, testCase.target),
				testCase.name,
			).toBe(testCase.expected);
		}
	});
});

describe("Q18 table adapter scope conventions", () => {
	it("builds canonical row, cell, table root, and lock scopes", () => {
		expect(WILDCARD_FACET).toBe("*");
		expect(TABLE_ROWS_FACET).toBe("rows");
		expect(createTableRootScope("7")).toEqual({
			space: "7",
			path: [],
			depth: "self",
			facets: ["rows"],
		});
		expect(createTableRowScope("7", "R1")).toEqual({
			space: "7",
			path: ["R1"],
			depth: "self",
			facets: "*",
		});
		expect(
			createTableRowScope("7", "R1", ["status", "owner", "owner"]),
		).toEqual({
			space: "7",
			path: ["R1"],
			depth: "self",
			facets: ["owner", "status"],
		});
		expect(createTableRowScope("7", "R1", ["*"])).toEqual({
			space: "7",
			path: ["R1"],
			depth: "self",
			facets: "*",
		});
		expect(createTableCellScope("7", "R1", "owner")).toEqual({
			space: "7",
			path: ["R1"],
			depth: "self",
			facets: ["owner"],
		});
		expect(createTableLockScope("7")).toEqual({
			space: "7",
			path: [],
			depth: "subtree",
			facets: "*",
		});
		expect(createTableRowLockScope("7", "R1")).toEqual({
			space: "7",
			path: ["R1"],
			depth: "subtree",
			facets: "*",
		});
	});

	it("lets a table lock overlap every row, cell, and root membership while rows facet stays scoped", () => {
		const lock = createTableLockScope("7");
		const targets: Scope[] = [
			createTableRootScope("7"),
			createTableRowScope("7", "R1"),
			createTableRowScope("7", "R1", ["owner"]),
			createTableCellScope("7", "R1", "owner"),
			createTableCellScope("7", "R2", "status"),
			createTableRowLockScope("7", "R1"),
		];
		for (const target of targets) {
			expect(overlaps(lock, target)).toBe(true);
			expect(overlaps(target, lock)).toBe(true);
			expect(covers(lock, target)).toBe(true);
		}
		const rows = createTableRootScope("7");
		expect(overlaps(rows, createTableRowScope("7", "R1"))).toBe(false);
		expect(
			overlaps(rows, createTableCellScope("7", "R1", "owner")),
		).toBe(false);
		expect(overlaps(lock, createTableRowLockScope("8", "R1"))).toBe(
			false,
		);
	});

	it("validates table row and lock path segments", () => {
		expectValidationError(() => createTableRowScope("7", "a/b"));
		expectValidationError(() => createTableRowScope("7", ".."));
		expectValidationError(() => createTableRowScope("7", "R1", [""]));
		expectValidationError(() => createTableCellScope("7", "R1", " "));
		expectValidationError(() => createTableRowLockScope("7", ""));
		expectValidationError(() => createTableLockScope(" "));
	});
});

describe("seeded randomized scope symmetry", () => {
	function createRng(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let value = state;
			value = Math.imul(value ^ (value >>> 15), value | 1);
			value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
			return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
		};
	}

	function pick<T>(rng: () => number, values: readonly T[]): T {
		const index = Math.floor(rng() * values.length);
		return values[index] as T;
	}

	function generateScopes(count: number, seed: number): Scope[] {
		const rng = createRng(seed);
		const spaces = ["space-a", "space-b", "space-c"] as const;
		const segments = [
			"src",
			"auth",
			"login.ts",
			"src2",
			"docs",
			"guide.md",
			"row-1",
			"row-2",
			"a",
			"b",
		] as const;
		const facetNames = [
			"content",
			"meta",
			"owner",
			"status",
			"rows",
			"title",
			"md:intro",
			"md:api",
		] as const;
		const generated: Scope[] = [];
		for (let index = 0; index < count; index += 1) {
			const space = pick(rng, spaces);
			const pathLength = Math.floor(rng() * 4);
			const path: string[] = [];
			for (let depth = 0; depth < pathLength; depth += 1) {
				path.push(pick(rng, segments));
			}
			const depth = rng() < 0.5 ? "self" : "subtree";
			let facets: ScopeFacets | undefined;
			if (depth === "self") {
				const facetRoll = rng();
				if (facetRoll < 0.25) {
					facets = "*";
				} else if (facetRoll < 0.35) {
					facets = ["*"];
				} else {
					const count = 1 + Math.floor(rng() * 3);
					const chosen: string[] = [];
					for (let facetIndex = 0; facetIndex < count; facetIndex += 1) {
						chosen.push(pick(rng, facetNames));
					}
					if (rng() < 0.15) {
						chosen.push(chosen[0] as string);
					}
					facets = chosen;
				}
			} else if (rng() < 0.5) {
				facets = "*";
			}
			const normalized = normalizeScope({
				space,
				path,
				depth,
				facets,
			});
			if (normalized.depth === "subtree") {
				expect(normalized.facets).toBe("*");
			} else if (normalized.facets !== "*") {
				expect(normalized.facets.length).toBeGreaterThan(0);
				expect(new Set(normalized.facets).size).toBe(
					normalized.facets.length,
				);
				expect([...normalized.facets].sort()).toEqual([
					...normalized.facets,
				]);
				expect(normalized.facets).not.toContain("*");
			}
			generated.push(normalized);
		}
		return generated;
	}

	it("keeps overlaps, overlappingFacets, and covers coherent across hundreds of scopes", () => {
		const scopes = generateScopes(300, 0x5eed1234);
		let pairsChecked = 0;
		for (let left = 0; left < scopes.length; left += 1) {
			const a = scopes[left] as Scope;
			for (let right = left + 1; right < scopes.length; right += 1) {
				const b = scopes[right] as Scope;
				expect(overlaps(a, b)).toBe(overlaps(b, a));
				expect(overlappingFacets(a.facets, b.facets)).toEqual(
					overlappingFacets(b.facets, a.facets),
				);
				expect(intersectsFacets(a.facets, b.facets)).toBe(
					intersectsFacets(b.facets, a.facets),
				);
				if (covers(a, b)) {
					expect(overlaps(a, b)).toBe(true);
				}
				if (covers(b, a)) {
					expect(overlaps(a, b)).toBe(true);
				}
				pairsChecked += 1;
			}
		}
		expect(pairsChecked).toBe((300 * 299) / 2);
	});
});

describe("OccupancyPolicy legacy wrappers", () => {
	it("preserves array-based property scope semantics while delegating to core", () => {
		expect(normalizePropertyScope(undefined)).toEqual(["*"]);
		expect(normalizePropertyScope([])).toEqual(["*"]);
		expect(normalizePropertyScope([" ", ""])).toEqual(["*"]);
		expect(normalizePropertyScope([" b", "a", "b", ""])).toEqual([
			"a",
			"b",
		]);
		expect(normalizePropertyScope(["a", "*"])).toEqual(["*"]);
		expect(findPropertyOverlap(["a", "b"], ["b", "c"])).toEqual(["b"]);
		expect(findPropertyOverlap(["*"], ["b", "c"])).toEqual(["b", "c"]);
		expect(findPropertyOverlap(["b", "c"], ["*"])).toEqual(["b", "c"]);
		expect(findPropertyOverlap(["a"], ["c"])).toEqual([]);
		expect(findPropertyOverlap(["*"], ["*"])).toEqual(["*"]);
		expect(findPropertyOverlap(["b", "a"], ["*"])).toEqual(["b", "a"]);
	});
});

describe("portable core boundary", () => {
	it("has zero node:* imports under src/application/occupancy/core", () => {
		const testFile = fileURLToPath(import.meta.url);
		const coreDirectory = resolve(
			dirname(testFile),
			"../../src/application/occupancy/core",
		);
		const files = readdirSync(coreDirectory, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
			.map((entry) => entry.name)
			.sort();
		expect(files).toContain("Scope.ts");
		expect(files).toContain("index.ts");
		for (const file of files) {
			const source = readFileSync(join(coreDirectory, file), "utf8");
			expect(
				source,
				`${file} must not import a node:* builtin`,
			).not.toMatch(
				/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']node:/,
			);
			expect(source, `${file} must not mention node:* specifiers`).not.toMatch(
				/["']node:[^"']+["']/,
			);
		}
	});
});
