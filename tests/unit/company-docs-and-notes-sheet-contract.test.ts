import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	assertNotPkMappingKey,
	CONDITIONAL_BADGE_RULES,
	colIndexToA1,
	DATA_TAB_SPECS,
	DATA_VALIDATION_RULES,
	NAMED_RANGE_BINDINGS,
	TAB_PLACEMENTS,
} from "../../examples/company-docs-and-notes/sheet-contract.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const TFG_BRIDGE_PATH =
	process.env.TFG_TABLE_BRIDGE_PATH ??
	"/Users/junwoobang/workflow/tfg-toolkit/packages/template-table-bridge/dist/index.js";

describe("company-docs-and-notes sheet contract", () => {
	it("keeps tab specs, collapse ranges, conditional rules, and validation rules within bounds", () => {
		const placementNames = new Set(TAB_PLACEMENTS.map((p) => p.name));
		const tabWidthByName = new Map(
			DATA_TAB_SPECS.map((s) => [s.name, s.colWidths.length] as const),
		);

		for (const spec of DATA_TAB_SPECS) {
			expect(placementNames.has(spec.name)).toBe(true);
			if (spec.collapseCols) {
				expect(spec.collapseCols.startIndex).toBeGreaterThanOrEqual(0);
				expect(spec.collapseCols.endIndex).toBeLessThanOrEqual(
					spec.colWidths.length,
				);
				expect(spec.collapseCols.startIndex).toBeLessThan(
					spec.collapseCols.endIndex,
				);
			}
			for (const col of spec.monoCols) {
				expect(col).toBeLessThan(spec.colWidths.length);
			}
			for (const col of spec.centerCols) {
				expect(col).toBeLessThan(spec.colWidths.length);
			}
		}

		for (const rule of CONDITIONAL_BADGE_RULES) {
			const width = tabWidthByName.get(rule.sheetName);
			expect(width).toBeDefined();
			expect(rule.colIndex).toBeLessThan(width ?? 0);
		}

		for (const rule of DATA_VALIDATION_RULES) {
			const width = tabWidthByName.get(rule.sheetName);
			expect(width).toBeDefined();
			expect(rule.colIndex).toBeLessThan(width ?? 0);
			expect(rule.values.length).toBeGreaterThan(0);
		}

		expect(colIndexToA1(0)).toBe("A");
		expect(colIndexToA1(25)).toBe("Z");
		expect(colIndexToA1(26)).toBe("AA");
		expect(colIndexToA1(27)).toBe("AB");
	});

	it("blocks primary-key mapping writes via assertNotPkMappingKey while allowing status edits", () => {
		const sampleRegistry = {
			sheets: [{ sheetKey: "company_docs", pkField: "docCode" }],
			fields: [
				{
					mappingKey: "company_docs.docCode",
					sheetKey: "company_docs",
					field: "docCode",
				},
				{
					mappingKey: "company_docs.status",
					sheetKey: "company_docs",
					field: "status",
				},
			],
		};

		expect(() =>
			assertNotPkMappingKey(
				sampleRegistry,
				"company_docs",
				"company_docs.docCode",
			),
		).toThrow(/primary key/i);

		expect(() =>
			assertNotPkMappingKey(
				sampleRegistry,
				"company_docs",
				"company_docs.status",
			),
		).not.toThrow();
	});

	it.skipIf(!existsSync(TFG_BRIDGE_PATH))("exports a zero-drift xlsx workbook and resolves by-mapping edits strictly to E status column", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "bun-graph-db-sheets-"));
		const outXlsx = join(tempDir, "contract-test.xlsx");

		try {
			execFileSync(
				"node",
				[
					"--import",
					"tsx",
					"examples/company-docs-and-notes/export-sheets-workbook.ts",
					"--out",
					outXlsx,
				],
				{
					cwd: REPO_ROOT,
					stdio: "pipe",
				},
			);

			const tfg = (await import(pathToFileURL(TFG_BRIDGE_PATH).href)) as {
				readXlsxWorkbook(bytes: Uint8Array): {
					sheets: Record<
						string,
						{
							rows: Array<{
								cells: Array<{ value: string | number | boolean | null }>;
							}>;
						}
					>;
				};
				parseMappingRegistryFromTable(table: unknown): {
					ok: boolean;
					registry?: {
						sheets: Array<{
							sheetKey: string;
							sheetName: string;
							headerRowIndex?: number;
							pkField?: string;
						}>;
						fields: Array<{
							mappingKey: string;
							sheetKey: string;
							field: string;
							header: string;
						}>;
					};
				};
				auditMappingRegistryAgainstTable(
					table: unknown,
					registry: unknown,
					opts: { sheetKey: string; headerRowIndex: number },
				): { ok: boolean; driftedCount: number; missingCount: number };
				resolveMappedHeaderColumn(
					headers: readonly string[],
					entry: unknown,
				): { colIndex: number; resolvedHeader: string } | null;
				planTargetedCellEdits(
					table: unknown,
					edits: Array<{
						target: {
							kind: "by-mapping";
							mappingKey: string;
							pkValue: string;
							cardinality: "exactly-one";
							mergeSafety: "fail-on-merged-member";
							formulaGuard: "fail-on-formula";
						};
						value: string;
					}>,
					options: { registry: unknown; sheetKey: string },
				): {
					ok: boolean;
					targetCount: number;
					patchCount: number;
					targets: Array<{
						a1: string;
						colIndex: number;
						currentValue: string | number | boolean | null;
					}>;
				};
			};

			const workbook = tfg.readXlsxWorkbook(
				new Uint8Array(readFileSync(outXlsx)),
			);
			const mappingTable = workbook.sheets._SheetMappings;
			expect(mappingTable).toBeDefined();

			const parsed = tfg.parseMappingRegistryFromTable(mappingTable);
			expect(parsed.ok).toBe(true);
			expect(parsed.registry).toBeDefined();
			const registry = parsed.registry;
			if (!registry) throw new Error("Expected parsed registry");

			const headersBySheetKey = new Map<string, string[]>();
			for (const sheetDef of registry.sheets) {
				const sheetTable = workbook.sheets[sheetDef.sheetName];
				expect(sheetTable).toBeDefined();
				const headerIdx = sheetDef.headerRowIndex ?? 0;
				const audit = tfg.auditMappingRegistryAgainstTable(
					sheetTable,
					registry,
					{
						sheetKey: sheetDef.sheetKey,
						headerRowIndex: headerIdx,
					},
				);
				expect(audit.ok).toBe(true);
				expect(audit.driftedCount).toBe(0);
				expect(audit.missingCount).toBe(0);
				headersBySheetKey.set(
					sheetDef.sheetKey,
					(sheetTable?.rows[headerIdx]?.cells ?? []).map((cell) =>
						cell.value === null || cell.value === undefined
							? ""
							: String(cell.value),
					),
				);
			}

			for (const binding of NAMED_RANGE_BINDINGS) {
				const headers = headersBySheetKey.get(binding.sheetKey);
				const entry = registry.fields.find(
					(f) => f.mappingKey === binding.mappingKey,
				);
				expect(headers).toBeDefined();
				expect(entry).toBeDefined();
				const resolved = tfg.resolveMappedHeaderColumn(headers ?? [], entry);
				expect(resolved).not.toBeNull();
			}

			const docsTable = workbook.sheets["사내 문서 현황"];
			const plan = tfg.planTargetedCellEdits(
				docsTable,
				[
					{
						target: {
							kind: "by-mapping",
							mappingKey: "company_docs.status",
							pkValue: "DOC-2026-0002",
							cardinality: "exactly-one",
							mergeSafety: "fail-on-merged-member",
							formulaGuard: "fail-on-formula",
						},
						value: "확정",
					},
				],
				{ registry, sheetKey: "company_docs" },
			);

			expect(plan.ok).toBe(true);
			expect(plan.targetCount).toBe(1);
			expect(plan.patchCount).toBe(1);
			expect(plan.targets[0]?.colIndex).toBe(4);
			expect(plan.targets[0]?.a1.endsWith("!E4")).toBe(true);
			expect(plan.targets[0]?.currentValue).toBe("검토중");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
