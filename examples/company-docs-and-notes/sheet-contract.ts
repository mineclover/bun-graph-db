import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	assertNotPkMappingKey,
	type ConditionalBadgeRule,
	colIndexToA1,
	type DataTabSpec,
	type DataValidationRuleSpec,
	type DocLinksManifest,
	deriveSpreadsheetContractFromTypeSpec,
	type SpreadsheetContract,
	type TabPlacementSpec,
} from "../../src/application/spreadsheets/index.js";

export {
	assertNotPkMappingKey,
	colIndexToA1,
	type ConditionalBadgeRule,
	type DataTabSpec,
	type DataValidationRuleSpec,
	type DocLinksManifest,
	type TabPlacementSpec,
};

export const UNLINKED_HANDBOOK_PLACEHOLDER = "(미편성) (-)";

export const DOC_LINK_LABEL = "📄 문서 열기";
export const NOTE_LINK_LABEL = "📝 노트 열기";
export const UNLINKED_DOC_PLACEHOLDER = "미연결";

export const KEY_STATUS_CODES = ["COMMITTED", "VOIDED", "BLOCKED"] as const;
export type KeyStatusCode = (typeof KEY_STATUS_CODES)[number];

export const NOTE_KIND_VALUES = [
	"트러블슈팅",
	"아이디어",
	"기술팁",
	"회고",
] as const;
export type NoteKindValue = (typeof NOTE_KIND_VALUES)[number];

const SCHEMA_TSP_PATH = resolve(import.meta.dirname, "schema.tsp");
const SCHEMA_TSP_SOURCE = readFileSync(SCHEMA_TSP_PATH, "utf8");

