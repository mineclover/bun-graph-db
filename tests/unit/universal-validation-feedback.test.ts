import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyFieldDefaults,
	createFeedbackCatalog,
	createFeedbackController,
	EN_DEFAULT_FEEDBACK_CATALOG,
	fromAuthoringColumns,
	KO_CONCISE_FEEDBACK_CATALOG,
	KO_DEFAULT_FEEDBACK_CATALOG,
	KO_FORMAL_FEEDBACK_CATALOG,
	normalizeErrorFeedback,
	validateFeedback,
	validateSingleResourceFeedback,
} from "../../src/core/feedback/index.js";
import { createPortableGraphNode } from "../../src/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "../../src/infrastructure/database/sqlite/SqliteAdapter.js";
import {
	createFormValidationAspect,
} from "../../src/presentation/ui/aspects/FormValidationAspect.js";
import {
	bindFeedbackToDom,
	renderFeedbackReportToDom,
} from "../../src/presentation/ui/feedback/DomFeedbackBinder.js";
import { ValidationException } from "../../src/shared/exceptions/DomainException.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function createMockElement() {
	const classes = new Set<string>();
	const attrs = new Map<string, string>();
	const listeners = new Map<string, Array<(ev: unknown) => void>>();
	const children: unknown[] = [];
	const el = {
		value: "",
		textContent: "",
		type: "",
		className: "",
		disabled: false,
		hidden: false,
		focused: false,
		children,
		classList: {
			add: (...c: string[]) => {
				for (const item of c) classes.add(item);
			},
			remove: (...c: string[]) => {
				for (const item of c) classes.delete(item);
			},
			contains: (c: string) => classes.has(c),
		},
		setAttribute: (k: string, v: string) => attrs.set(k, v),
		getAttribute: (k: string) => attrs.get(k) ?? null,
		removeAttribute: (k: string) => attrs.delete(k),
		addEventListener: (ev: string, fn: (arg: unknown) => void) => {
			const list = listeners.get(ev) ?? [];
			list.push(fn);
			listeners.set(ev, list);
		},
		removeEventListener: (ev: string, fn: (arg: unknown) => void) => {
			const list = listeners.get(ev) ?? [];
			listeners.set(
				ev,
				list.filter((item) => item !== fn),
			);
		},
		trigger: (ev: string, payload: unknown = { preventDefault: () => {} }) => {
			for (const fn of listeners.get(ev) ?? []) {
				fn(payload);
			}
		},
		focus: () => {
			el.focused = true;
		},
		replaceChildren: (...nodes: unknown[]) => {
			children.length = 0;
			children.push(...nodes);
		},
		append: (...nodes: unknown[]) => {
			children.push(...nodes);
		},
		appendChild: (node: unknown) => {
			children.push(node);
			return node;
		},
		querySelector: (selector: string) => {
			if (selector === '[aria-invalid="true"]' && attrs.get("aria-invalid") === "true") {
				return el;
			}
			return null;
		},
	};
	return el;
}

