import type {
	ColumnReferenceCardinality,
	ColumnSemanticRole,
} from "@/domain/value-objects/ColumnConfig.js";
import type {
	IGraphPlatformClient,
	SchemaColumnDraft,
	ViewDataSlice,
} from "@/presentation/ui/contracts.js";

export interface SchemaBuilderController {
	open(slice: ViewDataSlice, mode?: "table" | "column"): void;
	close(): void;
	destroy(): void;
}

	const DATA_TYPES: Array<{ value: string; label: string }> = [
		{ value: "string", label: "글자 (string)" },
		{ value: "integer", label: "정수 숫자 (integer)" },
		{ value: "number", label: "소수 숫자 (number)" },
		{ value: "boolean", label: "예/아니오 (boolean)" },
		{ value: "date", label: "날짜 (date)" },
		{ value: "json", label: "목록/JSON (json)" },
	];
	const ROLES: Array<{ value: string; label: string }> = [
		{ value: "", label: "— 선택 안 함 —" },
		{ value: "title", label: "제목 (title)" },
		{ value: "status", label: "진행 상태 (status)" },
		{ value: "category", label: "분류 (category)" },
		{ value: "priority", label: "중요도 순위 (priority)" },
		{ value: "metric", label: "수치 점수 (metric)" },
		{ value: "tag", label: "태그 칩 (tag)" },
		{ value: "date", label: "날짜 (date)" },
		{ value: "reference", label: "다른 표 연결 (FK)" },
		{ value: "owner", label: "담당자 (owner)" },
		{ value: "slug", label: "짧은 영문 ID (slug)" },
		{ value: "summary", label: "요약 (summary)" },
		{ value: "body", label: "본문 설명 (body)" },
	];

/**
 * @doc [[StudioSelfDocSpec#REQ-DOC-003]]
 * @responsibility 코드 없이 새 테이블·컬럼·선언적 FK와 컬럼 설명(description)을 함께 정의하는 모달 빌더
 */
