import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	applySystemTabProtections,
	colWidthReqs,
	type DocLinksManifest,
	gridRange,
	hexToRgb,
	mergeAllReq,
	migrateAndOrderTabs,
	polishDataTab,
	repeatCellReq,
	resolveAndSyncNamedRanges,
	rowHeightReq,
	type SheetsServiceLike,
	syncTabsFromXlsx,
	type TfgBridgeModule,
	type UnifiedTableBridgeModule,
	unhideColumnsReq,
	updateBordersReq,
} from "../../src/application/spreadsheets/index.js";
import {
	COMPANY_DOCS_CONTRACT,
	DATA_TAB_SPECS,
	TAB_PLACEMENTS,
	UNLINKED_HANDBOOK_PLACEHOLDER,
} from "./sheet-contract.js";

const hex = hexToRgb;

interface GoogleToolsModule {
	GoogleToolsClient: new (options: {
		authMode: "oauth2";
		accountEmailOrId: string;
	}) => {
		auth: {
			getAuthenticatedClient(
				mode: "oauth2",
				accountEmailOrId: string,
			): Promise<unknown>;
		};
	};
}

interface SheetsServiceModule {
	SheetsService: new (auth: unknown) => SheetsServiceLike;
}

function readFlag(args: readonly string[], name: string): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (!current) continue;
		if (current === name) return args[i + 1];
		if (current.startsWith(`${name}=`)) return current.slice(name.length + 1);
	}
	return undefined;
}

function loadEnvDefaults(envPath: string): void {
	try {
		const raw = readFileSync(envPath, "utf8");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eqIdx = trimmed.indexOf("=");
			if (eqIdx <= 0) continue;
			const key = trimmed.slice(0, eqIdx).trim();
			let val = trimmed.slice(eqIdx + 1).trim();
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1);
			}
			if (process.env[key] === undefined) {
				process.env[key] = val;
			}
		}
	} catch {
		// Allow environment variables already injected by caller shell
	}
}

