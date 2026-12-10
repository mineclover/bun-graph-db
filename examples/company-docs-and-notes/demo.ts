import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { createPortableGraphNode } from "../../src/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "../../src/infrastructure/database/sqlite/SqliteAdapter.js";
import { NodeDocumentAuthoringSyncAdapter } from "../../src/infrastructure/spreadsheets/NodeDocumentAuthoringSyncAdapter.js";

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

const argv = process.argv.slice(2);
const databasePath = readFlag(argv, "--database-path") ?? ":memory:";
const serveMode = hasFlag(argv, "--serve");
const port = Number(readFlag(argv, "--port") ?? "8415");
const spreadsheetId = readFlag(argv, "--spreadsheet-id");

if (databasePath !== ":memory:" && !databasePath.startsWith(":")) {
	mkdirSync(dirname(resolve(databasePath)), { recursive: true });
}

const db = new SqliteDatabase(databasePath);
const repoRoot = resolve(import.meta.dirname, "../..");
const node = await createPortableGraphNode(db, {
	databaseLabel: databasePath,
	runMigrations: true,
	authoringSyncPort: new NodeDocumentAuthoringSyncAdapter({
		repoRoot,
		databasePath,
		docsDir: resolve(import.meta.dirname, "docs"),
		notesDir: resolve(import.meta.dirname, "notes"),
		docLinksPath: resolve(import.meta.dirname, "doc-links.json"),
		...(spreadsheetId ? { defaultSpreadsheetId: spreadsheetId } : {}),
		defaultXlsxPath: resolve(
			repoRoot,
			"examples/company-docs-and-notes/company-docs-and-notes.xlsx",
		),
	}),
});

async function createGqlNode(
	tableId: string,
	title: string,
	content: string,
	attributes: Record<string, unknown>,
): Promise<string> {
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
		res.data as {
			createNodeWithAttributes?: {
				success?: boolean;
				node?: { id: string };
				errors?: Array<{ message: string }>;
			};
		} | undefined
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
}