export function mountSchemaBuilderDialog(
	host: HTMLElement,
	client: IGraphPlatformClient,
	onCompleted: (message: string, selectTableIdentifier?: string) => Promise<void>,
	onError: (message: string) => void,
): SchemaBuilderController {
	const dialog = document.createElement("dialog");
	dialog.className = "platform-dialog schema-builder-dialog";
	dialog.setAttribute("aria-label", "Schema & Foreign Key Builder");
	host.append(dialog);

	let activeMode: "table" | "column" = "table";
	let currentSlice: ViewDataSlice | null = null;
	let columnDrafts: SchemaColumnDraft[] = [
		{ identifier: "status", typeIdentifier: "string", role: "status", isRequired: true, enumValues: ["draft", "active"] },
	];

	const renderColumnEditorRow = (
		draft: SchemaColumnDraft,
		index: number,
		targetTables: string[],
		onRemove?: () => void,
	): HTMLElement => {
		const card = document.createElement("div");
		card.className = "schema-col-card";

		const topBar = document.createElement("div");
		topBar.className = "schema-col-card__top";
		const cardNum = document.createElement("strong");
		cardNum.style.fontSize = "0.82rem";
		cardNum.textContent = `칸 #${index + 1}`;
		topBar.append(cardNum);

		const rightControls = document.createElement("div");
		rightControls.className = "chip-list";
		const reqLbl = document.createElement("label");
		reqLbl.className = "graph-toggle";
		const reqCheck = document.createElement("input");
		reqCheck.type = "checkbox";
		reqCheck.checked = Boolean(draft.isRequired);
		reqCheck.setAttribute("aria-label", `Column ${index + 1} required`);
		reqCheck.addEventListener("change", () => {
			draft.isRequired = reqCheck.checked;
		});
		reqLbl.append(reqCheck, "꼭 입력 (필수)");
		rightControls.append(reqLbl);

		if (onRemove) {
			const rmBtn = document.createElement("button");
			rmBtn.type = "button";
			rmBtn.className = "danger";
			rmBtn.textContent = "삭제";
			rmBtn.addEventListener("click", onRemove);
			rightControls.append(rmBtn);
		}
		topBar.append(rightControls);

		const grid = document.createElement("div");
		grid.className = "schema-col-card__grid";

		const wrapField = (labelText: string, control: HTMLElement): HTMLElement => {
			const f = document.createElement("div");
			f.className = "form-field";
			const l = document.createElement("label");
			l.textContent = labelText;
			f.append(l, control);
			return f;
		};

		const idInput = document.createElement("input");
		idInput.placeholder = "예: status 또는 component_id";
		idInput.value = draft.identifier;
		idInput.setAttribute("aria-label", `Column ${index + 1} identifier`);
		idInput.addEventListener("input", () => {
			draft.identifier = idInput.value.trim();
		});

		const typeSelect = document.createElement("select");
		typeSelect.setAttribute("aria-label", `Column ${index + 1} type`);
		for (const t of DATA_TYPES) {
			const opt = document.createElement("option");
			opt.value = t.value;
			opt.textContent = t.label;
			if (draft.typeIdentifier === t.value) opt.selected = true;
			typeSelect.append(opt);
		}
		typeSelect.addEventListener("change", () => {
			draft.typeIdentifier = typeSelect.value;
		});

		const roleSelect = document.createElement("select");
		roleSelect.setAttribute("aria-label", `Column ${index + 1} role`);
		for (const r of ROLES) {
			const opt = document.createElement("option");
			opt.value = r.value;
			opt.textContent = r.label;
			if ((draft.role ?? "") === r.value) opt.selected = true;
			roleSelect.append(opt);
		}
		roleSelect.addEventListener("change", () => {
			draft.role = (roleSelect.value || undefined) as ColumnSemanticRole | undefined;
		});

		const enumInput = document.createElement("input");
		enumInput.placeholder = "예: 준비중,진행중,완료";
		enumInput.value = (draft.enumValues ?? []).join(",");
		enumInput.setAttribute("aria-label", `Column ${index + 1} enum values`);
		enumInput.addEventListener("input", () => {
			const parsed = enumInput.value
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			draft.enumValues = parsed.length > 0 ? parsed : undefined;
		});

		const colDescInput = document.createElement("input");
		colDescInput.placeholder = "예: 현재 진행 상태를 선택하세요";
		colDescInput.value = draft.description ?? "";
		colDescInput.setAttribute("aria-label", `Column ${index + 1} description`);
		colDescInput.addEventListener("input", () => {
			draft.description = colDescInput.value.trim() || undefined;
		});

		const fkSelect = document.createElement("select");
		fkSelect.setAttribute("aria-label", `Column ${index + 1} FK target table`);
		const noFkOpt = document.createElement("option");
		noFkOpt.value = "";
		noFkOpt.textContent = "— 연결 안 함 —";
		fkSelect.append(noFkOpt);
		for (const tbl of targetTables) {
			const opt = document.createElement("option");
			opt.value = tbl;
			opt.textContent = `FK -> ${tbl}`;
			if (draft.reference?.targetTable === tbl) opt.selected = true;
			fkSelect.append(opt);
		}

		const cardSelect = document.createElement("select");
		cardSelect.setAttribute("aria-label", `Column ${index + 1} FK cardinality`);
		for (const c of ["N:1", "1:1", "1:N", "N:M"] as const) {
			const opt = document.createElement("option");
			opt.value = c;
			opt.textContent = c;
			if ((draft.reference?.cardinality ?? "N:1") === c) opt.selected = true;
			cardSelect.append(opt);
		}
		cardSelect.disabled = !draft.reference?.targetTable;

		fkSelect.addEventListener("change", () => {
			const tgt = fkSelect.value.trim();
			if (tgt) {
				draft.role = "reference";
				roleSelect.value = "reference";
				draft.reference = {
					targetTable: tgt,
					cardinality: cardSelect.value as ColumnReferenceCardinality,
					syncRelation: true,
				};
				cardSelect.disabled = false;
			} else {
				delete draft.reference;
				cardSelect.disabled = true;
			}
		});
		cardSelect.addEventListener("change", () => {
			if (draft.reference) {
				draft.reference.cardinality = cardSelect.value as ColumnReferenceCardinality;
			}
		});

		grid.append(
			wrapField("칸 이름 *", idInput),
			wrapField("입력 종류", typeSelect),
			wrapField("성격 (역할)", roleSelect),
			wrapField("선택 보기 (쉼표로 구분)", enumInput),
			wrapField("다른 표 연결 (외래 키 / FK)", fkSelect),
			wrapField("연결 방식", cardSelect),
		);
		const colDescWrap = wrapField(
			"이 칸의 설명 (사용자 도움말)",
			colDescInput,
		);
		colDescWrap.className = "form-field schema-col-card__desc";
		card.append(topBar, grid, colDescWrap);
		return card;
	};

	const renderDialog = (): void => {
		dialog.replaceChildren();
		const slice = currentSlice;
		if (!slice) return;

		const top = document.createElement("div");
		top.className = "inspector-header";
		const heading = document.createElement("h2");
		heading.textContent = "새 표 & 연결 만들기 (Schema & Foreign Key Builder)";
		const closeBtn = document.createElement("button");
		closeBtn.type = "button";
		closeBtn.textContent = "닫기";
		closeBtn.addEventListener("click", () => dialog.close());
		top.append(heading, closeBtn);
		dialog.append(top);

		const intro = document.createElement("p");
		intro.className = "muted";
		intro.style.fontSize = "0.82rem";
		intro.style.margin = "0.35rem 0 0.55rem";
		intro.textContent =
			"엑셀 표를 만들듯 표 이름과 칸(컬럼)을 정하세요. '다른 표 연결(FK)'을 고르면 관계 지도에 선이 자동으로 그려집니다.";
		dialog.append(intro);

		const modeTabs = document.createElement("div");
		modeTabs.className = "chip-list";
		modeTabs.style.marginBlock = "0.5rem";
		const modes: Array<{ id: "table" | "column"; label: string }> = [
			{ id: "table", label: "새 표 만들기" },
			{
				id: "column",
				label: `지금 표('${slice.table?.identifier ?? "없음"}')에 칸 추가`,
			},
		];
		for (const m of modes) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.setAttribute("aria-pressed", activeMode === m.id ? "true" : "false");
			btn.textContent = m.label;
			btn.addEventListener("click", () => {
				activeMode = m.id;
				if (activeMode === "column") {
					columnDrafts = [{ identifier: "", typeIdentifier: "string" }];
				} else if (columnDrafts.length === 0) {
					columnDrafts = [
						{ identifier: "status", typeIdentifier: "string", role: "status", isRequired: true },
					];
				}
				renderDialog();
			});
			modeTabs.append(btn);
		}
		dialog.append(modeTabs);

		const availableTargets = slice.tables
			.map((t) => t.identifier)
			.filter((id) => id !== "ui_views");

		if (activeMode === "table") {
			const form = document.createElement("form");
			form.className = "form-grid";
			let tableIdent = "";
			let tableDesc = "";

			const identField = document.createElement("div");
			identField.className = "form-field";
			const identLbl = document.createElement("label");
			identLbl.textContent = "표 이름 (영문·숫자·밑줄) *";
			const identInput = document.createElement("input");
			identInput.required = true;
			identInput.placeholder = "e.g. service_deployments";
			identInput.addEventListener("input", () => {
				tableIdent = identInput.value.trim();
			});
			identField.append(identLbl, identInput);

			const descField = document.createElement("div");
			descField.className = "form-field";
			const descLbl = document.createElement("label");
			descLbl.textContent = "설명 (무엇을 저장하는 표인가요?)";
			const descInput = document.createElement("input");
			descInput.placeholder = "예: 공부할 숙제와 참고 자료를 모아두는 표";
			descInput.addEventListener("input", () => {
				tableDesc = descInput.value.trim();
			});
			descField.append(descLbl, descInput);

			const colsHeading = document.createElement("div");
			colsHeading.className = "rail-section-title";
			colsHeading.textContent = "칸 (컬럼) 및 다른 표 연결(FK) 설정";

			const colsHost = document.createElement("div");
			colsHost.className = "schema-cols-list";
			const rebuildRows = (): void => {
				colsHost.replaceChildren();
				columnDrafts.forEach((draft, idx) => {
					colsHost.append(
						renderColumnEditorRow(
							draft,
							idx,
							availableTargets,
							columnDrafts.length > 1
								? () => {
										columnDrafts.splice(idx, 1);
										rebuildRows();
									}
								: undefined,
						),
					);
				});
			};
			rebuildRows();

			const btnRow = document.createElement("div");
			btnRow.className = "chip-list";
			const addColBtn = document.createElement("button");
			addColBtn.type = "button";
			addColBtn.textContent = "+ Add Column";
			addColBtn.addEventListener("click", () => {
				columnDrafts.push({ identifier: "", typeIdentifier: "string" });
				rebuildRows();
			});

			const sampleBtn = document.createElement("button");
			sampleBtn.type = "button";
			sampleBtn.className = "ghost";
			sampleBtn.textContent = "예시 채우기 (할일 표)";
			sampleBtn.addEventListener("click", () => {
				const uniqueId = `study_tasks_${String(Date.now()).slice(-3)}`;
				const fkTarget = availableTargets[0];
				tableIdent = uniqueId;
				tableDesc = "오늘 해야 할 공부와 관련 주제를 연결해 두는 예시 표";
				identInput.value = tableIdent;
				descInput.value = tableDesc;
				columnDrafts = [
					{
						identifier: "status",
						typeIdentifier: "string",
						role: "status",
						isRequired: true,
						enumValues: ["할일", "진행중", "완료"],
					},
					{
						identifier: "priority",
						typeIdentifier: "integer",
						role: "priority",
					},
					...(fkTarget
						? [
								{
									identifier: "linked_item_id",
									typeIdentifier: "string",
									role: "reference" as const,
									reference: {
										targetTable: fkTarget,
										cardinality: "N:1" as const,
										syncRelation: true,
									},
								},
							]
						: []),
				];
				rebuildRows();
			});
			btnRow.append(addColBtn, sampleBtn);

			const errMsg = document.createElement("p");
			errMsg.className = "field-error";

			const submitBtn = document.createElement("button");
			submitBtn.type = "submit";
			submitBtn.className = "primary";
			submitBtn.textContent = "Create Schema Table";

			form.append(
				identField,
				descField,
				colsHeading,
				colsHost,
				btnRow,
				errMsg,
				submitBtn,
			);

			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				if (!tableIdent) {
					errMsg.textContent = "Table identifier is required.";
					return;
				}
				const validCols = columnDrafts.filter((c) => c.identifier.trim().length > 0);
				if (!client.createTableSchema) {
					errMsg.textContent = "This client adapter does not support schema creation.";
					return;
				}
				try {
					submitBtn.disabled = true;
					await client.createTableSchema({
						identifier: tableIdent,
						description: tableDesc || undefined,
						columns: validCols,
					});
					dialog.close();
					await onCompleted(
						`Created table schema '${tableIdent}' with ${validCols.length} column(s).`,
						tableIdent,
					);
				} catch (err) {
					errMsg.textContent = err instanceof Error ? err.message : String(err);
					onError(errMsg.textContent);
				} finally {
					submitBtn.disabled = false;
				}
			});
			dialog.append(form);
			return;
		}

		// Column / FK addition to active table
		if (!slice.table) {
			const warn = document.createElement("p");
			warn.className = "muted";
			warn.textContent = "Select a table first to add a column or foreign key.";
			dialog.append(warn);
			return;
		}
		const activeTable = slice.table;
		const draft = columnDrafts[0] ?? {
			identifier: "",
			typeIdentifier: "string",
		};
		columnDrafts = [draft];

		const form = document.createElement("form");
		form.className = "form-grid";
		form.append(
			renderColumnEditorRow(
				draft,
				0,
				availableTargets.filter((t) => t !== activeTable.identifier),
			),
		);
		const errMsg = document.createElement("p");
		errMsg.className = "field-error";
		const submitBtn = document.createElement("button");
		submitBtn.type = "submit";
		submitBtn.className = "primary";
		submitBtn.textContent = `Add Column to ${activeTable.identifier}`;
		form.append(errMsg, submitBtn);

		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			if (!draft.identifier.trim()) {
				errMsg.textContent = "Column identifier is required.";
				return;
			}
			if (!client.addColumnToTable) {
				errMsg.textContent = "This client adapter does not support column creation.";
				return;
			}
			try {
				submitBtn.disabled = true;
				await client.addColumnToTable(
					activeTable.id,
					activeTable.identifier,
					draft,
				);
				dialog.close();
				await onCompleted(
					`Added column '${draft.identifier}' to '${activeTable.identifier}'.`,
					activeTable.identifier,
				);
			} catch (err) {
				errMsg.textContent = err instanceof Error ? err.message : String(err);
				onError(errMsg.textContent);
			} finally {
				submitBtn.disabled = false;
			}
		});
		dialog.append(form);
	};

	return {
		open(slice, mode = "table") {
			currentSlice = slice;
			activeMode = mode;
			columnDrafts =
				mode === "column"
					? [{ identifier: "", typeIdentifier: "string" }]
					: [
							{
								identifier: "status",
								typeIdentifier: "string",
								role: "status",
								isRequired: true,
								enumValues: ["draft", "active"],
							},
						];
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