export const COMPANY_DOCS_CONTRACT: SpreadsheetContract =
	deriveSpreadsheetContractFromTypeSpec(SCHEMA_TSP_SOURCE, {
		contractId: "bun-graph-db.company-docs-and-notes.v2",
		systemProtectPrefix: "[System Layer]",
		legacyTabRenames: [
			["00_대시보드", "대시보드"],
			["01_스키마_원형맵", "_Sys_SchemaSpec"],
			["02_사내문서_통합뷰", "사내 문서 현황"],
			["03_팀노트_통합뷰", "팀·개인 노트"],
			["04_키규칙_발급원장", "번호 발급 이력"],
		],
		frontTabs: [{ name: "대시보드", hidden: false, tabColor: "#334155" }],
		dataTabs: [
			{
				name: "사내 문서 현황",
				accentColor: "#0284C7",
				tabColor: "#0284C7",
				rowHeightPx: 48,
				trimRowCount: 60,
				columns: [
					{
						key: "deptName",
						header: "담당 부서",
						layer: "human",
						sourceTable: "doc_departments",
						sourceField: "dept_name",
						widthPx: 155,
						mono: false,
						center: false,
					},
					{
						key: "docCode",
						header: "문서 번호",
						layer: "human",
						sourceTable: "company_docs",
						sourceField: "doc_code",
						widthPx: 145,
						mono: true,
						center: true,
					},
					{
						key: "docTitle",
						header: "문서 제목",
						layer: "human",
						widthPx: 190,
						mono: false,
						center: false,
					},
					{
						key: "docType",
						header: "종류",
						layer: "human",
						sourceTable: "company_docs",
						sourceField: "doc_type",
						widthPx: 85,
						mono: false,
						center: true,
					},
					{
						key: "status",
						header: "상태",
						layer: "human",
						sourceTable: "company_docs",
						sourceField: "status",
						widthPx: 95,
						mono: false,
						center: true,
						badges: [
							{
								matchValue: "확정",
								backgroundColor: "#DCFCE7",
								foregroundColor: "#166534",
								bold: true,
							},
							{
								matchValue: "검토중",
								backgroundColor: "#FEF3C7",
								foregroundColor: "#92400E",
								bold: true,
							},
							{
								matchValue: "초안",
								backgroundColor: "#E2E8F0",
								foregroundColor: "#334155",
								bold: true,
							},
						],
						dropdown: { strict: false, showCustomUi: true },
					},
					{
						key: "handbookLabel",
						header: "포함된 핸드북",
						layer: "human",
						widthPx: 240,
						mono: false,
						center: false,
					},
					{
						key: "distStatus",
						header: "배포 상태",
						layer: "human",
						widthPx: 150,
						mono: false,
						center: true,
						badges: [
							{
								conditionType: "TEXT_CONTAINS",
								matchValue: "배포 완료",
								backgroundColor: "#DCFCE7",
								foregroundColor: "#166534",
								bold: true,
							},
							{
								conditionType: "TEXT_EQ",
								matchValue: "미배포",
								backgroundColor: "#F1F5F9",
								foregroundColor: "#64748B",
							},
						],
					},
					{
						key: "docLink",
						header: "문서 열기",
						layer: "human",
						widthPx: 125,
						mono: false,
						center: true,
						badges: [
							{
								conditionType: "TEXT_CONTAINS",
								matchValue: "열기",
								backgroundColor: "#EFF6FF",
								foregroundColor: "#1D4ED8",
								bold: true,
							},
						],
						link: {
							pkColIndex: 1,
							placeholder: UNLINKED_DOC_PLACEHOLDER,
							requiredPrefix: "https://",
						},
					},
					{
						key: "revision",
						header: "판본",
						layer: "system",
						sourceTable: "company_docs",
						sourceField: "revision",
						widthPx: 75,
						mono: true,
						center: true,
					},
					{
						key: "distLedger",
						header: "확정 배포 원장 (Mod-36)",
						layer: "system",
						sourceTable: "doc_distributions",
						sourceField: "dist_code",
						widthPx: 310,
						mono: false,
						center: false,
					},
				],
			},
			{
				name: "팀·개인 노트",
				accentColor: "#7C3AED",
				tabColor: "#7C3AED",
				rowHeightPx: 48,
				trimRowCount: 60,
				columns: [
					{
						key: "topicName",
						header: "주제",
						layer: "human",
						sourceTable: "note_topics",
						sourceField: "topic_name",
						widthPx: 130,
						mono: false,
						center: false,
					},
					{
						key: "noteCode",
						header: "메모 번호",
						layer: "human",
						sourceTable: "atomic_notes",
						sourceField: "note_code",
						widthPx: 120,
						mono: true,
						center: true,
					},
					{
						key: "noteTitle",
						header: "메모 제목",
						layer: "human",
						widthPx: 215,
						mono: false,
						center: false,
					},
					{
						key: "kind",
						header: "분류",
						layer: "human",
						sourceTable: "atomic_notes",
						sourceField: "kind",
						widthPx: 105,
						mono: false,
						center: true,
						badges: [
							{
								matchValue: "트러블슈팅",
								backgroundColor: "#FEE2E2",
								foregroundColor: "#991B1B",
								bold: true,
							},
							{
								matchValue: "아이디어",
								backgroundColor: "#DBEAFE",
								foregroundColor: "#1E40AF",
								bold: true,
							},
							{
								matchValue: "기술팁",
								backgroundColor: "#E0F2FE",
								foregroundColor: "#075985",
								bold: true,
							},
							{
								matchValue: "회고",
								backgroundColor: "#EDE9FE",
								foregroundColor: "#5B21B6",
								bold: true,
							},
						],
					},
					{
						key: "summary",
						header: "핵심 내용",
						layer: "human",
						widthPx: 325,
						mono: false,
						center: false,
					},
					{
						key: "digestShare",
						header: "주간 공유본",
						layer: "human",
						sourceTable: "note_digests",
						sourceField: "digest_code",
						widthPx: 215,
						mono: false,
						center: false,
					},
					{
						key: "noteLink",
						header: "노트 열기",
						layer: "human",
						widthPx: 125,
						mono: false,
						center: true,
						badges: [
							{
								conditionType: "TEXT_CONTAINS",
								matchValue: "열기",
								backgroundColor: "#EFF6FF",
								foregroundColor: "#1D4ED8",
								bold: true,
							},
						],
						link: {
							pkColIndex: 1,
							placeholder: UNLINKED_DOC_PLACEHOLDER,
							requiredPrefix: "https://",
						},
					},
					{
						key: "topicCode",
						header: "주제 코드",
						layer: "system",
						sourceTable: "note_topics",
						sourceField: "topic_code",
						widthPx: 105,
						mono: true,
						center: true,
					},
					{
						key: "tags",
						header: "검색 태그",
						layer: "system",
						sourceTable: "atomic_notes",
						sourceField: "tags",
						widthPx: 165,
						mono: true,
						center: false,
					},
				],
			},
			{
				name: "번호 발급 이력",
				accentColor: "#D97706",
				tabColor: "#D97706",
				rowHeightPx: 44,
				trimRowCount: 80,
				columns: [
					{
						key: "domain",
						header: "업무 영역",
						layer: "human",
						widthPx: 125,
						mono: false,
						center: false,
					},
					{
						key: "archetypeLabel",
						header: "데이터 성격",
						layer: "human",
						widthPx: 185,
						mono: false,
						center: false,
					},
					{
						key: "issuedKey",
						header: "발급 번호",
						layer: "human",
						widthPx: 175,
						mono: true,
						center: true,
					},
					{
						key: "statusLabel",
						header: "처리 상태",
						layer: "human",
						widthPx: 110,
						mono: false,
						center: true,
						badges: [
							{
								matchValue: "발급 완료",
								backgroundColor: "#DCFCE7",
								foregroundColor: "#166534",
								bold: true,
							},
							{
								matchValue: "형식 차단",
								backgroundColor: "#FEE2E2",
								foregroundColor: "#991B1B",
								bold: true,
							},
						],
					},
					{
						key: "reason",
						header: "안내",
						layer: "human",
						widthPx: 320,
						mono: false,
						center: false,
					},
					{
						key: "archetype",
						header: "원형 코드",
						layer: "system",
						widthPx: 200,
						mono: true,
						center: true,
					},
					{
						key: "ruleCode",
						header: "규칙 코드",
						layer: "system",
						widthPx: 160,
						mono: true,
						center: true,
					},
					{
						key: "status",
						header: "상태 코드",
						layer: "system",
						widthPx: 115,
						mono: true,
						center: true,
						dropdown: {
							values: KEY_STATUS_CODES,
							strict: false,
							showCustomUi: true,
						},
					},
					{
						key: "checkDigit",
						header: "체크디지트 검증",
						layer: "system",
						widthPx: 150,
						mono: false,
						center: true,
					},
					{
						key: "idempotencyKey",
						header: "멱등성 키",
						layer: "system",
						widthPx: 230,
						mono: true,
						center: false,
					},
				],
			},
			{
				name: "_Sys_Codebook",
				accentColor: "#64748B",
				hidden: true,
				tabColor: "#64748B",
				protectionLabel: "표시 라벨-시스템 코드 매핑 테이블",
				rowHeightPx: 38,
				trimRowCount: 40,
				columns: [
					{
						key: "group",
						header: "구분",
						layer: "system",
						widthPx: 110,
						mono: false,
						center: true,
					},
					{
						key: "displayLabel",
						header: "표시 라벨",
						layer: "system",
						widthPx: 220,
						mono: false,
						center: false,
					},
					{
						key: "systemCode",
						header: "시스템 코드",
						layer: "system",
						widthPx: 220,
						mono: true,
						center: true,
					},
					{
						key: "description",
						header: "설명",
						layer: "system",
						widthPx: 360,
						mono: false,
						center: false,
					},
				],
			},
			{
				name: "_Sys_SchemaSpec",
				accentColor: "#64748B",
				hidden: true,
				tabColor: "#64748B",
				protectionLabel: "TypeSpec 7개 테이블 및 키 규칙 정의",
				rowHeightPx: 44,
				trimRowCount: 40,
				columns: [
					{
						key: "domain",
						header: "업무 영역",
						layer: "system",
						widthPx: 125,
						mono: false,
						center: true,
					},
					{
						key: "archetype",
						header: "데이터 성격",
						layer: "system",
						widthPx: 205,
						mono: true,
						center: true,
					},
					{
						key: "tableIdentifier",
						header: "표 식별자",
						layer: "system",
						widthPx: 165,
						mono: true,
						center: true,
					},
					{
						key: "koreanRole",
						header: "한글 역할",
						layer: "system",
						widthPx: 160,
						mono: false,
						center: false,
					},
					{
						key: "prefix",
						header: "접두어",
						layer: "system",
						widthPx: 130,
						mono: true,
						center: true,
					},
					{
						key: "pattern",
						header: "패턴",
						layer: "system",
						widthPx: 200,
						mono: true,
						center: true,
					},
					{
						key: "description",
						header: "설명",
						layer: "system",
						widthPx: 340,
						mono: false,
						center: false,
					},
				],
			},
			{
				name: "_SheetMappings",
				accentColor: "#64748B",
				hidden: true,
				tabColor: "#64748B",
				protectionLabel: "TFG 매핑 레지스트리 SSOT",
				rowHeightPx: 36,
				trimRowCount: 70,
				applyBasicFilter: true,
				columns: [
					{
						key: "c0",
						header: "RecordType",
						layer: "system",
						widthPx: 95,
						mono: true,
						center: true,
					},
					{
						key: "c1",
						header: "SheetKey",
						layer: "system",
						widthPx: 130,
						mono: true,
						center: true,
					},
					{
						key: "c2",
						header: "MappingKey",
						layer: "system",
						widthPx: 290,
						mono: true,
						center: false,
					},
					{
						key: "c3",
						header: "SheetName",
						layer: "system",
						widthPx: 155,
						mono: true,
						center: false,
					},
					{
						key: "c4",
						header: "Field",
						layer: "system",
						widthPx: 195,
						mono: false,
						center: false,
					},
					{
						key: "c5",
						header: "Header",
						layer: "system",
						widthPx: 120,
						mono: false,
						center: true,
					},
					{
						key: "c6",
						header: "Required",
						layer: "system",
						widthPx: 150,
						mono: false,
						center: true,
					},
					{
						key: "c7",
						header: "Fallback",
						layer: "system",
						widthPx: 205,
						mono: false,
						center: true,
					},
					{
						key: "c8",
						header: "ValueType",
						layer: "system",
						widthPx: 125,
						mono: false,
						center: true,
					},
					{
						key: "c9",
						header: "Aliases",
						layer: "system",
						widthPx: 145,
						mono: false,
						center: false,
					},
					{
						key: "c10",
						header: "Notes",
						layer: "system",
						widthPx: 220,
						mono: false,
						center: false,
					},
					{
						key: "c11",
						header: "Extra",
						layer: "system",
						widthPx: 260,
						mono: false,
						center: false,
					},
				],
			},
		],
		namedRangeBindings: [
			{
				name: "NR_CODEBOOK_LABEL",
				sheetKey: "codebook",
				mappingKey: "codebook.displayLabel",
			},
			{
				name: "NR_CODEBOOK_CODE",
				sheetKey: "codebook",
				mappingKey: "codebook.systemCode",
			},
			{
				name: "NR_SCHEMA_DOMAIN",
				sheetKey: "schema_spec",
				mappingKey: "schema_spec.domain",
			},
			{
				name: "NR_SCHEMA_TABLE",
				sheetKey: "schema_spec",
				mappingKey: "schema_spec.tableIdentifier",
			},
			{
				name: "NR_SCHEMA_ARCHETYPE",
				sheetKey: "schema_spec",
				mappingKey: "schema_spec.archetype",
			},
			{
				name: "NR_DOC_HANDBOOK",
				sheetKey: "company_docs",
				mappingKey: "company_docs.handbookLabel",
			},
			{
				name: "NR_NOTE_CODE",
				sheetKey: "team_notes",
				mappingKey: "team_notes.noteCode",
			},
			{
				name: "NR_KEY_ARCHETYPE",
				sheetKey: "key_ledger",
				mappingKey: "key_ledger.archetype",
			},
			{
				name: "NR_KEY_STATUS",
				sheetKey: "key_ledger",
				mappingKey: "key_ledger.status",
			},
		],
		dashboardLinks: [
			{
				sheetName: "대시보드",
				rowIndex: 1,
				colIndex: 6,
				label: "dashboardDrive",
				requiredPrefix: "https://",
			},
		],
		dashboardVisibleColRange: {
			sheetName: "대시보드",
			startCol: 0,
			endCol: 8,
		},
	});

