import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPortableGraphNode } from "../../src/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "../../src/infrastructure/database/sqlite/SqliteAdapter.js";
import {
	DOC_STATUS_VALUES,
	type DocLinksManifest,
	NOTE_KIND_VALUES,
} from "./sheet-contract.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const EXPORT_SCRIPT_PATH = resolve(
	import.meta.dirname,
	"export-sheets-workbook.ts",
);
const POLISH_SCRIPT_PATH = resolve(
	import.meta.dirname,
	"polish-google-sheet.ts",
);

export const AUTO_KEY_SENTINELS = new Set(["", "AUTO", "NEW", "자동", "신규"]);

export interface UnifiedTableCell {
	value: string | number | boolean | null;
	formula?: string;
	style?: Record<string, unknown>;
	note?: string;
	isHeader?: boolean;
}

export interface UnifiedTable {
	rows: Array<{ cells: UnifiedTableCell[] }>;
	merges?: Array<{
		start: { row: number; col: number };
		end: { row: number; col: number };
	}>;
	sheetName?: string;
}

export interface SheetMappingRegistry {
	schemaVersion: string;
	registryId: string;
	sheets: Array<{
		sheetKey: string;
		sheetName: string;
		headerRowIndex?: number;
		dataStartRowIndex?: number;
		pkField?: string;
	}>;
	fields: Array<{
		mappingKey: string;
		sheetKey: string;
		field: string;
		header: string;
		headerAliases?: string[];
		fallbackColumnIndex?: number;
	}>;
}

export interface TfgGatewayBridge {
	readXlsxWorkbook(buffer: Uint8Array): {
		sheets: Record<string, UnifiedTable>;
	};
	parseMappingRegistryFromTable(table: UnifiedTable): {
		ok: boolean;
		registry?: SheetMappingRegistry;
		issues: Array<{ code: string; message: string }>;
	};
	auditMappingRegistryAgainstTable(
		table: UnifiedTable,
		registry: SheetMappingRegistry,
		options?: { sheetKey?: string; headerRowIndex?: number },
	): {
		ok: boolean;
		sheetKey: string;
		alignedCount: number;
		driftedCount: number;
		missingCount: number;
		issues: Array<{ code: string; message: string }>;
	};
	resolveMappedHeaderColumn(
		headers: readonly string[],
		entry: SheetMappingRegistry["fields"][number],
	): { colIndex: number; resolvedHeader: string; status: string } | null;
}

export interface ExtractedDocRow {
	rowIndex: number;
	deptLabel: string;
	docCode: string;
	docTitle: string;
	docType: string;
	status: string;
}

export interface ExtractedNoteRow {
	rowIndex: number;
	topicName: string;
	noteCode: string;
	noteTitle: string;
	kind: string;
	content: string;
	digestShare: string;
	topicCode: string;
	tags: string;
}

export interface ExtractedGatewayRows {
	registry: SheetMappingRegistry;
	companyDocs: ExtractedDocRow[];
	teamNotes: ExtractedNoteRow[];
}

export interface DbSnapshot {
	docsByCode: Map<
		string,
		{ nodeId: string; docCode: string; title: string; status: string }
	>;
	notesByCode: Map<
		string,
		{ nodeId: string; noteCode: string; kind: string; content: string }
	>;
}

export interface GatewayPlan {
	newDocs: Array<{
		rowIndex: number;
		deptLabel: string;
		docTitle: string;
		docType: string;
		status: string;
	}>;
	updatedDocs: Array<{
		docCode: string;
		nodeId: string;
		prevStatus: string;
		nextStatus: string;
		prevTitle: string;
		nextTitle: string;
	}>;
	newNotes: Array<{
		rowIndex: number;
		topicName: string;
		topicCode: string;
		noteTitle: string;
		kind: string;
		content: string;
		tags: string;
	}>;
	updatedNotes: Array<{
		noteCode: string;
		nodeId: string;
		prevKind: string;
		nextKind: string;
		prevContent: string;
		nextContent: string;
	}>;
	blockedKeys: Array<{
		sheet: "company_docs" | "team_notes";
		rowIndex: number;
		key: string;
		title: string;
		codes: string[];
	}>;
}

export type VerifyKeyFn = (
	key: string,
	archetype: string,
) => Promise<{
	valid: boolean;
	issues: Array<{ code: string; message: string }>;
}>;

export type SyncSpreadsheetGatewayOptions =
	| {
			mode: "xlsx";
			xlsxPath: string;
			databasePath: string;
			docLinksPath?: string;
			docsDir?: string;
			notesDir?: string;
			linkMode?: "auto" | "drive" | "local";
			dryRun?: boolean;
			tfgBridgePath?: string;
	  }
	| {
			mode: "google-sheets";
			spreadsheetId: string;
			databasePath: string;
			docLinksPath?: string;
			docsDir?: string;
			notesDir?: string;
			account?: string;
			googleToolsRoot?: string;
			dryRun?: boolean;
			tfgBridgePath?: string;
	  };

export interface SyncSpreadsheetGatewayResult {
	ok: boolean;
	mode: "xlsx" | "google-sheets";
	dryRun: boolean;
	applied: boolean;
	databasePath: string;
	target: string;
	plan: GatewayPlan;
	createdDocs: Array<{
		docCode: string;
		docTitle: string;
		localPath: string;
		docId?: string;
		url?: string;
	}>;
	updatedDocs: Array<{
		docCode: string;
		prevStatus: string;
		nextStatus: string;
		localPath?: string;
		docId?: string;
	}>;
	createdNotes: Array<{
		noteCode: string;
		noteTitle: string;
		localPath: string;
		docId?: string;
		url?: string;
	}>;
	updatedNotes: Array<{
		noteCode: string;
		prevKind: string;
		nextKind: string;
		localPath?: string;
		docId?: string;
	}>;
	blockedKeys: GatewayPlan["blockedKeys"];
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

function hasFlag(args: readonly string[], name: string): boolean {
	return args.includes(name);
}

function asText(value: unknown): string {
	if (value === null || value === undefined) return "";
	return String(value).trim();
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
		// Allow inherited environment variables
	}
}