function formatSheetHyperlink(url: string, label: string): string {
	const escapedUrl = url.replace(/"/g, '""');
	const escapedLabel = label.replace(/"/g, '""');
	return `=HYPERLINK("${escapedUrl}","${escapedLabel}")`;
}

async function buildDashboardPolish(
	sheetsService: SheetsServiceLike,
	spreadsheetId: string,
	sheetId: number,
	existingCharts: number[],
	sheetIdByTitle: Map<string, number>,
	driveFolderUrl?: string,
): Promise<void> {
	await sheetsService.unmergeCells(spreadsheetId, "'대시보드'!A1:Z30");
	await sheetsService.clearRange(spreadsheetId, "'대시보드'!A1:Z30");

	await sheetsService.executeBatchRequests(spreadsheetId, [
		...existingCharts.map((chartId) => ({
			deleteEmbeddedObject: { objectId: chartId },
		})),
		{
			updateSheetProperties: {
				properties: {
					sheetId,
					gridProperties: {
						rowCount: 24,
						columnCount: 9,
						hideGridlines: true,
					},
				},
				fields:
					"gridProperties.rowCount,gridProperties.columnCount,gridProperties.hideGridlines",
			},
		},
	]);

	const docsSheetId = sheetIdByTitle.get("사내 문서 현황");
	const notesSheetId = sheetIdByTitle.get("팀·개인 노트");
	const ledgerSheetId = sheetIdByTitle.get("번호 발급 이력");

	const navFolderCell = driveFolderUrl
		? formatSheetHyperlink(driveFolderUrl, "📁 Drive 문서함 열기 ↗")
		: "📁 Drive 문서함";
	const tabJumpUrl = (sid: number): string =>
		`https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${sid}`;

	const linkLedger =
		ledgerSheetId !== undefined
			? formatSheetHyperlink(
					tabJumpUrl(ledgerSheetId),
					"번호 발급 이력 (사전 차단 확인) ↗",
				)
			: "번호 발급 이력 (사전 차단 확인)";
	const linkDocsReuse =
		docsSheetId !== undefined
			? formatSheetHyperlink(
					tabJumpUrl(docsSheetId),
					"사내 문서 현황 (묶음별 재사용) ↗",
				)
			: "사내 문서 현황 (묶음별 재사용)";
	const linkDocsDist =
		docsSheetId !== undefined
			? formatSheetHyperlink(
					tabJumpUrl(docsSheetId),
					"사내 문서 현황 (배포 상태 배지) ↗",
				)
			: "사내 문서 현황 (배포 상태 배지)";
	const linkNotes =
		notesSheetId !== undefined
			? formatSheetHyperlink(
					tabJumpUrl(notesSheetId),
					"팀·개인 노트 (주간 공유본) ↗",
				)
			: "팀·개인 노트 (주간 공유본)";

	// 100% Korean business language UI; underlying formulas resolve via _Sys_Codebook & NR_* Named Ranges
	const dashboardValues: Array<Array<string | number | boolean | null>> = [
		Array<null>(9).fill(null), // Row 1 (0)
		[
			null,
			"사내 문서 & 팀 노트 운영 대시보드",
			null,
			null,
			null,
			null,
			navFolderCell,
			null,
			null,
		], // Row 2 (1)
		[
			null,
			"사내 규정·핸드북 재사용 현황과 자동 번호 발급·배포 이력을 실시간으로 집계합니다",
			null,
			null,
			null,
			null,
			"_프로젝트/bun-graph-db (사내 문서 · 팀 노트)",
			null,
			null,
		], // Row 3 (2)
		Array<null>(9).fill(null), // Row 4 (3)
		[
			null,
			"운영 중인 문서·노트 표",
			null,
			"자동 번호 발급 완료",
			null,
			null,
			"연계 문서 · 팀 메모",
			"잘못된 번호 자동 차단",
			null,
		], // Row 5 (4)
		[
			null,
			"=COUNTA(NR_SCHEMA_TABLE)",
			null,
			'=COUNTIF(NR_KEY_STATUS,"COMMITTED")',
			null,
			null,
			`=COUNTIFS(NR_DOC_HANDBOOK,"<>",NR_DOC_HANDBOOK,"<>${UNLINKED_HANDBOOK_PLACEHOLDER}")+COUNTA(NR_NOTE_CODE)`,
			'=COUNTIF(NR_KEY_STATUS,"BLOCKED")',
			null,
		], // Row 6 (5)
		[
			null,
			'="사내 문서 " & COUNTIF(NR_SCHEMA_DOMAIN,"사내 문서") & "종 · 팀 노트 " & COUNTIF(NR_SCHEMA_DOMAIN,"팀/개인 노트") & "종"',
			null,
			'="중복·누락 없이 " & COUNTIF(NR_KEY_STATUS,"COMMITTED") & "건 자동 채번"',
			null,
			null,
			`="핸드북 연계 " & COUNTIFS(NR_DOC_HANDBOOK,"<>",NR_DOC_HANDBOOK,"<>${UNLINKED_HANDBOOK_PLACEHOLDER}") & "건 · 팀 메모 " & COUNTA(NR_NOTE_CODE) & "건"`,
			'="규칙 위반 " & COUNTIF(NR_KEY_STATUS,"BLOCKED") & "건 사전 차단됨"',
			null,
		], // Row 7 (6)
		Array<null>(9).fill(null), // Row 8 (7)
		[
			null,
			"01. 데이터 성격별 운영 현황",
			null,
			null,
			null,
			null,
			"02. 성격별 분포 차트",
			null,
			null,
		], // Row 9 (8)
		[
			null,
			"데이터 성격",
			"표 개수",
			"발급 건수",
			"발급 비중",
			null,
			null,
			null,
			null,
		], // Row 10 (9)
		[
			null,
			"기준 정보 (부서·주제)",
			"=COUNTIF(NR_SCHEMA_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B11,NR_CODEBOOK_LABEL,0)))",
			'=COUNTIFS(NR_KEY_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B11,NR_CODEBOOK_LABEL,0)),NR_KEY_STATUS,"COMMITTED")',
			'=SPARKLINE(D11,{"charttype","bar";"max",MAX($D$11:$D$14)+1;"color1","#2563EB"})',
			null,
			null,
			null,
			null,
		], // Row 11 (10)
		[
			null,
			"개별 문서 · 메모",
			"=COUNTIF(NR_SCHEMA_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B12,NR_CODEBOOK_LABEL,0)))",
			'=COUNTIFS(NR_KEY_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B12,NR_CODEBOOK_LABEL,0)),NR_KEY_STATUS,"COMMITTED")',
			'=SPARKLINE(D12,{"charttype","bar";"max",MAX($D$11:$D$14)+1;"color1","#2563EB"})',
			null,
			null,
			null,
			null,
		], // Row 12 (11)
		[
			null,
			"핸드북 묶음",
			"=COUNTIF(NR_SCHEMA_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B13,NR_CODEBOOK_LABEL,0)))",
			'=COUNTIFS(NR_KEY_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B13,NR_CODEBOOK_LABEL,0)),NR_KEY_STATUS,"COMMITTED")',
			'=SPARKLINE(D13,{"charttype","bar";"max",MAX($D$11:$D$14)+1;"color1","#2563EB"})',
			null,
			null,
			null,
			null,
		], // Row 13 (12)
		[
			null,
			"확정 배포 · 공유 기록",
			"=COUNTIF(NR_SCHEMA_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B14,NR_CODEBOOK_LABEL,0)))",
			'=COUNTIFS(NR_KEY_ARCHETYPE,INDEX(NR_CODEBOOK_CODE,MATCH(B14,NR_CODEBOOK_LABEL,0)),NR_KEY_STATUS,"COMMITTED")',
			'=SPARKLINE(D14,{"charttype","bar";"max",MAX($D$11:$D$14)+1;"color1","#2563EB"})',
			null,
			null,
			null,
			null,
		], // Row 14 (13)
		[
			null,
			"전체 합계",
			"=SUM(C11:C14)",
			"=SUM(D11:D14)",
			"실시간 자동 집계",
			null,
			null,
			null,
			null,
		], // Row 15 (14)
		Array<null>(9).fill(null), // Row 16 (15)
		[
			null,
			"03. 도입 전(Before) vs 도입 후(After) 업무 변화",
			null,
			null,
			null,
			null,
			null,
			null,
			null,
		], // Row 17 (16)
		[
			null,
			"업무 상황",
			"도입 전 (Before)",
			null,
			null,
			"도입 후 (After)",
			null,
			"확인 화면",
			null,
		], // Row 18 (17)
		[
			null,
			"문서번호 중복 / 오타",
			"담당자가 수동으로 입력해 번호 누락·중복 발생",
			null,
			null,
			"버튼 한 번으로 자동 발급 + 규칙 위반 번호 즉시 차단",
			null,
			linkLedger,
			null,
		], // Row 19 (18)
		[
			null,
			"핸드북·감사 묶음 재사용",
			"문서를 복사·붙여넣기해 개정 시 사본별 내용 불일치",
			null,
			null,
			"원본 문서 1건만 관리하고 여러 핸드북에서 그대로 재사용",
			null,
			linkDocsReuse,
			null,
		], // Row 20 (19)
		[
			null,
			"배포 완료 후 추적",
			"공지 시점에 어떤 문서 판본이 나갔는지 추적 불가",
			null,
			null,
			"배포 이력 원장에 공지 채널과 확정 요약 영구 기록",
			null,
			linkDocsDist,
			null,
		], // Row 21 (20)
		[
			null,
			"팀 노트 묶음 정리",
			"폴더를 옮길 때마다 메모 제목과 공유 링크가 깨짐",
			null,
			null,
			"고유 번호가 유지된 채 주간 공유본으로 깔끔하게 묶음",
			null,
			linkNotes,
			null,
		], // Row 22 (21)
		Array<null>(9).fill(null), // Row 23 (22)
		Array<null>(9).fill(null), // Row 24 (23)
	];

	await sheetsService.writeRange(
		spreadsheetId,
		"'대시보드'!A1:I24",
		dashboardValues,
		{ valueInputOption: "USER_ENTERED" },
	);

	const kpiCardMeta = [
		{
			startCol: 1,
			endCol: 3,
			accent: "#2563EB",
			numColor: "#1D4ED8",
			softBg: "#EFF6FF",
		},
		{
			startCol: 3,
			endCol: 5,
			accent: "#059669",
			numColor: "#047857",
			softBg: "#ECFDF5",
		},
		{
			startCol: 6,
			endCol: 7,
			accent: "#7C3AED",
			numColor: "#6D28D9",
			softBg: "#F5F3FF",
		},
		{
			startCol: 7,
			endCol: 8,
			accent: "#DC2626",
			numColor: "#B91C1C",
			softBg: "#FEF2F2",
		},
	];

	const reqs: Array<Record<string, unknown>> = [
		unhideColumnsReq(sheetId, 0, 9),
		...colWidthReqs(sheetId, [24, 200, 80, 90, 220, 16, 320, 320, 24]),
		rowHeightReq(sheetId, 0, 1, 14),
		rowHeightReq(sheetId, 1, 2, 52),
		rowHeightReq(sheetId, 2, 3, 28),
		rowHeightReq(sheetId, 3, 4, 16),
		rowHeightReq(sheetId, 4, 5, 28),
		rowHeightReq(sheetId, 5, 6, 48),
		rowHeightReq(sheetId, 6, 7, 26),
		rowHeightReq(sheetId, 7, 8, 18),
		rowHeightReq(sheetId, 8, 9, 32),
		rowHeightReq(sheetId, 9, 10, 34),
		rowHeightReq(sheetId, 10, 14, 44),
		rowHeightReq(sheetId, 14, 15, 34),
		rowHeightReq(sheetId, 15, 16, 18),
		rowHeightReq(sheetId, 16, 17, 32),
		rowHeightReq(sheetId, 17, 18, 34),
		rowHeightReq(sheetId, 18, 22, 46),
		rowHeightReq(sheetId, 22, 24, 16),
		repeatCellReq(
			sheetId,
			0,
			24,
			0,
			9,
			{
				backgroundColor: hex("#F8FAFC"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 10,
					foregroundColor: hex("#0F172A"),
				},
				verticalAlignment: "MIDDLE",
				wrapStrategy: "WRAP",
			},
			"userEnteredFormat(backgroundColor,textFormat,verticalAlignment,wrapStrategy)",
		),

		mergeAllReq(sheetId, 1, 2, 1, 6),
		repeatCellReq(
			sheetId,
			1,
			2,
			1,
			6,
			{
				backgroundColor: hex("#0F172A"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 16,
					bold: true,
					foregroundColor: hex("#FFFFFF"),
				},
				horizontalAlignment: "LEFT",
				verticalAlignment: "MIDDLE",
				padding: { top: 8, bottom: 4, left: 16, right: 16 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		mergeAllReq(sheetId, 1, 2, 6, 8),
		repeatCellReq(
			sheetId,
			1,
			2,
			6,
			8,
			{
				backgroundColor: hex("#0F172A"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 10,
					bold: true,
					foregroundColor: hex("#93C5FD"),
				},
				horizontalAlignment: "RIGHT",
				verticalAlignment: "MIDDLE",
				padding: { top: 8, bottom: 4, left: 12, right: 16 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		mergeAllReq(sheetId, 2, 3, 1, 6),
		repeatCellReq(
			sheetId,
			2,
			3,
			1,
			6,
			{
				backgroundColor: hex("#1E293B"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 9,
					foregroundColor: hex("#CBD5E1"),
				},
				horizontalAlignment: "LEFT",
				verticalAlignment: "MIDDLE",
				padding: { top: 2, bottom: 6, left: 16, right: 16 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		mergeAllReq(sheetId, 2, 3, 6, 8),
		repeatCellReq(
			sheetId,
			2,
			3,
			6,
			8,
			{
				backgroundColor: hex("#1E293B"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 8,
					foregroundColor: hex("#94A3B8"),
				},
				horizontalAlignment: "RIGHT",
				verticalAlignment: "MIDDLE",
				padding: { top: 2, bottom: 6, left: 12, right: 16 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		updateBordersReq(sheetId, 2, 3, 1, 8, {
			bottom: { style: "SOLID_MEDIUM", color: hex("#2563EB") },
		}),

		...kpiCardMeta.flatMap((card) => [
			mergeAllReq(sheetId, 4, 5, card.startCol, card.endCol),
			mergeAllReq(sheetId, 5, 6, card.startCol, card.endCol),
			mergeAllReq(sheetId, 6, 7, card.startCol, card.endCol),
			repeatCellReq(
				sheetId,
				4,
				5,
				card.startCol,
				card.endCol,
				{
					backgroundColor: hex(card.softBg),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 9,
						bold: true,
						foregroundColor: hex("#475569"),
					},
					horizontalAlignment: "CENTER",
					verticalAlignment: "MIDDLE",
					padding: { top: 6, bottom: 2, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
			repeatCellReq(
				sheetId,
				5,
				6,
				card.startCol,
				card.endCol,
				{
					backgroundColor: hex("#FFFFFF"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 24,
						bold: true,
						foregroundColor: hex(card.numColor),
					},
					horizontalAlignment: "CENTER",
					verticalAlignment: "MIDDLE",
					padding: { top: 4, bottom: 2, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
			repeatCellReq(
				sheetId,
				6,
				7,
				card.startCol,
				card.endCol,
				{
					backgroundColor: hex("#FFFFFF"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 9,
						foregroundColor: hex("#64748B"),
					},
					horizontalAlignment: "CENTER",
					verticalAlignment: "MIDDLE",
					padding: { top: 2, bottom: 6, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
			updateBordersReq(sheetId, 4, 7, card.startCol, card.endCol, {
				top: { style: "SOLID_THICK", color: hex(card.accent) },
				left: { style: "SOLID", color: hex("#CBD5E1") },
				right: { style: "SOLID", color: hex("#CBD5E1") },
				bottom: { style: "SOLID", color: hex("#CBD5E1") },
				innerHorizontal: { style: "NONE" },
				innerVertical: { style: "NONE" },
			}),
		]),

		mergeAllReq(sheetId, 8, 9, 1, 5),
		repeatCellReq(
			sheetId,
			8,
			9,
			1,
			5,
			{
				backgroundColor: hex("#FFFFFF"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 11,
					bold: true,
					foregroundColor: hex("#0F172A"),
				},
				horizontalAlignment: "LEFT",
				verticalAlignment: "MIDDLE",
				padding: { top: 4, bottom: 4, left: 12, right: 10 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		updateBordersReq(sheetId, 8, 9, 1, 5, {
			left: { style: "SOLID_THICK", color: hex("#2563EB") },
			top: { style: "SOLID", color: hex("#E2E8F0") },
			right: { style: "SOLID", color: hex("#E2E8F0") },
			bottom: { style: "SOLID", color: hex("#CBD5E1") },
		}),

		mergeAllReq(sheetId, 8, 9, 6, 8),
		repeatCellReq(
			sheetId,
			8,
			9,
			6,
			8,
			{
				backgroundColor: hex("#FFFFFF"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 11,
					bold: true,
					foregroundColor: hex("#0F172A"),
				},
				horizontalAlignment: "LEFT",
				verticalAlignment: "MIDDLE",
				padding: { top: 4, bottom: 4, left: 12, right: 10 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		updateBordersReq(sheetId, 8, 9, 6, 8, {
			left: { style: "SOLID_THICK", color: hex("#2563EB") },
			top: { style: "SOLID", color: hex("#E2E8F0") },
			right: { style: "SOLID", color: hex("#E2E8F0") },
			bottom: { style: "SOLID", color: hex("#CBD5E1") },
		}),

		repeatCellReq(
			sheetId,
			9,
			10,
			1,
			5,
			{
				backgroundColor: hex("#0F172A"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 9,
					bold: true,
					foregroundColor: hex("#FFFFFF"),
				},
				horizontalAlignment: "CENTER",
				verticalAlignment: "MIDDLE",
				padding: { top: 6, bottom: 6, left: 10, right: 10 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		repeatCellReq(
			sheetId,
			9,
			10,
			1,
			2,
			{ horizontalAlignment: "LEFT" },
			"userEnteredFormat.horizontalAlignment",
		),
		...[10, 11, 12, 13].map((rowIdx) =>
			repeatCellReq(
				sheetId,
				rowIdx,
				rowIdx + 1,
				1,
				5,
				{
					backgroundColor: hex(rowIdx % 2 === 0 ? "#FFFFFF" : "#F8FAFC"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 10,
						foregroundColor: hex("#0F172A"),
					},
					verticalAlignment: "MIDDLE",
					padding: { top: 6, bottom: 6, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,verticalAlignment,padding)",
			),
		),
		repeatCellReq(
			sheetId,
			10,
			14,
			1,
			2,
			{
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 10,
					bold: true,
					foregroundColor: hex("#0F172A"),
				},
				horizontalAlignment: "LEFT",
			},
			"userEnteredFormat(textFormat,horizontalAlignment)",
		),
		repeatCellReq(
			sheetId,
			10,
			14,
			2,
			3,
			{
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 11,
					bold: true,
					foregroundColor: hex("#334155"),
				},
				horizontalAlignment: "CENTER",
			},
			"userEnteredFormat(textFormat,horizontalAlignment)",
		),
		repeatCellReq(
			sheetId,
			10,
			14,
			3,
			4,
			{
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 11,
					bold: true,
					foregroundColor: hex("#1D4ED8"),
				},
				horizontalAlignment: "CENTER",
			},
			"userEnteredFormat(textFormat,horizontalAlignment)",
		),
		repeatCellReq(
			sheetId,
			14,
			15,
			1,
			5,
			{
				backgroundColor: hex("#EFF6FF"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 10,
					bold: true,
					foregroundColor: hex("#0F172A"),
				},
				horizontalAlignment: "CENTER",
				verticalAlignment: "MIDDLE",
				padding: { top: 6, bottom: 6, left: 10, right: 10 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		repeatCellReq(
			sheetId,
			14,
			15,
			1,
			2,
			{ horizontalAlignment: "LEFT" },
			"userEnteredFormat.horizontalAlignment",
		),
		updateBordersReq(sheetId, 9, 15, 1, 5, {
			top: { style: "SOLID", color: hex("#CBD5E1") },
			bottom: { style: "SOLID", color: hex("#CBD5E1") },
			left: { style: "SOLID", color: hex("#CBD5E1") },
			right: { style: "SOLID", color: hex("#CBD5E1") },
			innerHorizontal: { style: "SOLID", color: hex("#E2E8F0") },
			innerVertical: { style: "SOLID", color: hex("#F1F5F9") },
		}),
		updateBordersReq(sheetId, 14, 15, 1, 5, {
			top: { style: "SOLID", color: hex("#94A3B8") },
		}),

		mergeAllReq(sheetId, 16, 17, 1, 8),
		repeatCellReq(
			sheetId,
			16,
			17,
			1,
			8,
			{
				backgroundColor: hex("#FFFFFF"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 11,
					bold: true,
					foregroundColor: hex("#0F172A"),
				},
				horizontalAlignment: "LEFT",
				verticalAlignment: "MIDDLE",
				padding: { top: 4, bottom: 4, left: 12, right: 10 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		updateBordersReq(sheetId, 16, 17, 1, 8, {
			left: { style: "SOLID_THICK", color: hex("#059669") },
			top: { style: "SOLID", color: hex("#E2E8F0") },
			right: { style: "SOLID", color: hex("#E2E8F0") },
			bottom: { style: "SOLID", color: hex("#CBD5E1") },
		}),

		mergeAllReq(sheetId, 17, 18, 2, 5),
		mergeAllReq(sheetId, 17, 18, 5, 7),
		repeatCellReq(
			sheetId,
			17,
			18,
			1,
			8,
			{
				backgroundColor: hex("#0F172A"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 9,
					bold: true,
					foregroundColor: hex("#FFFFFF"),
				},
				horizontalAlignment: "LEFT",
				verticalAlignment: "MIDDLE",
				padding: { top: 6, bottom: 6, left: 10, right: 10 },
			},
			"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
		),
		...[18, 19, 20, 21].flatMap((rowIdx) => [
			mergeAllReq(sheetId, rowIdx, rowIdx + 1, 2, 5),
			mergeAllReq(sheetId, rowIdx, rowIdx + 1, 5, 7),
			repeatCellReq(
				sheetId,
				rowIdx,
				rowIdx + 1,
				1,
				2,
				{
					backgroundColor: hex("#FFFFFF"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 10,
						bold: true,
						foregroundColor: hex("#0F172A"),
					},
					horizontalAlignment: "LEFT",
					verticalAlignment: "MIDDLE",
					padding: { top: 6, bottom: 6, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
			repeatCellReq(
				sheetId,
				rowIdx,
				rowIdx + 1,
				2,
				5,
				{
					backgroundColor: hex("#FFF1F2"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 9,
						foregroundColor: hex("#9F1239"),
					},
					horizontalAlignment: "LEFT",
					verticalAlignment: "MIDDLE",
					padding: { top: 6, bottom: 6, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
			repeatCellReq(
				sheetId,
				rowIdx,
				rowIdx + 1,
				5,
				7,
				{
					backgroundColor: hex("#F0FDF4"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 9,
						foregroundColor: hex("#166534"),
					},
					horizontalAlignment: "LEFT",
					verticalAlignment: "MIDDLE",
					padding: { top: 6, bottom: 6, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
			repeatCellReq(
				sheetId,
				rowIdx,
				rowIdx + 1,
				7,
				8,
				{
					backgroundColor: hex("#F8FAFC"),
					textFormat: {
						fontFamily: "Noto Sans KR",
						fontSize: 9,
						bold: true,
						foregroundColor: hex("#1D4ED8"),
					},
					horizontalAlignment: "LEFT",
					verticalAlignment: "MIDDLE",
					padding: { top: 6, bottom: 6, left: 10, right: 10 },
				},
				"userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,padding)",
			),
		]),
		updateBordersReq(sheetId, 17, 22, 1, 8, {
			top: { style: "SOLID", color: hex("#CBD5E1") },
			bottom: { style: "SOLID", color: hex("#CBD5E1") },
			left: { style: "SOLID", color: hex("#CBD5E1") },
			right: { style: "SOLID", color: hex("#CBD5E1") },
			innerHorizontal: { style: "SOLID", color: hex("#E2E8F0") },
			innerVertical: { style: "SOLID", color: hex("#E2E8F0") },
		}),

		{
			addChart: {
				chart: {
					spec: {
						backgroundColor: hex("#FFFFFF"),
						fontName: "Noto Sans KR",
						hiddenDimensionStrategy: "SKIP_HIDDEN_ROWS_AND_COLUMNS",
						basicChart: {
							chartType: "COLUMN",
							legendPosition: "BOTTOM_LEGEND",
							headerCount: 1,
							axis: [
								{
									position: "BOTTOM_AXIS",
									format: {
										fontFamily: "Noto Sans KR",
										fontSize: 9,
										foregroundColor: hex("#475569"),
									},
								},
								{
									position: "LEFT_AXIS",
									format: {
										fontFamily: "Noto Sans KR",
										fontSize: 9,
										foregroundColor: hex("#475569"),
									},
								},
							],
							domains: [
								{
									domain: {
										sourceRange: {
											sources: [gridRange(sheetId, 9, 14, 1, 2)],
										},
									},
								},
							],
							series: [
								{
									series: {
										sourceRange: {
											sources: [gridRange(sheetId, 9, 14, 2, 3)],
										},
									},
									color: hex("#94A3B8"),
									targetAxis: "LEFT_AXIS",
								},
								{
									series: {
										sourceRange: {
											sources: [gridRange(sheetId, 9, 14, 3, 4)],
										},
									},
									color: hex("#2563EB"),
									targetAxis: "LEFT_AXIS",
								},
							],
						},
					},
					position: {
						overlayPosition: {
							anchorCell: {
								sheetId,
								rowIndex: 9,
								columnIndex: 6,
							},
							widthPixels: 640,
							heightPixels: 244,
						},
					},
				},
			},
		},
	];

	await sheetsService.executeBatchRequests(spreadsheetId, reqs);
	await sheetsService.freeze(spreadsheetId, "대시보드", { rows: 3 });
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const spreadsheetId = readFlag(argv, "--spreadsheet-id");
	if (!spreadsheetId) {
		throw new Error("Missing required flag: --spreadsheet-id <id>");
	}
	const syncFromXlsxPath = readFlag(argv, "--sync-from-xlsx");
	const account = readFlag(argv, "--account") ?? "astralclover@gmail.com";
	const defaultDocLinksPath = resolve(import.meta.dirname, "doc-links.json");
	const explicitDocLinksPath = readFlag(argv, "--doc-links");
	const docLinksPath = explicitDocLinksPath
		? resolve(explicitDocLinksPath)
		: existsSync(defaultDocLinksPath)
			? defaultDocLinksPath
			: undefined;
	const docLinks = docLinksPath
		? (JSON.parse(readFileSync(docLinksPath, "utf8")) as DocLinksManifest)
		: undefined;
	const driveFolderUrl =
		readFlag(argv, "--drive-folder-url") ?? docLinks?.driveFolderUrl;
	const googleToolsRoot = resolve(
		readFlag(argv, "--google-tools-root") ??
			"/Users/junwoobang/workflow/google-tools/packages/google-tools",
	);
	const tfgBridgePath = resolve(
		readFlag(argv, "--tfg-bridge") ??
			process.env.TFG_TABLE_BRIDGE_PATH ??
			"/Users/junwoobang/workflow/tfg-toolkit/packages/template-table-bridge/dist/index.js",
	);

	loadEnvDefaults(resolve(googleToolsRoot, ".env"));

	const clientMod = (await import(
		pathToFileURL(resolve(googleToolsRoot, "dist/client.js")).href
	)) as GoogleToolsModule;
	const sheetsMod = (await import(
		pathToFileURL(resolve(googleToolsRoot, "dist/services/sheets.service.js"))
			.href
	)) as SheetsServiceModule;
	const unifiedBridge = (await import(
		pathToFileURL(
			resolve(googleToolsRoot, "dist/services/sheets/unified-table-bridge.js"),
		).href
	)) as UnifiedTableBridgeModule;
	const tfg = (await import(
		pathToFileURL(tfgBridgePath).href
	)) as TfgBridgeModule;

	const client = new clientMod.GoogleToolsClient({
		authMode: "oauth2",
		accountEmailOrId: account,
	});
	const authClient = await client.auth.getAuthenticatedClient(
		"oauth2",
		account,
	);
	const sheetsService = new sheetsMod.SheetsService(authClient);

	const { sheetIdByTitle, sheetMetaByTitle } = await migrateAndOrderTabs(
		sheetsService,
		spreadsheetId,
		COMPANY_DOCS_CONTRACT,
	);

	const dashSheetId = sheetIdByTitle.get("대시보드");
	if (dashSheetId === undefined) {
		throw new Error("Sheet '대시보드' not found after migration");
	}

	const syncedFromXlsx = syncFromXlsxPath
		? await syncTabsFromXlsx(
				sheetsService,
				unifiedBridge,
				tfg,
				spreadsheetId,
				resolve(syncFromXlsxPath),
				sheetMetaByTitle,
				COMPANY_DOCS_CONTRACT,
			)
		: [];

	const existingCondCounts = new Map<number, number>();
	let existingDashChartIds: number[] = [];
	if (sheetsService.sheets) {
		const rawMeta = await sheetsService.sheets.spreadsheets.get({
			spreadsheetId,
			fields:
				"sheets(properties(sheetId,title),charts(chartId),conditionalFormats)",
		});
		for (const sheetRaw of rawMeta.data.sheets ?? []) {
			const sid = sheetRaw.properties?.sheetId;
			if (sid !== undefined) {
				existingCondCounts.set(sid, sheetRaw.conditionalFormats?.length ?? 0);
			}
			if (sid === dashSheetId) {
				existingDashChartIds = (sheetRaw.charts ?? [])
					.map((c) => c.chartId)
					.filter((id): id is number => typeof id === "number");
			}
		}
	}

	const tabResults: Array<{
		sheet: string;
		rowCount: number;
		colCount: number;
		conditionalFormatsApplied: number;
		dataValidationsApplied: number;
		collapsedGroup?: { startIndex: number; endIndex: number };
	}> = [];
	for (const spec of DATA_TAB_SPECS) {
		const sid = sheetIdByTitle.get(spec.name);
		if (sid === undefined) continue;
		const stats = await polishDataTab(
			sheetsService,
			spreadsheetId,
			sid,
			spec,
			COMPANY_DOCS_CONTRACT,
			existingCondCounts.get(sid) ?? 0,
		);
		tabResults.push({ sheet: spec.name, ...stats });
	}
	sheetsService.invalidateMetaCache(spreadsheetId);

	const protectedSystemTabs = await applySystemTabProtections(
		sheetsService,
		spreadsheetId,
		sheetIdByTitle,
		COMPANY_DOCS_CONTRACT,
	);

	const mappingSync = await resolveAndSyncNamedRanges(
		sheetsService,
		unifiedBridge,
		tfg,
		spreadsheetId,
		sheetIdByTitle,
		COMPANY_DOCS_CONTRACT,
	);

	await buildDashboardPolish(
		sheetsService,
		spreadsheetId,
		dashSheetId,
		existingDashChartIds,
		sheetIdByTitle,
		driveFolderUrl,
	);

	const dashRead = await unifiedBridge.readSheetAsUnifiedTable(
		sheetsService,
		spreadsheetId,
		"대시보드",
	);
	const formulaInventory = tfg.inspectFormulaInventory(dashRead.table, {
		sheetName: "대시보드",
	});
	if (formulaInventory.errorCellCount > 0) {
		throw new Error(
			`Dashboard formula errors detected: ${JSON.stringify(formulaInventory.errors)}`,
		);
	}

	const conditionalFormatsApplied = tabResults.reduce(
		(acc, tab) => acc + tab.conditionalFormatsApplied,
		0,
	);
	const dataValidationsApplied = tabResults.reduce(
		(acc, tab) => acc + tab.dataValidationsApplied,
		0,
	);

	console.log(
		JSON.stringify(
			{
				ok: true,
				spreadsheetId,
				visibleHumanTabs: TAB_PLACEMENTS.filter((t) => !t.hidden).map(
					(t) => t.name,
				),
				hiddenSystemTabs: TAB_PLACEMENTS.filter((t) => t.hidden).map(
					(t) => t.name,
				),
				protectedSystemTabs,
				syncedFromXlsx,
				removedOldCharts: existingDashChartIds.length,
				dashboardPolished: true,
				conditionalFormatsApplied,
				dataValidationsApplied,
				tabsPolished: tabResults,
				registryId: mappingSync.registryId,
				mappingAudits: mappingSync.audits,
				namedRangesSynced: mappingSync.namedRangesSynced,
				formulaInventory: {
					formulaCellCount: formulaInventory.formulaCellCount,
					errorCellCount: formulaInventory.errorCellCount,
				},
			},
			null,
			2,
		),
	);
}

await main();