const derivedDocStatuses =
	COMPANY_DOCS_CONTRACT.derivedEnums["company_docs.status"];
if (
	!derivedDocStatuses ||
	derivedDocStatuses.length === 0 ||
	derivedDocStatuses.join(",") !== "초안,검토중,확정"
) {
	throw new Error(
		`Unexpected derived company_docs.status enum from schema.tsp: ${JSON.stringify(derivedDocStatuses)}`,
	);
}

export const DOC_STATUS_VALUES = derivedDocStatuses;
export type DocStatusValue = "초안" | "검토중" | "확정";

export const SYSTEM_PROTECT_PREFIX = COMPANY_DOCS_CONTRACT.systemProtectPrefix;
export const LEGACY_TAB_RENAMES = COMPANY_DOCS_CONTRACT.legacyTabRenames;
export const TAB_PLACEMENTS = COMPANY_DOCS_CONTRACT.tabPlacements;
export const NAMED_RANGE_BINDINGS = COMPANY_DOCS_CONTRACT.namedRangeBindings;
export const DATA_TAB_SPECS = COMPANY_DOCS_CONTRACT.dataTabSpecs;
export const CONDITIONAL_BADGE_RULES =
	COMPANY_DOCS_CONTRACT.conditionalBadgeRules;
export const DATA_VALIDATION_RULES = COMPANY_DOCS_CONTRACT.dataValidationRules;