function slugifyTitle(title: string, fallback: string): string {
	const cleaned = title
		.trim()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.slice(0, 64) || fallback;
}

function stripYamlFrontmatter(markdown: string): string {
	return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trimStart();
}

function findLocalMarkdownFile(dir: string, code: string): string | undefined {
	if (!existsSync(dir)) return undefined;
	const prefix = `${code}-`;
	const exact = `${code}.md`;
	const matched = readdirSync(dir)
		.filter(
			(name) =>
				(name.startsWith(prefix) && name.endsWith(".md")) || name === exact,
		)
		.sort()[0];
	return matched ? resolve(dir, matched) : undefined;
}

function buildCompanyDocMarkdown(spec: {
	docCode: string;
	docTitle: string;
	docType: string;
	status: string;
	revision: number;
	deptCode: string;
	deptName: string;
}): string {
	return `---
doc_code: ${spec.docCode}
doc_type: ${spec.docType}
status: ${spec.status}
revision: ${spec.revision}
dept_code: ${spec.deptCode}
dept_name: ${spec.deptName}
---

# ${spec.docCode} · ${spec.docTitle} (r${spec.revision})

## 1. 문서 개요
- **담당 부서**: ${spec.deptName} (\`${spec.deptCode}\`)
- **문서 분류**: ${spec.docType}
- **현재 상태**: ${spec.status}

## 2. 본문 요약
- 스프레드시트 게이트웨이(\`gateway-sync\`)를 통해 자동 채번(\`${spec.docCode}\`) 및 등록된 사내 문서입니다.
`;
}

function buildNoteMarkdown(spec: {
	noteCode: string;
	noteTitle: string;
	topicCode: string;
	topicName: string;
	kind: string;
	content: string;
	tags: string[];
}): string {
	const tagLines =
		spec.tags.length > 0
			? spec.tags.map((tag) => `  - ${tag}`).join("\n")
			: "  - gateway";
	return `---
note_code: ${spec.noteCode}
topic_code: ${spec.topicCode}
topic: ${spec.topicName}
kind: ${spec.kind}
tags:
${tagLines}
---

# ${spec.noteCode} · ${spec.noteTitle}

## 1. 주제 및 분류
- **주제**: ${spec.topicName} (\`${spec.topicCode}\`)
- **분류**: ${spec.kind}

## 2. 핵심 내용
- ${spec.content}
`;
}

function updateFrontmatterField(
	filePath: string,
	key: string,
	newValue: string,
): string {
	const raw = readFileSync(filePath, "utf8");
	const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)?$/);
	if (!fmMatch) {
		writeFileSync(filePath, raw, "utf8");
		return raw;
	}
	const fmBody = fmMatch[1] ?? "";
	const rest = fmMatch[2] ?? "\n";
	const lineRe = new RegExp(`^(${key}:\\s*)(.*)$`, "m");
	const nextFm = lineRe.test(fmBody)
		? fmBody.replace(lineRe, `$1${newValue}`)
		: `${fmBody}\n${key}: ${newValue}`;
	const updated = `---\n${nextFm}\n---${rest}`;
	writeFileSync(filePath, updated, "utf8");
	return updated;
}

function resolveRequiredCols(
	headers: readonly string[],
	registry: SheetMappingRegistry,
	sheetKey: string,
	tfg: TfgGatewayBridge,
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const entry of registry.fields.filter((f) => f.sheetKey === sheetKey)) {
		const resolved = tfg.resolveMappedHeaderColumn(headers, entry);
		if (resolved) {
			out[entry.field] = resolved.colIndex;
		} else if (entry.fallbackColumnIndex !== undefined) {
			out[entry.field] = entry.fallbackColumnIndex;
		}
	}
	return out;
}

