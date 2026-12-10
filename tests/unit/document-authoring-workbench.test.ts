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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAuthoringMarkdown } from "../../src/application/spreadsheets/index.js";
import { createPortableGraphNode } from "../../src/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "../../src/infrastructure/database/sqlite/SqliteAdapter.js";
import { NodeDocumentAuthoringSyncAdapter } from "../../src/infrastructure/spreadsheets/NodeDocumentAuthoringSyncAdapter.js";
import { ValidationException } from "../../src/shared/exceptions/DomainException.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCHEMA_TSP = readFileSync(
	resolve(REPO_ROOT, "examples/company-docs-and-notes/schema.tsp"),
	"utf8",
);

describe("Document & Note Authoring Workbench (/studio/author & /api/author/*)", () => {
	let tempRoot: string;
	let docsDir: string;
	let notesDir: string;
	let docLinksPath: string;
	let db: SqliteDatabase;

	beforeEach(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "bun-graph-db-author-"));
		docsDir = join(tempRoot, "docs");
		notesDir = join(tempRoot, "notes");
		mkdirSync(docsDir, { recursive: true });
		mkdirSync(notesDir, { recursive: true });
		docLinksPath = join(tempRoot, "doc-links.json");
		writeFileSync(
			docLinksPath,
			JSON.stringify(
				{
					driveFolderId: "folder-123",
					driveFolderUrl: "https://drive.google.com/drive/folders/folder-123",
					items: {},
				},
				null,
				2,
			),
			"utf8",
		);
		db = new SqliteDatabase(":memory:");
	});

	afterEach(() => {
		db.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	async function createSeededNode() {
		const adapter = new NodeDocumentAuthoringSyncAdapter({
			repoRoot: tempRoot,
			databasePath: ":memory:",
			docsDir,
			notesDir,
			docLinksPath,
			defaultSpreadsheetId: "sheet-test-id",
		});
		const node = await createPortableGraphNode(db, {
			databaseLabel: ":memory:",
			runMigrations: true,
			authoringSyncPort: adapter,
		});
		await node.workflowFramework.importTypeSpec(SCHEMA_TSP);

		// Seed one department and one topic for FK reference dropdown options
		const catBefore = await node.documentAuthoring.getCatalog();
		const deptTable = catBefore.tables.find(
			(t) => t.identifier === "doc_departments",
		);
		const topicTable = catBefore.tables.find(
			(t) => t.identifier === "note_topics",
		);
		if (!deptTable || !topicTable) {
			throw new Error("Expected doc_departments and note_topics tables");
		}
		await node.documentAuthoring.saveDocument({
			tableIdentifier: "doc_departments",
			code: "AUTO",
			title: "정보보안팀",
			summary: "정보보안팀 마스터",
			markdownBody: "",
			attributes: {
				dept_name: "정보보안팀",
				owner_email: "sec@example.com",
			},
			writeMarkdown: false,
		});
		await node.documentAuthoring.saveDocument({
			tableIdentifier: "note_topics",
			code: "AUTO",
			title: "백엔드 운영",
			summary: "백엔드 운영 주제",
			markdownBody: "",
			attributes: {
				topic_name: "백엔드 운영",
			},
			writeMarkdown: false,
		});
		return node;
	}

	it("discovers TypeSpec tables, @keyRule rules, enumValues, and FK reference options", async () => {
		const node = await createSeededNode();
		try {
			const catalog = await node.documentAuthoring.getCatalog();
			const docsTable = catalog.tables.find(
				(t) => t.identifier === "company_docs",
			);
			const notesTable = catalog.tables.find(
				(t) => t.identifier === "atomic_notes",
			);

			expect(docsTable?.keyRule).toEqual(
				expect.objectContaining({
					ruleCode: "COMP_DOC",
					archetype: "ATOMIC",
					prefix: "DOC",
					targetField: "doc_code",
				}),
			);
			expect(
				docsTable?.columns.find((c) => c.identifier === "status")?.enumValues,
			).toEqual(["초안", "검토중", "확정"]);
			expect(
				docsTable?.columns.find((c) => c.identifier === "dept_id")
					?.referenceOptions,
			).toHaveLength(1);

			expect(notesTable?.keyRule).toEqual(
				expect.objectContaining({
					ruleCode: "ATOMIC_NOTE",
					archetype: "ATOMIC",
					prefix: "NOTE",
					targetField: "note_code",
				}),
			);
			expect(catalog.syncCapabilities.canWriteMarkdownFiles).toBe(true);
			expect(catalog.syncCapabilities.defaultSpreadsheetId).toBe(
				"sheet-test-id",
			);
		} finally {
			await node.dispose();
		}
	});

	it("auto-allocates keys, blocks polluted positional keys fail-closed, and persists .md artifacts safely", async () => {
		const node = await createSeededNode();
		try {
			const verifyBad = await node.documentAuthoring.verifyKey(
				"atomic_notes",
				"EP01-SLOT02-NOTE",
			);
			expect(verifyBad.valid).toBe(false);
			expect(
				verifyBad.issues.some(
					(i) => i.code === "ATOMIC_POSITIONAL_KEY_POLLUTION",
				),
			).toBe(true);

			await expect(
				node.documentAuthoring.saveDocument({
					tableIdentifier: "atomic_notes",
					code: "EP01-SLOT02-NOTE",
					title: "차단되어야 하는 노트",
					markdownBody: "## 테스트",
					attributes: { kind: "아이디어" },
				}),
			).rejects.toThrow(/ATOMIC_POSITIONAL_KEY_POLLUTION/);

			const cat = await node.documentAuthoring.getCatalog();
			const topicOptId =
				cat.tables
					.find((t) => t.identifier === "atomic_notes")
					?.columns.find((c) => c.identifier === "topic_id")
					?.referenceOptions?.[0]?.id ?? "";

			const saved = await node.documentAuthoring.saveDocument({
				tableIdentifier: "atomic_notes",
				code: "AUTO",
				title: "작성 도구 첫 노트",
				summary: "웹 작성 도구에서 자동 채번 및 .md 저장 검증",
				markdownBody: "## 핵심 요약\n\n- 자동 채번 테스트\n- 마크다운 저장",
				attributes: {
					kind: "아이디어",
					topic_id: topicOptId,
					tags: "authoring,workbench",
				},
			});

			expect(saved.autoAllocated).toBe(true);
			expect(saved.item.code).toBe("NOTE-0001");
			expect(saved.localPath).toMatch(/^notes\/NOTE-0001-.*\.md$/);
			const absFile = join(tempRoot, saved.localPath ?? "");
			expect(existsSync(absFile)).toBe(true);

			const rawMd = readFileSync(absFile, "utf8");
			const parsed = parseAuthoringMarkdown(rawMd);
			expect(parsed.frontmatter.note_code).toBe("NOTE-0001");
			expect(parsed.frontmatter.kind).toBe("아이디어");
			expect(parsed.body).toContain("## 핵심 요약");

			// Update the same note and verify slug reuse + body persistence
			const updated = await node.documentAuthoring.saveDocument({
				id: saved.item.id,
				tableIdentifier: "atomic_notes",
				code: saved.item.code,
				title: "작성 도구 첫 노트 (수정됨)",
				summary: "수정된 한줄 요약",
				markdownBody: "## 수정된 본문\n\n내용 업데이트",
				attributes: {
					kind: "트러블슈팅",
					topic_id: topicOptId,
					tags: "authoring,updated",
				},
			});

			expect(updated.autoAllocated).toBe(false);
			expect(updated.localPath).toBe(saved.localPath);
			expect(readFileSync(absFile, "utf8")).toContain("## 수정된 본문");

			// Verify path traversal guard in NodeDocumentAuthoringSyncAdapter
			const adapter = new NodeDocumentAuthoringSyncAdapter({
				repoRoot: tempRoot,
				docsDir,
				notesDir,
			});
			await expect(
				adapter.writeMarkdownArtifact({
					tableIdentifier: "atomic_notes",
					code: "../../escape",
					title: "bad",
					summary: "bad",
					markdownBody: "bad",
					attributes: {},
				}),
			).rejects.toThrow();
		} finally {
			await node.dispose();
		}
	});

	it("serves CSP-safe /studio/author shell and /api/author/* endpoints via fetch", async () => {
		const node = await createSeededNode();
		try {
			const htmlRes = await node.fetch(
				new Request("http://localhost/studio/author"),
			);
			expect(htmlRes.status).toBe(200);
			expect(htmlRes.headers.get("Content-Security-Policy")).toContain(
				"script-src 'self'",
			);
			const html = await htmlRes.text();
			expect(html).toContain('src="/studio/author.js"');
			expect(html).not.toMatch(/<script(?![^>]*src=)[^>]*>/i);

			const cssRes = await node.fetch(
				new Request("http://localhost/studio/author.css"),
			);
			expect(cssRes.status).toBe(200);
			expect(cssRes.headers.get("Content-Type")).toContain("text/css");

			const jsRes = await node.fetch(
				new Request("http://localhost/studio/author.js"),
			);
			expect(jsRes.status).toBe(200);
			expect(jsRes.headers.get("Content-Type")).toContain("text/javascript");

			const allocRes = await node.fetch(
				new Request("http://localhost/api/author/keys/allocate", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ tableIdentifier: "company_docs" }),
				}),
			);
			expect(allocRes.status).toBe(200);
			const allocJson = (await allocRes.json()) as {
				success: boolean;
				data: { key: string; ruleCode: string };
			};
			expect(allocJson.success).toBe(true);
			expect(allocJson.data.key).toMatch(/^DOC-\d{4}-0001$/);

			const catalogRes = await node.fetch(
				new Request("http://localhost/api/author/catalog"),
			);
			expect(catalogRes.status).toBe(200);
			const catalogJson = (await catalogRes.json()) as {
				success: boolean;
				data: {
					tables: Array<{
						identifier: string;
						columns: Array<{
							identifier: string;
							referenceOptions?: Array<{ id: string }>;
						}>;
					}>;
				};
			};
			const deptId =
				catalogJson.data.tables
					.find((t) => t.identifier === "company_docs")
					?.columns.find((c) => c.identifier === "dept_id")
					?.referenceOptions?.[0]?.id ?? "";

			const saveRes = await node.fetch(
				new Request("http://localhost/api/author/items", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						tableIdentifier: "company_docs",
						code: allocJson.data.key,
						title: "API 경유 작성 문서",
						summary: "HTTP 엔드포인트 저장 검증",
						markdownBody: "# 테스트 규정\n\n- 항목 1",
						attributes: {
							doc_type: "규정",
							status: "초안",
							revision: 1,
							dept_id: deptId,
						},
					}),
				}),
			);
			expect(saveRes.status).toBe(200);
			const saveJson = (await saveRes.json()) as {
				success: boolean;
				data: { item: { id: string; code: string; markdownBody: string } };
			};
			expect(saveJson.data.item.code).toBe(allocJson.data.key);

			const detailRes = await node.fetch(
				new Request(
					`http://localhost/api/author/items/${encodeURIComponent(saveJson.data.item.id)}`,
				),
			);
			expect(detailRes.status).toBe(200);
			const detailJson = (await detailRes.json()) as {
				success: boolean;
				data: {
					title: string;
					markdownBody: string;
					links: { localPath?: string; spreadsheetUrl?: string };
				};
			};
			expect(detailJson.data.title).toBe("API 경유 작성 문서");
			expect(detailJson.data.markdownBody).toContain("# 테스트 규정");
			expect(detailJson.data.links.localPath).toMatch(/^docs\/DOC-/);
			expect(detailJson.data.links.spreadsheetUrl).toContain("sheet-test-id");
		} finally {
			await node.dispose();
		}
	});

	it("reports actionable required-field errors before burning AUTO keys, applies defaultValue, and enriches projection errors", async () => {
		const node = await createSeededNode();
		try {
			// 1) Missing required attributes on atomic_notes with code: "AUTO"
			let caughtErr: unknown;
			try {
				await node.documentAuthoring.saveDocument({
					tableIdentifier: "atomic_notes",
					code: "AUTO",
					title: "필수값 누락 노트",
					markdownBody: "## 테스트",
					attributes: {},
					writeMarkdown: false,
				});
			} catch (err) {
				caughtErr = err;
			}
			expect(caughtErr).toBeInstanceOf(ValidationException);
			const verr = caughtErr as ValidationException;
			expect(verr.message).toContain("필수 입력 항목이 비어 있습니다");
			expect(verr.message).toContain("kind");
			expect(verr.message).toContain("topic_id");
			expect(verr.message).toContain("tags");
			const verrList = verr.context?.validationErrors as Array<{
				field: string;
				attribute?: string;
				label: string;
			}>;
			expect(Array.isArray(verrList)).toBe(true);
			expect(verrList.map((e) => e.attribute)).toEqual(
				expect.arrayContaining(["kind", "topic_id", "tags"]),
			);

			// Verify sequence NOTE-0001 was NOT burned by the failed save
			const catalog = await node.documentAuthoring.getCatalog();
			const topicId =
				catalog.tables
					.find((t) => t.identifier === "atomic_notes")
					?.columns.find((c) => c.identifier === "topic_id")
					?.referenceOptions?.[0]?.id ?? "";
			const validNote = await node.documentAuthoring.saveDocument({
				tableIdentifier: "atomic_notes",
				code: "AUTO",
				title: "정상 노트",
				markdownBody: "## 정상 본문",
				attributes: {
					kind: "아이디어",
					topic_id: topicId,
					tags: "test",
				},
				writeMarkdown: false,
			});
			expect(validNote.item.code).toBe("NOTE-0001");

			// 2) getCatalog() exposes defaultValue=1 for company_docs.revision and applies it when omitted
			const docsTable = catalog.tables.find(
				(t) => t.identifier === "company_docs",
			);
			const revCol = docsTable?.columns.find(
				(c) => c.identifier === "revision",
			);
			expect(revCol?.defaultValue).toBe(1);

			const deptId =
				docsTable?.columns.find((c) => c.identifier === "dept_id")
					?.referenceOptions?.[0]?.id ?? "";

			const savedDoc = await node.documentAuthoring.saveDocument({
				tableIdentifier: "company_docs",
				code: "AUTO",
				title: "기본값 판본 문서",
				markdownBody: "## 본문",
				attributes: {
					doc_type: "규정",
					status: "초안",
					dept_id: deptId,
				},
				writeMarkdown: false,
			});
			expect(savedDoc.item.attributes.revision).toBe(1);

			// 3) Invalid type for revision surfaces column name & revision identifier instead of generic projection message
			await expect(
				node.documentAuthoring.saveDocument({
					tableIdentifier: "company_docs",
					code: "AUTO",
					title: "잘못된 판본 타입",
					markdownBody: "## 본문",
					attributes: {
						doc_type: "규정",
						status: "초안",
						revision: "abc",
						dept_id: deptId,
					},
					writeMarkdown: false,
				}),
			).rejects.toThrow(/revision/);
		} finally {
			await node.dispose();
		}
	});

	it("routes /api/author/* through HttpExecutionPipeline with unified errors and mutation telemetry hooks", async () => {
		const mutations: Array<{ path: string; status: number; isMutation: boolean }> = [];
		const completed: Array<{ path: string; status: number; isMutation: boolean }> = [];

		const node = await createPortableGraphNode(db, {
			databaseLabel: ":memory:",
			runMigrations: true,
			httpHooks: {
				onMutationSuccess: (t) => {
					mutations.push({ path: t.path, status: t.status, isMutation: t.isMutation });
				},
				onRequestCompleted: (t) => {
					completed.push({ path: t.path, status: t.status, isMutation: t.isMutation });
				},
			},
		});

		try {
			await node.workflowFramework.importTypeSpec(SCHEMA_TSP);

			// 1) Read-only GET /api/author/catalog
			const catalogRes = await node.fetch(
				new Request("http://localhost/api/author/catalog"),
			);
			expect(catalogRes.status).toBe(200);
			const catalogJson = (await catalogRes.json()) as {
				data: {
					tables: Array<{
						identifier: string;
						columns: Array<{ identifier: string; referenceOptions?: Array<{ id: string }> }>;
					}>;
				};
			};
			expect(mutations).toHaveLength(0);

			// 2) Read-only POST /api/author/keys/verify (marked read-only in RestRouteContract)
			const verifyRes = await node.fetch(
				new Request("http://localhost/api/author/keys/verify", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						tableIdentifier: "atomic_notes",
						key: "EP01-SLOT02-NOTE",
					}),
				}),
			);
			expect(verifyRes.status).toBe(200);
			expect(mutations).toHaveLength(0);

			// 3) Failed POST /api/author/items (400 unified error envelope, NO mutation hook fired)
			const badSaveRes = await node.fetch(
				new Request("http://localhost/api/author/items", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						tableIdentifier: "atomic_notes",
						code: "AUTO",
						title: "누락된 노트",
						markdownBody: "",
						attributes: {},
					}),
				}),
			);
			expect(badSaveRes.status).toBe(422);
			const badJson = (await badSaveRes.json()) as {
				success: boolean;
				error: string;
				code: string;
				details?: { validationErrors?: unknown[] };
				errors?: unknown[];
			};
			expect(badJson.success).toBe(false);
			expect(badJson.code).toBe("VALIDATION_ERROR");
			expect(Array.isArray(badJson.details?.validationErrors)).toBe(true);
			expect(Array.isArray(badJson.errors)).toBe(true);
			expect(mutations).toHaveLength(0);

			// 4) Mutation POST /api/author/keys/allocate -> fires both hooks with isMutation=true
			const allocRes = await node.fetch(
				new Request("http://localhost/api/author/keys/allocate", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ tableIdentifier: "note_topics" }),
				}),
			);
			expect(allocRes.status).toBe(200);
			expect(mutations).toEqual([
				{ path: "/api/author/keys/allocate", status: 200, isMutation: true },
			]);

			// Seed one topic and save a valid atomic note -> fires mutation hook for /api/author/items
			const allocJson = (await allocRes.json()) as { data: { key: string } };
			const topicSave = await node.fetch(
				new Request("http://localhost/api/author/items", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						tableIdentifier: "note_topics",
						code: allocJson.data.key,
						title: "플랫폼",
						markdownBody: "",
						attributes: { topic_name: "플랫폼" },
					}),
				}),
			);
			expect(topicSave.status).toBe(200);
			expect(mutations).toHaveLength(2);
			expect(mutations[1]).toEqual({
				path: "/api/author/items",
				status: 200,
				isMutation: true,
			});

			const verifyEntry = completed.find(
				(e) => e.path === "/api/author/keys/verify",
			);
			expect(verifyEntry).toEqual({
				path: "/api/author/keys/verify",
				status: 200,
				isMutation: false,
			});
			expect(catalogJson.data.tables.length).toBeGreaterThan(0);
		} finally {
			await node.dispose();
		}
	});
});
