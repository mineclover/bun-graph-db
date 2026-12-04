import { createFormValidationAspect } from "@/presentation/ui/aspects/FormValidationAspect.js";
import type { FieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import {
	decodeHtmlEntities,
	localizeDomainErrorMessage,
	validateRowDraft,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type {
	PlatformRow,
	ViewDataSlice,
	ViewIntent,
} from "@/presentation/ui/contracts.js";

export interface RightInspectorController {
	render(row: PlatformRow | null, slice: ViewDataSlice): void;
	destroy(): void;
}

export function mountRightInspectorDrawer(
	container: HTMLElement,
	editors: FieldEditorRegistry,
	onIntent: (intent: ViewIntent) => void,
	onClose: () => void,
): RightInspectorController {
	const render = (row: PlatformRow | null, slice: ViewDataSlice): void => {
		container.replaceChildren();
		if (!row) {
			container.hidden = true;
			return;
		}
		container.hidden = false;
		const isUserMode = (slice.uiAudience ?? "developer") === "user";
		const decodedRowTitle = decodeHtmlEntities(row.title ?? "");
		const decodedRowContent = decodeHtmlEntities(row.content ?? "");

		const header = document.createElement("div");
		header.className = "inspector-header";
		const heading = document.createElement("h2");
		if (isUserMode) {
			heading.textContent = decodedRowTitle.trim() || "항목 상세";
			const idChip = document.createElement("span");
			idChip.className = "badge badge--muted mono";
			idChip.style.marginInlineStart = "0.4rem";
			idChip.textContent = `#${row.id}`;
			heading.append(idChip);
		} else {
			heading.textContent = `Node #${row.id}`;
		}
		const closeBtn = document.createElement("button");
		closeBtn.type = "button";
		closeBtn.setAttribute("aria-label", "Close inspector");
		closeBtn.textContent = isUserMode ? "닫기" : "Close";
		closeBtn.addEventListener("click", onClose);
		header.append(heading, closeBtn);
		container.append(header);

		if (
			(row.breadcrumbs?.length ?? 0) > 0 ||
			(row.topicBreadcrumbs?.length ?? 0) > 0
		) {
			const crumbs = document.createElement("div");
			crumbs.className = "chip-list";
			for (const b of row.breadcrumbs ?? row.topicBreadcrumbs ?? []) {
				const chip = document.createElement("span");
				chip.className = "badge";
				chip.textContent = b.title || b.key || `#${b.id}`;
				crumbs.append(chip);
			}
			container.append(crumbs);
		}

		let titleDraft = decodedRowTitle;
		let contentDraft = decodedRowContent;
		const attrDraft: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(row.attributes ?? {})) {
			attrDraft[k] = typeof v === "string" ? decodeHtmlEntities(v) : v;
		}
		let isDirty = false;
		const saveBtn = document.createElement("button");
		saveBtn.type = "submit";
		saveBtn.className = "primary";
		saveBtn.textContent = "Save Changes";
		const markDirty = (): void => {
			if (isDirty) return;
			isDirty = true;
			saveBtn.textContent = "Save Changes *";
		};

		const form = document.createElement("form");
		form.className = "form-grid";
		const summaryBanner = document.createElement("div");
		summaryBanner.className = "field-error-banner";
		const formAspect = createFormValidationAspect({ form, errorBanner: summaryBanner });

		const errorHost = document.createElement("div");

		// Title field
		const titleWrap = document.createElement("div");
		titleWrap.className = "form-field";
		const titleLabel = document.createElement("label");
		titleLabel.htmlFor = `inspector-title-${row.id}`;
		titleLabel.textContent = isUserMode ? "제목" : "Title";
		const titleInput = document.createElement("input");
		titleInput.id = `inspector-title-${row.id}`;
		titleInput.className = "field-input";
		titleInput.value = titleDraft;
		titleInput.addEventListener("input", () => {
			titleDraft = titleInput.value;
			markDirty();
		});
		titleInput.addEventListener("keydown", (event) => {
			if (event.isComposing || event.keyCode === 229) return;
			if (event.key === "Enter") {
				event.preventDefault();
				commitPatch();
			}
		});
		titleWrap.append(titleLabel, titleInput);
		form.append(titleWrap);

		// Markdown content field
		const contentWrap = document.createElement("div");
		contentWrap.className = "form-field";
		const contentLabel = document.createElement("label");
		contentLabel.htmlFor = `inspector-content-${row.id}`;
		contentLabel.textContent = isUserMode ? "내용 *" : "Content (Markdown) *";
		const contentInput = document.createElement("textarea");
		contentInput.id = `inspector-content-${row.id}`;
		contentInput.className = "field-input";
		contentInput.value = contentDraft;
		const contentErrEl = document.createElement("p");
		contentErrEl.className = "field-error";
		contentInput.addEventListener("input", () => {
			contentDraft = contentInput.value;
			markDirty();
		});
		contentInput.addEventListener("keydown", (event) => {
			if (event.isComposing || event.keyCode === 229) return;
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				commitPatch();
			}
		});
		contentWrap.append(contentLabel, contentInput, contentErrEl);
		form.append(contentWrap);

		formAspect.registerField({
			name: "content",
			control: contentInput,
			wrapper: contentWrap,
			errorEl: contentErrEl,
			validate(showEmptyError) {
				if (contentDraft.trim().length > 0 || !showEmptyError) return { valid: true };
				return { valid: false, message: localizeDomainErrorMessage("Content cannot be empty") };
			},
		});

		// Schema-driven typed attribute editors
		const refCandidates = slice.rows.map((r) => ({
			id: r.id,
			label: `${r.title || r.content.slice(0, 28)} (#${r.id})`,
		}));

		for (const col of slice.columns) {
			const fieldWrap = document.createElement("div");
			fieldWrap.className = "form-field";
			const lbl = document.createElement("label");
			lbl.textContent = `${col.name || col.identifier}${col.isRequired ? " *" : ""}`;
			const spec = editors.resolve(col);
			const fkTarget = col.config.reference?.targetTable;
			const colCandidates =
				fkTarget && slice.referenceCandidatesByTable?.[fkTarget]
					? slice.referenceCandidatesByTable[fkTarget]
					: refCandidates;
			const errP = document.createElement("p");
			errP.className = "field-error";

			const inputEl = spec.renderEditor({
				column: col,
				value: attrDraft[col.identifier],
				referenceCandidates: colCandidates,
				onChange(next) {
					if (next === null || next === "") {
						delete attrDraft[col.identifier];
					} else {
						attrDraft[col.identifier] = next;
					}
					formAspect.validateField(col.identifier, false);
					markDirty();
				},
				onCommit() {},
			});
			fieldWrap.append(lbl, inputEl);
			if (col.description?.trim()) {
				const hint = document.createElement("small");
				hint.className = "field-hint";
				hint.textContent = col.description.trim();
				fieldWrap.append(hint);
			}
			fieldWrap.append(errP);
			errorHost.append(fieldWrap);

			formAspect.registerField({
				name: col.identifier,
				control: inputEl,
				wrapper: fieldWrap,
				errorEl: errP,
				validate(showEmptyError) {
					if (!showEmptyError && attrDraft[col.identifier] === undefined) {
						return { valid: true };
					}
					const report = validateRowDraft(
						[col],
						{ content: contentDraft, attributes: attrDraft },
						false,
					);
					const issue = report.issues.find((i) => i.field === col.identifier);
					return issue
						? { valid: false, message: localizeDomainErrorMessage(issue.message) }
						: { valid: true };
				},
			});
		}

		const commitPatch = (): void => {
			formAspect.setBanner("");
			const check = formAspect.validateAll(true);
			if (!check.valid) {
				formAspect.setBanner("붉게 표시된 입력값을 확인해 주세요.");
				return;
			}
			isDirty = false;
			saveBtn.textContent = "Save Changes";
			onIntent({
				type: "inline-update",
				nodeId: row.id,
				patch: {
					title: titleDraft.trim() || null,
					content: contentDraft.trim(),
					attributes: attrDraft,
				},
			});
		};

		form.append(errorHost, summaryBanner);

		formAspect.bindSubmit({
			validationFailedBanner: "붉게 표시된 입력값을 확인해 주세요.",
			async run() {
				isDirty = false;
				saveBtn.textContent = "Save Changes";
				onIntent({
					type: "inline-update",
					nodeId: row.id,
					patch: {
						title: titleDraft.trim() || null,
						content: contentDraft.trim(),
						attributes: attrDraft,
					},
				});
			},
		});

		const btnRow = document.createElement("div");
		btnRow.className = "chip-list";
		const delBtn = document.createElement("button");
		delBtn.type = "button";
		delBtn.className = "danger";
		delBtn.textContent = isUserMode ? "삭제" : "Delete Node";
		delBtn.addEventListener("click", () =>
			onIntent({ type: "delete-row", nodeId: row.id }),
		);
		btnRow.append(saveBtn, delBtn);
		form.append(btnRow);
		container.append(form);

		// Relation Composer
		const relSection = document.createElement("section");
		const relHeading = document.createElement("h3");
		relHeading.className = "rail-section-title";
		relHeading.textContent = "Relations";
		relSection.append(relHeading);

		const connected = slice.relations.filter(
			(rel) => rel.sourceNodeId === row.id || rel.targetNodeId === row.id,
		);
		const buildRelBody = (host: HTMLElement): void => {
			if (connected.length > 0) {
				const relList = document.createElement("ul");
				relList.className = "relation-list";
				for (const rel of connected) {
					const li = document.createElement("li");
					li.className = "relation-item";
					const isOutgoing = rel.sourceNodeId === row.id;
					const otherId = isOutgoing ? rel.targetNodeId : rel.sourceNodeId;
					const otherRow = slice.rows.find((r) => r.id === otherId);
					const otherLabel = otherRow?.title
						? decodeHtmlEntities(otherRow.title)
						: `#${otherId}`;
					const desc = document.createElement("span");
					desc.textContent = isOutgoing
						? `→ [${rel.relationType}] ${otherLabel}`
						: `← [${rel.relationType}] ${otherLabel}`;
					const rmBtn = document.createElement("button");
					rmBtn.type = "button";
					rmBtn.className = "danger";
					rmBtn.textContent = isUserMode ? "해제" : "Remove";
					rmBtn.addEventListener("click", () =>
						onIntent({ type: "delete-relation", relationId: rel.id }),
					);
					li.append(desc, rmBtn);
					relList.append(li);
				}
				host.append(relList);
			} else {
				const noneP = document.createElement("p");
				noneP.className = "muted";
				noneP.style.fontSize = "0.78rem";
				noneP.textContent = isUserMode
					? "아직 연결된 관계가 없습니다."
					: "No linked relations yet.";
				host.append(noneP);
			}

			const relForm = document.createElement("form");
			relForm.className = "form-grid";
			relForm.style.marginTop = "0.55rem";
			const relTypeInput = document.createElement("input");
			relTypeInput.placeholder = "relation type (e.g. dependsOn, parentOf)";
			relTypeInput.value = slice.relationTypes[0]?.identifier ?? "dependsOn";
			relTypeInput.setAttribute("list", `rel-types-${row.id}`);
			const datalist = document.createElement("datalist");
			datalist.id = `rel-types-${row.id}`;
			for (const rt of slice.relationTypes) {
				const opt = document.createElement("option");
				opt.value = rt.identifier;
				datalist.append(opt);
			}

			const targetSelect = document.createElement("select");
			targetSelect.setAttribute("aria-label", "Target node for relation");
			for (const cand of refCandidates) {
				if (cand.id === row.id) continue;
				const opt = document.createElement("option");
				opt.value = cand.id;
				opt.textContent = cand.label;
				targetSelect.append(opt);
			}

			const addRelBtn = document.createElement("button");
			addRelBtn.type = "submit";
			addRelBtn.textContent = isUserMode ? "+ 관계 연결" : "+ Link Relation";
			addRelBtn.disabled = targetSelect.options.length === 0;

			relForm.addEventListener("submit", (event) => {
				event.preventDefault();
				const relType = relTypeInput.value.trim();
				const targetId = targetSelect.value;
				if (!relType || !targetId) return;
				onIntent({
					type: "create-relation",
					sourceNodeId: row.id,
					targetNodeId: targetId,
					relationType: relType,
				});
			});
			relForm.append(relTypeInput, datalist, targetSelect, addRelBtn);
			host.append(relForm);
		};

		if (isUserMode) {
			const relDetails = document.createElement("details");
			relDetails.className = "dev-drawer";
			const relSummary = document.createElement("summary");
			relSummary.textContent = `연결된 관계 관리 (${connected.length})`;
			relDetails.append(relSummary);
			buildRelBody(relDetails);
			container.append(relDetails);
		} else {
			// Relation Composer
			const relSection = document.createElement("section");
			const relHeading = document.createElement("h3");
			relHeading.className = "rail-section-title";
			relHeading.textContent = "Relations";
			relSection.append(relHeading);
			buildRelBody(relSection);
			container.append(relSection);

			// Raw JSON details (Developer mode only)
			const details = document.createElement("details");
			const summary = document.createElement("summary");
			summary.textContent = "Raw Node JSON";
			const pre = document.createElement("pre");
			pre.className = "raw-json";
			pre.textContent = JSON.stringify(row, null, 2);
			details.append(summary, pre);
			container.append(details);
		}
	};

	return {
		render,
		destroy() {
			container.replaceChildren();
		},
	};
}