export function extractGatewayRows(
	sheets: {
		mappingTable: UnifiedTable;
		companyDocsTable: UnifiedTable;
		teamNotesTable: UnifiedTable;
	},
	tfg: TfgGatewayBridge,
): ExtractedGatewayRows {
	const parsed = tfg.parseMappingRegistryFromTable(sheets.mappingTable);
	if (!parsed.ok || !parsed.registry) {
		throw new Error(
			`Failed parsing _SheetMappings: ${JSON.stringify(parsed.issues)}`,
		);
	}
	const registry = parsed.registry;

	for (const [sheetKey, table] of [
		["company_docs", sheets.companyDocsTable],
		["team_notes", sheets.teamNotesTable],
	] as const) {
		const sheetDef = registry.sheets.find((s) => s.sheetKey === sheetKey);
		const audit = tfg.auditMappingRegistryAgainstTable(table, registry, {
			sheetKey,
			headerRowIndex: sheetDef?.headerRowIndex ?? 0,
		});
		if (!audit.ok || audit.driftedCount > 0 || audit.missingCount > 0) {
			throw new Error(
				`Mapping audit failed for '${sheetKey}': ${JSON.stringify(audit)}`,
			);
		}
	}

	// 1. Extract 사내 문서 현황
	const docsDef = registry.sheets.find((s) => s.sheetKey === "company_docs");
	const docsHeaderIdx = docsDef?.headerRowIndex ?? 0;
	const docsStartIdx = docsDef?.dataStartRowIndex ?? 1;
	const docsHeaders = (
		sheets.companyDocsTable.rows[docsHeaderIdx]?.cells ?? []
	).map((c) => asText(c.value));
	const docCols = resolveRequiredCols(
		docsHeaders,
		registry,
		"company_docs",
		tfg,
	);

	const companyDocs: ExtractedDocRow[] = [];
	let prevDocCode = "";
	let prevDeptLabel = "";
	let prevDocTitle = "";

	for (let r = docsStartIdx; r < sheets.companyDocsTable.rows.length; r += 1) {
		const cells = sheets.companyDocsTable.rows[r]?.cells ?? [];
		const rawDept = asText(cells[docCols.deptLabel ?? 0]?.value);
		const rawCode = asText(cells[docCols.docCode ?? 1]?.value);
		const rawTitle = asText(cells[docCols.docTitle ?? 2]?.value);
		const rawType = asText(cells[docCols.docType ?? 3]?.value);
		const rawStatus = asText(cells[docCols.status ?? 4]?.value);
		const rawHandbook = asText(cells[docCols.handbookLabel ?? 5]?.value);

		if (
			rawDept === "" &&
			rawCode === "" &&
			rawTitle === "" &&
			rawType === "" &&
			rawStatus === "" &&
			rawHandbook === ""
		) {
			continue;
		}

		const isSentinel = AUTO_KEY_SENTINELS.has(rawCode.toUpperCase());
		if (rawCode !== "" && !isSentinel) {
			prevDocCode = rawCode;
			prevDeptLabel = rawDept || prevDeptLabel;
			prevDocTitle = rawTitle || prevDocTitle;
			companyDocs.push({
				rowIndex: r,
				deptLabel: prevDeptLabel,
				docCode: rawCode,
				docTitle: prevDocTitle,
				docType: rawType,
				status: rawStatus,
			});
		} else if (rawTitle !== "") {
			// New doc row (blank docCode or AUTO/NEW sentinel paired with non-empty docTitle)
			const deptLabel = rawDept || prevDeptLabel || "공통운영팀";
			prevDocCode = "";
			companyDocs.push({
				rowIndex: r,
				deptLabel,
				docCode: "",
				docTitle: rawTitle,
				docType: rawType,
				status: rawStatus,
			});
		} else if (prevDocCode !== "" && rawHandbook !== "") {
			// Continuation row of a vertically merged existing doc group
			companyDocs.push({
				rowIndex: r,
				deptLabel: prevDeptLabel,
				docCode: prevDocCode,
				docTitle: prevDocTitle,
				docType: rawType,
				status: rawStatus,
			});
		}
	}

	// 2. Extract 팀·개인 노트
	const notesDef = registry.sheets.find((s) => s.sheetKey === "team_notes");
	const notesHeaderIdx = notesDef?.headerRowIndex ?? 0;
	const notesStartIdx = notesDef?.dataStartRowIndex ?? 1;
	const notesHeaders = (
		sheets.teamNotesTable.rows[notesHeaderIdx]?.cells ?? []
	).map((c) => asText(c.value));
	const noteCols = resolveRequiredCols(
		notesHeaders,
		registry,
		"team_notes",
		tfg,
	);

	const teamNotes: ExtractedNoteRow[] = [];
	let prevTopicName = "";
	let prevTopicCode = "";

	for (let r = notesStartIdx; r < sheets.teamNotesTable.rows.length; r += 1) {
		const cells = sheets.teamNotesTable.rows[r]?.cells ?? [];
		const rawTopic = asText(cells[noteCols.topicName ?? 0]?.value);
		const rawCode = asText(cells[noteCols.noteCode ?? 1]?.value);
		const rawTitle = asText(cells[noteCols.noteTitle ?? 2]?.value);
		const rawKind = asText(cells[noteCols.kind ?? 3]?.value);
		const rawContent = asText(cells[noteCols.content ?? 4]?.value);
		const rawDigest = asText(cells[noteCols.digestShare ?? 5]?.value);
		const rawTopicCode = asText(cells[noteCols.topicCode ?? 7]?.value);
		const rawTags = asText(cells[noteCols.tags ?? 8]?.value);

		if (
			rawTopic === "" &&
			rawCode === "" &&
			rawTitle === "" &&
			rawKind === "" &&
			rawContent === ""
		) {
			continue;
		}

		if (rawTopic !== "") {
			prevTopicName = rawTopic;
			prevTopicCode = rawTopicCode;
		} else if (rawTopicCode !== "") {
			prevTopicCode = rawTopicCode;
		}

		const isSentinel = AUTO_KEY_SENTINELS.has(rawCode.toUpperCase());
		const noteCode = isSentinel ? "" : rawCode;
		if (noteCode === "" && rawTitle === "") {
			continue;
		}

		teamNotes.push({
			rowIndex: r,
			topicName: rawTopic || prevTopicName || "백엔드 운영",
			noteCode,
			noteTitle: rawTitle,
			kind: rawKind,
			content: rawContent,
			digestShare: rawDigest,
			topicCode: rawTopicCode || (rawTopic === "" ? prevTopicCode : ""),
			tags: rawTags,
		});
	}

	return { registry, companyDocs, teamNotes };
}

