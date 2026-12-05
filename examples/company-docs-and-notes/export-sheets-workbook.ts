import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPortableGraphNode } from "../../src/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "../../src/infrastructure/database/sqlite/SqliteAdapter.js";
import {
	DOC_LINK_LABEL,
	type DocLinksManifest,
	NOTE_LINK_LABEL,
	UNLINKED_DOC_PLACEHOLDER,
	UNLINKED_HANDBOOK_PLACEHOLDER,
} from "./sheet-contract.js";

interface TableCellStyle {
	backgroundColor?: string;
	color?: string;
	fontWeight?: "normal" | "bold";
	fontStyle?: "normal" | "italic";
	textAlign?: "left" | "center" | "right";
	verticalAlign?: "top" | "middle" | "bottom";
	border?: string;
}

interface UnifiedTableCell {
	value: string | number | boolean | null;
	formula?: string;
	style?: TableCellStyle;
	note?: string;
	isHeader?: boolean;
	colspan?: number;
	rowspan?: number;
}

interface UnifiedTableRow {
	cells: UnifiedTableCell[];
	style?: TableCellStyle;
}

interface TableMergeRange {
	start: { row: number; col: number };
	end: { row: number; col: number };
}

interface UnifiedTable {
	rows: UnifiedTableRow[];
	merges?: TableMergeRange[];
	sheetName?: string;
}

interface UnifiedWorkbook {
	sheets: Record<string, UnifiedTable>;
	activeSheet?: string;
}

interface TfgBridgeModule {
	overlayRecordsIntoTable(request: {
		records: Record<string, unknown>[];
		fields: Array<{
			name: string;
			header?: string;
			type?:
				| "string"
				| "number"
				| "integer"
				| "boolean"
				| "date"
				| "json"
				| "any";
		}>;
		templateTable?: UnifiedTable;
		conditionalStyles?: Array<{
			field: string;
			equals: string | number | boolean | null;
			style: TableCellStyle;
			targetField?: string;
		}>;
		sheetName?: string;
		groupMergeSort?: unknown;
	}): UnifiedTable;
	createSchemaHierarchyGroupSortSpec(
		columns: ReadonlyArray<string | number>,
		options?: {
			withinGroupSort?: Array<{
				column: string | number;
				order?: "asc" | "desc";
			}>;
			visualMode?: "physical-merge" | "hide-repeats" | "sort-only";
			colorPolicy?: "by-group-cycle" | "none";
			colorTarget?: "group-columns" | "all-columns";
		},
	): unknown;
	colIndexToA1(colIndex: number): string;
	quoteSheetNameForA1(sheetName: string): string;
	validateSheetMappingRegistry(registry: SheetMappingRegistry): {
		valid: boolean;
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
		unmappedHeaders: string[];
		issues: Array<{ code: string; message: string }>;
	};
	generateMappingRegistrySheet(
		registry: SheetMappingRegistry,
		options?: { sheetName?: string },
	): UnifiedTable;
	writeXlsxWorkbook(workbook: UnifiedWorkbook): Uint8Array;
	readXlsxWorkbook(buffer: Uint8Array): UnifiedWorkbook;
}

