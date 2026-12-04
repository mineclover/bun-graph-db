import type { PresetBlueprintName } from "@/application/blueprints/PresetBlueprints.js";
import type { MemoryKind } from "@/application/services/AiMemoryService.js";
import { createFormValidationAspect } from "@/presentation/ui/aspects/FormValidationAspect.js";
import type { AuthoringCommandStack } from "@/presentation/ui/authoring/AuthoringController.js";
import type { FieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import {
	localizeDomainErrorMessage,
	validateRowDraft,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type {
	IGraphPlatformClient,
	ViewDataSlice,
} from "@/presentation/ui/contracts.js";

export interface QuickCaptureController {
	open(slice: ViewDataSlice, initialMode?: "row" | "memory" | "preset"): void;
	close(): void;
	destroy(): void;
}

const PRESET_DESCRIPTIONS: Array<{
	id: PresetBlueprintName;
	title: string;
	desc: string;
}> = [
	{
		id: "knowledge",
		title: "지식 그래프 (knowledge)",
		desc: "토픽 계층(ia_topics), 문서(ia_documents), 개념(ia_concepts) 기본 프리셋",
	},
	{
		id: "product-spec",
		title: "제품 스펙 · 계보 (product-spec)",
		desc: "기능 명세, 요구사항, 의사결정 간 의존성 영향 분석용 프리셋",
	},
	{
		id: "decision-log",
		title: "의사결정 원장 (decision-log)",
		desc: "ADR · 아키텍처 합의 이력 추적 프리셋",
	},
	{
		id: "sequence-ledger",
		title: "시퀀스 원장 (sequence-ledger)",
		desc: "Tier 0–3 불변 채번 원자 산출물 + LexoRank 배치 슬롯 + 확정 스냅샷 원장",
	},
	{
		id: "workflow-framework",
		title: "4단계 워크플로우 통합 (workflow-framework)",
		desc: "기준·전단·원자·후단·원장 5대 원형 + 시퀀스 원장 전체 10개 테이블",
	},
];

export function mountQuickCaptureDialog(
	host: HTMLElement,
	client: IGraphPlatformClient,
	editors: FieldEditorRegistry,
	onCompleted: (message: string, focusTable?: string) => Promise<void>,
	onError: (message: string) => void,
	authoring?: AuthoringCommandStack,
): QuickCaptureController {
	const dialog = document.createElement("dialog");
	dialog.className = "platform-dialog";
	dialog.setAttribute("aria-label", "Quick Capture & Authoring");
	host.append(dialog);

	let activeMode: "row" | "memory" | "preset" = "row";
	let currentSlice: ViewDataSlice | null = null;
	let renderEpoch = 0;

	const renderDialog = (): void => {
		renderEpoch += 1;
		const myEpoch = renderEpoch;
		dialog.replaceChildren();
		const slice = currentSlice;
		if (!slice) return;

		const top = document.createElement("div");
		top.className = "inspector-header";
		const heading = document.createElement("h2");
		heading.textContent = "빠른 입력 (Quick Capture)";
		const closeBtn = document.createElement("button");
		closeBtn.type = "button";
		closeBtn.textContent = "닫기";
		closeBtn.addEventListener("click", () => dialog.close?.());
		top.append(heading, closeBtn);
		dialog.append(top);

		const modeTabs = document.createElement("div");
		modeTabs.className = "chip-list";
		modeTabs.style.marginBlock = "0.75rem";
		const modes: Array<{ id: "row" | "memory" | "preset"; label: string }> = [
			{ id: "row", label: `새 항목 (${slice.table?.identifier ?? "선택 없음"})` },
			{ id: "memory", label: "AI 메모리 저장" },
			{ id: "preset", label: "프리셋 블루프린트 적용" },
		];
		for (const m of modes) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.setAttribute("aria-pressed", activeMode === m.id ? "true" : "false");
			btn.textContent = m.label;
			btn.addEventListener("click", () => {
				activeMode = m.id;
				renderDialog();
			});
			modeTabs.append(btn);
		}
		dialog.append(modeTabs);

		if (activeMode === "row") {
			if (!slice.table) {
				const warn = document.createElement("p");
				warn.className = "muted";
				warn.textContent =
					"아직 선택된 표가 없습니다. 'AI 메모리 저장' 또는 '프리셋 블루프린트 적용'을 이용해 주세요.";
				dialog.append(warn);
				return;
			}
			const activeTable = slice.table;
			const form = document.createElement("form");
			form.className = "form-grid";
			const errBanner = document.createElement("div");
			errBanner.className = "field-error-banner";
			const formAspect = createFormValidationAspect({ form, errorBanner: errBanner });

			let titleVal = "";
			let contentVal = "";
			const attrValues: Record<string, unknown> = {};

			const titleField = document.createElement("div");
			titleField.className = "form-field";
			const titleLbl = document.createElement("label");
			titleLbl.textContent = "제목 (Title)";
			const titleInput = document.createElement("input");
			titleInput.className = "field-input";
			titleInput.placeholder = "짧은 제목을 입력하세요...";
			titleInput.addEventListener("input", () => {
				titleVal = titleInput.value;
			});
			titleField.append(titleLbl, titleInput);

			const contentField = document.createElement("div");
			contentField.className = "form-field";
			const contentLbl = document.createElement("label");
			contentLbl.textContent = "내용 (Content) *";
			const contentInput = document.createElement("textarea");
			contentInput.className = "field-input";
			contentInput.required = true;
			contentInput.setAttribute("aria-label", "Row content");
			contentInput.placeholder = "본문, 명세 또는 메모 내용을 입력하세요...";
			const contentErr = document.createElement("p");
			contentErr.className = "field-error";
			contentInput.addEventListener("input", () => {
				contentVal = contentInput.value;
			});
			contentField.append(contentLbl, contentInput, contentErr);

			formAspect.registerField({
				name: "content",
				control: contentInput,
				wrapper: contentField,
				errorEl: contentErr,
				validate(showEmptyError) {
					if (!showEmptyError && contentVal.trim().length === 0) return { valid: true };
					const report = validateRowDraft([], { content: contentVal }, true);
					const issue = report.issues.find((i) => i.field === "content");
					return issue
						? { valid: false, message: localizeDomainErrorMessage(issue.message) }
						: { valid: true };
				},
			});

			form.append(titleField, contentField);

			const columnFieldHosts: Array<{
				col: (typeof slice.columns)[number];
				wrapper: HTMLElement;
				control: HTMLElement;
				errorEl: HTMLElement;
			}> = [];

			for (const col of slice.columns) {
				if (col.config.defaultValue !== undefined) {
					attrValues[col.identifier] = col.config.defaultValue;
				}
				const f = document.createElement("div");
				f.className = "form-field";
				const l = document.createElement("label");
				l.textContent = `${col.name || col.identifier}${col.isRequired ? " *" : ""}`;
				const colErr = document.createElement("p");
				colErr.className = "field-error";
				const spec = editors.resolve(col);
				const fkTarget = col.config.reference?.targetTable;
				const colCandidates = fkTarget
					? slice.referenceCandidatesByTable?.[fkTarget]
					: undefined;
				const el = spec.renderEditor({
					column: col,
					value: attrValues[col.identifier],
					referenceCandidates: colCandidates,
					onChange(v) {
						if (v === null || v === "") delete attrValues[col.identifier];
						else attrValues[col.identifier] = v;
						formAspect.validateField(col.identifier, false);
					},
					onCommit() {},
				});
				f.append(l, el);
				if (col.description?.trim()) {
					const hint = document.createElement("small");
					hint.className = "field-hint";
					hint.textContent = col.description.trim();
					f.append(hint);
				}
				f.append(colErr);
				form.append(f);
				columnFieldHosts.push({
					col,
					wrapper: f,
					control: el,
					errorEl: colErr,
				});

				formAspect.registerField({
					name: col.identifier,
					control: el,
					wrapper: f,
					errorEl: colErr,
					validate(showEmptyError) {
						if (!showEmptyError && attrValues[col.identifier] === undefined) {
							return { valid: true };
						}
						const report = validateRowDraft(
							[col],
							{ content: "ok", attributes: attrValues },
							true,
						);
						const issue = report.issues.find((i) => i.field === col.identifier);
						return issue
							? { valid: false, message: localizeDomainErrorMessage(issue.message) }
							: { valid: true };
					},
				});
			}

			const footer = document.createElement("div");
			footer.className = "dialog-footer";
			const cancelBtn = document.createElement("button");
			cancelBtn.type = "button";
			cancelBtn.textContent = "취소";
			cancelBtn.addEventListener("click", () => dialog.close?.());
			const submitBtn = document.createElement("button");
			submitBtn.type = "submit";
			submitBtn.className = "primary";
			submitBtn.textContent = `'${activeTable.identifier}'에 저장`;
			footer.append(cancelBtn, submitBtn);

			form.append(errBanner, footer);

			formAspect.bindSubmit({
				submitBtn,
				validationFailedBanner: "붉게 표시된 필수 입력값을 채운 뒤 다시 시도해 주세요.",
				onError: (msg) => onError(msg),
				async run() {
					const input = {
						tableId: activeTable.id,
						tableIdentifier: activeTable.identifier,
						title: titleVal.trim() || null,
						content: contentVal.trim(),
						attributes: attrValues,
					};
					let createdId: string | null = null;
					if (authoring) {
						await authoring.execute({
							label: `Create row in ${activeTable.identifier}`,
							async execute() {
								const created = await client.createRow(input);
								createdId = created.id;
								return created;
							},
							async undo() {
								if (createdId) await client.deleteRow(createdId);
							},
						});
					} else {
						const created = await client.createRow(input);
						createdId = created.id;
					}
					dialog.close?.();
					await onCompleted(
						`'${activeTable.identifier}' 표에 새 항목이 저장되었습니다.`,
						activeTable.identifier,
					);
				},
			});
			dialog.append(form);

			if (
				typeof client.listKeyRules === "function" &&
				typeof client.allocateKey === "function" &&
				columnFieldHosts.length > 0
			) {
				const listRulesFn = client.listKeyRules;
				const allocateKeyFn = client.allocateKey;
				void listRulesFn({ targetTable: activeTable.identifier })
					.then((rules) => {
						if (myEpoch !== renderEpoch || !rules || rules.length === 0) {
							return;
						}
						for (const hostEntry of columnFieldHosts) {
							const matchedRule =
								rules.find(
									(r) =>
										r.targetTable === activeTable.identifier &&
										r.targetColumn === hostEntry.col.identifier,
								) ??
								(hostEntry.col.config.role === "slug"
									? rules.find(
											(r) =>
												r.targetTable === activeTable.identifier &&
												!r.targetColumn,
										)
									: undefined);
							if (!matchedRule) continue;

							const bar = document.createElement("div");
							bar.className = "key-auto-issue-bar";

							const issueBtn = document.createElement("button");
							issueBtn.type = "button";
							issueBtn.className = "key-auto-issue-btn";
							issueBtn.textContent = "자동 채번";

							const ruleBadge = document.createElement("span");
							ruleBadge.className = "badge badge--muted mono";
							ruleBadge.textContent = `${matchedRule.ruleCode} (${matchedRule.prefix})`;

							const feedback = document.createElement("small");
							feedback.className = "key-auto-issue-feedback";

							issueBtn.addEventListener("click", () => {
								issueBtn.disabled = true;
								feedback.textContent = "발급 중...";
								void allocateKeyFn({
									ruleCode: matchedRule.ruleCode,
									targetTable: activeTable.identifier,
									targetColumn: hostEntry.col.identifier,
								})
									.then((allocated) => {
										const targetControl =
											hostEntry.control.tagName === "INPUT" ||
											hostEntry.control.tagName === "TEXTAREA"
												? (hostEntry.control as HTMLInputElement)
												: (hostEntry.control.querySelector(
														"input, textarea",
													) as HTMLInputElement | null);
										if (targetControl) {
											targetControl.value = allocated.issuedKey;
										}
										attrValues[hostEntry.col.identifier] = allocated.issuedKey;
										formAspect.validateField(hostEntry.col.identifier, false);
										feedback.textContent = `발급 완료: ${allocated.issuedKey}`;
									})
									.catch((err) => {
										const msg =
											err instanceof Error ? err.message : String(err);
										feedback.textContent = `채번 실패: ${msg}`;
									})
									.finally(() => {
										issueBtn.disabled = false;
									});
							});

							bar.append(issueBtn, ruleBadge, feedback);
							hostEntry.wrapper.insertBefore(bar, hostEntry.errorEl);
						}
					})
					.catch(() => {
						// Optional key rule discovery; silently skip when unconfigured.
					});
			}
			return;
		}

		if (activeMode === "memory") {
			const form = document.createElement("form");
			form.className = "form-grid";
			const errBanner = document.createElement("div");
			errBanner.className = "field-error-banner";
			const formAspect = createFormValidationAspect({ form, errorBanner: errBanner });

			const contentWrap = document.createElement("div");
			contentWrap.className = "form-field";
			const contentLbl = document.createElement("label");
			contentLbl.textContent = "기억 내용 *";
			const contentInput = document.createElement("textarea");
			contentInput.className = "field-input";
			contentInput.required = true;
			contentInput.placeholder = "사실, 아키텍처 결정사항 또는 관찰 내용을 입력하세요...";
			const contentErr = document.createElement("p");
			contentErr.className = "field-error";
			contentWrap.append(contentLbl, contentInput, contentErr);

			formAspect.registerField({
				name: "content",
				control: contentInput,
				wrapper: contentWrap,
				errorEl: contentErr,
				validate(showEmptyError) {
					const ok = contentInput.value.trim().length > 0;
					if (ok || !showEmptyError) return { valid: true };
					return { valid: false, message: "기억할 내용을 입력해 주세요." };
				},
			});

			const kindWrap = document.createElement("div");
			kindWrap.className = "form-field";
			const kindLbl = document.createElement("label");
			kindLbl.textContent = "메모리 유형";
			const kindSelect = document.createElement("select");
			for (const kind of ["semantic", "episodic", "procedural", "working"]) {
				const opt = document.createElement("option");
				opt.value = kind;
				opt.textContent = kind;
				kindSelect.append(opt);
			}
			kindWrap.append(kindLbl, kindSelect);

			const topicWrap = document.createElement("div");
			topicWrap.className = "form-field";
			const topicLbl = document.createElement("label");
			topicLbl.textContent = "토픽 경로";
			const topicInput = document.createElement("input");
			topicInput.placeholder = "예: architecture/ui";
			topicInput.value = "workspace/general";
			topicWrap.append(topicLbl, topicInput);

			const impWrap = document.createElement("div");
			impWrap.className = "form-field";
			const impLbl = document.createElement("label");
			impLbl.textContent = "중요도 (0.0 ~ 1.0)";
			const importanceInput = document.createElement("input");
			importanceInput.type = "number";
			importanceInput.step = "0.1";
			importanceInput.min = "0";
			importanceInput.max = "1";
			importanceInput.value = "0.8";
			impWrap.append(impLbl, importanceInput);

			const footer = document.createElement("div");
			footer.className = "dialog-footer";
			const cancelBtn = document.createElement("button");
			cancelBtn.type = "button";
			cancelBtn.textContent = "취소";
			cancelBtn.addEventListener("click", () => dialog.close?.());
			const submitBtn = document.createElement("button");
			submitBtn.type = "submit";
			submitBtn.className = "primary";
			submitBtn.textContent = "AI 메모리 저장";
			footer.append(cancelBtn, submitBtn);

			form.append(contentWrap, kindWrap, topicWrap, impWrap, errBanner, footer);
			formAspect.bindSubmit({
				submitBtn,
				validationFailedBanner: "내용이 비어 있어 저장할 수 없습니다.",
				onError: (msg) => onError(msg),
				async run() {
					const topicPath = topicInput.value
						.split("/")
						.map((s) => s.trim())
						.filter(Boolean);
					await client.remember({
						content: contentInput.value.trim(),
						kind: kindSelect.value as MemoryKind,
						topicPath,
						importance: Number(importanceInput.value) || 0.8,
					});
					dialog.close?.();
					await onCompleted("새 AI 메모리를 저장했습니다.", "ai_memories");
				},
			});
			dialog.append(form);
			return;
		}

		// Preset mode
		const presetWrap = document.createElement("div");
		presetWrap.className = "form-grid";
		for (const preset of PRESET_DESCRIPTIONS) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "preset-card-btn";
			const titleSpan = document.createElement("span");
			titleSpan.className = "preset-card-btn__title";
			titleSpan.textContent = preset.title;
			const descSpan = document.createElement("span");
			descSpan.className = "preset-card-btn__desc";
			descSpan.textContent = preset.desc;
			btn.append(titleSpan, descSpan);
			btn.addEventListener("click", async () => {
				try {
					await client.applyPreset(preset.id);
					dialog.close?.();
					await onCompleted(`'${preset.id}' 프리셋 블루프린트를 적용했습니다.`);
				} catch (error) {
					onError(
						localizeDomainErrorMessage(
							error instanceof Error ? error.message : String(error),
						),
					);
				}
			});
			presetWrap.append(btn);
		}
		dialog.append(presetWrap);
	};

	dialog.addEventListener("click", (event) => {
		if (event.target === dialog) dialog.close?.();
	});

	return {
		open(slice, initialMode = "row") {
			currentSlice = slice;
			activeMode = initialMode;
			renderDialog();
			if (typeof dialog.showModal === "function") dialog.showModal();
			else dialog.setAttribute("open", "true");
		},
		close() {
			dialog.close?.();
		},
		destroy() {
			dialog.remove();
		},
	};
}