export async function planGatewayReconcile(
	extracted: ExtractedGatewayRows,
	dbSnapshot: DbSnapshot,
	verifyKeyFn: VerifyKeyFn,
): Promise<GatewayPlan> {
	const plan: GatewayPlan = {
		newDocs: [],
		updatedDocs: [],
		newNotes: [],
		updatedNotes: [],
		blockedKeys: [],
	};

	const groupedDocs = new Map<string, ExtractedDocRow[]>();
	for (const row of extracted.companyDocs) {
		if (row.docCode === "") {
			const status = row.status || "초안";
			if (!(DOC_STATUS_VALUES as readonly string[]).includes(status)) {
				throw new Error(
					`Invalid status '${status}' on new doc row ${row.rowIndex + 1} ('${row.docTitle}'). Allowed: ${DOC_STATUS_VALUES.join(", ")}`,
				);
			}
			plan.newDocs.push({
				rowIndex: row.rowIndex,
				deptLabel: row.deptLabel,
				docTitle: row.docTitle,
				docType: row.docType || "규정",
				status,
			});
			continue;
		}
		const group = groupedDocs.get(row.docCode) ?? [];
		group.push(row);
		groupedDocs.set(row.docCode, group);
	}

	for (const [docCode, group] of groupedDocs) {
		const existing = dbSnapshot.docsByCode.get(docCode);
		if (!existing) {
			const check = await verifyKeyFn(docCode, "ATOMIC");
			const codes = check.valid
				? ["UNKNOWN_MANUAL_KEY_USE_AUTO"]
				: check.issues.map((i) => i.code);
			plan.blockedKeys.push({
				sheet: "company_docs",
				rowIndex: group[0]?.rowIndex ?? 0,
				key: docCode,
				title: group[0]?.docTitle ?? "",
				codes,
			});
			continue;
		}

		// Pick any edited status inside a vertically merged group before falling back to DB status
		const changedStatusRow = group.find(
			(r) => r.status !== "" && r.status !== existing.status,
		);
		const nextStatus = changedStatusRow?.status ?? existing.status;
		if (!(DOC_STATUS_VALUES as readonly string[]).includes(nextStatus)) {
			throw new Error(
				`Invalid status '${nextStatus}' for doc '${docCode}'. Allowed: ${DOC_STATUS_VALUES.join(", ")}`,
			);
		}
		const nextTitle =
			group.find((r) => r.docTitle !== "")?.docTitle ?? existing.title;
		if (nextStatus !== existing.status || nextTitle !== existing.title) {
			plan.updatedDocs.push({
				docCode,
				nodeId: existing.nodeId,
				prevStatus: existing.status,
				nextStatus,
				prevTitle: existing.title,
				nextTitle,
			});
		}
	}

	const seenNotes = new Set<string>();
	for (const row of extracted.teamNotes) {
		if (row.noteCode === "") {
			const kind = row.kind || "기술팁";
			if (!(NOTE_KIND_VALUES as readonly string[]).includes(kind)) {
				throw new Error(
					`Invalid kind '${kind}' on new note row ${row.rowIndex + 1} ('${row.noteTitle}'). Allowed: ${NOTE_KIND_VALUES.join(", ")}`,
				);
			}
			plan.newNotes.push({
				rowIndex: row.rowIndex,
				topicName: row.topicName,
				topicCode: row.topicCode,
				noteTitle: row.noteTitle,
				kind,
				content: row.content || row.noteTitle,
				tags: row.tags,
			});
			continue;
		}

		if (seenNotes.has(row.noteCode)) continue;
		seenNotes.add(row.noteCode);

		const existing = dbSnapshot.notesByCode.get(row.noteCode);
		if (!existing) {
			const check = await verifyKeyFn(row.noteCode, "ATOMIC");
			const codes = check.valid
				? ["UNKNOWN_MANUAL_KEY_USE_AUTO"]
				: check.issues.map((i) => i.code);
			plan.blockedKeys.push({
				sheet: "team_notes",
				rowIndex: row.rowIndex,
				key: row.noteCode,
				title: row.noteTitle,
				codes,
			});
			continue;
		}

		const nextKind = row.kind || existing.kind;
		if (!(NOTE_KIND_VALUES as readonly string[]).includes(nextKind)) {
			throw new Error(
				`Invalid kind '${nextKind}' for note '${row.noteCode}'. Allowed: ${NOTE_KIND_VALUES.join(", ")}`,
			);
		}
		const nextContent = row.content || existing.content;
		if (nextKind !== existing.kind || nextContent !== existing.content) {
			plan.updatedNotes.push({
				noteCode: row.noteCode,
				nodeId: existing.nodeId,
				prevKind: existing.kind,
				nextKind,
				prevContent: existing.content,
				nextContent,
			});
		}
	}

	return plan;
}

