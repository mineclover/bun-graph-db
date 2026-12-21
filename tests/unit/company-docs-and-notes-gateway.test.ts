import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	syncSpreadsheetGateway,
	type UnifiedTable,
} from "../../examples/company-docs-and-notes/gateway-sync.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const TFG_BRIDGE_PATH =
	process.env.TFG_TABLE_BRIDGE_PATH ??
	"/Users/junwoobang/workflow/tfg-toolkit/packages/template-table-bridge/dist/index.js";

interface TfgXlsxModule {
	readXlsxWorkbook(bytes: Uint8Array): {
		sheets: Record<string, UnifiedTable>;
	};
	writeXlsxWorkbook(workbook: {
		sheets: Record<string, UnifiedTable>;
		activeSheet?: string;
	}): Uint8Array;
}

describe("company-docs-and-notes bidirectional xlsx gateway", () => {
	it.skipIf(!existsSync(TFG_BRIDGE_PATH))("pulls status edits and blank/AUTO rows into SQLite, creates local .md docs, blocks polluted keys, and writes back clickable relative links idempotently", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "bun-graph-db-gw-test-"));
		const dbPath = join(tempDir, "gateway-test.sqlite");
		const xlsxPath = join(tempDir, "gateway-workbook.xlsx");
		const docsDir = join(tempDir, "docs");
		const notesDir = join(tempDir, "notes");

		try {
			mkdirSync(docsDir, { recursive: true });
			mkdirSync(notesDir, { recursive: true });

			// 1. Seed baseline persisted SQLite DB and export local-mode .xlsx
			execFileSync(
				"node",
				[
					"--import",
					"tsx",
					"examples/company-docs-and-notes/demo.ts",
					"--",
					"--database-path",
					dbPath,
				],
				{ cwd: REPO_ROOT, stdio: "pipe" },
			);

			execFileSync(
				"node",
				[
					"--import",
					"tsx",
					"examples/company-docs-and-notes/export-sheets-workbook.ts",
					"--",
					"--database-path",
					dbPath,
					"--link-mode",
					"local",
					"--docs-dir",
					docsDir,
					"--notes-dir",
					notesDir,
					"--out",
					xlsxPath,
				],
				{ cwd: REPO_ROOT, stdio: "pipe" },
			);

			// 2. Mutate .xlsx workbook directly to simulate user edits in Excel
			const tfg = (await import(
				pathToFileURL(TFG_BRIDGE_PATH).href
			)) as TfgXlsxModule;
			const wb = tfg.readXlsxWorkbook(new Uint8Array(readFileSync(xlsxPath)));

			const docsSheet = wb.sheets["사내 문서 현황"];
			const notesSheet = wb.sheets["팀·개인 노트"];
			if (!docsSheet || !notesSheet) {
				throw new Error("Missing expected worksheets in exported workbook");
			}

			// Change DOC-2026-0002 (rowIndex 3) status: 검토중 -> 확정
			const doc2Row = docsSheet.rows[3];
			if (!doc2Row?.cells[4]) {
				throw new Error("Missing DOC-2026-0002 status cell at rowIndex 3");
			}
			doc2Row.cells[4] = { ...doc2Row.cells[4], value: "확정" };

			// Append new doc row with docCode = "AUTO"
			docsSheet.rows.push({
				cells: [
					{ value: "정보보안팀" },
					{ value: "AUTO" },
					{ value: "클라우드 키 로테이션 지침" },
					{ value: "규정" },
					{ value: "초안" },
					{ value: "(미편성) (-)" },
					{ value: "미배포" },
					{ value: "미연결" },
					{ value: "r1" },
					{ value: "미배포" },
				],
			});

			// Append new blank-PK note row + polluted manual key row in 팀·개인 노트
			notesSheet.rows.push({
				cells: [
					{ value: "백엔드 운영" },
					{ value: "" },
					{ value: "엑셀 양방향 게이트웨이 테스트" },
					{ value: "기술팁" },
					{ value: "엑셀에서 행 추가 시 자동 채번 및 마크다운 자동 생성" },
					{ value: "미포함" },
					{ value: "미연결" },
					{ value: "TOP-001" },
					{ value: "excel,gateway" },
				],
			});
			notesSheet.rows.push({
				cells: [
					{ value: "백엔드 운영" },
					{ value: "EP01-SLOT99-NOTE" },
					{ value: "오염 키 차단 테스트" },
					{ value: "기술팁" },
					{ value: "위치형 키가 수동 입력되면 차단되어야 함" },
					{ value: "미포함" },
					{ value: "미연결" },
					{ value: "TOP-001" },
					{ value: "blocked" },
				],
			});

			writeFileSync(xlsxPath, tfg.writeXlsxWorkbook(wb));

			// 3. Execute first gateway pass
			const pass1 = await syncSpreadsheetGateway({
				mode: "xlsx",
				xlsxPath,
				databasePath: dbPath,
				docsDir,
				notesDir,
				linkMode: "local",
			});

			expect(pass1.ok).toBe(true);
			expect(pass1.applied).toBe(true);
			expect(pass1.updatedDocs).toEqual([
				expect.objectContaining({
					docCode: "DOC-2026-0002",
					prevStatus: "검토중",
					nextStatus: "확정",
				}),
			]);
			expect(pass1.createdDocs).toHaveLength(1);
			expect(pass1.createdDocs[0]?.docCode).toBe("DOC-2026-0003");
			expect(existsSync(pass1.createdDocs[0]?.localPath ?? "")).toBe(true);

			expect(pass1.createdNotes).toHaveLength(1);
			expect(pass1.createdNotes[0]?.noteCode).toBe("NOTE-0004");
			expect(existsSync(pass1.createdNotes[0]?.localPath ?? "")).toBe(true);

			expect(pass1.blockedKeys).toEqual([
				expect.objectContaining({
					sheet: "team_notes",
					key: "EP01-SLOT99-NOTE",
					codes: expect.arrayContaining(["ATOMIC_POSITIONAL_KEY_POLLUTION"]),
				}),
			]);

			// 4. Verify written-back .xlsx has auto-issued keys, relative HYPERLINK formulas, and key ledger rows
			const wbAfter = tfg.readXlsxWorkbook(
				new Uint8Array(readFileSync(xlsxPath)),
			);
			const docsAfter = wbAfter.sheets["사내 문서 현황"]?.rows ?? [];
			const notesAfter = wbAfter.sheets["팀·개인 노트"]?.rows ?? [];
			const ledgerAfter = wbAfter.sheets["번호 발급 이력"]?.rows ?? [];

			const doc3Row = docsAfter.find(
				(r) => String(r.cells[1]?.value ?? "") === "DOC-2026-0003",
			);
			expect(doc3Row).toBeDefined();
			expect(doc3Row?.cells[7]?.formula).toContain(
				'HYPERLINK("./docs/DOC-2026-0003-',
			);

			const note4Row = notesAfter.find(
				(r) => String(r.cells[1]?.value ?? "") === "NOTE-0004",
			);
			expect(note4Row).toBeDefined();
			expect(note4Row?.cells[6]?.formula).toContain(
				'HYPERLINK("./notes/NOTE-0004-',
			);

			const ledgerKeys = ledgerAfter.map((r) =>
				String(r.cells[2]?.value ?? ""),
			);
			expect(ledgerKeys).toContain("DOC-2026-0003");
			expect(ledgerKeys).toContain("NOTE-0004");

			// 5. Execute second pass on the written-back .xlsx to prove 100% idempotency
			const pass2 = await syncSpreadsheetGateway({
				mode: "xlsx",
				xlsxPath,
				databasePath: dbPath,
				docsDir,
				notesDir,
				linkMode: "local",
			});

			expect(pass2.ok).toBe(true);
			expect(pass2.applied).toBe(false);
			expect(pass2.createdDocs).toHaveLength(0);
			expect(pass2.updatedDocs).toHaveLength(0);
			expect(pass2.createdNotes).toHaveLength(0);
			expect(pass2.updatedNotes).toHaveLength(0);
			expect(pass2.blockedKeys).toHaveLength(0);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
