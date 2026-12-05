import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMPANY_DOCS_CONTRACT } from "../../examples/company-docs-and-notes/sheet-contract.js";
import {
	auditColumnVisibilityAndLinks,
	deriveSpreadsheetContractFromTypeSpec,
	type GridSheetSnapshot,
	polishDataTab,
	type SheetsServiceLike,
	type SpreadsheetContract,
	validateSpreadsheetContract,
} from "../../src/application/spreadsheets/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCHEMA_TSP = readFileSync(
	resolve(REPO_ROOT, "examples/company-docs-and-notes/schema.tsp"),
	"utf8",
);

function buildHealthyGridMap(): Map<string, GridSheetSnapshot> {
	const map = new Map<string, GridSheetSnapshot>();
	map.set("대시보드", {
		columnMetadata: Array.from({ length: 8 }, () => ({
			pixelSize: 160,
			hiddenByUser: false,
			hiddenByFilter: false,
		})),
		rowData: [
			{ values: [] },
			{
				values: [
					{},
					{},
					{},
					{},
					{},
					{},
					{
						formattedValue: "📁 Drive 문서함 열기 ↗",
						hyperlink: "https://drive.google.com/drive/folders/folder-123",
					},
				],
			},
		],
	});
	map.set("사내 문서 현황", {
		columnMetadata: [
			...Array.from({ length: 8 }, () => ({
				pixelSize: 140,
				hiddenByUser: false,
				hiddenByFilter: false,
			})),
			...Array.from({ length: 2 }, () => ({
				pixelSize: 120,
				hiddenByUser: true,
				hiddenByFilter: false,
			})),
		],
		rowData: [
			{
				values: [
					{ formattedValue: "담당 부서" },
					{ formattedValue: "문서 번호" },
					{ formattedValue: "문서 제목" },
					{ formattedValue: "종류" },
					{ formattedValue: "상태" },
					{ formattedValue: "포함된 핸드북" },
					{ formattedValue: "배포 상태" },
					{ formattedValue: "문서 열기" },
				],
			},
			{
				values: [
					{ formattedValue: "정보보안팀" },
					{ formattedValue: "DOC-2026-0001" },
					{ formattedValue: "재택근무 보안 수칙" },
					{ formattedValue: "규정" },
					{ formattedValue: "확정" },
					{ formattedValue: "신규 핸드북" },
					{ formattedValue: "배포 완료" },
					{
						formattedValue: "📄 문서 열기",
						hyperlink: "https://docs.google.com/document/d/doc-1/edit",
					},
				],
			},
			{
				values: [
					{ formattedValue: "총무팀" },
					{ formattedValue: "DOC-2026-0004" },
					{ formattedValue: "미연결 초안" },
					{ formattedValue: "매뉴얼" },
					{ formattedValue: "초안" },
					{ formattedValue: "(미편성) (-)" },
					{ formattedValue: "미배포" },
					{ formattedValue: "미연결" },
				],
			},
		],
	});
	map.set("팀·개인 노트", {
		columnMetadata: [
			...Array.from({ length: 7 }, () => ({
				pixelSize: 140,
				hiddenByUser: false,
				hiddenByFilter: false,
			})),
			...Array.from({ length: 2 }, () => ({
				pixelSize: 120,
				hiddenByUser: true,
				hiddenByFilter: false,
			})),
		],
		rowData: [
			{
				values: [
					{ formattedValue: "주제" },
					{ formattedValue: "메모 번호" },
					{ formattedValue: "메모 제목" },
					{ formattedValue: "분류" },
					{ formattedValue: "핵심 내용" },
					{ formattedValue: "주간 공유본" },
					{ formattedValue: "노트 열기" },
				],
			},
			{
				values: [
					{ formattedValue: "백엔드 운영" },
					{ formattedValue: "NOTE-0001" },
					{ formattedValue: "SQLite WAL 점검" },
					{ formattedValue: "트러블슈팅" },
					{ formattedValue: "요약" },
					{ formattedValue: "2026-W49" },
					{
						formattedValue: "📝 노트 열기",
						hyperlink: "https://docs.google.com/document/d/note-1/edit",
					},
				],
			},
		],
	});
	map.set("번호 발급 이력", {
		columnMetadata: [
			...Array.from({ length: 5 }, () => ({
				pixelSize: 140,
				hiddenByUser: false,
				hiddenByFilter: false,
			})),
			...Array.from({ length: 5 }, () => ({
				pixelSize: 140,
				hiddenByUser: true,
				hiddenByFilter: false,
			})),
		],
	});
	return map;
}

