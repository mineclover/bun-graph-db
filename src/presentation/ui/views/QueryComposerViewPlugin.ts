import {
	createUiIcon,
	createViewGuideBanner,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type { FieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import type {
	AutoQueryTemplateSummary,
	GraphQLRunResult,
	IGraphPlatformClient,
	IVisualizationPlugin,
	ViewDataSlice,
	ViewIntent,
} from "@/presentation/ui/contracts.js";

export interface QueryComposerPluginOptions {
	client?: IGraphPlatformClient;
	editors: FieldEditorRegistry;
}

/**
 * @doc [[SchemaFkGraphologySpec#REQ-QUERY-001]]
 * @responsibility 테이블 스키마·컬럼 설명·FK 후보로 GraphQL 템플릿과 입력 폼을 자동 완성해 실행하는 간편 입력 뷰
 */
export function createQueryComposerViewPlugin(
	options: QueryComposerPluginOptions,
): IVisualizationPlugin {
	let root: HTMLElement | null = null;
	let emit: (intent: ViewIntent) => void = () => {};
	let activeTableId: string | null = null;
	let selectedTemplateId: string | null = null;
	let queryText = "";
	let variablesText = "{}";
	let lastResult: GraphQLRunResult | null = null;
	let runError: string | null = null;
	let isRunning = false;

	const pickDefaultTemplate = (
		templates: readonly AutoQueryTemplateSummary[],
	): AutoQueryTemplateSummary | undefined => {
		if (selectedTemplateId) {
			const found = templates.find((t) => t.identifier === selectedTemplateId);
			if (found) return found;
		}
		return (
			templates.find((t) => t.identifier.startsWith("auto-create-")) ??
			templates[0]
		);
	};

	const render = (slice: ViewDataSlice): void => {
		if (!root) return;
		root.replaceChildren();

		if (!slice.table) {
			const msg = document.createElement("p");
			msg.className = "muted";
			msg.textContent = "왼쪽 '내 표 목록'에서 표를 고르거나 '+ Table'로 새 표를 만들어 주세요.";
			root.append(msg);
			return;
		}
		const activeTable = slice.table;

		root.append(
			createViewGuideBanner({
				icon: "query",
				title: "간편 입력 — API 코드를 직접 쓰지 않아도 데이터가 자동으로 저장·조회됩니다",
				description:
					"① 아래에서 할 일을 고르고 ② 빈칸을 채운 다음 ③ '바로 실행' 버튼을 누르세요. 다른 표와 연결(FK)을 고르면 그래프 선이 자동으로 이어집니다.",
				actionLabel: "표에서 데이터 보기",
				onAction: () => emit({ type: "refresh" }),
			}),
		);

		const templates = slice.autoTemplates ?? [];
		if (slice.table.id !== activeTableId) {
			activeTableId = slice.table.id;
			selectedTemplateId = null;
			lastResult = null;
			runError = null;
			const first = pickDefaultTemplate(templates);
			if (first) {
				selectedTemplateId = first.identifier;
				queryText = first.query;
				variablesText = JSON.stringify(first.defaultVariables ?? {}, null, 2);
			}
		} else if (!queryText && templates.length > 0) {
			const first = pickDefaultTemplate(templates);
			if (first) {
				selectedTemplateId = first.identifier;
				queryText = first.query;
				variablesText = JSON.stringify(first.defaultVariables ?? {}, null, 2);
			}
		}

		// Step 1: 3 Beginner-friendly Action Cards
		const chooseTpl = (tpl: AutoQueryTemplateSummary): void => {
			selectedTemplateId = tpl.identifier;
			queryText = tpl.query;
			variablesText = JSON.stringify(tpl.defaultVariables ?? {}, null, 2);
			render(slice);
		};

		if (templates.length > 0) {
			const actionTabs = document.createElement("div");
			actionTabs.className = "query-action-tabs";
			const friendlyMeta = (tpl: AutoQueryTemplateSummary): { title: string; sub: string } => {
				if (tpl.identifier.startsWith("auto-create-")) {
					return {
						title: "1. 새 데이터 넣기",
						sub: `'${activeTable.identifier}' 표에 새 항목 추가`,
					};
				}
				if (tpl.identifier.startsWith("auto-search-")) {
					return {
						title: "2. 저장된 데이터 보기",
						sub: "표에 들어 있는 모든 항목 불러오기",
					};
				}
				if (tpl.identifier.startsWith("auto-schema-")) {
					return {
						title: "3. 표 구조 살펴보기",
						sub: "이 표의 칸과 타입 정보 확인하기",
					};
				}
				return {
					title: tpl.name || tpl.identifier,
					sub: tpl.operationType === "mutation" ? "데이터 변경" : "데이터 조회",
				};
			};
			for (const tpl of templates.slice(0, 3)) {
				const meta = friendlyMeta(tpl);
				const pill = document.createElement("button");
				pill.type = "button";
				pill.className = "query-action-pill";
				pill.setAttribute(
					"aria-pressed",
					tpl.identifier === selectedTemplateId ? "true" : "false",
				);
				const tSpan = document.createElement("span");
				tSpan.className = "query-action-pill__title";
				tSpan.textContent = meta.title;
				const sSpan = document.createElement("span");
				sSpan.className = "query-action-pill__sub";
				sSpan.textContent = meta.sub;
				pill.append(tSpan, sSpan);
				pill.addEventListener("click", () => chooseTpl(tpl));
				actionTabs.append(pill);
			}
			root.append(actionTabs);
		}

		// Toolbar
		const toolbar = document.createElement("div");
		toolbar.className = "board-controls";

		const tplGroup = document.createElement("div");
		tplGroup.className = "chip-list";
		const tplLabel = document.createElement("label");
		tplLabel.className = "muted";
		tplLabel.textContent = "선택된 작업:";
		const tplSelect = document.createElement("select");
		tplSelect.className = "graph-select";
		tplSelect.setAttribute("aria-label", "Auto-completed GraphQL template");

		for (const tpl of templates) {
			const opt = document.createElement("option");
			opt.value = tpl.identifier;
			opt.textContent = `${tpl.operationType.toUpperCase()} · ${tpl.identifier}`;
			if (tpl.identifier === selectedTemplateId) opt.selected = true;
			tplSelect.append(opt);
		}
		tplSelect.addEventListener("change", () => {
			selectedTemplateId = tplSelect.value;
			const chosen = templates.find((t) => t.identifier === selectedTemplateId);
			if (chosen) chooseTpl(chosen);
		});
		tplGroup.append(tplLabel, tplSelect);

		const actionGroup = document.createElement("div");
		actionGroup.className = "chip-list";
		const schemaBtn = document.createElement("button");
		schemaBtn.type = "button";
		schemaBtn.textContent = "+ 칸 / 연결(FK) 추가";
		schemaBtn.addEventListener("click", () =>
			emit({ type: "open-schema-builder", mode: "column" }),
		);

		const executeGraphQL = options.client?.executeGraphQL?.bind(options.client);
		const runBtn = document.createElement("button");
		runBtn.type = "button";
		runBtn.className = "primary";
		runBtn.append(
			createUiIcon("play") as unknown as Node,
			isRunning ? "실행 중..." : "바로 실행 (Run GraphQL)",
		);
		runBtn.disabled = isRunning || !executeGraphQL;
		runBtn.addEventListener("click", async () => {
			if (!executeGraphQL) return;
			let parsedVars: Record<string, unknown> = {};
			try {
				parsedVars = variablesText.trim()
					? (JSON.parse(variablesText) as Record<string, unknown>)
					: {};
			} catch (err) {
				runError = `Invalid variables JSON: ${err instanceof Error ? err.message : String(err)}`;
				render(slice);
				return;
			}
			isRunning = true;
			runError = null;
			render(slice);
			try {
				lastResult = await executeGraphQL(queryText, parsedVars);
				if (
					queryText.trimStart().startsWith("mutation") &&
					!(lastResult.errors && lastResult.errors.length > 0)
				) {
					emit({ type: "refresh" });
				}
			} catch (err) {
				runError = err instanceof Error ? err.message : String(err);
			} finally {
				isRunning = false;
				render(slice);
			}
		});

		actionGroup.append(schemaBtn, runBtn);
		toolbar.append(tplGroup, actionGroup);
		root.append(toolbar);

		// Schema-driven variable builder when creating a node
		const currentTpl = templates.find((t) => t.identifier === selectedTemplateId);
		if (currentTpl?.description) {
			const descP = document.createElement("p");
			descP.className = "muted";
			descP.style.fontSize = "0.78rem";
			descP.style.margin = "0 0 0.65rem";
			descP.textContent = currentTpl.description;
			root.append(descP);
		}

		let parsedVarObj: Record<string, unknown> = {};
		try {
			parsedVarObj = variablesText.trim()
				? (JSON.parse(variablesText) as Record<string, unknown>)
				: {};
		} catch {
			parsedVarObj = {};
		}

		const grid = document.createElement("div");
		grid.className = "query-composer-grid";

		// Left panel: Schema-driven input autofill (when input variable exists) + GraphQL/Variables editors
		const leftPane = document.createElement("div");
		leftPane.className = "form-grid";

		if (
			parsedVarObj.input &&
			typeof parsedVarObj.input === "object" &&
			!Array.isArray(parsedVarObj.input)
		) {
			const inputDraft = parsedVarObj.input as Record<string, unknown>;
			const isAttrArray = Array.isArray(inputDraft.attributes);
			const attrListDraft: Array<{ attributeId: string; value: string }> =
				isAttrArray
					? (inputDraft.attributes as Array<{
							attributeId: string;
							value: string;
						}>)
							.filter(
								(item) =>
									item &&
									typeof item === "object" &&
									typeof item.attributeId === "string",
							)
							.map((item) => ({
								attributeId: String(item.attributeId),
								value: item.value === undefined ? "" : String(item.value),
							}))
					: [];
			const attrDraft =
				!isAttrArray &&
				inputDraft.attributes &&
				typeof inputDraft.attributes === "object"
					? { ...(inputDraft.attributes as Record<string, unknown>) }
					: {};

			const syncVarsTextarea = (): void => {
				parsedVarObj.input = {
					...inputDraft,
					attributes: isAttrArray
						? attrListDraft.filter((item) => item.value !== "")
						: attrDraft,
				};
				variablesText = JSON.stringify(parsedVarObj, null, 2);
				varsTa.value = variablesText;
			};

			const formCard = document.createElement("div");
			formCard.className = "audit-card form-grid";
			const formTitle = document.createElement("div");
			formTitle.className = "rail-section-title";
			formTitle.textContent = `② 빈칸 채우기 (${activeTable.identifier} 표)`;
			formCard.append(formTitle);

			const titleField = document.createElement("div");
			titleField.className = "form-field";
			const titleLbl = document.createElement("label");
			titleLbl.textContent = "제목 (Title)";
			const titleInp = document.createElement("input");
			titleInp.value = String(inputDraft.title ?? "");
			titleInp.placeholder = "Node title...";
			titleInp.addEventListener("input", () => {
				inputDraft.title = titleInp.value;
				syncVarsTextarea();
			});
			titleField.append(titleLbl, titleInp);

			const contentField = document.createElement("div");
			contentField.className = "form-field";
			const contentLbl = document.createElement("label");
			contentLbl.textContent = "내용 * (Content · 필수)";
			const contentInp = document.createElement("input");
			contentInp.value = String(inputDraft.content ?? "");
			contentInp.placeholder = "Node body/content...";
			contentInp.addEventListener("input", () => {
				inputDraft.content = contentInp.value;
				syncVarsTextarea();
			});
			contentField.append(contentLbl, contentInp);

			formCard.append(titleField, contentField);

			for (const col of slice.columns) {
				const f = document.createElement("div");
				f.className = "form-field";
				const l = document.createElement("label");
				const fkNote = col.config.reference?.targetTable
					? ` ['${col.config.reference.targetTable}' 표에서 선택]`
					: "";
				l.textContent = `${col.name || col.identifier}${col.isRequired ? " * (필수)" : ""}${fkNote}`;
				const targetCandidates = col.config.reference?.targetTable
					? slice.referenceCandidatesByTable?.[col.config.reference.targetTable]
					: undefined;
				const currentAttrValue = isAttrArray
					? attrListDraft.find(
							(item) =>
								item.attributeId === col.id ||
								item.attributeId === col.identifier,
						)?.value
					: attrDraft[col.identifier];
				const spec = options.editors.resolve(col);
				const el = spec.renderEditor({
					column: col,
					value: currentAttrValue,
					referenceCandidates: targetCandidates,
					onChange(v) {
						if (isAttrArray) {
							const idx = attrListDraft.findIndex(
								(item) =>
									item.attributeId === col.id ||
									item.attributeId === col.identifier,
							);
							if (v === null || v === "") {
								if (idx >= 0) attrListDraft.splice(idx, 1);
							} else {
								const nextEntry = {
									attributeId: col.id,
									value: String(v),
								};
								if (idx >= 0) attrListDraft[idx] = nextEntry;
								else attrListDraft.push(nextEntry);
							}
						} else if (v === null || v === "") {
							delete attrDraft[col.identifier];
						} else {
							attrDraft[col.identifier] = v;
						}
						syncVarsTextarea();
					},
					onCommit() {
						syncVarsTextarea();
					},
				});
				f.append(l, el);
				if (col.description?.trim()) {
					const hint = document.createElement("small");
					hint.className = "field-hint";
					hint.textContent = col.description.trim();
					f.append(hint);
				}
				formCard.append(f);
			}
			leftPane.append(formCard);
		}

		const devDrawer = document.createElement("details");
		devDrawer.className = "dev-drawer";
		const devSummary = document.createElement("summary");
		devSummary.append(
			createUiIcon("code") as unknown as Node,
			" 자동 생성된 GraphQL 코드 · 변수 JSON 직접 보기 (고급)",
		);

		const queryLbl = document.createElement("label");
		queryLbl.className = "rail-section-title";
		queryLbl.style.marginTop = "0.5rem";
		queryLbl.textContent = "GraphQL Operation";
		const queryTa = document.createElement("textarea");
		queryTa.className = "field-input mono query-editor-textarea";
		queryTa.setAttribute("aria-label", "GraphQL query editor");
		queryTa.rows = 8;
		queryTa.value = queryText;
		queryTa.addEventListener("input", () => {
			queryText = queryTa.value;
		});

		const varsLbl = document.createElement("label");
		varsLbl.className = "rail-section-title";
		varsLbl.style.marginTop = "0.5rem";
		varsLbl.textContent = "Variables JSON";
		const varsTa = document.createElement("textarea");
		varsTa.className = "field-input mono query-editor-textarea";
		varsTa.setAttribute("aria-label", "GraphQL variables JSON");
		varsTa.rows = 6;
		varsTa.value = variablesText;
		varsTa.addEventListener("input", () => {
			variablesText = varsTa.value;
		});

		devDrawer.append(devSummary, queryLbl, queryTa, varsLbl, varsTa);
		leftPane.append(devDrawer);

		// Right panel: Human-friendly Result Card + Collapsible Raw JSON
		const rightPane = document.createElement("div");
		rightPane.className = "form-grid";
		const resTitle = document.createElement("div");
		resTitle.className = "rail-section-title";
		resTitle.textContent = lastResult
			? `③ 실행 결과 (${lastResult.elapsedMs}ms${lastResult.errors?.length ? " · 오류 있음" : " · 성공"})`
			: "③ 실행 결과";
		rightPane.append(resTitle);

		if (runError) {
			const errEl = document.createElement("div");
			errEl.className = "query-result-friendly is-err";
			errEl.append(
				createUiIcon("alert") as unknown as Node,
				` 실행 실패: ${runError}`,
			);
			rightPane.append(errEl);
		}

		const friendlyBox = document.createElement("div");
		const gqlData = (lastResult?.data ?? null) as Record<string, unknown> | null;
		const gqlErrors = lastResult?.errors;
		if (!lastResult) {
			friendlyBox.className = "query-result-friendly";
			friendlyBox.textContent =
				"아직 실행 전입니다. 왼쪽 빈칸을 채우고 파란색 '바로 실행' 버튼을 눌러보세요!";
		} else if (gqlErrors && gqlErrors.length > 0) {
			friendlyBox.className = "query-result-friendly is-err";
			friendlyBox.append(
				createUiIcon("alert") as unknown as Node,
				` 문제가 생겼어요: ${gqlErrors.map((e) => e.message).join(" / ")}`,
			);
		} else if (gqlData?.createNode) {
			const cn = gqlData.createNode as {
				success?: boolean;
				node?: { id?: string; title?: string; content?: string };
				errors?: Array<{ message: string }>;
			};
			if (cn.success) {
				friendlyBox.className = "query-result-friendly is-ok";
				const head = document.createElement("strong");
				head.append(
					createUiIcon("check") as unknown as Node,
					` 저장 완료! (#${cn.node?.id ?? ""} · ${cn.node?.title || "제목 없음"})`,
				);
				const body = document.createElement("div");
				body.className = "muted";
				body.style.fontSize = "0.82rem";
				body.textContent = `'${activeTable.identifier}' 표에 새 데이터가 저장되었고, 외래 키(FK) 연결선도 자동으로 그려졌습니다.`;
				const nextBtns = document.createElement("div");
				nextBtns.className = "chip-list";
				const jumpMapBtn = document.createElement("button");
				jumpMapBtn.type = "button";
				jumpMapBtn.append(
					createUiIcon("graph") as unknown as Node,
					"관계 지도에서 선 확인하기",
				);
				jumpMapBtn.addEventListener("click", () => {
					emit({
						type: "configure-diagram",
						mode: "erd",
						renderer: "graphology",
					});
				});
				nextBtns.append(jumpMapBtn);
				friendlyBox.append(head, body, nextBtns);
			} else {
				friendlyBox.className = "query-result-friendly is-err";
				friendlyBox.append(
					createUiIcon("alert") as unknown as Node,
					` 저장되지 않았습니다: ${(cn.errors ?? []).map((e) => e.message).join(", ") || "입력값을 확인해 주세요."}`,
				);
			}
		} else if (gqlData?.nodes || gqlData?.searchNodes) {
			const conn = (gqlData.nodes ?? gqlData.searchNodes) as {
				nodes?: Array<{ id: string; title?: string; content?: string }>;
				totalCount?: number;
			};
			const items = conn.nodes ?? [];
			friendlyBox.className = "query-result-friendly is-ok";
			const head = document.createElement("strong");
			head.append(
				createUiIcon("check") as unknown as Node,
				` 총 ${conn.totalCount ?? items.length}건의 데이터를 찾았어요`,
			);
			friendlyBox.append(head);
			const previewList = document.createElement("ul");
			previewList.className = "relation-list";
			for (const item of items.slice(0, 6)) {
				const li = document.createElement("li");
				li.className = "relation-item";
				li.textContent = `#${item.id} · ${item.title || "(제목 없음)"} — ${String(item.content ?? "").slice(0, 48)}`;
				previewList.append(li);
			}
			friendlyBox.append(previewList);
		} else {
			friendlyBox.className = "query-result-friendly is-ok";
			friendlyBox.append(
				createUiIcon("check") as unknown as Node,
				" 요청이 정상적으로 완료되었습니다. 아래 상세 결과에서 내용을 확인할 수 있어요.",
			);
		}
		rightPane.append(friendlyBox);

		const rawResDetails = document.createElement("details");
		rawResDetails.className = "dev-drawer";
		if (lastResult) rawResDetails.open = true;
		const rawResSummary = document.createElement("summary");
		rawResSummary.textContent = "서버 응답 원본 (JSON)";
		const resultPre = document.createElement("pre");
		resultPre.className = "raw-json query-result-pre";
		resultPre.textContent = lastResult
			? JSON.stringify(lastResult, null, 2)
			: "// 실행 결과가 여기에 표시됩니다.";
		rawResDetails.append(rawResSummary, resultPre);
		rightPane.append(rawResDetails);

		grid.append(leftPane, rightPane);
		root.append(grid);
	};

	return {
		id: "query",
		label: "간편 입력",
		supports(table) {
			return Boolean(table);
		},
		mount(container, onIntent) {
			root = container;
			emit = onIntent;
		},
		update(slice) {
			render(slice);
		},
		destroy() {
			activeTableId = null;
			selectedTemplateId = null;
			queryText = "";
			variablesText = "{}";
			lastResult = null;
			runError = null;
			root?.replaceChildren();
			root = null;
		},
	};
}