export async function syncSpreadsheetGateway(
	options: SyncSpreadsheetGatewayOptions,
): Promise<SyncSpreadsheetGatewayResult> {
	const dbPath = resolve(options.databasePath);
	if (!existsSync(dbPath)) {
		throw new Error(`Persisted SQLite database not found: ${dbPath}`);
	}
	const docsDir = resolve(
		options.docsDir ?? resolve(import.meta.dirname, "docs"),
	);
	const notesDir = resolve(
		options.notesDir ?? resolve(import.meta.dirname, "notes"),
	);
	const defaultDocLinksPath = resolve(import.meta.dirname, "doc-links.json");
	const docLinksPath = options.docLinksPath
		? resolve(options.docLinksPath)
		: !options.docsDir && !options.notesDir && existsSync(defaultDocLinksPath)
			? defaultDocLinksPath
			: undefined;
	const tfgBridgePath = resolve(
		options.tfgBridgePath ??
			process.env.TFG_TABLE_BRIDGE_PATH ??
			"/Users/junwoobang/workflow/tfg-toolkit/packages/template-table-bridge/dist/index.js",
	);

	const tfg = (await import(
		pathToFileURL(tfgBridgePath).href
	)) as TfgGatewayBridge;

	const docLinks: DocLinksManifest | undefined =
		docLinksPath && existsSync(docLinksPath)
			? (JSON.parse(readFileSync(docLinksPath, "utf8")) as DocLinksManifest)
			: undefined;

	interface GoogleServicesBundle {
		client: {
			docs: {
				importMarkdown(
					title: string,
					parentId: string,
					markdown: string,
				): Promise<{ documentId: string; title: string; webViewLink?: string }>;
				pushMarkdown(
					documentId: string,
					markdown: string,
				): Promise<{ documentId: string; updated: boolean }>;
			};
			withAuthContext<T>(
				ctx: { authMode: "oauth2"; account: string },
				fn: () => Promise<T>,
			): Promise<T>;
		};
		account: string;
		googleToolsRoot: string;
		sheetsService: unknown;
		unifiedBridge: {
			readSheetAsUnifiedTable(
				sheetsService: unknown,
				spreadsheetId: string,
				sheetName: string,
			): Promise<{ table: UnifiedTable }>;
		};
	}

	let googleBundle: GoogleServicesBundle | undefined;
	let mappingTable: UnifiedTable;
	let companyDocsTable: UnifiedTable;
	let teamNotesTable: UnifiedTable;

	if (options.mode === "xlsx") {
		const xlsxBytes = new Uint8Array(readFileSync(resolve(options.xlsxPath)));
		const wb = tfg.readXlsxWorkbook(xlsxBytes);
		const m = wb.sheets._SheetMappings;
		const d = wb.sheets["사내 문서 현황"];
		const n = wb.sheets["팀·개인 노트"];
		if (!m || !d || !n) {
			throw new Error(
				"Required sheets (_SheetMappings, 사내 문서 현황, 팀·개인 노트) missing in XLSX workbook",
			);
		}
		mappingTable = m;
		companyDocsTable = d;
		teamNotesTable = n;
	} else {
		const account = options.account ?? "astralclover@gmail.com";
		const googleToolsRoot = resolve(
			options.googleToolsRoot ??
				"/Users/junwoobang/workflow/google-tools/packages/google-tools",
		);
		loadEnvDefaults(resolve(googleToolsRoot, ".env"));
		const clientMod = (await import(
			pathToFileURL(resolve(googleToolsRoot, "dist/client.js")).href
		)) as {
			GoogleToolsClient: new (opts: {
				authMode: "oauth2";
				accountEmailOrId: string;
			}) => {
				auth: {
					getAuthenticatedClient(
						mode: "oauth2",
						accountEmailOrId: string,
					): Promise<unknown>;
				};
			} & GoogleServicesBundle["client"];
		};
		const sheetsMod = (await import(
			pathToFileURL(resolve(googleToolsRoot, "dist/services/sheets.service.js"))
				.href
		)) as {
			SheetsService: new (auth: unknown) => unknown;
		};
		const unifiedBridge = (await import(
			pathToFileURL(
				resolve(
					googleToolsRoot,
					"dist/services/sheets/unified-table-bridge.js",
				),
			).href
		)) as GoogleServicesBundle["unifiedBridge"];

		const client = new clientMod.GoogleToolsClient({
			authMode: "oauth2",
			accountEmailOrId: account,
		});
		const authClient = await client.auth.getAuthenticatedClient(
			"oauth2",
			account,
		);
		const sheetsService = new sheetsMod.SheetsService(authClient);

		const [mRes, dRes, nRes] = await Promise.all([
			unifiedBridge.readSheetAsUnifiedTable(
				sheetsService,
				options.spreadsheetId,
				"_SheetMappings",
			),
			unifiedBridge.readSheetAsUnifiedTable(
				sheetsService,
				options.spreadsheetId,
				"사내 문서 현황",
			),
			unifiedBridge.readSheetAsUnifiedTable(
				sheetsService,
				options.spreadsheetId,
				"팀·개인 노트",
			),
		]);
		mappingTable = mRes.table;
		companyDocsTable = dRes.table;
		teamNotesTable = nRes.table;
		googleBundle = {
			client,
			account,
			googleToolsRoot,
			sheetsService,
			unifiedBridge,
		};
	}

	const extracted = extractGatewayRows(
		{ mappingTable, companyDocsTable, teamNotesTable },
		tfg,
	);

	const db = new SqliteDatabase(dbPath);
	const node = await createPortableGraphNode(db, {
		databaseLabel: dbPath,
		runMigrations: true,
	});

	const createdDocs: SyncSpreadsheetGatewayResult["createdDocs"] = [];
	const updatedDocsOut: SyncSpreadsheetGatewayResult["updatedDocs"] = [];
	const createdNotes: SyncSpreadsheetGatewayResult["createdNotes"] = [];
	const updatedNotesOut: SyncSpreadsheetGatewayResult["updatedNotes"] = [];
	let plan: GatewayPlan;

	try {
		const [deptsRes, docsRes, topicsRes, notesRes] = await Promise.all([
			node.ia.queryStructured({
				tableIdentifier: "doc_departments",
				limit: 200,
			}),
			node.ia.queryStructured({ tableIdentifier: "company_docs", limit: 200 }),
			node.ia.queryStructured({ tableIdentifier: "note_topics", limit: 200 }),
			node.ia.queryStructured({ tableIdentifier: "atomic_notes", limit: 200 }),
		]);

		const docsByCode = new Map<
			string,
			{ nodeId: string; docCode: string; title: string; status: string }
		>();
		for (const hit of docsRes.hits) {
			const code = asText(hit.node.attributes.doc_code);
			if (!code) continue;
			const shortTitle = (hit.node.title ?? "").replace(`${code} · `, "");
			docsByCode.set(code, {
				nodeId: hit.node.id,
				docCode: code,
				title: shortTitle,
				status: asText(hit.node.attributes.status),
			});
		}

		const notesByCode = new Map<
			string,
			{ nodeId: string; noteCode: string; kind: string; content: string }
		>();
		for (const hit of notesRes.hits) {
			const code = asText(hit.node.attributes.note_code);
			if (!code) continue;
			notesByCode.set(code, {
				nodeId: hit.node.id,
				noteCode: code,
				kind: asText(hit.node.attributes.kind),
				content: hit.node.content ?? "",
			});
		}

		plan = await planGatewayReconcile(
			extracted,
			{ docsByCode, notesByCode },
			async (key, archetype) => {
				const res = await node.keyIssuance.verifyKey({ key, archetype });
				return {
					valid: res.valid,
					issues: res.issues.map((i) => ({ code: i.code, message: i.message })),
				};
			},
		);

		const hasMutations =
			plan.newDocs.length > 0 ||
			plan.updatedDocs.length > 0 ||
			plan.newNotes.length > 0 ||
			plan.updatedNotes.length > 0;

		if (options.dryRun) {
			return {
				ok: true,
				mode: options.mode,
				dryRun: true,
				applied: false,
				databasePath: dbPath,
				target:
					options.mode === "xlsx"
						? resolve(options.xlsxPath)
						: options.spreadsheetId,
				plan,
				createdDocs,
				updatedDocs: updatedDocsOut,
				createdNotes,
				updatedNotes: updatedNotesOut,
				blockedKeys: plan.blockedKeys,
			};
		}

		if (hasMutations) {
			const getTableId = async (identifier: string): Promise<string> => {
				const res = await node.executeGraphQL(
					`query($identifier: String!) { tableByIdentifier(identifier: $identifier) { id } }`,
					{ identifier },
				);
				const id = (res.data as { tableByIdentifier?: { id: string } })
					?.tableByIdentifier?.id;
				if (!id) throw new Error(`Missing table '${identifier}'`);
				return id;
			};
			const [deptTableId, docTableId, topicTableId, noteTableId] =
				await Promise.all([
					getTableId("doc_departments"),
					getTableId("company_docs"),
					getTableId("note_topics"),
					getTableId("atomic_notes"),
				]);

			const createGqlNode = async (
				tableId: string,
				title: string,
				content: string,
				attributes: Record<string, unknown>,
			): Promise<string> => {
				const attrsList = Object.entries(attributes).map(
					([identifier, value]) => ({
						identifier,
						value: String(value),
					}),
				);
				const res = await node.executeGraphQL(
					`
					mutation CreateGatewayNode($tableId: ID!, $content: String!, $attrs: [AttributeByIdentifierInput!]!) {
						createNodeWithAttributes(input: {
							tableId: $tableId
							content: $content
							attributesByIdentifier: $attrs
						}) {
							success
							node { id }
							errors { message }
						}
					}
				`,
					{ tableId, content, attrs: attrsList },
				);
				const payload = (
					res.data as {
						createNodeWithAttributes?: {
							success?: boolean;
							node?: { id: string };
							errors?: Array<{ message: string }>;
						};
					}
				)?.createNodeWithAttributes;
				if (res.errors?.length || !payload?.success || !payload.node?.id) {
					throw new Error(
						`Failed creating '${title}': ${res.errors?.[0]?.message ?? payload?.errors?.[0]?.message ?? "unknown"}`,
					);
				}
				await node.executeGraphQL(
					`mutation UpdateGatewayTitle($id: ID!, $title: String!) { updateNode(id: $id, input: { title: $title }) { success } }`,
					{ id: payload.node.id, title },
				);
				return payload.node.id;
			};

			const deptByName = new Map<string, { id: string; code: string }>();
			for (const hit of deptsRes.hits) {
				const name = asText(hit.node.attributes.dept_name);
				const code = asText(hit.node.attributes.dept_code);
				if (name) deptByName.set(name, { id: hit.node.id, code });
			}

			const topicByName = new Map<string, { id: string; code: string }>();
			for (const hit of topicsRes.hits) {
				const name = asText(hit.node.attributes.topic_name);
				const code = asText(hit.node.attributes.topic_code);
				if (name) topicByName.set(name, { id: hit.node.id, code });
			}

			mkdirSync(docsDir, { recursive: true });
			mkdirSync(notesDir, { recursive: true });
			let docLinksDirty = false;

			// Apply updated docs
			for (const upd of plan.updatedDocs) {
				const res = await node.executeGraphQL(
					`
					mutation UpdateDocStatus($input: SetNodeAttributesByIdentifierInput!) {
						setNodeAttributesByIdentifier(input: $input) {
							success
							errors { message }
						}
					}
				`,
					{
						input: {
							nodeId: upd.nodeId,
							attributesByIdentifier: [
								{ identifier: "status", value: upd.nextStatus },
							],
						},
					},
				);
				const ok = (
					res.data as {
						setNodeAttributesByIdentifier?: { success?: boolean };
					}
				)?.setNodeAttributesByIdentifier?.success;
				if (!ok) {
					throw new Error(`Failed updating status for '${upd.docCode}'`);
				}
				if (upd.nextTitle !== upd.prevTitle) {
					await node.executeGraphQL(
						`mutation RenameDoc($id: ID!, $title: String!) { updateNode(id: $id, input: { title: $title }) { success } }`,
						{ id: upd.nodeId, title: `${upd.docCode} · ${upd.nextTitle}` },
					);
				}
				const localPath = findLocalMarkdownFile(docsDir, upd.docCode);
				let updatedMarkdown: string | undefined;
				if (localPath) {
					updatedMarkdown = updateFrontmatterField(
						localPath,
						"status",
						upd.nextStatus,
					);
				}
				const existingDocId = docLinks?.items[upd.docCode]?.docId;
				if (
					options.mode === "google-sheets" &&
					googleBundle &&
					existingDocId &&
					updatedMarkdown
				) {
					await googleBundle.client.withAuthContext(
						{ authMode: "oauth2", account: googleBundle.account },
						() =>
							googleBundle.client.docs.pushMarkdown(
								existingDocId,
								stripYamlFrontmatter(updatedMarkdown),
							),
					);
				}
				updatedDocsOut.push({
					docCode: upd.docCode,
					prevStatus: upd.prevStatus,
					nextStatus: upd.nextStatus,
					...(localPath ? { localPath } : {}),
					...(existingDocId ? { docId: existingDocId } : {}),
				});
			}

			// Apply new docs
			for (const item of plan.newDocs) {
				let dept = deptByName.get(item.deptLabel);
				if (!dept) {
					const deptCode = (
						await node.keyIssuance.allocateKey({
							ruleCode: "DOC_DEPT",
							idempotencyKey: `gateway-dept-${slugifyTitle(item.deptLabel, "dept")}`,
						})
					).record.issuedKey;
					const deptId = await createGqlNode(
						deptTableId,
						`${deptCode} · ${item.deptLabel}`,
						`${item.deptLabel} 담당 부서`,
						{
							dept_code: deptCode,
							dept_name: item.deptLabel,
							owner_email: "team@example.com",
						},
					);
					dept = { id: deptId, code: deptCode };
					deptByName.set(item.deptLabel, dept);
				}

				const docCode = (
					await node.keyIssuance.allocateKey({
						ruleCode: "COMP_DOC",
						idempotencyKey: `gateway-doc-${slugifyTitle(item.docTitle, String(item.rowIndex))}`,
					})
				).record.issuedKey;

				await createGqlNode(
					docTableId,
					`${docCode} · ${item.docTitle}`,
					`${item.deptLabel} 등록 ${item.docType}`,
					{
						doc_code: docCode,
						doc_type: item.docType,
						status: item.status,
						revision: 1,
						dept_id: dept.id,
					},
				);

				const mdContent = buildCompanyDocMarkdown({
					docCode,
					docTitle: item.docTitle,
					docType: item.docType,
					status: item.status,
					revision: 1,
					deptCode: dept.code,
					deptName: item.deptLabel,
				});
				const fileName = `${docCode}-${slugifyTitle(item.docTitle, "doc")}.md`;
				const absMdPath = resolve(docsDir, fileName);
				writeFileSync(absMdPath, mdContent, "utf8");

				let docId: string | undefined;
				let url: string | undefined;
				if (options.mode === "google-sheets" && googleBundle && docLinks) {
					const targetFolderId =
						docLinks.docsFolderId ?? docLinks.driveFolderId;
					const created = await googleBundle.client.withAuthContext(
						{ authMode: "oauth2", account: googleBundle.account },
						() =>
							googleBundle.client.docs.importMarkdown(
								`${docCode} · ${item.docTitle} (r1)`,
								targetFolderId,
								stripYamlFrontmatter(mdContent),
							),
					);
					docId = created.documentId;
					url = `https://docs.google.com/document/d/${docId}/edit`;
					docLinks.items[docCode] = {
						docId,
						url,
						title: `${docCode} · ${item.docTitle} (r1)`,
						localPath: `examples/company-docs-and-notes/docs/${fileName}`,
						folderId: targetFolderId,
					};
					docLinksDirty = true;
				}
				createdDocs.push({
					docCode,
					docTitle: item.docTitle,
					localPath: absMdPath,
					...(docId ? { docId } : {}),
					...(url ? { url } : {}),
				});
			}

			// Apply updated notes
			for (const upd of plan.updatedNotes) {
				if (upd.nextKind !== upd.prevKind) {
					await node.executeGraphQL(
						`
						mutation UpdateNoteKind($input: SetNodeAttributesByIdentifierInput!) {
							setNodeAttributesByIdentifier(input: $input) {
								success
							}
						}
					`,
						{
							input: {
								nodeId: upd.nodeId,
								attributesByIdentifier: [
									{ identifier: "kind", value: upd.nextKind },
								],
							},
						},
					);
				}
				if (upd.nextContent !== upd.prevContent) {
					await node.executeGraphQL(
						`mutation UpdateNoteContent($id: ID!, $content: String!) { updateNode(id: $id, input: { content: $content }) { success } }`,
						{ id: upd.nodeId, content: upd.nextContent },
					);
				}
				const localPath = findLocalMarkdownFile(notesDir, upd.noteCode);
				let updatedMarkdown: string | undefined;
				if (localPath) {
					updatedMarkdown = updateFrontmatterField(
						localPath,
						"kind",
						upd.nextKind,
					);
				}
				const existingDocId = docLinks?.items[upd.noteCode]?.docId;
				if (
					options.mode === "google-sheets" &&
					googleBundle &&
					existingDocId &&
					updatedMarkdown
				) {
					await googleBundle.client.withAuthContext(
						{ authMode: "oauth2", account: googleBundle.account },
						() =>
							googleBundle.client.docs.pushMarkdown(
								existingDocId,
								stripYamlFrontmatter(updatedMarkdown),
							),
					);
				}
				updatedNotesOut.push({
					noteCode: upd.noteCode,
					prevKind: upd.prevKind,
					nextKind: upd.nextKind,
					...(localPath ? { localPath } : {}),
					...(existingDocId ? { docId: existingDocId } : {}),
				});
			}

			// Apply new notes
			for (const item of plan.newNotes) {
				let topic = topicByName.get(item.topicName);
				if (!topic) {
					const topicCode = (
						await node.keyIssuance.allocateKey({
							ruleCode: "NOTE_TOP",
							idempotencyKey: `gateway-topic-${slugifyTitle(item.topicName, "topic")}`,
						})
					).record.issuedKey;
					const topicId = await createGqlNode(
						topicTableId,
						`${topicCode} · ${item.topicName}`,
						`${item.topicName} 메모 주제`,
						{ topic_code: topicCode, topic_name: item.topicName },
					);
					topic = { id: topicId, code: topicCode };
					topicByName.set(item.topicName, topic);
				}

				const noteCode = (
					await node.keyIssuance.allocateKey({
						ruleCode: "ATOMIC_NOTE",
						idempotencyKey: `gateway-note-${slugifyTitle(item.noteTitle, String(item.rowIndex))}`,
					})
				).record.issuedKey;

				await createGqlNode(
					noteTableId,
					`${noteCode} · ${item.noteTitle}`,
					item.content,
					{
						note_code: noteCode,
						kind: item.kind,
						topic_id: topic.id,
						tags: item.tags,
					},
				);

				const tagList = item.tags
					.split(",")
					.map((t) => t.trim())
					.filter(Boolean);
				const mdContent = buildNoteMarkdown({
					noteCode,
					noteTitle: item.noteTitle,
					topicCode: topic.code,
					topicName: item.topicName,
					kind: item.kind,
					content: item.content,
					tags: tagList,
				});
				const fileName = `${noteCode}-${slugifyTitle(item.noteTitle, "note")}.md`;
				const absMdPath = resolve(notesDir, fileName);
				writeFileSync(absMdPath, mdContent, "utf8");

				let docId: string | undefined;
				let url: string | undefined;
				if (options.mode === "google-sheets" && googleBundle && docLinks) {
					const targetFolderId =
						docLinks.notesFolderId ?? docLinks.driveFolderId;
					const created = await googleBundle.client.withAuthContext(
						{ authMode: "oauth2", account: googleBundle.account },
						() =>
							googleBundle.client.docs.importMarkdown(
								`${noteCode} · ${item.noteTitle}`,
								targetFolderId,
								stripYamlFrontmatter(mdContent),
							),
					);
					docId = created.documentId;
					url = `https://docs.google.com/document/d/${docId}/edit`;
					docLinks.items[noteCode] = {
						docId,
						url,
						title: `${noteCode} · ${item.noteTitle}`,
						localPath: `examples/company-docs-and-notes/notes/${fileName}`,
						folderId: targetFolderId,
					};
					docLinksDirty = true;
				}
				createdNotes.push({
					noteCode,
					noteTitle: item.noteTitle,
					localPath: absMdPath,
					...(docId ? { docId } : {}),
					...(url ? { url } : {}),
				});
			}

			if (docLinksDirty && docLinks && docLinksPath) {
				writeFileSync(
					docLinksPath,
					`${JSON.stringify(docLinks, null, 2)}\n`,
					"utf8",
				);
			}
		}
	} finally {
		await node.close?.();
		db.close();
	}

	// Writeback regenerated workbook / Google Sheet ONLY when mutations occurred
	const applied =
		createdDocs.length > 0 ||
		updatedDocsOut.length > 0 ||
		createdNotes.length > 0 ||
		updatedNotesOut.length > 0;

	if (applied) {
		if (options.mode === "xlsx") {
			execFileSync(
				"node",
				[
					"--import",
					"tsx",
					EXPORT_SCRIPT_PATH,
					"--database-path",
					dbPath,
					"--out",
					resolve(options.xlsxPath),
					"--link-mode",
					options.linkMode ?? "local",
					"--docs-dir",
					docsDir,
					"--notes-dir",
					notesDir,
					...(docLinksPath ? ["--doc-links", docLinksPath] : []),
				],
				{ cwd: REPO_ROOT, stdio: "pipe" },
			);
		} else if (googleBundle) {
			const tmpDir = mkdtempSync(join(tmpdir(), "bun-graph-db-gateway-"));
			const tmpXlsx = join(tmpDir, "gateway-sync.xlsx");
			try {
				execFileSync(
					"node",
					[
						"--import",
						"tsx",
						EXPORT_SCRIPT_PATH,
						"--database-path",
						dbPath,
						"--out",
						tmpXlsx,
						"--link-mode",
						"drive",
						"--docs-dir",
						docsDir,
						"--notes-dir",
						notesDir,
						...(docLinksPath ? ["--doc-links", docLinksPath] : []),
					],
					{ cwd: REPO_ROOT, stdio: "pipe" },
				);
				execFileSync(
					"node",
					[
						"--import",
						"tsx",
						POLISH_SCRIPT_PATH,
						"--spreadsheet-id",
						options.spreadsheetId,
						"--sync-from-xlsx",
						tmpXlsx,
						"--account",
						googleBundle.account,
						"--google-tools-root",
						googleBundle.googleToolsRoot,
						"--tfg-bridge",
						tfgBridgePath,
						...(docLinksPath ? ["--doc-links", docLinksPath] : []),
					],
					{ cwd: REPO_ROOT, stdio: "pipe" },
				);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		}
	}

	return {
		ok: true,
		mode: options.mode,
		dryRun: false,
		applied,
		databasePath: dbPath,
		target:
			options.mode === "xlsx"
				? resolve(options.xlsxPath)
				: options.spreadsheetId,
		plan,
		createdDocs,
		updatedDocs: updatedDocsOut,
		createdNotes,
		updatedNotes: updatedNotesOut,
		blockedKeys: plan.blockedKeys,
	};
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const xlsxPath = readFlag(argv, "--xlsx");
	const spreadsheetId = readFlag(argv, "--spreadsheet-id");
	const databasePath = readFlag(argv, "--database-path");
	if (!databasePath) {
		throw new Error("Missing required flag: --database-path <sqlite-path>");
	}
	if ((xlsxPath ? 1 : 0) + (spreadsheetId ? 1 : 0) !== 1) {
		throw new Error(
			"Specify exactly one source/target: --xlsx <path> OR --spreadsheet-id <id>",
		);
	}

	const rawLinkMode = readFlag(argv, "--link-mode");
	if (
		rawLinkMode &&
		rawLinkMode !== "auto" &&
		rawLinkMode !== "drive" &&
		rawLinkMode !== "local"
	) {
		throw new Error(
			`Invalid --link-mode '${rawLinkMode}'. Expected: auto | drive | local`,
		);
	}

	const common = {
		databasePath,
		...(readFlag(argv, "--doc-links")
			? { docLinksPath: readFlag(argv, "--doc-links") }
			: {}),
		...(readFlag(argv, "--docs-dir")
			? { docsDir: readFlag(argv, "--docs-dir") }
			: {}),
		...(readFlag(argv, "--notes-dir")
			? { notesDir: readFlag(argv, "--notes-dir") }
			: {}),
		...(hasFlag(argv, "--dry-run") ? { dryRun: true } : {}),
		...(readFlag(argv, "--tfg-bridge")
			? { tfgBridgePath: readFlag(argv, "--tfg-bridge") }
			: {}),
	};

	const result = xlsxPath
		? await syncSpreadsheetGateway({
				mode: "xlsx",
				xlsxPath,
				...(rawLinkMode
					? { linkMode: rawLinkMode as "auto" | "drive" | "local" }
					: {}),
				...common,
			})
		: await syncSpreadsheetGateway({
				mode: "google-sheets",
				spreadsheetId: spreadsheetId as string,
				...(readFlag(argv, "--account")
					? { account: readFlag(argv, "--account") }
					: {}),
				...(readFlag(argv, "--google-tools-root")
					? { googleToolsRoot: readFlag(argv, "--google-tools-root") }
					: {}),
				...common,
			});

	console.log(JSON.stringify(result, null, 2));
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	await main();
}