describe("SpreadsheetContract derivation, visibility audit, and unhide-before-fold polish", () => {
	it("derives COMPANY_DOCS_CONTRACT declaratively from schema.tsp", () => {
		expect(COMPANY_DOCS_CONTRACT.contractId).toBe(
			"bun-graph-db.company-docs-and-notes.v2",
		);
		expect(COMPANY_DOCS_CONTRACT.derivedEnums["company_docs.status"]).toEqual([
			"초안",
			"검토중",
			"확정",
		]);
		expect(COMPANY_DOCS_CONTRACT.tabPlacements).toHaveLength(7);
		expect(
			COMPANY_DOCS_CONTRACT.tabPlacements.filter((t) => !t.hidden),
		).toHaveLength(4);
		expect(
			COMPANY_DOCS_CONTRACT.tabPlacements.filter((t) => t.hidden),
		).toHaveLength(3);

		const docsSpec = COMPANY_DOCS_CONTRACT.dataTabSpecs.find(
			(s) => s.name === "사내 문서 현황",
		);
		const notesSpec = COMPANY_DOCS_CONTRACT.dataTabSpecs.find(
			(s) => s.name === "팀·개인 노트",
		);
		const ledgerSpec = COMPANY_DOCS_CONTRACT.dataTabSpecs.find(
			(s) => s.name === "번호 발급 이력",
		);
		expect(docsSpec?.collapseCols).toEqual({ startIndex: 8, endIndex: 10 });
		expect(notesSpec?.collapseCols).toEqual({ startIndex: 7, endIndex: 9 });
		expect(ledgerSpec?.collapseCols).toEqual({ startIndex: 5, endIndex: 10 });

		expect(COMPANY_DOCS_CONTRACT.conditionalBadgeRules).toHaveLength(13);
		expect(COMPANY_DOCS_CONTRACT.dataValidationRules).toHaveLength(2);
		expect(COMPANY_DOCS_CONTRACT.dataValidationRules[0]?.values).toEqual([
			"초안",
			"검토중",
			"확정",
		]);
		expect(COMPANY_DOCS_CONTRACT.linkColumns).toEqual([
			expect.objectContaining({
				sheetName: "사내 문서 현황",
				colIndex: 7,
				header: "문서 열기",
			}),
			expect.objectContaining({
				sheetName: "팀·개인 노트",
				colIndex: 6,
				header: "노트 열기",
			}),
		]);
	});

	it("fails closed when human/system columns interleave or a link sits inside collapsed columns", () => {
		expect(() =>
			deriveSpreadsheetContractFromTypeSpec(SCHEMA_TSP, {
				contractId: "invalid.interleaved.v1",
				dataTabs: [
					{
						name: "테스트 탭",
						accentColor: "#0284C7",
						columns: [
							{ key: "code", header: "코드", layer: "human" },
							{ key: "internalId", header: "내부ID", layer: "system" },
							{ key: "title", header: "제목", layer: "human" },
						],
					},
				],
				namedRangeBindings: [],
			}),
		).toThrow(/contiguous on the left/i);

		const invalidLinkContract: SpreadsheetContract = {
			...COMPANY_DOCS_CONTRACT,
			linkColumns: [
				{
					sheetName: "팀·개인 노트",
					colIndex: 7,
					header: "주제 코드",
					pkColIndex: 1,
					placeholder: "미연결",
				},
			],
		};
		expect(() => validateSpreadsheetContract(invalidLinkContract)).toThrow(
			/cannot reside inside collapsed system columns/i,
		);
	});

	it("audits human column visibility, collapsed system visibility, and live hyperlinks fail-closed", () => {
		const healthy = auditColumnVisibilityAndLinks(
			COMPANY_DOCS_CONTRACT,
			buildHealthyGridMap(),
		);
		expect(healthy.columnVisibilityOk).toBe(true);
		expect(healthy.failures).toEqual([]);
		expect(healthy.dashboardLinksOk).toEqual({ dashboardDrive: true });
		expect(healthy.linkCountsBySheet).toEqual({
			"사내 문서 현황": 1,
			"팀·개인 노트": 1,
		});

		const hiddenNoteLinkGrid = buildHealthyGridMap();
		const notesMeta = hiddenNoteLinkGrid.get("팀·개인 노트")?.columnMetadata;
		if (notesMeta?.[6]) notesMeta[6].hiddenByUser = true;
		const hiddenHumanAudit = auditColumnVisibilityAndLinks(
			COMPANY_DOCS_CONTRACT,
			hiddenNoteLinkGrid,
		);
		expect(hiddenHumanAudit.columnVisibilityOk).toBe(false);
		expect(
			hiddenHumanAudit.failures.some((f) =>
				f.includes("팀·개인 노트!G") && f.includes("hidden"),
			),
		).toBe(true);

		const unhiddenSystemGrid = buildHealthyGridMap();
		const sysMeta = unhiddenSystemGrid.get("팀·개인 노트")?.columnMetadata;
		if (sysMeta?.[7]) sysMeta[7].hiddenByUser = false;
		const unhiddenSystemAudit = auditColumnVisibilityAndLinks(
			COMPANY_DOCS_CONTRACT,
			unhiddenSystemGrid,
		);
		expect(unhiddenSystemAudit.columnVisibilityOk).toBe(false);
		expect(
			unhiddenSystemAudit.failures.some((f) =>
				f.includes("팀·개인 노트!H") && f.includes("hiddenByUser=true"),
			),
		).toBe(true);

		const missingHyperlinkGrid = buildHealthyGridMap();
		const noteCell =
			missingHyperlinkGrid.get("팀·개인 노트")?.rowData?.[1]?.values?.[6];
		if (noteCell) delete noteCell.hyperlink;
		const missingLinkAudit = auditColumnVisibilityAndLinks(
			COMPANY_DOCS_CONTRACT,
			missingHyperlinkGrid,
		);
		expect(missingLinkAudit.failures).toHaveLength(1);
		expect(missingLinkAudit.failures[0]).toContain("팀·개인 노트!G2");
	});

	it("emits updateDimensionProperties(hiddenByUser=false) before setDimensionGroup(collapsed=true)", async () => {
		const ops: Array<{ type: string; payload: unknown }> = [];
		const notesSpec = COMPANY_DOCS_CONTRACT.dataTabSpecs.find(
			(s) => s.name === "팀·개인 노트",
		);
		if (!notesSpec) throw new Error("Missing 팀·개인 노트 spec");

		const mockSheetsService: SheetsServiceLike = {
			invalidateMetaCache() {},
			async getSpreadsheetInfo() {
				return { id: "mock-sheet", sheets: [] };
			},
			async addSheet() {
				return { sheetId: 1 };
			},
			async renameSheet() {},
			async setTabColor() {},
			async readRange() {
				return {
					values: [
						["주제", "메모 번호", "메모 제목", "분류", "핵심 내용", "주간 공유본", "노트 열기", "주제 코드", "검색 태그"],
						["백엔드", "NOTE-0001", "제목", "트러블슈팅", "요약", "W49", "📝 노트 열기", "TOP-001", "sqlite"],
					],
				};
			},
			async writeRange() {
				return { updatedCells: 0 };
			},
			async clearRange() {},
			async unmergeCells() {},
			async freeze(_id, sheetName, opts) {
				ops.push({ type: "freeze", payload: { sheetName, opts } });
			},
			async clearDimensionGroups(_id, sheetName, options) {
				ops.push({
					type: "clearDimensionGroups",
					payload: { sheetName, options },
				});
				return 1;
			},
			async setDimensionGroup(_id, sheetName, range, options) {
				ops.push({
					type: "setDimensionGroup",
					payload: { sheetName, range, options },
				});
			},
			async listNamedRanges() {
				return [];
			},
			async listProtectedRanges() {
				return [];
			},
			async setBasicFilter() {},
			async clearBasicFilter() {},
			async executeBatchRequests(_id, requests) {
				ops.push({ type: "batch", payload: requests });
			},
		};

		const stats = await polishDataTab(
			mockSheetsService,
			"mock-sheet",
			38875137,
			notesSpec,
			COMPANY_DOCS_CONTRACT,
			0,
		);

		expect(stats.collapsedGroup).toEqual({ startIndex: 7, endIndex: 9 });
		const clearIdx = ops.findIndex((o) => o.type === "clearDimensionGroups");
		const batchIdx = ops.findIndex((o) => o.type === "batch");
		const groupIdx = ops.findIndex((o) => o.type === "setDimensionGroup");
		expect(clearIdx).toBeGreaterThanOrEqual(0);
		expect(batchIdx).toBeGreaterThan(clearIdx);
		expect(groupIdx).toBeGreaterThan(batchIdx);

		const batchRequests = ops[batchIdx]?.payload as Array<
			Record<string, unknown>
		>;
		const unhideReq = batchRequests.find(
			(req) =>
				(
					req.updateDimensionProperties as
						| { fields?: string }
						| undefined
				)?.fields === "hiddenByUser",
		);
		expect(unhideReq).toEqual({
			updateDimensionProperties: {
				range: {
					sheetId: 38875137,
					dimension: "COLUMNS",
					startIndex: 0,
					endIndex: 9,
				},
				properties: { hiddenByUser: false },
				fields: "hiddenByUser",
			},
		});
	});
});