async function ensureRelationType(
	identifier: string,
	description: string,
): Promise<string> {
	const listRes = await node.executeGraphQL(`
		query { relationTypes { id identifier } }
	`);
	const existing = (
		(listRes.data as { relationTypes?: Array<{ id: string; identifier: string }> })
			?.relationTypes ?? []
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
}

async function createEdge(
	tableId: string,
	sourceNodeId: string,
	targetNodeId: string,
	relationTypeId: string,
): Promise<void> {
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
}

try {
	// 1. One-file TypeSpec (.tsp) -> 7 tables + FKs + 7 @keyRule auto-numbering policies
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

	// Skip re-seeding if rows already exist on a persisted SQLite file
	const existingDocsCheck = await node.ia.queryStructured({
		tableIdentifier: "company_docs",
	});

	const issuedKeys: Record<string, string[]> = {};
	const trackKey = (rule: string, key: string): string => {
		issuedKeys[rule] = [...(issuedKeys[rule] ?? []), key];
		return key;
	};

	if (existingDocsCheck.total === 0) {
		// 2. 사내 문서 사례 시딩 (자동 채번 + 원자 재사용 + Mod-36 배포 원장)
		const deptSecCode = trackKey(
			"DOC_DEPT",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "DOC_DEPT",
					idempotencyKey: "demo-dept-sec",
				})
			).record.issuedKey,
		);
		const deptOpsCode = trackKey(
			"DOC_DEPT",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "DOC_DEPT",
					idempotencyKey: "demo-dept-ops",
				})
			).record.issuedKey,
		);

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

		const docSecCode = trackKey(
			"COMP_DOC",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "COMP_DOC",
					idempotencyKey: "demo-doc-remote",
				})
			).record.issuedKey,
		);
		const docCardCode = trackKey(
			"COMP_DOC",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "COMP_DOC",
					idempotencyKey: "demo-doc-card",
				})
			).record.issuedKey,
		);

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

		// 하나의 원자 문서(docSecCode)를 서로 다른 두 핸드북에 동시에 배치 (재사용 시 번호/본문 무변경)
		const hbNewHireCode = trackKey(
			"DOC_HB",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "DOC_HB",
					idempotencyKey: "demo-hb-onboarding",
				})
			).record.issuedKey,
		);
		const hbAuditCode = trackKey(
			"DOC_HB",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "DOC_HB",
					idempotencyKey: "demo-hb-audit",
				})
			).record.issuedKey,
		);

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
		await createEdge(tableIds.doc_handbooks, hbNewHireId, docSecId, includesDocRel);
		await createEdge(tableIds.doc_handbooks, hbNewHireId, docCardId, includesDocRel);
		await createEdge(tableIds.doc_handbooks, hbAuditId, docSecId, includesDocRel);

		// 원장(LEDGER): Mod-36 체크디지트가 포함된 확정 배포 기록
		const distCode = trackKey(
			"DOC_DIST",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "DOC_DIST",
					idempotencyKey: "demo-dist-01",
				})
			).record.issuedKey,
		);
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

		// 3. 팀/개인 노트 사례 시딩 (주제 + 원자 메모 + 주간 공유 스냅샷)
		const topOpsCode = trackKey(
			"NOTE_TOP",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "NOTE_TOP",
					idempotencyKey: "demo-top-ops",
				})
			).record.issuedKey,
		);
		const topRetroCode = trackKey(
			"NOTE_TOP",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "NOTE_TOP",
					idempotencyKey: "demo-top-retro",
				})
			).record.issuedKey,
		);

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

		const note1Code = trackKey(
			"ATOMIC_NOTE",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "ATOMIC_NOTE",
					idempotencyKey: "demo-note-1",
				})
			).record.issuedKey,
		);
		const note2Code = trackKey(
			"ATOMIC_NOTE",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "ATOMIC_NOTE",
					idempotencyKey: "demo-note-2",
				})
			).record.issuedKey,
		);
		const note3Code = trackKey(
			"ATOMIC_NOTE",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "ATOMIC_NOTE",
					idempotencyKey: "demo-note-3",
				})
			).record.issuedKey,
		);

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

		const digestCode = trackKey(
			"NOTE_DIG",
			(
				await node.keyIssuance.allocateKey({
					ruleCode: "NOTE_DIG",
					idempotencyKey: "demo-digest-w49",
				})
			).record.issuedKey,
		);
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

	// 4. 거버넌스 검증: 잘못된 위치형 키("EP01-SLOT02-NOTE")는 즉시 차단 확인
	const pollutionCheck = await node.keyIssuance.verifyKey({
		key: "EP01-SLOT02-NOTE",
		archetype: "ATOMIC",
	});
	const stats = await node.keyIssuance.getIssuanceStats();
	const distRulesCheck = await node.keyIssuance.listIssuances({
		ruleCode: "DOC_DIST",
	});
	const mod36SampleKey = distRulesCheck[0]?.issuedKey ?? null;
	const mod36Verified = mod36SampleKey
		? await node.keyIssuance.verifyKey({
				key: mod36SampleKey,
				ruleCode: "DOC_DIST",
			})
		: null;

	const summary = {
		demo: "company-docs-and-notes",
		tablesCreated: imported.appliedTables,
		registeredKeyRules: imported.registeredKeyRules ?? [],
		issuedKeys,
		mod36Verification: mod36Verified
			? {
					key: mod36Verified.key,
					valid: mod36Verified.valid,
					status: mod36Verified.status,
				}
			: null,
		pollutionBlocked: {
			testedKey: pollutionCheck.key,
			valid: pollutionCheck.valid,
			codes: pollutionCheck.issues.map((i) => i.code),
		},
		keyStats: {
			totalIssued: stats.totalIssued,
			committedCount: stats.committedCount,
			voidedCount: stats.voidedCount,
		},
	};
	console.log(JSON.stringify(summary, null, 2));

	if (serveMode) {
		const httpServer = createServer(async (req, res) => {
			const url = `http://127.0.0.1:${port}${req.url ?? "/"}`;
			const chunks: Buffer[] = [];
			for await (const chunk of req) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			const headers = new Headers();
			for (const [k, v] of Object.entries(req.headers)) {
				if (typeof v === "string") headers.set(k, v);
				else if (Array.isArray(v)) headers.set(k, v.join(", "));
			}
			const method = req.method ?? "GET";
			const webReq = new Request(url, {
				method,
				headers,
				body:
					method === "GET" || method === "HEAD"
						? undefined
						: Buffer.concat(chunks),
			});
			const webRes = await node.fetch(webReq);
			res.writeHead(
				webRes.status,
				Object.fromEntries(webRes.headers.entries()),
			);
			const buf = Buffer.from(await webRes.arrayBuffer());
			res.end(buf);
		});

		await new Promise<void>((resolvePromise) => {
			httpServer.listen(port, "127.0.0.1", () => resolvePromise());
		});
		process.stderr.write(
			`Company Docs & Notes Demo serving:\n` +
				`  - 문서·노트 작성 도구 : http://127.0.0.1:${port}/studio/author\n` +
				`  - 일반 사용자 Studio : http://127.0.0.1:${port}/studio/user\n` +
				`  - 개발자용 Studio    : http://127.0.0.1:${port}/studio/dev\n` +
				`  - 자동 채번 규칙 API : http://127.0.0.1:${port}/api/keys/rules\n`,
		);

		const shutdown = async () => {
			httpServer.close();
			await node.dispose();
			db.close();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
	}
} finally {
	if (!serveMode) {
		await node.dispose();
		db.close();
	}
}