interface SheetMappingRegistry {
	schemaVersion: "sheet-mapping-registry/v1";
	registryId: string;
	version?: string;
	updatedAt?: string;
	description?: string;
	sheets: Array<{
		sheetKey: string;
		sheetName: string;
		headerRowIndex?: number;
		dataStartRowIndex?: number;
		pkField?: string;
		description?: string;
	}>;
	fields: Array<{
		mappingKey: string;
		sheetKey: string;
		field: string;
		header: string;
		fallbackColumnIndex?: number;
		valueType?: "string" | "number" | "integer" | "boolean";
		isPrimaryKey?: boolean;
		mergeBehavior?:
			| "none"
			| "vertical-group"
			| "horizontal-banner"
			| "grid-block";
		description?: string;
	}>;
	colorLegend?: Array<{
		tag: string;
		hex?: string;
		meaning: string;
	}>;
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

async function seedCompanyDocsAndNotes(databasePath = ":memory:"): Promise<{
	node: Awaited<ReturnType<typeof createPortableGraphNode>>;
	db: SqliteDatabase;
	tableIds: Record<string, string>;
	appliedTables: string[];
	pollutionCheck: {
		key: string;
		valid: boolean;
		issues: Array<{ code: string; message: string }>;
	};
}> {
	if (databasePath !== ":memory:" && !databasePath.startsWith(":")) {
		mkdirSync(dirname(resolve(databasePath)), { recursive: true });
	}
	const db = new SqliteDatabase(databasePath);
	const node = await createPortableGraphNode(db, {
		databaseLabel: databasePath,
		runMigrations: true,
	});

	const createGqlNode = async (
		tableId: string,
		title: string,
		content: string,
		attributes: Record<string, unknown>,
	): Promise<string> => {
		const attrsList = Object.entries(attributes).map(([identifier, value]) => ({
			identifier,
			value: String(value),
		}));
		const res = await node.executeGraphQL(
			`
			mutation CreateDemoNode($tableId: ID!, $content: String!, $attrs: [AttributeByIdentifierInput!]!) {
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
			res.data as
				| {
						createNodeWithAttributes?: {
							success?: boolean;
							node?: { id: string };
							errors?: Array<{ message: string }>;
						};
				  }
				| undefined
		)?.createNodeWithAttributes;
		if (res.errors?.length || !payload?.success || !payload.node?.id) {
			throw new Error(
				`Failed creating node '${title}': ${res.errors?.[0]?.message ?? payload?.errors?.[0]?.message ?? "unknown"}`,
			);
		}
		await node.executeGraphQL(
			`
			mutation SetNodeTitle($id: ID!, $title: String!) {
				updateNode(id: $id, input: { title: $title }) {
					success
				}
			}
		`,
			{ id: payload.node.id, title },
		);
		return payload.node.id;
	};

	const ensureRelationType = async (
		identifier: string,
		description: string,
	): Promise<string> => {
		const listRes = await node.executeGraphQL(
			`query { relationTypes { id identifier } }`,
		);
		const existing = (
			(
				listRes.data as {
					relationTypes?: Array<{ id: string; identifier: string }>;
				}
			)?.relationTypes ?? []
		).find((r) => r.identifier === identifier);
		if (existing) return existing.id;

		const createRes = await node.executeGraphQL(
			`
			mutation CreateRelType($identifier: String!, $description: String!) {
				createRelationType(input: { identifier: $identifier, description: $description }) {
					success
					relationType { id }
				}
			}
		`,
			{ identifier, description },
		);
		const createdId = (
			createRes.data as {
				createRelationType?: { relationType?: { id: string } };
			}
		)?.createRelationType?.relationType?.id;
		if (!createdId) {
			throw new Error(`Failed to create relationType '${identifier}'`);
		}
		return createdId;
	};

	const createEdge = async (
		tableId: string,
		sourceNodeId: string,
		targetNodeId: string,
		relationTypeId: string,
	): Promise<void> => {
		await node.executeGraphQL(
			`
			mutation LinkNodes($tableId: ID!, $sourceNodeId: ID!, $targetNodeId: ID!, $relationTypeId: ID!) {
				createRelation(input: {
					tableId: $tableId
					sourceNodeId: $sourceNodeId
					targetNodeId: $targetNodeId
					relationTypeId: $relationTypeId
				}) {
					success
				}
			}
		`,
			{ tableId, sourceNodeId, targetNodeId, relationTypeId },
		);
	};

	const tspPath = resolve(import.meta.dirname, "schema.tsp");
	const tspSource = readFileSync(tspPath, "utf8");
	const imported = await node.workflowFramework.importTypeSpec(tspSource, {
		validateDesign: false,
	});
	if (!imported.ok) {
		throw new Error(
			`TypeSpec import failed: ${JSON.stringify(imported.diagnostics)}`,
		);
	}

	const tableIds: Record<string, string> = {};
	for (const ident of imported.appliedTables) {
		const res = await node.executeGraphQL(
			`query($identifier: String!) { tableByIdentifier(identifier: $identifier) { id } }`,
			{ identifier: ident },
		);
		const id = (res.data as { tableByIdentifier?: { id: string } })
			?.tableByIdentifier?.id;
		if (id) tableIds[ident] = id;
	}

	const existingDocsCheck = await node.ia.queryStructured({
		tableIdentifier: "company_docs",
	});

	if (existingDocsCheck.total === 0) {
		const deptSecCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "DOC_DEPT",
				idempotencyKey: "demo-dept-sec",
			})
		).record.issuedKey;
		const deptOpsCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "DOC_DEPT",
				idempotencyKey: "demo-dept-ops",
			})
		).record.issuedKey;

		const deptSecId = await createGqlNode(
			tableIds.doc_departments,
			`${deptSecCode} · 정보보안팀`,
			"전사 보안 사규 및 접근 통제 정책 담당 부서",
			{
				dept_code: deptSecCode,
				dept_name: "정보보안팀",
				owner_email: "security@example.com",
			},
		);
		const deptOpsId = await createGqlNode(
			tableIds.doc_departments,
			`${deptOpsCode} · 경영지원팀`,
			"법인카드·경비·총무 운영 규정 담당 부서",
			{
				dept_code: deptOpsCode,
				dept_name: "경영지원팀",
				owner_email: "ops@example.com",
			},
		);

		const docSecCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "COMP_DOC",
				idempotencyKey: "demo-doc-remote",
			})
		).record.issuedKey;
		const docCardCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "COMP_DOC",
				idempotencyKey: "demo-doc-card",
			})
		).record.issuedKey;

		const docSecId = await createGqlNode(
			tableIds.company_docs,
			`${docSecCode} · 재택근무 보안 수칙`,
			"VPN 접속, 사외 반출 노트북 디스크 암호화, 화면 잠금 필수 기준",
			{
				doc_code: docSecCode,
				doc_type: "규정",
				status: "확정",
				revision: 2,
				dept_id: deptSecId,
			},
		);
		const docCardId = await createGqlNode(
			tableIds.company_docs,
			`${docCardCode} · 법인카드 사용 가이드`,
			"접대비·식비·출장비 정산 한도와 영수증 제출 기한 안내",
			{
				doc_code: docCardCode,
				doc_type: "매뉴얼",
				status: "검토중",
				revision: 1,
				dept_id: deptOpsId,
			},
		);

		const hbNewHireCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "DOC_HB",
				idempotencyKey: "demo-hb-onboarding",
			})
		).record.issuedKey;
		const hbAuditCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "DOC_HB",
				idempotencyKey: "demo-hb-audit",
			})
		).record.issuedKey;

		const hbNewHireId = await createGqlNode(
			tableIds.doc_handbooks,
			`${hbNewHireCode} · 신입사원 온보딩 핸드북`,
			"입사 첫 주 필수 숙지 문서 묶음 (보안 수칙 + 법인카드 가이드)",
			{
				handbook_code: hbNewHireCode,
				audience: "신입",
				purpose: "신규 입사자 1주차 필수 교육용 순서 묶음",
			},
		);
		const hbAuditId = await createGqlNode(
			tableIds.doc_handbooks,
			`${hbAuditCode} · 연말 내부감사 대응 묶음`,
			"연말 감사 제출용 핵심 사규 묶음 (보안 수칙 v2 포함)",
			{
				handbook_code: hbAuditCode,
				audience: "감사",
				purpose: "정보보호 및 내부통제 증적 제출 묶음",
			},
		);

		const includesDocRel = await ensureRelationType(
			"includesDoc",
			"Downstream handbook arranges atomic company docs without mutating doc_code",
		);
		await createEdge(
			tableIds.doc_handbooks,
			hbNewHireId,
			docSecId,
			includesDocRel,
		);
		await createEdge(
			tableIds.doc_handbooks,
			hbNewHireId,
			docCardId,
			includesDocRel,
		);
		await createEdge(
			tableIds.doc_handbooks,
			hbAuditId,
			docSecId,
			includesDocRel,
		);

		const distCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "DOC_DIST",
				idempotencyKey: "demo-dist-01",
			})
		).record.issuedKey;
		await createGqlNode(
			tableIds.doc_distributions,
			`${distCode} · 재택근무 보안 수칙 v2 전사 포털 공지`,
			"2026-12-04 사내 포털 공지 및 열람 확인 완료 기록",
			{
				dist_code: distCode,
				doc_id: docSecId,
				channel: "사내포털",
				sealed_summary: "재택근무 보안 수칙 r2 전사 배포 확정",
			},
		);

		const topOpsCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "NOTE_TOP",
				idempotencyKey: "demo-top-ops",
			})
		).record.issuedKey;
		const topRetroCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "NOTE_TOP",
				idempotencyKey: "demo-top-retro",
			})
		).record.issuedKey;

		const topOpsId = await createGqlNode(
			tableIds.note_topics,
			`${topOpsCode} · 백엔드 운영 메모`,
			"DB 성능 튜닝, 장애 회고, 체크리스트 모아두기",
			{ topic_code: topOpsCode, topic_name: "백엔드 운영" },
		);
		const topRetroId = await createGqlNode(
			tableIds.note_topics,
			`${topRetroCode} · 주간 팀 회고`,
			"매주 금요일 팀 회고 및 다음 주 액션 아이템",
			{ topic_code: topRetroCode, topic_name: "주간 회고" },
		);

		const note1Code = (
			await node.keyIssuance.allocateKey({
				ruleCode: "ATOMIC_NOTE",
				idempotencyKey: "demo-note-1",
			})
		).record.issuedKey;
		const note2Code = (
			await node.keyIssuance.allocateKey({
				ruleCode: "ATOMIC_NOTE",
				idempotencyKey: "demo-note-2",
			})
		).record.issuedKey;
		const note3Code = (
			await node.keyIssuance.allocateKey({
				ruleCode: "ATOMIC_NOTE",
				idempotencyKey: "demo-note-3",
			})
		).record.issuedKey;

		const note1Id = await createGqlNode(
			tableIds.atomic_notes,
			`${note1Code} · SQLite WAL 체크포인트 지연 원인`,
			"장시간 읽기 트랜잭션이 WAL 파일 크기를 키우는 원인 정리 및 busy_timeout 권장값",
			{
				note_code: note1Code,
				kind: "트러블슈팅",
				topic_id: topOpsId,
				tags: "sqlite,wal,latency",
			},
		);
		const note2Id = await createGqlNode(
			tableIds.atomic_notes,
			`${note2Code} · 자동 채번 도입 아이디어`,
			"문서번호를 사람이 수기로 적지 않고 버튼 하나로 따면 중복이 사라짐",
			{
				note_code: note2Code,
				kind: "아이디어",
				topic_id: topOpsId,
				tags: "key-issuance,ux",
			},
		);
		const note3Id = await createGqlNode(
			tableIds.atomic_notes,
			`${note3Code} · 12월 1주차 회고 메모`,
			"사용자 화면과 개발자 화면을 분리했더니 온보딩 설명 시간이 절반으로 줄었음",
			{
				note_code: note3Code,
				kind: "회고",
				topic_id: topRetroId,
				tags: "retro,studio-ui",
			},
		);

		const digestCode = (
			await node.keyIssuance.allocateKey({
				ruleCode: "NOTE_DIG",
				idempotencyKey: "demo-digest-w49",
			})
		).record.issuedKey;
		const digestId = await createGqlNode(
			tableIds.note_digests,
			`${digestCode} · 2026-W49 팀 주간 공유본`,
			"이번 주 핵심 메모 3건을 묶어 팀 채널에 고정 공유한 스냅샷",
			{
				digest_code: digestCode,
				period: "2026-W49",
				summary: "SQLite WAL 팁 + 자동 채번 UX + 주간 회고 통합본",
			},
		);

		const includesNoteRel = await ensureRelationType(
			"includesNote",
			"Ledger digest bundles frozen atomic notes",
		);
		await createEdge(tableIds.note_digests, digestId, note1Id, includesNoteRel);
		await createEdge(tableIds.note_digests, digestId, note2Id, includesNoteRel);
		await createEdge(tableIds.note_digests, digestId, note3Id, includesNoteRel);
	}

	const pollutionCheck = await node.keyIssuance.verifyKey({
		key: "EP01-SLOT02-NOTE",
		archetype: "ATOMIC",
	});

	return {
		node,
		db,
		tableIds,
		appliedTables: imported.appliedTables,
		pollutionCheck: {
			key: pollutionCheck.key,
			valid: pollutionCheck.valid,
			issues: pollutionCheck.issues.map((issue) => ({
				code: issue.code,
				message: issue.message,
			})),
		},
	};
}

function makeHeaderTemplate(
	headers: string[],
	columnStyles: TableCellStyle[],
	sheetName: string,
): UnifiedTable {
	return {
		sheetName,
		rows: [
			{
				cells: headers.map((header) => ({
					value: header,
					isHeader: true,
					style: {
						backgroundColor: "#0F172A",
						color: "#FFFFFF",
						fontWeight: "bold",
						textAlign: "left",
						verticalAlign: "middle",
					},
				})),
			},
			{
				cells: columnStyles.map((style) => ({
					value: "",
					style,
				})),
			},
		],
	};
}

function makeTextCell(
	value: string | number | null,
	style?: TableCellStyle,
): UnifiedTableCell {
	return style ? { value, style } : { value };
}

function makeFormulaCell(
	formula: string,
	cachedValue: number | string,
	style?: TableCellStyle,
): UnifiedTableCell {
	return {
		value: cachedValue,
		formula,
		style,
	};
}

function formatHyperlinkFormula(url: string, label: string): string {
	const escapedUrl = url.replace(/"/g, '""');
	const escapedLabel = label.replace(/"/g, '""');
	return `HYPERLINK("${escapedUrl}","${escapedLabel}")`;
}

type LinkMode = "auto" | "drive" | "local";

function resolveDocLinkTarget(
	code: string,
	opts: {
		linkMode: LinkMode;
		docLinks: DocLinksManifest | undefined;
		localDir: string;
		outDir: string;
	},
): string | undefined {
	if (!code || code === "-") return undefined;

	const repoRoot = resolve(import.meta.dirname, "../..");
	const driveUrl = opts.docLinks?.items[code]?.url;

	const toPortableLocalUrl = (absPath: string): string => {
		const rel = relative(opts.outDir, absPath).replace(/\\/g, "/");
		if (!rel.startsWith("..")) {
			return rel.startsWith(".") ? rel : `./${rel}`;
		}
		return pathToFileURL(absPath).href;
	};

	const findLocalPath = (): string | undefined => {
		if (existsSync(opts.localDir)) {
			const prefix = `${code}-`;
			const exact = `${code}.md`;
			const matched = readdirSync(opts.localDir)
				.filter(
					(name) =>
						(name.startsWith(prefix) && name.endsWith(".md")) || name === exact,
				)
				.sort()[0];
			if (matched) {
				return toPortableLocalUrl(resolve(opts.localDir, matched));
			}
		}
		const manifestRel = opts.docLinks?.items[code]?.localPath;
		if (manifestRel) {
			const candidate = resolve(repoRoot, manifestRel);
			if (existsSync(candidate)) {
				return toPortableLocalUrl(candidate);
			}
		}
		return undefined;
	};

	if (opts.linkMode === "drive") return driveUrl;
	if (opts.linkMode === "local") return findLocalPath();
	return driveUrl ?? findLocalPath();
}

function applyHyperlinkCells(
	table: UnifiedTable,
	codeColIndex: number,
	linkColIndex: number,
	label: string,
	linkOpts: {
		linkMode: LinkMode;
		docLinks: DocLinksManifest | undefined;
		localDir: string;
		outDir: string;
	},
	carryForwardCode: boolean,
): void {
	let activeCode = "";
	for (let r = 1; r < table.rows.length; r += 1) {
		const row = table.rows[r];
		if (!row) continue;
		const rawCode = row.cells[codeColIndex]?.value;
		const codeText =
			rawCode === null || rawCode === undefined ? "" : String(rawCode).trim();
		if (codeText !== "") {
			activeCode = codeText;
		} else if (!carryForwardCode) {
			activeCode = "";
		}
		const targetUrl = activeCode
			? resolveDocLinkTarget(activeCode, linkOpts)
			: undefined;
		const existingCell = row.cells[linkColIndex];
		if (!existingCell) continue;
		if (targetUrl) {
			row.cells[linkColIndex] = {
				value: label,
				formula: formatHyperlinkFormula(targetUrl, label),
				style: {
					backgroundColor: "#EFF6FF",
					color: "#1D4ED8",
					fontWeight: "bold",
					textAlign: "center",
					verticalAlign: "middle",
				},
			};
		} else {
			row.cells[linkColIndex] = {
				value: UNLINKED_DOC_PLACEHOLDER,
				style: {
					backgroundColor: "#F1F5F9",
					color: "#64748B",
					textAlign: "center",
					verticalAlign: "middle",
				},
			};
		}
	}
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const databasePath = readFlag(argv, "--database-path") ?? ":memory:";
	const rawLinkMode = readFlag(argv, "--link-mode") ?? "auto";
	if (
		rawLinkMode !== "auto" &&
		rawLinkMode !== "drive" &&
		rawLinkMode !== "local"
	) {
		throw new Error(
			`Invalid --link-mode '${rawLinkMode}'. Expected: auto | drive | local`,
		);
	}
	const linkMode: LinkMode = rawLinkMode;
	const docsDir = resolve(
		readFlag(argv, "--docs-dir") ?? resolve(import.meta.dirname, "docs"),
	);
	const notesDir = resolve(
		readFlag(argv, "--notes-dir") ?? resolve(import.meta.dirname, "notes"),
	);
	const defaultDocLinksPath = resolve(import.meta.dirname, "doc-links.json");
	const docLinksFlag = readFlag(argv, "--doc-links");
	const docLinksPath = docLinksFlag
		? resolve(docLinksFlag)
		: existsSync(defaultDocLinksPath)
			? defaultDocLinksPath
			: undefined;
	const docLinks: DocLinksManifest | undefined = docLinksPath
		? (JSON.parse(readFileSync(docLinksPath, "utf8")) as DocLinksManifest)
		: undefined;
	const outPath = resolve(
		readFlag(argv, "--out") ??
			resolve(import.meta.dirname, "company-docs-and-notes.xlsx"),
	);
	const outDir = dirname(outPath);
	const bridgePath = resolve(
		readFlag(argv, "--tfg-bridge") ??
			process.env.TFG_TABLE_BRIDGE_PATH ??
			"/Users/junwoobang/workflow/tfg-toolkit/packages/template-table-bridge/dist/index.js",
	);

	const tfg = (await import(pathToFileURL(bridgePath).href)) as TfgBridgeModule;

	const seeded = await seedCompanyDocsAndNotes(databasePath);
	try {
		const { node, pollutionCheck } = seeded;
		const rules = await node.keyIssuance.listRules();
		const issuances = await node.keyIssuance.listIssuances({ limit: 100 });

		const [
			deptsRes,
			docsRes,
			handbooksRes,
			distsRes,
			topicsRes,
			notesRes,
			digestsRes,
		] = await Promise.all([
			node.ia.queryStructured({
				tableIdentifier: "doc_departments",
				limit: 50,
			}),
			node.ia.queryStructured({ tableIdentifier: "company_docs", limit: 50 }),
			node.ia.queryStructured({ tableIdentifier: "doc_handbooks", limit: 50 }),
			node.ia.queryStructured({
				tableIdentifier: "doc_distributions",
				limit: 50,
			}),
			node.ia.queryStructured({ tableIdentifier: "note_topics", limit: 50 }),
			node.ia.queryStructured({ tableIdentifier: "atomic_notes", limit: 50 }),
			node.ia.queryStructured({ tableIdentifier: "note_digests", limit: 50 }),
		]);

		// Read graph edges directly via GraphQL per node ID so handbook/digest memberships mirror runtime state
		const outgoingMap = new Map<
			string,
			Array<{ relationType: string; targetId: string }>
		>();
		const containerIds = [
			...handbooksRes.hits.map((h) => h.node.id),
			...digestsRes.hits.map((h) => h.node.id),
		];
		for (const nodeId of containerIds) {
			const edgeRes = await node.executeGraphQL(
				`
				query($id: ID!) {
					node(id: $id) {
						id
						outgoingRelations {
							relationType { identifier }
							targetNode { id }
						}
					}
				}
			`,
				{ id: nodeId },
			);
			const nodeObj = (
				edgeRes.data as {
					node?: {
						id: string;
						outgoingRelations?: Array<{
							relationType?: { identifier?: string | null } | null;
							targetNode?: { id: string } | null;
						}>;
					} | null;
				}
			)?.node;
			if (!nodeObj) continue;
			const edges = (nodeObj.outgoingRelations ?? [])
				.filter((edge) => edge.targetNode?.id)
				.map((edge) => ({
					relationType: edge.relationType?.identifier ?? "",
					targetId: edge.targetNode?.id ?? "",
				}));
			outgoingMap.set(nodeId, edges);
		}

		// --- Sheet 01: 01_스키마_원형맵 ---
		const ruleByTable = new Map(
			rules.map((r) => [r.targetTable ?? "", r] as const),
		);
		const tableDomainMeta: Record<
			string,
			{ domain: string; label: string; desc: string }
		> = {
			doc_departments: {
				domain: "사내 문서",
				label: "담당 부서 마스터",
				desc: "부서 고유 코드 및 연락처 (연도 무관 고정 기준)",
			},
			company_docs: {
				domain: "사내 문서",
				label: "개별 사내 문서",
				desc: "규정·계약서·매뉴얼·품의서 원자 카드 (핸드북 재사용 독립)",
			},
			doc_handbooks: {
				domain: "사내 문서",
				label: "사내 핸드북 묶음",
				desc: "신입 온보딩·감사 대응용 문서 편성 묶음",
			},
			doc_distributions: {
				domain: "사내 문서",
				label: "배포·보관 확정 원장",
				desc: "GAP 없음 + Mod-36 오타 방지 체크디지트 적용",
			},
			note_topics: {
				domain: "팀/개인 노트",
				label: "노트 주제 마스터",
				desc: "메모 분류용 대분류 주제 기준",
			},
			atomic_notes: {
				domain: "팀/개인 노트",
				label: "원자 메모 카드",
				desc: "회의·아이디어·트러블슈팅·회고 독립 카드",
			},
			note_digests: {
				domain: "팀/개인 노트",
				label: "주간 팀 공유본",
				desc: "시점별 핵심 메모를 묶어 발행하는 불변 공유 스냅샷",
			},
		};

		const ARCHETYPE_DISPLAY_LABELS: Record<string, string> = {
			REFERENCE_MASTER: "기준 정보 (부서·주제)",
			ATOMIC: "개별 문서 · 메모",
			DOWNSTREAM_ARRANGEMENT: "핸드북 묶음",
			LEDGER: "확정 배포 · 공유 기록",
		};
		const STATUS_DISPLAY_LABELS: Record<string, string> = {
			COMMITTED: "발급 완료",
			BLOCKED: "형식 차단",
		};

		// --- System Tab 1: _Sys_Codebook ---
		const codebookRecords: Record<string, unknown>[] = [
			{
				category: "원형",
				displayLabel: ARCHETYPE_DISPLAY_LABELS.REFERENCE_MASTER,
				systemCode: "REFERENCE_MASTER",
				description: "부서·주제 등 변하지 않는 기준 마스터",
			},
			{
				category: "원형",
				displayLabel: ARCHETYPE_DISPLAY_LABELS.ATOMIC,
				systemCode: "ATOMIC",
				description: "문서·메모 독립 원자 카드 (핸드북/주간지 무관 재사용)",
			},
			{
				category: "원형",
				displayLabel: ARCHETYPE_DISPLAY_LABELS.DOWNSTREAM_ARRANGEMENT,
				systemCode: "DOWNSTREAM_ARRANGEMENT",
				description: "신입 핸드북·감사 대응 묶음 순서 편성",
			},
			{
				category: "원형",
				displayLabel: ARCHETYPE_DISPLAY_LABELS.LEDGER,
				systemCode: "LEDGER",
				description: "배포 확정·주간 공유 불변 원장 (Mod-36 체크디지트)",
			},
			{
				category: "발급상태",
				displayLabel: STATUS_DISPLAY_LABELS.COMMITTED,
				systemCode: "COMMITTED",
				description: "자동 채번 및 원장 기록 정상 완료",
			},
			{
				category: "발급상태",
				displayLabel: STATUS_DISPLAY_LABELS.BLOCKED,
				systemCode: "BLOCKED",
				description: "규칙·위치형 오염 검증으로 발급 사전 차단",
			},
		];
		const codebookHeaders = ["구분", "표시 라벨", "시스템 코드", "설명"];
		const codebookFields: Array<{
			name: string;
			header: string;
			type: "string";
		}> = [
			{ name: "category", header: "구분", type: "string" },
			{ name: "displayLabel", header: "표시 라벨", type: "string" },
			{ name: "systemCode", header: "시스템 코드", type: "string" },
			{ name: "description", header: "설명", type: "string" },
		];
		const codebookTable = tfg.overlayRecordsIntoTable({
			sheetName: "_Sys_Codebook",
			records: codebookRecords,
			fields: codebookFields,
			templateTable: makeHeaderTemplate(
				codebookHeaders,
				[
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
				],
				"_Sys_Codebook",
			),
		});

		// --- System Tab 2: _Sys_SchemaSpec ---
		const schemaRecords = Object.entries(tableDomainMeta).map(
			([tableIdent, meta]) => {
				const rule = ruleByTable.get(tableIdent);
				return {
					domain: meta.domain,
					archetype: rule?.archetype ?? "UNKNOWN",
					tableIdentifier: tableIdent,
					koreanLabel: meta.label,
					ruleCode: rule?.ruleCode ?? "-",
					keyPattern: rule?.idPattern ?? "-",
					description: meta.desc,
				};
			},
		);

		const schemaHeaders = [
			"도메인",
			"원형",
			"테이블",
			"한글 이름",
			"키 규칙 코드",
			"키 패턴",
			"설명",
		];
		const schemaFields: Array<{
			name: string;
			header: string;
			type: "string";
		}> = [
			{ name: "domain", header: "도메인", type: "string" },
			{ name: "archetype", header: "원형", type: "string" },
			{ name: "tableIdentifier", header: "테이블", type: "string" },
			{ name: "koreanLabel", header: "한글 이름", type: "string" },
			{ name: "ruleCode", header: "키 규칙 코드", type: "string" },
			{ name: "keyPattern", header: "키 패턴", type: "string" },
			{ name: "description", header: "설명", type: "string" },
		];
		const schemaTable = tfg.overlayRecordsIntoTable({
			sheetName: "_Sys_SchemaSpec",
			records: schemaRecords,
			fields: schemaFields,
			templateTable: makeHeaderTemplate(
				schemaHeaders,
				[
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
				],
				"_Sys_SchemaSpec",
			),
			groupMergeSort: tfg.createSchemaHierarchyGroupSortSpec(
				["도메인", "원형"],
				{
					withinGroupSort: [{ column: "테이블", order: "asc" }],
					visualMode: "hide-repeats",
					colorPolicy: "by-group-cycle",
					colorTarget: "group-columns",
				},
			),
		});

		// --- Human Tab 2: 사내 문서 현황 (Front visible A-G / Collapsed system back H-I) ---
		const depts = deptsRes.hits.map((h) => h.node);
		const docs = docsRes.hits.map((h) => h.node);
		const handbooks = handbooksRes.hits.map((h) => h.node);
		const dists = distsRes.hits.map((h) => h.node);

		const deptById = new Map(depts.map((item) => [item.id, item] as const));
		const distByDocId = new Map<
			string,
			{ channels: string[]; details: string[] }
		>();
		for (const dist of dists) {
			const attrs = dist.attributes ?? {};
			const docId = String(attrs.doc_id ?? "");
			const channel = String(attrs.channel ?? "");
			const detail = `${String(attrs.dist_code ?? "")} (${channel} · ${String(attrs.sealed_summary ?? "")})`;
			const cur = distByDocId.get(docId) ?? { channels: [], details: [] };
			cur.channels.push(channel);
			cur.details.push(detail);
			distByDocId.set(docId, cur);
		}

		const handbooksByDocId = new Map<
			string,
			Array<{ code: string; title: string; audience: string }>
		>();
		for (const hb of handbooks) {
			const attrs = hb.attributes ?? {};
			const hbEdges = outgoingMap.get(hb.id) ?? [];
			const code = String(attrs.handbook_code ?? "");
			const audience = String(attrs.audience ?? "");
			const shortTitle = (hb.title ?? "").replace(`${code} · `, "");
			for (const edge of hbEdges) {
				if (edge.relationType !== "includesDoc") continue;
				const current = handbooksByDocId.get(edge.targetId) ?? [];
				current.push({ code, title: shortTitle, audience });
				handbooksByDocId.set(edge.targetId, current);
			}
		}

		const companyDocRecords: Record<string, unknown>[] = [];
		for (const doc of docs) {
			const attrs = doc.attributes ?? {};
			const dept = deptById.get(String(attrs.dept_id ?? ""));
			const deptLabel = dept ? String(dept.attributes?.dept_name ?? "-") : "-";
			const docCode = String(attrs.doc_code ?? "");
			const docTitle = (doc.title ?? "").replace(`${docCode} · `, "");
			const distInfo = distByDocId.get(doc.id);
			const distState =
				distInfo && distInfo.channels.length > 0
					? `${distInfo.channels.join(", ")} 배포 완료`
					: "미배포";
			const distLedger =
				distInfo && distInfo.details.length > 0
					? distInfo.details.join(" / ")
					: "미배포";
			const linkedHandbooks = handbooksByDocId.get(doc.id) ?? [];
			const targets =
				linkedHandbooks.length > 0
					? linkedHandbooks
					: [{ code: "-", title: "(미편성)", audience: "-" }];

			for (const hb of targets) {
				companyDocRecords.push({
					deptLabel,
					docCode,
					docTitle,
					docType: String(attrs.doc_type ?? ""),
					status: String(attrs.status ?? ""),
					handbookLabel: `${hb.title} (${hb.audience})`,
					distState,
					docLink: resolveDocLinkTarget(docCode, {
						linkMode,
						docLinks,
						localDir: docsDir,
						outDir,
					})
						? DOC_LINK_LABEL
						: UNLINKED_DOC_PLACEHOLDER,
					revision: `r${String(attrs.revision ?? 1)}`,
					distLedger,
				});
			}
		}

		const companyDocHeaders = [
			"담당 부서",
			"문서 번호",
			"문서 제목",
			"종류",
			"상태",
			"포함된 핸드북",
			"배포 상태",
			"문서 열기",
			"판본",
			"확정 배포 원장 (Mod-36)",
		];
		const companyDocFields: Array<{
			name: string;
			header: string;
			type: "string";
		}> = [
			{ name: "deptLabel", header: "담당 부서", type: "string" },
			{ name: "docCode", header: "문서 번호", type: "string" },
			{ name: "docTitle", header: "문서 제목", type: "string" },
			{ name: "docType", header: "종류", type: "string" },
			{ name: "status", header: "상태", type: "string" },
			{ name: "handbookLabel", header: "포함된 핸드북", type: "string" },
			{ name: "distState", header: "배포 상태", type: "string" },
			{ name: "docLink", header: "문서 열기", type: "string" },
			{ name: "revision", header: "판본", type: "string" },
			{ name: "distLedger", header: "확정 배포 원장 (Mod-36)", type: "string" },
		];
		const companyDocsTable = tfg.overlayRecordsIntoTable({
			sheetName: "사내 문서 현황",
			records: companyDocRecords,
			fields: companyDocFields,
			templateTable: makeHeaderTemplate(
				companyDocHeaders,
				[
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
				],
				"사내 문서 현황",
			),
			conditionalStyles: [
				{
					field: "status",
					equals: "확정",
					targetField: "status",
					style: {
						backgroundColor: "#DCFCE7",
						color: "#166534",
						fontWeight: "bold",
					},
				},
				{
					field: "status",
					equals: "검토중",
					targetField: "status",
					style: {
						backgroundColor: "#FEF3C7",
						color: "#92400E",
						fontWeight: "bold",
					},
				},
				{
					field: "status",
					equals: "초안",
					targetField: "status",
					style: {
						backgroundColor: "#E2E8F0",
						color: "#334155",
						fontWeight: "bold",
					},
				},
				{
					field: "distState",
					equals: "사내포털 배포 완료",
					targetField: "distState",
					style: {
						backgroundColor: "#DCFCE7",
						color: "#166534",
						fontWeight: "bold",
					},
				},
				{
					field: "distState",
					equals: "이메일 배포 완료",
					targetField: "distState",
					style: {
						backgroundColor: "#DCFCE7",
						color: "#166534",
						fontWeight: "bold",
					},
				},
				{
					field: "distState",
					equals: "감사보관 배포 완료",
					targetField: "distState",
					style: {
						backgroundColor: "#DCFCE7",
						color: "#166534",
						fontWeight: "bold",
					},
				},
				{
					field: "distState",
					equals: "미배포",
					targetField: "distState",
					style: {
						backgroundColor: "#F1F5F9",
						color: "#64748B",
					},
				},
			],
			groupMergeSort: tfg.createSchemaHierarchyGroupSortSpec(
				["담당 부서", "문서 번호", "문서 제목"],
				{
					withinGroupSort: [{ column: "포함된 핸드북", order: "asc" }],
					colorPolicy: "by-group-cycle",
					colorTarget: "group-columns",
				},
			),
		});

		// --- Human Tab 3: 팀·개인 노트 (Front visible A-F / Collapsed system back G-H) ---
		const topics = topicsRes.hits.map((h) => h.node);
		const notes = notesRes.hits.map((h) => h.node);
		const digests = digestsRes.hits.map((h) => h.node);

		const topicById = new Map(topics.map((item) => [item.id, item] as const));
		const digestsByNoteId = new Map<string, string[]>();
		for (const digest of digests) {
			const attrs = digest.attributes ?? {};
			const edges = outgoingMap.get(digest.id) ?? [];
			const period = String(attrs.period ?? "");
			const shortTitle = (digest.title ?? "").replace(
				`${String(attrs.digest_code ?? "")} · `,
				"",
			);
			const label = `${shortTitle} (${period})`;
			for (const edge of edges) {
				if (edge.relationType !== "includesNote") continue;
				digestsByNoteId.set(edge.targetId, [
					...(digestsByNoteId.get(edge.targetId) ?? []),
					label,
				]);
			}
		}

		const teamNoteRecords = notes.map((noteItem) => {
			const attrs = noteItem.attributes ?? {};
			const topic = topicById.get(String(attrs.topic_id ?? ""));
			const noteCode = String(attrs.note_code ?? "");
			return {
				topicName: String(topic?.attributes?.topic_name ?? "-"),
				noteCode,
				noteTitle: (noteItem.title ?? "").replace(`${noteCode} · `, ""),
				kind: String(attrs.kind ?? ""),
				content: noteItem.content ?? "",
				digestShare:
					(digestsByNoteId.get(noteItem.id) ?? []).join(", ") || "미포함",
				noteLink: resolveDocLinkTarget(noteCode, {
					linkMode,
					docLinks,
					localDir: notesDir,
					outDir,
				})
					? NOTE_LINK_LABEL
					: UNLINKED_DOC_PLACEHOLDER,
				topicCode: String(topic?.attributes?.topic_code ?? "-"),
				tags: String(attrs.tags ?? ""),
			};
		});

		const teamNoteHeaders = [
			"주제",
			"메모 번호",
			"메모 제목",
			"분류",
			"핵심 내용",
			"주간 공유본",
			"노트 열기",
			"주제 코드",
			"검색 태그",
		];
		const teamNoteFields: Array<{
			name: string;
			header: string;
			type: "string";
		}> = [
			{ name: "topicName", header: "주제", type: "string" },
			{ name: "noteCode", header: "메모 번호", type: "string" },
			{ name: "noteTitle", header: "메모 제목", type: "string" },
			{ name: "kind", header: "분류", type: "string" },
			{ name: "content", header: "핵심 내용", type: "string" },
			{ name: "digestShare", header: "주간 공유본", type: "string" },
			{ name: "noteLink", header: "노트 열기", type: "string" },
			{ name: "topicCode", header: "주제 코드", type: "string" },
			{ name: "tags", header: "검색 태그", type: "string" },
		];
		const teamNotesTable = tfg.overlayRecordsIntoTable({
			sheetName: "팀·개인 노트",
			records: teamNoteRecords,
			fields: teamNoteFields,
			templateTable: makeHeaderTemplate(
				teamNoteHeaders,
				[
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
				],
				"팀·개인 노트",
			),
			conditionalStyles: [
				{
					field: "kind",
					equals: "트러블슈팅",
					targetField: "kind",
					style: {
						backgroundColor: "#FFE4E6",
						color: "#9F1239",
						fontWeight: "bold",
					},
				},
				{
					field: "kind",
					equals: "아이디어",
					targetField: "kind",
					style: {
						backgroundColor: "#E0F2FE",
						color: "#075985",
						fontWeight: "bold",
					},
				},
				{
					field: "kind",
					equals: "회고",
					targetField: "kind",
					style: {
						backgroundColor: "#EDE9FE",
						color: "#5B21B6",
						fontWeight: "bold",
					},
				},
			],
			groupMergeSort: tfg.createSchemaHierarchyGroupSortSpec(["주제"], {
				withinGroupSort: [{ column: "메모 번호", order: "asc" }],
				colorPolicy: "by-group-cycle",
				colorTarget: "group-columns",
			}),
		});

		applyHyperlinkCells(
			companyDocsTable,
			1,
			7,
			DOC_LINK_LABEL,
			{ linkMode, docLinks, localDir: docsDir, outDir },
			true,
		);
		applyHyperlinkCells(
			teamNotesTable,
			1,
			6,
			NOTE_LINK_LABEL,
			{ linkMode, docLinks, localDir: notesDir, outDir },
			false,
		);

		// --- Human Tab 4: 번호 발급 이력 (Front visible A-E / Collapsed system back F-J) ---
		const ruleByCode = new Map(rules.map((r) => [r.ruleCode, r] as const));
		const domainByRuleCode: Record<string, string> = {
			DOC_DEPT: "사내 문서",
			COMP_DOC: "사내 문서",
			DOC_HB: "사내 문서",
			DOC_DIST: "사내 문서",
			NOTE_TOP: "팀/개인 노트",
			ATOMIC_NOTE: "팀/개인 노트",
			NOTE_DIG: "팀/개인 노트",
		};

		const keyLedgerRecords: Record<string, unknown>[] = [];
		for (const item of issuances) {
			const rule = ruleByCode.get(item.ruleCode);
			const checkLabel =
				rule?.checkDigit === "MOD36" ? "MOD36 통과" : "규칙 통과 (NONE)";
			const tableLabel =
				tableDomainMeta[rule?.targetTable ?? ""]?.label ??
				rule?.targetTable ??
				"-";
			keyLedgerRecords.push({
				domain: domainByRuleCode[item.ruleCode] ?? "기타",
				archetypeLabel:
					ARCHETYPE_DISPLAY_LABELS[item.archetype] ?? item.archetype,
				issuedKey: item.issuedKey,
				statusLabel: STATUS_DISPLAY_LABELS[item.status] ?? item.status,
				guidance: `${tableLabel} 자동 채번${rule?.checkDigit === "MOD36" ? " (오타 검증 포함)" : ""}`,
				archetype: item.archetype,
				ruleCode: item.ruleCode,
				status: item.status,
				checkResult: checkLabel,
				idempotencyKey: item.idempotencyKey ?? "-",
			});
		}

		// Add explicit negative governance test row for EP01-SLOT02-NOTE
		const blockedStatus = pollutionCheck.valid ? "COMMITTED" : "BLOCKED";
		keyLedgerRecords.push({
			domain: "번호 규칙 검증",
			archetypeLabel: ARCHETYPE_DISPLAY_LABELS.ATOMIC,
			issuedKey: pollutionCheck.key,
			statusLabel: STATUS_DISPLAY_LABELS[blockedStatus] ?? blockedStatus,
			guidance: "위치·슬롯 정보가 섞인 잘못된 번호로 발급 전 자동 차단",
			archetype: "ATOMIC",
			ruleCode: "ANTI_PATTERN_TEST",
			status: blockedStatus,
			checkResult: pollutionCheck.valid ? "통과" : "위치형 키 차단됨",
			idempotencyKey: `BLOCKED: ${pollutionCheck.issues.map((i) => i.code).join(", ")}`,
		});

		const keyLedgerHeaders = [
			"업무 영역",
			"데이터 성격",
			"발급 번호",
			"처리 상태",
			"안내",
			"원형 코드",
			"규칙 코드",
			"상태 코드",
			"체크디지트 검증",
			"멱등성 키",
		];
		const keyLedgerFields: Array<{
			name: string;
			header: string;
			type: "string";
		}> = [
			{ name: "domain", header: "업무 영역", type: "string" },
			{ name: "archetypeLabel", header: "데이터 성격", type: "string" },
			{ name: "issuedKey", header: "발급 번호", type: "string" },
			{ name: "statusLabel", header: "처리 상태", type: "string" },
			{ name: "guidance", header: "안내", type: "string" },
			{ name: "archetype", header: "원형 코드", type: "string" },
			{ name: "ruleCode", header: "규칙 코드", type: "string" },
			{ name: "status", header: "상태 코드", type: "string" },
			{ name: "checkResult", header: "체크디지트 검증", type: "string" },
			{ name: "idempotencyKey", header: "멱등성 키", type: "string" },
		];
		const keyLedgerTable = tfg.overlayRecordsIntoTable({
			sheetName: "번호 발급 이력",
			records: keyLedgerRecords,
			fields: keyLedgerFields,
			templateTable: makeHeaderTemplate(
				keyLedgerHeaders,
				[
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ fontWeight: "bold", textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "center", verticalAlign: "middle" },
					{ textAlign: "left", verticalAlign: "middle" },
				],
				"번호 발급 이력",
			),
			conditionalStyles: [
				{
					field: "statusLabel",
					equals: "발급 완료",
					targetField: "statusLabel",
					style: {
						backgroundColor: "#DCFCE7",
						color: "#166534",
						fontWeight: "bold",
					},
				},
				{
					field: "statusLabel",
					equals: "형식 차단",
					targetField: "statusLabel",
					style: {
						backgroundColor: "#FEE2E2",
						color: "#991B1B",
						fontWeight: "bold",
					},
				},
				{
					field: "status",
					equals: "COMMITTED",
					targetField: "status",
					style: {
						backgroundColor: "#DCFCE7",
						color: "#166534",
						fontWeight: "bold",
					},
				},
				{
					field: "status",
					equals: "BLOCKED",
					targetField: "status",
					style: {
						backgroundColor: "#FEE2E2",
						color: "#991B1B",
						fontWeight: "bold",
					},
				},
			],
			groupMergeSort: tfg.createSchemaHierarchyGroupSortSpec(
				["업무 영역", "데이터 성격", "원형 코드", "규칙 코드"],
				{
					withinGroupSort: [{ column: "발급 번호", order: "asc" }],
					visualMode: "hide-repeats",
					colorPolicy: "by-group-cycle",
					colorTarget: "group-columns",
				},
			),
		});

		// --- Hidden System Tab 3: _SheetMappings (SSOT registry for all 5 structured tabs) ---
		const registry: SheetMappingRegistry = {
			schemaVersion: "sheet-mapping-registry/v1",
			registryId: "bun-graph-db.company-docs-and-notes.v2",
			version: "2.0.0",
			updatedAt: new Date().toISOString().slice(0, 10),
			description:
				"2-Layer (Human Front / System Back) mapping registry with hide-repeats & codebook bridges",
			sheets: [
				{
					sheetKey: "codebook",
					sheetName: "_Sys_Codebook",
					headerRowIndex: 0,
					dataStartRowIndex: 1,
					pkField: "systemCode",
					description: "Human display label <-> system enum code bridge table",
				},
				{
					sheetKey: "schema_spec",
					sheetName: "_Sys_SchemaSpec",
					headerRowIndex: 0,
					dataStartRowIndex: 1,
					pkField: "tableIdentifier",
					description: "TypeSpec 7 tables and 4-Archetype / @keyRule map",
				},
				{
					sheetKey: "company_docs",
					sheetName: "사내 문서 현황",
					headerRowIndex: 0,
					dataStartRowIndex: 1,
					pkField: "docCode",
					description:
						"Department -> Atomic Doc -> Handbook Reuse -> Doc Link (I:J collapsed)",
				},
				{
					sheetKey: "team_notes",
					sheetName: "팀·개인 노트",
					headerRowIndex: 0,
					dataStartRowIndex: 1,
					pkField: "noteCode",
					description:
						"Topic -> Atomic Note -> Weekly Digest -> Note Link (H:I collapsed)",
				},
				{
					sheetKey: "key_ledger",
					sheetName: "번호 발급 이력",
					headerRowIndex: 0,
					dataStartRowIndex: 1,
					pkField: "issuedKey",
					description:
						"Human-readable key issuance history (A:E) + system audit codes (F:J collapsed)",
				},
			],
			fields: [
				...codebookFields.map((f, idx) => ({
					mappingKey: `codebook.${f.name}`,
					sheetKey: "codebook",
					field: f.name,
					header: f.header,
					fallbackColumnIndex: idx,
					valueType: "string" as const,
					isPrimaryKey: f.name === "systemCode",
					mergeBehavior: "none" as const,
				})),
				...schemaFields.map((f, idx) => {
					const isHiddenRepeat = f.name === "domain" || f.name === "archetype";
					return {
						mappingKey: `schema_spec.${f.name}`,
						sheetKey: "schema_spec",
						field: f.name,
						header: f.header,
						fallbackColumnIndex: idx,
						valueType: "string" as const,
						isPrimaryKey: f.name === "tableIdentifier",
						mergeBehavior: "none" as const,
						...(isHiddenRepeat
							? { description: "hide-repeats (값 유지 + 반복 텍스트 숨김)" }
							: {}),
					};
				}),
				...companyDocFields.map((f, idx) => ({
					mappingKey: `company_docs.${f.name}`,
					sheetKey: "company_docs",
					field: f.name,
					header: f.header,
					fallbackColumnIndex: idx,
					valueType: "string" as const,
					isPrimaryKey: f.name === "docCode",
					mergeBehavior:
						f.name === "deptLabel" ||
						f.name === "docCode" ||
						f.name === "docTitle"
							? ("vertical-group" as const)
							: ("none" as const),
				})),
				...teamNoteFields.map((f, idx) => ({
					mappingKey: `team_notes.${f.name}`,
					sheetKey: "team_notes",
					field: f.name,
					header: f.header,
					fallbackColumnIndex: idx,
					valueType: "string" as const,
					isPrimaryKey: f.name === "noteCode",
					mergeBehavior:
						f.name === "topicName"
							? ("vertical-group" as const)
							: ("none" as const),
				})),
				...keyLedgerFields.map((f, idx) => {
					const isHiddenRepeat =
						f.name === "domain" ||
						f.name === "archetypeLabel" ||
						f.name === "archetype" ||
						f.name === "ruleCode";
					return {
						mappingKey: `key_ledger.${f.name}`,
						sheetKey: "key_ledger",
						field: f.name,
						header: f.header,
						fallbackColumnIndex: idx,
						valueType: "string" as const,
						isPrimaryKey: f.name === "issuedKey",
						mergeBehavior: "none" as const,
						...(isHiddenRepeat
							? { description: "hide-repeats (값 유지 + 반복 텍스트 숨김)" }
							: {}),
					};
				}),
			],
			colorLegend: [
				{
					tag: "status_committed",
					hex: "#DCFCE7",
					meaning: "확정 / 발급 완료",
				},
				{ tag: "status_review", hex: "#FEF3C7", meaning: "검토중" },
				{
					tag: "status_blocked",
					hex: "#FEE2E2",
					meaning: "형식 차단 / BLOCKED",
				},
				{
					tag: "note_troubleshoot",
					hex: "#FFE4E6",
					meaning: "트러블슈팅 메모",
				},
				{ tag: "note_idea", hex: "#E0F2FE", meaning: "아이디어 메모" },
				{ tag: "note_retro", hex: "#EDE9FE", meaning: "회고 메모" },
			],
		};

		const registryValidation = tfg.validateSheetMappingRegistry(registry);
		if (!registryValidation.valid) {
			throw new Error(
				`Invalid SheetMappingRegistry: ${JSON.stringify(registryValidation.issues)}`,
			);
		}

		const auditPairs: Array<[string, UnifiedTable]> = [
			["codebook", codebookTable],
			["schema_spec", schemaTable],
			["company_docs", companyDocsTable],
			["team_notes", teamNotesTable],
			["key_ledger", keyLedgerTable],
		];
		const audits = auditPairs.map(([sheetKey, table]) =>
			tfg.auditMappingRegistryAgainstTable(table, registry, {
				sheetKey,
				headerRowIndex: 0,
			}),
		);
		const failedAudits = audits.filter((a) => !a.ok);
		if (failedAudits.length > 0) {
			throw new Error(
				`Mapping registry drift detected: ${JSON.stringify(failedAudits)}`,
			);
		}

		const mappingSheetTable = tfg.generateMappingRegistrySheet(registry);

		const wholeColRef = (mappingKey: string, absoluteCol = false): string => {
			const entry = registry.fields.find((f) => f.mappingKey === mappingKey);
			const sheetDef = registry.sheets.find(
				(s) => s.sheetKey === entry?.sheetKey,
			);
			if (!entry || !sheetDef || entry.fallbackColumnIndex === undefined) {
				throw new Error(`Missing mappingKey '${mappingKey}' in registry`);
			}
			const colLetter = tfg.colIndexToA1(entry.fallbackColumnIndex);
			const prefix = absoluteCol
				? `$${colLetter}:$${colLetter}`
				: `${colLetter}:${colLetter}`;
			return `${tfg.quoteSheetNameForA1(sheetDef.sheetName)}!${prefix}`;
		};

		const codebookLabelColRef = wholeColRef("codebook.displayLabel", true);
		const codebookCodeColRef = wholeColRef("codebook.systemCode", true);
		const schemaTableColRef = wholeColRef("schema_spec.tableIdentifier");
		const schemaArchColRef = wholeColRef("schema_spec.archetype", true);
		const docHandbookColRef = wholeColRef("company_docs.handbookLabel");
		const noteCodeColRef = wholeColRef("team_notes.noteCode");
		const keyArchColRef = wholeColRef("key_ledger.archetype", true);
		const keyStatusColRef = wholeColRef("key_ledger.status");
		const keyStatusAbsColRef = wholeColRef("key_ledger.status", true);

		// --- Human Tab 1: 대시보드 (100% Korean business language + Codebook-bridged whole-column formulas) ---
		const linkedHandbookRowCount = companyDocRecords.filter(
			(r) => r.handbookLabel !== UNLINKED_HANDBOOK_PLACEHOLDER,
		).length;
		const noteViewRowCount = teamNoteRecords.length;
		const committedCount = issuances.filter(
			(i) => i.status === "COMMITTED",
		).length;
		const blockedCount = pollutionCheck.valid ? 0 : 1;

		const archetypeCounts = [
			{
				label: ARCHETYPE_DISPLAY_LABELS.REFERENCE_MASTER,
				tables: 2,
				keys: issuances.filter((i) => i.archetype === "REFERENCE_MASTER")
					.length,
				role: "부서·주제 등 변하지 않는 기준 정보",
			},
			{
				label: ARCHETYPE_DISPLAY_LABELS.ATOMIC,
				tables: 2,
				keys: issuances.filter((i) => i.archetype === "ATOMIC").length,
				role: "여러 묶음에 재사용되는 독립 문서·메모",
			},
			{
				label: ARCHETYPE_DISPLAY_LABELS.DOWNSTREAM_ARRANGEMENT,
				tables: 1,
				keys: issuances.filter((i) => i.archetype === "DOWNSTREAM_ARRANGEMENT")
					.length,
				role: "신입·감사용으로 순서를 묶어 편성한 핸드북",
			},
			{
				label: ARCHETYPE_DISPLAY_LABELS.LEDGER,
				tables: 2,
				keys: issuances.filter((i) => i.archetype === "LEDGER").length,
				role: "배포 완료·주간 공유 이력 (수정 불가 원장)",
			},
		];

		const sectionHeaderStyle: TableCellStyle = {
			backgroundColor: "#E2E8F0",
			color: "#0F172A",
			fontWeight: "bold",
			textAlign: "left",
			verticalAlign: "middle",
		};
		const tableHeadStyle: TableCellStyle = {
			backgroundColor: "#0F172A",
			color: "#FFFFFF",
			fontWeight: "bold",
			textAlign: "left",
			verticalAlign: "middle",
		};
		const metricValueStyle: TableCellStyle = {
			backgroundColor: "#EFF6FF",
			color: "#1E40AF",
			fontWeight: "bold",
			textAlign: "right",
			verticalAlign: "middle",
		};

		const dashboardRows: UnifiedTableRow[] = [
			{
				cells: [
					makeTextCell("사내 문서 & 팀 노트 운영 대시보드", {
						backgroundColor: "#1E293B",
						color: "#FFFFFF",
						fontWeight: "bold",
						textAlign: "left",
						verticalAlign: "middle",
					}),
					makeTextCell(null),
					makeTextCell(null),
					makeTextCell(null),
					makeTextCell(null),
					makeTextCell(null),
				],
			},
			{
				cells: [
					makeTextCell(
						"사내 규정·핸드북 재사용 현황과 자동 번호 발급·배포 이력을 실시간으로 집계합니다",
						{
							backgroundColor: "#F1F5F9",
							color: "#334155",
							fontWeight: "normal",
							textAlign: "left",
							verticalAlign: "middle",
						},
					),
					makeTextCell(null),
					makeTextCell(null),
					makeTextCell(null),
					makeTextCell(null),
					makeTextCell(null),
				],
			},
			{ cells: [makeTextCell(null)] },
			{
				cells: [
					{ value: "운영 지표", isHeader: true, style: tableHeadStyle },
					{
						value: "건수",
						isHeader: true,
						style: { ...tableHeadStyle, textAlign: "right" },
					},
					{ value: "기준 항목", isHeader: true, style: tableHeadStyle },
					{ value: "설명", isHeader: true, style: tableHeadStyle },
				],
			},
			{
				cells: [
					makeTextCell("운영 중인 문서·노트 표", { fontWeight: "bold" }),
					makeFormulaCell(
						`COUNTA(${schemaTableColRef})-1`,
						7,
						metricValueStyle,
					),
					makeTextCell("전체 표 구조"),
					makeTextCell("사내 문서 4종 · 팀 노트 3종"),
				],
			},
			{
				cells: [
					makeTextCell("자동 번호 발급 완료", { fontWeight: "bold" }),
					makeFormulaCell(
						`COUNTIF(${keyStatusColRef},"COMMITTED")`,
						committedCount,
						{
							backgroundColor: "#DCFCE7",
							color: "#166534",
							fontWeight: "bold",
							textAlign: "right",
						},
					),
					makeTextCell("번호 발급 이력"),
					makeTextCell("중복·누락 없이 자동 채번됨"),
				],
			},
			{
				cells: [
					makeTextCell("연계 문서 · 팀 메모", { fontWeight: "bold" }),
					makeFormulaCell(
						`COUNTIFS(${docHandbookColRef},"<>",${docHandbookColRef},"<>포함된 핸드북",${docHandbookColRef},"<>${UNLINKED_HANDBOOK_PLACEHOLDER}")+(COUNTA(${noteCodeColRef})-1)`,
						linkedHandbookRowCount + noteViewRowCount,
						metricValueStyle,
					),
					makeTextCell("사내 문서 현황 + 팀·개인 노트"),
					makeTextCell(
						`핸드북 연계 ${linkedHandbookRowCount}건 · 팀 메모 ${noteViewRowCount}건`,
					),
				],
			},
			{
				cells: [
					makeTextCell("잘못된 번호 자동 차단", {
						fontWeight: "bold",
					}),
					makeFormulaCell(
						`COUNTIF(${keyStatusColRef},"BLOCKED")`,
						blockedCount,
						{
							backgroundColor: "#FEE2E2",
							color: "#991B1B",
							fontWeight: "bold",
							textAlign: "right",
						},
					),
					makeTextCell("규칙 위반 방지"),
					makeTextCell("규칙 위반 번호 사전 차단됨"),
				],
			},
			{ cells: [makeTextCell(null)] },
			{
				cells: [
					makeTextCell("데이터 성격별 운영 현황", sectionHeaderStyle),
					makeTextCell(null, sectionHeaderStyle),
					makeTextCell(null, sectionHeaderStyle),
					makeTextCell(null, sectionHeaderStyle),
				],
			},
			{
				cells: [
					{ value: "데이터 성격", isHeader: true, style: tableHeadStyle },
					{
						value: "표 개수",
						isHeader: true,
						style: { ...tableHeadStyle, textAlign: "right" },
					},
					{
						value: "발급 건수",
						isHeader: true,
						style: { ...tableHeadStyle, textAlign: "right" },
					},
					{ value: "역할 설명", isHeader: true, style: tableHeadStyle },
				],
			},
			...archetypeCounts.map((item, idx) => {
				const a1Row = 13 + idx;
				return {
					cells: [
						makeTextCell(item.label, {
							fontWeight: "bold",
							backgroundColor: "#F8FAFC",
						}),
						makeFormulaCell(
							`COUNTIF(${schemaArchColRef},INDEX(${codebookCodeColRef},MATCH(A${a1Row},${codebookLabelColRef},0)))`,
							item.tables,
							{ textAlign: "right" },
						),
						makeFormulaCell(
							`COUNTIFS(${keyArchColRef},INDEX(${codebookCodeColRef},MATCH(A${a1Row},${codebookLabelColRef},0)),${keyStatusAbsColRef},"COMMITTED")`,
							item.keys,
							{ textAlign: "right", fontWeight: "bold" },
						),
						makeTextCell(item.role),
					],
				};
			}),
			{ cells: [makeTextCell(null)] },
			{
				cells: [
					makeTextCell(
						"도입 전(Before) vs 도입 후(After) 업무 변화",
						sectionHeaderStyle,
					),
					makeTextCell(null, sectionHeaderStyle),
					makeTextCell(null, sectionHeaderStyle),
					makeTextCell(null, sectionHeaderStyle),
				],
			},
			{
				cells: [
					{ value: "업무 상황", isHeader: true, style: tableHeadStyle },
					{
						value: "도입 전 (Before)",
						isHeader: true,
						style: tableHeadStyle,
					},
					{
						value: "도입 후 (After)",
						isHeader: true,
						style: tableHeadStyle,
					},
					{ value: "확인 탭", isHeader: true, style: tableHeadStyle },
				],
			},
			{
				cells: [
					makeTextCell("문서번호 중복 / 오타", { fontWeight: "bold" }),
					makeTextCell("담당자가 수동으로 입력해 번호 누락·중복 발생", {
						backgroundColor: "#FEF2F2",
						color: "#991B1B",
					}),
					makeTextCell("버튼 한 번으로 자동 발급 + 규칙 위반 번호 즉시 차단", {
						backgroundColor: "#F0FDF4",
						color: "#166534",
					}),
					makeFormulaCell(
						formatHyperlinkFormula("#'번호 발급 이력'!A1", "번호 발급 이력 ↗"),
						"번호 발급 이력 ↗",
						{ color: "#1D4ED8", fontWeight: "bold" },
					),
				],
			},
			{
				cells: [
					makeTextCell("핸드북·감사 묶음 재사용", { fontWeight: "bold" }),
					makeTextCell("문서를 복사·붙여넣기해 개정 시 사본별 내용 불일치", {
						backgroundColor: "#FEF2F2",
						color: "#991B1B",
					}),
					makeTextCell(
						"원본 문서 1건만 관리하고 여러 핸드북에서 그대로 재사용",
						{
							backgroundColor: "#F0FDF4",
							color: "#166534",
						},
					),
					makeFormulaCell(
						formatHyperlinkFormula("#'사내 문서 현황'!A1", "사내 문서 현황 ↗"),
						"사내 문서 현황 ↗",
						{ color: "#1D4ED8", fontWeight: "bold" },
					),
				],
			},
			{
				cells: [
					makeTextCell("배포 완료 후 추적", { fontWeight: "bold" }),
					makeTextCell("공지 시점에 어떤 문서 판본이 나갔는지 추적 불가", {
						backgroundColor: "#FEF2F2",
						color: "#991B1B",
					}),
					makeTextCell("배포 이력 원장에 공지 채널과 확정 요약 영구 기록", {
						backgroundColor: "#F0FDF4",
						color: "#166534",
					}),
					makeFormulaCell(
						formatHyperlinkFormula("#'사내 문서 현황'!A1", "사내 문서 현황 ↗"),
						"사내 문서 현황 ↗",
						{ color: "#1D4ED8", fontWeight: "bold" },
					),
				],
			},
			{
				cells: [
					makeTextCell("팀 노트 묶음 정리", { fontWeight: "bold" }),
					makeTextCell("폴더를 옮길 때마다 메모 제목과 공유 링크가 깨짐", {
						backgroundColor: "#FEF2F2",
						color: "#991B1B",
					}),
					makeTextCell("고유 번호가 유지된 채 주간 공유본으로 깔끔하게 묶음", {
						backgroundColor: "#F0FDF4",
						color: "#166534",
					}),
					makeFormulaCell(
						formatHyperlinkFormula("#'팀·개인 노트'!A1", "팀·개인 노트 ↗"),
						"팀·개인 노트 ↗",
						{ color: "#1D4ED8", fontWeight: "bold" },
					),
				],
			},
			...(linkMode !== "local" && docLinks?.driveFolderUrl
				? [
						{
							cells: [
								makeTextCell("문서함 바로가기", {
									fontWeight: "bold",
									backgroundColor: "#EFF6FF",
								}),
								makeFormulaCell(
									formatHyperlinkFormula(
										docLinks.driveFolderUrl,
										"📁 Drive 문서함 열기 ↗",
									),
									"📁 Drive 문서함 열기 ↗",
									{
										backgroundColor: "#EFF6FF",
										color: "#1D4ED8",
										fontWeight: "bold",
									},
								),
								makeFormulaCell(
									formatHyperlinkFormula(
										"#'사내 문서 현황'!A1",
										"📄 사내 문서 탭 ↗",
									),
									"📄 사내 문서 탭 ↗",
									{ color: "#1D4ED8", fontWeight: "bold" },
								),
								makeFormulaCell(
									formatHyperlinkFormula(
										"#'팀·개인 노트'!A1",
										"📝 팀 노트 탭 ↗",
									),
									"📝 팀 노트 탭 ↗",
									{ color: "#1D4ED8", fontWeight: "bold" },
								),
							],
						},
					]
				: [
						{
							cells: [
								makeTextCell("문서함 바로가기", {
									fontWeight: "bold",
									backgroundColor: "#EFF6FF",
								}),
								makeFormulaCell(
									formatHyperlinkFormula(
										relative(outDir, docsDir).startsWith("..")
											? pathToFileURL(docsDir).href
											: relative(outDir, docsDir).startsWith(".")
												? relative(outDir, docsDir).replace(/\\/g, "/")
												: `./${relative(outDir, docsDir).replace(/\\/g, "/")}`,
										"📁 로컬 문서 폴더 열기 ↗",
									),
									"📁 로컬 문서 폴더 열기 ↗",
									{
										backgroundColor: "#EFF6FF",
										color: "#1D4ED8",
										fontWeight: "bold",
									},
								),
								makeFormulaCell(
									formatHyperlinkFormula(
										"#'사내 문서 현황'!A1",
										"📄 사내 문서 탭 ↗",
									),
									"📄 사내 문서 탭 ↗",
									{ color: "#1D4ED8", fontWeight: "bold" },
								),
								makeFormulaCell(
									formatHyperlinkFormula(
										"#'팀·개인 노트'!A1",
										"📝 팀 노트 탭 ↗",
									),
									"📝 팀 노트 탭 ↗",
									{ color: "#1D4ED8", fontWeight: "bold" },
								),
							],
						},
					]),
		];

		const dashboardTable: UnifiedTable = {
			sheetName: "대시보드",
			rows: dashboardRows,
			merges: [
				{ start: { row: 0, col: 0 }, end: { row: 0, col: 5 } },
				{ start: { row: 1, col: 0 }, end: { row: 1, col: 5 } },
				{ start: { row: 10, col: 0 }, end: { row: 10, col: 3 } },
				{ start: { row: 17, col: 0 }, end: { row: 17, col: 3 } },
			],
		};

		const workbook: UnifiedWorkbook = {
			activeSheet: "대시보드",
			sheets: {
				대시보드: dashboardTable,
				"사내 문서 현황": companyDocsTable,
				"팀·개인 노트": teamNotesTable,
				"번호 발급 이력": keyLedgerTable,
				_Sys_Codebook: codebookTable,
				_Sys_SchemaSpec: schemaTable,
				_SheetMappings: mappingSheetTable,
			},
		};

		const xlsxBytes = tfg.writeXlsxWorkbook(workbook);
		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, xlsxBytes);

		const roundTrip = tfg.readXlsxWorkbook(xlsxBytes);
		const receipt = {
			outputPath: outPath,
			byteLength: xlsxBytes.byteLength,
			tfgBridgePath: bridgePath,
			mappingAuditOk: true,
			sheets: Object.entries(roundTrip.sheets).map(([name, table]) => ({
				name,
				rowCount: table.rows.length,
				mergeCount: table.merges?.length ?? 0,
			})),
		};
		console.log(JSON.stringify(receipt, null, 2));
	} finally {
		await seeded.node.dispose();
		seeded.db.close();
	}
}

await main();