describe("Universal Validation & UI Feedback Library (bun-graph-db/feedback)", () => {
	it("supports multi-field validation, schema defaults, conditional rules, and custom validators", () => {
		const fields = [
			{ field: "title", label: "문서 제목", required: true, minLength: 2 },
			{
				field: "status",
				label: "상태",
				kind: "select" as const,
				required: true,
				enumValues: ["초안", "검토중", "확정"],
			},
			{
				field: "revision",
				label: "판본",
				kind: "integer" as const,
				defaultValue: 1,
				min: 1,
			},
			{
				field: "reviewNote",
				label: "검토 사유",
				required: true,
				when: (vals: Record<string, unknown>) => vals.status === "검토중",
			},
		];

		const withDefaults = applyFieldDefaults(fields, {
			title: "보안 정책",
			status: "초안",
		});
		expect(withDefaults.revision).toBe(1);

		const report = validateFeedback({
			fields,
			values: { title: "A", status: "검토중", reviewNote: "" },
			isNew: true,
		});
		expect(report.valid).toBe(false);
		expect(report.byField.title?.issues[0]?.code).toBe("min_length");
		expect(report.byField.reviewNote?.issues[0]?.code).toBe("required");
		expect(report.normalizedValues?.revision).toBe(1);
		expect(report.firstInvalidField).toBe("title");

		const skippedConditional = validateFeedback({
			fields,
			values: { title: "정상 제목", status: "초안", reviewNote: "" },
			isNew: true,
		});
		expect(skippedConditional.valid).toBe(true);
		expect(skippedConditional.normalizedValues?.revision).toBe(1);
	});

	it("handles single-resource and inline-text modes with text modification prompts", () => {
		const emptyReport = validateSingleResourceFeedback(
			{
				field: "slug",
				label: "슬러그",
				kind: "text",
				required: true,
				pattern: /^[a-z0-9-]+$/,
			},
			"   ",
			{ mode: "inline-text" },
		);
		expect(emptyReport.valid).toBe(false);
		expect(emptyReport.issues[0]?.message).toBe("슬러그 텍스트를 입력해주세요.");
		expect(emptyReport.issues[0]?.remediation?.kind).toBe("edit_text");

		const unchangedReport = validateSingleResourceFeedback(
			{
				field: "headline",
				label: "문서 제목",
				required: true,
				requireChange: true,
			},
			"기존 제목",
			{
				mode: "inline-text",
				initialValue: "기존 제목",
			},
		);
		expect(unchangedReport.valid).toBe(false);
		expect(unchangedReport.issues[0]?.code).toBe("unchanged");
		expect(unchangedReport.banner).toContain("텍스트를 수정");
		expect(unchangedReport.actions[0]?.remediation.kind).toBe("edit_text");
	});

	it("customizes prompt copy across tones, locales, and field-level overrides", () => {
		const concise = validateSingleResourceFeedback(
			{ field: "note", label: "메모", required: true },
			"",
			{ mode: "single", catalog: KO_CONCISE_FEEDBACK_CATALOG },
		);
		expect(concise.banner).toBe("입력 필요");

		const formal = validateSingleResourceFeedback(
			{ field: "note", label: "메모", required: true, requireChange: true },
			"동일 텍스트",
			{
				mode: "single",
				initialValue: "동일 텍스트",
				catalog: KO_FORMAL_FEEDBACK_CATALOG,
			},
		);
		expect(formal.banner).toContain("수정된 내용이 없습니다");

		const customCatalog = createFeedbackCatalog(EN_DEFAULT_FEEDBACK_CATALOG, {
			fieldLabels: { title: "Headline" },
			fieldMessages: {
				title: {
					required: ({ label }) =>
						`${label} cannot be blank — please type a short headline.`,
				},
			},
		});
		const customReport = validateFeedback({
			fields: [{ field: "title", required: true }],
			values: { title: "" },
			catalog: customCatalog,
		});
		expect(customReport.byField.title?.primaryMessage).toBe(
			"Headline cannot be blank — please type a short headline.",
		);
	});

	it("normalizes server, projection, key-governance, conflict, and custom-mapped errors", () => {
		const fields = fromAuthoringColumns([
			{
				identifier: "revision",
				name: "판본",
				role: "metric",
				isRequired: true,
			},
			{
				identifier: "note_code",
				name: "메모 번호",
				role: "slug",
				isRequired: true,
			},
			{
				identifier: "slug",
				name: "슬러그",
				role: "text",
				isRequired: true,
			},
		]);

		const projectionErr = new ValidationException(
			"CreateNode attributes failed table projection validation",
			{
				validationErrors: [
					{
						path: "#/attributes/revision",
						field: "attributes.revision",
						code: "type",
						expected: "integer",
						received: "abc",
						message: "Invalid integer value",
					},
				],
			},
		);
		const normalizedProj = normalizeErrorFeedback(projectionErr, { fields });
		expect(normalizedProj.valid).toBe(false);
		expect(normalizedProj.byField.revision?.primaryMessage).toContain("판본");
		expect(normalizedProj.byField.revision?.primaryMessage).toContain("integer");

		const govReport = normalizeErrorFeedback(
			{
				code: "VALIDATION_ERROR",
				message: "Key rejected",
				details: {
					validationErrors: [
						{
							field: "note_code",
							code: "ATOMIC_POSITIONAL_KEY_POLLUTION",
							message: "Positional tokens forbidden",
						},
					],
				},
			},
			{ fields },
		);
		expect(govReport.byField.note_code?.issues[0]?.code).toBe("key_governance");
		expect(govReport.byField.note_code?.remediation?.kind).toBe("allocate_key");

		const conflictSingle = normalizeErrorFeedback(
			{
				status: 409,
				message: "Slug 'my-doc' already exists",
				details: { suggestedValue: "my-doc-2" },
			},
			{
				mode: "single",
				defaultField: "slug",
				fields,
				catalog: KO_DEFAULT_FEEDBACK_CATALOG,
			},
		);
		expect(conflictSingle.byField.slug?.issues[0]?.code).toBe("duplicate");
		expect(conflictSingle.byField.slug?.remediation).toEqual({
			kind: "replace_text",
			suggestedValue: "my-doc-2",
		});

		const customMapped = normalizeErrorFeedback(
			{ rawCode: "E_STALE_DOC" },
			{
				errorMappers: [
					(err) => {
						if (
							err !== null &&
							typeof err === "object" &&
							(err as { rawCode?: string }).rawCode === "E_STALE_DOC"
						) {
							return [
								{
									field: "body",
									code: "conflict",
									message: "다른 사용자가 먼저 수정했습니다. 본문을 다시 확인하세요.",
									remediation: { kind: "retry", label: "최신 본문 불러오기" },
								},
							];
						}
						return null;
					},
				],
			},
		);
		expect(customMapped.byField.body?.primaryMessage).toContain("다른 사용자");
		expect(customMapped.actions[0]?.label).toBe("최신 본문 불러오기");
	});

	it("drives stateful controller lifecycle and vanilla DOM binder cleanly", async () => {
		const controller = createFeedbackController({
			mode: "inline-text",
			initialValues: { text: "원본 문구" },
			fields: [
				{
					field: "text",
					label: "단일 문구",
					required: true,
					requireChange: true,
				},
			],
		});

		const textInput = createMockElement();
		const textWrap = createMockElement();
		const textErr = createMockElement();
		const bannerEl = createMockElement();

		const binding = bindFeedbackToDom({
			controller,
			bannerEl: bannerEl as unknown as HTMLElement,
			fields: {
				text: {
					control: textInput as unknown as HTMLElement,
					wrapper: textWrap as unknown as HTMLElement,
					errorEl: textErr as unknown as HTMLElement,
				},
			},
		});

		// Unchanged submit -> blocks and sets aria-invalid + unchanged prompt
		const unchangedSubmit = await controller.runSubmit(async () => "ok");
		expect(unchangedSubmit.ok).toBe(false);
		expect(textInput.getAttribute("aria-invalid")).toBe("true");
		expect(textInput.classList.contains("is-invalid")).toBe(true);
		expect(textErr.textContent).toContain("수정");
		expect(textInput.focused).toBe(true);

		// Simulate conflict with suggested replacement and 1-click applyRemediation
		controller.setValue("text", "중복된 문구");
		const serverSubmit = await controller.runSubmit(async () => {
			throw {
				status: 409,
				message: "already exists",
				details: { suggestedValue: "중복된 문구-v2" },
			};
		});
		expect(serverSubmit.ok).toBe(false);
		expect(controller.getFieldState("text")?.remediation?.suggestedValue).toBe(
			"중복된 문구-v2",
		);

		const applied = controller.applyRemediation("text");
		expect(applied).toEqual({ applied: true, value: "중복된 문구-v2" });
		expect(controller.getSnapshot().values.text).toBe("중복된 문구-v2");
		expect(textInput.getAttribute("aria-invalid")).toBeNull();

		const cleanSubmit = await controller.runSubmit(async (vals) => vals.text);
		expect(cleanSubmit).toEqual({ ok: true, data: "중복된 문구-v2" });
		expect(bannerEl.textContent).toBe("");

		// Standalone static render helper check
		const standaloneReport = validateSingleResourceFeedback(
			{ field: "text", label: "문구", required: true },
			"",
		);
		renderFeedbackReportToDom(standaloneReport, {
			bannerEl: bannerEl as unknown as HTMLElement,
			fields: {
				text: {
					control: textInput as unknown as HTMLElement,
					errorEl: textErr as unknown as HTMLElement,
				},
			},
		});
		expect(bannerEl.textContent).toBe("문구 텍스트를 입력해주세요.");

		binding.destroy();
	});

	it("integrates FormValidationAspect with FeedbackMessageCatalog, single-resource mode, and structured server remediation", () => {
		const prevDoc = globalThis.document;
		(globalThis as { document?: unknown }).document = {
			createElement: () => createMockElement(),
		};
		try {
			const form = createMockElement();
			const banner = createMockElement();
			const slugInput = createMockElement();
			slugInput.value = "my-slug";
			const slugWrap = createMockElement();
			const slugErr = createMockElement();
			const suggestRow = createMockElement();

			const aspect = createFormValidationAspect({
				form: form as unknown as HTMLElement,
				errorBanner: banner as unknown as HTMLElement,
				mode: "single",
				catalog: EN_DEFAULT_FEEDBACK_CATALOG,
				fieldLabels: { slug: "Resource Slug" },
			});

			aspect.registerField({
				name: "slug",
				label: "Resource Slug",
				control: slugInput as unknown as HTMLElement,
				wrapper: slugWrap as unknown as HTMLElement,
				errorEl: slugErr as unknown as HTMLElement,
				suggestRow: suggestRow as unknown as HTMLElement,
				validate: (showEmptyError) =>
					slugInput.value.trim().length > 0 || !showEmptyError
						? { valid: true }
						: { valid: false, message: "Please enter Resource Slug text." },
				applySuggestion: (suggested) => {
					slugInput.value = suggested;
				},
			});

			const report = aspect.applyServerError({
				status: 409,
				message: "Slug already exists",
				details: { suggestedValue: "my-slug-2" },
			});
			expect(report.valid).toBe(false);
			expect(report.byField.slug?.issues[0]?.code).toBe("duplicate");
			expect(slugInput.getAttribute("aria-invalid")).toBe("true");
			expect(slugErr.textContent).toContain("Already exists");
			expect(banner.textContent).toContain("Already exists");
			expect(suggestRow.hidden).toBe(false);
			expect(suggestRow.children).toHaveLength(1);
			const btn = suggestRow.children[0] as ReturnType<typeof createMockElement>;
			expect(btn.textContent).toBe("Apply suggestion: my-slug-2");
			btn.trigger("click");
			expect(slugInput.value).toBe("my-slug-2");
			expect(slugInput.getAttribute("aria-invalid")).toBeNull();
			expect(banner.textContent).toBe("");

			// Dynamic catalog switch to KO_CONCISE_FEEDBACK_CATALOG
			aspect.setCatalog(KO_CONCISE_FEEDBACK_CATALOG);
			aspect.applyServerError({
				status: 409,
				message: "already exists",
			});
			expect(slugErr.textContent).toBe("중복 — 다른 텍스트 입력");
			expect(banner.textContent).toBe("중복 — 다른 텍스트 입력");
		} finally {
			(globalThis as { document?: unknown }).document = prevDoc;
		}
	});

	describe("DocumentAuthoringService custom feedbackCatalog support", () => {
		let db: SqliteDatabase;

		beforeEach(() => {
			db = new SqliteDatabase(":memory:");
		});

		afterEach(() => {
			db.close();
		});

		it("respects custom EN_DEFAULT_FEEDBACK_CATALOG in DocumentAuthoringService.saveDocument", async () => {
			const node = await createPortableGraphNode(db, {
				databaseLabel: ":memory:",
				runMigrations: true,
			});
			try {
				const tsp = readFileSync(
					resolve(
						import.meta.dirname,
						"../../examples/company-docs-and-notes/schema.tsp",
					),
					"utf8",
				);
				await node.workflowFramework.importTypeSpec(tsp);

				await expect(
					node.documentAuthoring.saveDocument({
						tableIdentifier: "atomic_notes",
						code: "AUTO",
						title: "Test note",
						markdownBody: "## Hello",
						attributes: {},
						writeMarkdown: false,
						feedbackCatalog: EN_DEFAULT_FEEDBACK_CATALOG,
					}),
				).rejects.toThrow(/Required fields missing:/);
			} finally {
				await node.dispose();
			}
		});
	});
});
