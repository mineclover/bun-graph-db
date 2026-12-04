import type { TableColumnSummary } from "@/domain/value-objects/ColumnConfig.js";
import {
	createFriendlyEmptyState,
	createUiIcon,
	createViewGuideBanner,
	synthesizeTableDocDraft,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type {
	IVisualizationPlugin,
	PlatformDocCategory,
	PlatformTableDoc,
	PlatformTableSummary,
	ViewDataSlice,
	ViewIntent,
} from "@/presentation/ui/contracts.js";

const DOC_CATEGORIES: Array<{
	id: PlatformDocCategory;
	label: string;
	hint: string;
}> = [
	{ id: "usage", label: "사용법", hint: "처음 보는 사람이 데이터를 넣고 쓰는 방법" },
	{ id: "guide", label: "가이드", hint: "입력 규칙, 주의사항, 운영 기준" },
	{ id: "spec", label: "구조 명세", hint: "컬럼, 타입, 외래키(FK) 설계 의도" },
	{ id: "example", label: "예시", hint: "실제 입력 예시와 GraphQL 샘플" },
	{ id: "general", label: "일반 메모", hint: "자유로운 회의록, 변경 메모" },
];

function renderSafeMarkdownPreview(container: HTMLElement, markdown: string): void {
	container.textContent = "";
	const lines = markdown.split(/\r?\n/);
	let i = 0;
	while (i < lines.length) {
		const raw = lines[i] ?? "";
		const line = raw.trimEnd();
		if (!line.trim()) {
			i += 1;
			continue;
		}
		if (line.startsWith("```")) {
			const codeLines: string[] = [];
			i += 1;
			while (i < lines.length && !(lines[i] ?? "").startsWith("```")) {
				codeLines.push(lines[i] ?? "");
				i += 1;
			}
			i += 1;
			const pre = document.createElement("pre");
			pre.className = "docs-md-preview__code";
			pre.textContent = codeLines.join("\n");
			container.append(pre);
			continue;
		}
		if (line.startsWith("### ")) {
			const h = document.createElement("h4");
			h.textContent = line.slice(4);
			container.append(h);
			i += 1;
			continue;
		}
		if (line.startsWith("## ")) {
			const h = document.createElement("h3");
			h.textContent = line.slice(3);
			container.append(h);
			i += 1;
			continue;
		}
		if (line.startsWith("# ")) {
			const h = document.createElement("h2");
			h.textContent = line.slice(2);
			container.append(h);
			i += 1;
			continue;
		}
		if (line.startsWith("> ")) {
			const bq = document.createElement("blockquote");
			bq.textContent = line.slice(2);
			container.append(bq);
			i += 1;
			continue;
		}
		if (line.startsWith("|")) {
			const table = document.createElement("table");
			table.className = "docs-md-preview__table";
			let rowIdx = 0;
			while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
				const rowText = (lines[i] ?? "").trim();
				const cells = rowText
					.slice(1, rowText.endsWith("|") ? -1 : undefined)
					.split("|")
					.map((c) => c.trim());
				const isSeparator = cells.every((c) => /^:?-+:?$/.test(c));
				if (!isSeparator) {
					const tr = document.createElement("tr");
					for (const cell of cells) {
						const cellEl = document.createElement(rowIdx === 0 ? "th" : "td");
						cellEl.textContent = cell.replace(/`/g, "");
						tr.append(cellEl);
					}
					table.append(tr);
					rowIdx += 1;
				}
				i += 1;
			}
			container.append(table);
			continue;
		}
		if (line.startsWith("- ") || /^\d+\.\s/.test(line)) {
			const ordered = /^\d+\.\s/.test(line);
			const list = document.createElement(ordered ? "ol" : "ul");
			while (
				i < lines.length &&
				(ordered
					? /^\d+\.\s/.test((lines[i] ?? "").trim())
					: (lines[i] ?? "").trim().startsWith("- "))
			) {
				const itemText = (lines[i] ?? "")
					.trim()
					.replace(ordered ? /^\d+\.\s+/ : /^-\s+/, "");
				const li = document.createElement("li");
				li.textContent = itemText.replace(/\*\*/g, "").replace(/`/g, "");
				list.append(li);
				i += 1;
			}
			container.append(list);
			continue;
		}
		const p = document.createElement("p");
		p.textContent = line.replace(/\*\*/g, "").replace(/`/g, "");
		container.append(p);
		i += 1;
	}
}

/**
 * @doc [[StudioSelfDocSpec#REQ-DOC-001]]
 * @responsibility 테이블 한줄 소개, 컬럼/FK 사전, 5종 카테고리 버전 설명서 및 핸드북 .md 내보내기 허브
 * @invariants 테이블·컬럼 설명 저장 시 상단 컨텍스트 스트립, 표 보기, 간편 입력, 관계 지도에서 즉시 재사용된다
 */
export function createDocsViewPlugin(): IVisualizationPlugin {
	let containerEl: HTMLElement | null = null;
	let emit: ((intent: ViewIntent) => void) | null = null;
	let latestSlice: ViewDataSlice | null = null;

	let activeTableId: string | null = null;
	let activeCategory: PlatformDocCategory = "usage";
	let tableDescDraft = "";
	let tableDescDirty = false;
	const colDrafts = new Map<string, string>();
	const colDirty = new Set<string>();
	let docDraft = "";
	let docDraftDirty = false;
	let docDraftKey = "";

	function syncDrafts(slice: ViewDataSlice): void {
		const table = slice.table;
		if (!table) {
			activeTableId = null;
			return;
		}
		if (activeTableId !== table.id) {
			activeTableId = table.id;
			tableDescDraft = table.description ?? "";
			tableDescDirty = false;
			colDrafts.clear();
			colDirty.clear();
			docDraftDirty = false;
			docDraftKey = "";
		} else if (!tableDescDirty) {
			tableDescDraft = table.description ?? "";
		}

		for (const col of slice.columns) {
			if (!colDirty.has(col.id)) {
				colDrafts.set(col.id, col.description ?? "");
			}
		}

		const nextKey = `${table.id}:${activeCategory}`;
		const docs = slice.tableDocs ?? [];
		const activeDoc =
			docs.find((d) => d.category === activeCategory && d.isActive) ??
			docs.find((d) => d.category === activeCategory);
		if (docDraftKey !== nextKey) {
			docDraftKey = nextKey;
			docDraftDirty = false;
			docDraft =
				activeDoc?.content ??
				synthesizeTableDocDraft({
					table,
					columns: slice.columns,
					category: activeCategory,
					allTables: slice.tables,
				});
		} else if (!docDraftDirty && activeDoc) {
			docDraft = activeDoc.content;
		}
	}

	function computeCompleteness(
		table: PlatformTableSummary,
		columns: readonly TableColumnSummary[],
		docs: readonly PlatformTableDoc[],
	): {
		percent: number;
		hasTableDesc: boolean;
		explainedCols: number;
		totalCols: number;
		activeDocCategories: number;
	} {
		const hasTableDesc = Boolean(table.description?.trim());
		const totalCols = columns.length;
		const explainedCols = columns.filter((col) =>
			Boolean(col.description?.trim()),
		).length;
		const activeCatSet = new Set(
			docs.filter((d) => d.isActive).map((d) => d.category),
		);
		const tableScore = hasTableDesc ? 35 : 0;
		const colScore =
			totalCols === 0 ? 35 : Math.round((explainedCols / totalCols) * 35);
		const docScore = activeCatSet.size > 0 ? Math.min(30, 15 + activeCatSet.size * 5) : 0;
		return {
			percent: Math.min(100, tableScore + colScore + docScore),
			hasTableDesc,
			explainedCols,
			totalCols,
			activeDocCategories: activeCatSet.size,
		};
	}

	function render(): void {
		if (!containerEl || !latestSlice || !emit) return;
		const onIntent = emit;
		const slice = latestSlice;
		syncDrafts(slice);
		containerEl.textContent = "";
		containerEl.className = "docs-hub";

		if (!slice.table) {
			containerEl.append(
				createFriendlyEmptyState({
					title: "설명할 테이블을 선택하세요",
					description:
						"상단 또는 왼쪽 목록에서 테이블을 고르거나 새 테이블을 만들면 테이블 소개, 컬럼 사전, 상세 설명서를 관리할 수 있습니다.",
					actionLabel: "새 테이블 만들기",
					onAction: () =>
						onIntent({ type: "open-schema-builder", mode: "table" }),
				}),
			);
			return;
		}

		const table = slice.table;
		const docs = slice.tableDocs ?? [];
		const stats = computeCompleteness(table, slice.columns, docs);

		containerEl.append(
			createViewGuideBanner({
				icon: "docs",
				title: `'${table.identifier}' Self-Documentation 허브`,
				description:
					"내가 만든 테이블이 무슨 역할을 하고, 각 컬럼에 무엇을 넣어야 하는지 내 언어로 설명해 두고 버전별로 관리합니다.",
				actionLabel: "핸드북 .md 내보내기",
				onAction: () =>
					onIntent({
						type: "export-table-docs-markdown",
						tableIdentifier: table.identifier,
					}),
			}),
		);

		// Completeness Strip
		const meterCard = document.createElement("section");
		meterCard.className = "docs-hub__meter";
		const meterTop = document.createElement("div");
		meterTop.className = "docs-hub__meter-head";
		const meterTitle = document.createElement("strong");
		meterTitle.textContent = `설명 완성도 ${stats.percent}%`;
		const meterBadges = document.createElement("div");
		meterBadges.className = "docs-hub__meter-badges";

		const mkCheckPill = (label: string, ok: boolean) => {
			const pill = document.createElement("span");
			pill.className = `pill ${ok ? "docs-pill--ok" : "docs-pill--warn"}`;
			pill.textContent = label;
			return pill;
		};
		meterBadges.append(
			mkCheckPill(
				stats.hasTableDesc ? "테이블 소개 완료" : "테이블 소개 필요",
				stats.hasTableDesc,
			),
			mkCheckPill(
				`컬럼 사전 ${stats.explainedCols}/${stats.totalCols}`,
				stats.totalCols === 0 || stats.explainedCols === stats.totalCols,
			),
			mkCheckPill(
				`설명서 ${stats.activeDocCategories}/${DOC_CATEGORIES.length}종`,
				stats.activeDocCategories > 0,
			),
		);
		meterTop.append(meterTitle, meterBadges);
		const meterTrack = document.createElement("div");
		meterTrack.className = "docs-hub__meter-track";
		const meterFill = document.createElement("div");
		meterFill.className = "docs-hub__meter-fill";
		meterFill.style.width = `${stats.percent}%`;
		meterTrack.append(meterFill);
		meterCard.append(meterTop, meterTrack);
		containerEl.append(meterCard);

		// Grid for Table Summary + Column Dictionary
		const topGrid = document.createElement("div");
		topGrid.className = "docs-hub__grid";

		// Card 1: Table One-line Summary
		const summaryCard = document.createElement("section");
		summaryCard.className = "docs-hub__card";
		const summaryTitle = document.createElement("h3");
		summaryTitle.className = "docs-hub__card-title";
		summaryTitle.append(
			createUiIcon("docs") as unknown as Node,
			`1. 테이블 한줄 소개 (${table.identifier})`,
		);
		const summaryHint = document.createElement("p");
		summaryHint.className = "docs-hub__hint";
		summaryHint.textContent =
			"팀원이나 AI가 이 테이블의 목적을 바로 이해할 수 있도록 한두 문장으로 적어두세요.";
		const summaryMeta = document.createElement("div");
		summaryMeta.className = "docs-hub__meta-row";
		summaryMeta.textContent = `Table ID: ${table.id} · 컬럼 ${slice.columns.length}개 · 행 ${table.nodeCount}건`;

		const tableDescInput = document.createElement("textarea");
		tableDescInput.className = "docs-hub__textarea docs-hub__textarea--short";
		tableDescInput.rows = 3;
		tableDescInput.placeholder =
			"예: 배포된 서비스 환경과 연결된 스펙 컴포넌트 버전을 추적하는 운영 테이블";
		tableDescInput.value = tableDescDraft;
		tableDescInput.addEventListener("input", () => {
			tableDescDirty = true;
			tableDescDraft = tableDescInput.value;
		});

		const summaryActions = document.createElement("div");
		summaryActions.className = "docs-hub__actions";
		const saveTableDescBtn = document.createElement("button");
		saveTableDescBtn.type = "button";
		saveTableDescBtn.className = "primary";
		saveTableDescBtn.textContent = "테이블 설명 저장";
		saveTableDescBtn.addEventListener("click", () => {
			tableDescDirty = false;
			onIntent({
				type: "update-table-description",
				tableId: table.id,
				description: tableDescInput.value,
			});
		});
		summaryActions.append(saveTableDescBtn);
		summaryCard.append(
			summaryTitle,
			summaryMeta,
			summaryHint,
			tableDescInput,
			summaryActions,
		);

		// Card 2: Dependency Summary
		const depCard = document.createElement("section");
		depCard.className = "docs-hub__card";
		const depTitle = document.createElement("h3");
		depTitle.className = "docs-hub__card-title";
		depTitle.append(
			createUiIcon("link") as unknown as Node,
			"2. 테이블 연결 구조 (외래키 / 의존성)",
		);
		const fkCols = slice.columns.filter((col) =>
			Boolean(col.config?.reference?.targetTable),
		);
		const schemaEdges =
			slice.schemaGraphology?.edges ??
			(slice.diagram?.graphology?.attributes.mode === "schema"
				? slice.diagram.graphology.edges
				: []);
		const incomingEdges = schemaEdges.filter(
			(edge) =>
				edge.attributes.target === table.identifier ||
				edge.target === table.identifier,
		);

		const depList = document.createElement("div");
		depList.className = "docs-hub__dep-list";
		if (fkCols.length === 0 && incomingEdges.length === 0) {
			const emptyDep = document.createElement("p");
			emptyDep.className = "docs-hub__hint";
			emptyDep.textContent =
				"아직 다른 테이블과 연결된 외래키(FK)가 없습니다. '+ 새 컬럼'에서 참조(FK) 컬럼을 추가해 테이블을 연결할 수 있습니다.";
			depList.append(emptyDep);
		} else {
			for (const col of fkCols) {
				const row = document.createElement("div");
				row.className = "docs-hub__dep-item";
				const targetTable = col.config?.reference?.targetTable ?? "";
				const relType = col.config?.reference?.relationType ?? "references";
				const strong = document.createElement("strong");
				strong.textContent = `${col.identifier} -> ${targetTable}`;
				const desc = document.createElement("span");
				desc.textContent = `관계: ${relType} · ${col.description?.trim() || "외래키 참조"}`;
				row.append(strong, desc);
				if (targetTable) {
					const jumpBtn = document.createElement("button");
					jumpBtn.type = "button";
					jumpBtn.textContent = `${targetTable} 보기`;
					jumpBtn.addEventListener("click", () =>
						onIntent({ type: "select-table", tableIdentifier: targetTable }),
					);
					row.append(jumpBtn);
				}
				depList.append(row);
			}
			for (const edge of incomingEdges) {
				const srcTable = String(edge.attributes.source ?? edge.source);
				if (srcTable === table.identifier) continue;
				const row = document.createElement("div");
				row.className = "docs-hub__dep-item";
				const strong = document.createElement("strong");
				strong.textContent = `${srcTable} -> ${table.identifier}`;
				const desc = document.createElement("span");
				desc.textContent = `역참조 (${edge.attributes.relationType ?? "references"})`;
				const jumpBtn = document.createElement("button");
				jumpBtn.type = "button";
				jumpBtn.textContent = `${srcTable} 보기`;
				jumpBtn.addEventListener("click", () =>
					onIntent({ type: "select-table", tableIdentifier: srcTable }),
				);
				row.append(strong, desc, jumpBtn);
				depList.append(row);
			}
		}
		depCard.append(depTitle, depList);

		topGrid.append(summaryCard, depCard);
		containerEl.append(topGrid);

		// Card 3: Column Dictionary
		const colCard = document.createElement("section");
		colCard.className = "docs-hub__card";
		const colHead = document.createElement("div");
		colHead.className = "docs-hub__section-head";
		const colTitle = document.createElement("h3");
		colTitle.className = "docs-hub__card-title";
		colTitle.append(
			createUiIcon("table") as unknown as Node,
			`3. 컬럼 사전 (${slice.columns.length}개)`,
		);
		const addColBtn = document.createElement("button");
		addColBtn.type = "button";
		addColBtn.textContent = "+ 새 컬럼 추가";
		addColBtn.addEventListener("click", () =>
			onIntent({ type: "open-schema-builder", mode: "column" }),
		);
		colHead.append(colTitle, addColBtn);

		const colHint = document.createElement("p");
		colHint.className = "docs-hub__hint";
		colHint.textContent =
			"각 컬럼의 설명을 저장하면 '간편 입력' 폼과 표 헤더에 도움말로 바로 표시됩니다.";
		colCard.append(colHead, colHint);

		if (slice.columns.length === 0) {
			const emptyCols = document.createElement("p");
			emptyCols.className = "docs-hub__hint";
			emptyCols.textContent = "등록된 사용자 컬럼이 아직 없습니다.";
			colCard.append(emptyCols);
		} else {
			const colTable = document.createElement("div");
			colTable.className = "docs-hub__col-list";
			for (const col of slice.columns) {
				const item = document.createElement("div");
				item.className = "docs-hub__col-row";

				const meta = document.createElement("div");
				meta.className = "docs-hub__col-meta";
				const nameLine = document.createElement("div");
				nameLine.className = "docs-hub__col-name";
				const codeEl = document.createElement("code");
				codeEl.textContent = col.identifier;
				nameLine.append(codeEl);
				if (col.name && col.name !== col.identifier) {
					const disp = document.createElement("span");
					disp.textContent = ` (${col.name})`;
					nameLine.append(disp);
				}

				const badges = document.createElement("div");
				badges.className = "docs-hub__col-badges";
				const typePill = document.createElement("span");
				typePill.className = "pill";
				typePill.textContent = col.config?.role
					? `${col.attributeTypeId} · ${col.config.role}`
					: col.attributeTypeId;
				badges.append(typePill);

				const reqPill = document.createElement("span");
				reqPill.className = `pill ${col.isRequired ? "docs-pill--warn" : ""}`;
				reqPill.textContent = col.isRequired ? "필수" : "선택";
				badges.append(reqPill);

				if (col.config?.reference?.targetTable) {
					const fkPill = document.createElement("span");
					fkPill.className = "pill docs-pill--ok";
					fkPill.textContent = `FK -> ${col.config.reference.targetTable}`;
					badges.append(fkPill);
				}
				meta.append(nameLine, badges);

				const editWrap = document.createElement("div");
				editWrap.className = "docs-hub__col-edit";
				const descInput = document.createElement("input");
				descInput.type = "text";
				descInput.className = "docs-hub__col-input";
				descInput.placeholder = `${col.name || col.identifier}에 들어갈 값을 설명하세요`;
				descInput.value = colDrafts.get(col.id) ?? col.description ?? "";
				descInput.setAttribute("data-col-desc", col.identifier);
				descInput.addEventListener("input", () => {
					colDirty.add(col.id);
					colDrafts.set(col.id, descInput.value);
				});

				const saveColBtn = document.createElement("button");
				saveColBtn.type = "button";
				saveColBtn.textContent = "저장";
				saveColBtn.addEventListener("click", () => {
					colDirty.delete(col.id);
					onIntent({
						type: "update-column-description",
						attributeId: col.id,
						identifier: col.identifier,
						description: descInput.value,
					});
				});

				editWrap.append(descInput, saveColBtn);
				item.append(meta, editWrap);
				colTable.append(item);
			}
			colCard.append(colTable);
		}
		containerEl.append(colCard);

		// Card 4: Markdown Docs + Version Management
		const docCard = document.createElement("section");
		docCard.className = "docs-hub__card";
		const docHead = document.createElement("div");
		docHead.className = "docs-hub__section-head";
		const docTitle = document.createElement("h3");
		docTitle.className = "docs-hub__card-title";
		docTitle.append(
			createUiIcon("docs") as unknown as Node,
			"4. 상세 설명서 & 버전 관리",
		);
		docHead.append(docTitle);

		const catTabs = document.createElement("div");
		catTabs.className = "docs-hub__cat-tabs";
		for (const cat of DOC_CATEGORIES) {
			const hasActive = docs.some(
				(d) => d.category === cat.id && d.isActive,
			);
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = `docs-hub__cat-tab${
				activeCategory === cat.id ? " is-active" : ""
			}`;
			btn.setAttribute("data-doc-category", cat.id);
			btn.title = cat.hint;
			btn.textContent = hasActive ? `${cat.label} (작성됨)` : cat.label;
			btn.addEventListener("click", () => {
				activeCategory = cat.id;
				docDraftKey = "";
				docDraftDirty = false;
				render();
			});
			catTabs.append(btn);
		}

		const activeCatMeta =
			DOC_CATEGORIES.find((c) => c.id === activeCategory) ?? DOC_CATEGORIES[0];
		const catHintEl = document.createElement("p");
		catHintEl.className = "docs-hub__hint";
		catHintEl.textContent = activeCatMeta?.hint ?? "";

		const docsInCategory = docs
			.filter((d) => d.category === activeCategory)
			.sort((a, b) => b.version - a.version);
		const activeDoc =
			docsInCategory.find((d) => d.isActive) ?? docsInCategory[0];
		const nextVersion =
			docsInCategory.reduce((m, d) => Math.max(m, d.version), 0) + 1;

		const editorGrid = document.createElement("div");
		editorGrid.className = "docs-hub__editor-split";

		const editorPane = document.createElement("div");
		editorPane.className = "docs-hub__editor-pane";
		const docTextarea = document.createElement("textarea");
		docTextarea.className = "docs-hub__textarea";
		docTextarea.rows = 12;
		docTextarea.value = docDraft;
		docTextarea.setAttribute("data-doc-editor", activeCategory);

		const previewPane = document.createElement("div");
		previewPane.className = "docs-hub__preview-pane";
		const previewLabel = document.createElement("div");
		previewLabel.className = "docs-hub__preview-label";
		previewLabel.textContent = "미리보기";
		const previewBody = document.createElement("div");
		previewBody.className = "docs-md-preview";
		renderSafeMarkdownPreview(previewBody, docDraft);
		previewPane.append(previewLabel, previewBody);

		docTextarea.addEventListener("input", () => {
			docDraftDirty = true;
			docDraft = docTextarea.value;
			renderSafeMarkdownPreview(previewBody, docDraft);
		});

		const editorActions = document.createElement("div");
		editorActions.className = "docs-hub__actions";

		const draftBtn = document.createElement("button");
		draftBtn.type = "button";
		draftBtn.textContent = "스키마 기반 자동 초안 생성";
		draftBtn.addEventListener("click", () => {
			const synthesized = synthesizeTableDocDraft({
				table,
				columns: slice.columns,
				category: activeCategory,
				allTables: slice.tables,
			});
			docDraft = synthesized;
			docDraftDirty = true;
			docTextarea.value = synthesized;
			renderSafeMarkdownPreview(previewBody, synthesized);
		});

		const saveNewVerBtn = document.createElement("button");
		saveNewVerBtn.type = "button";
		saveNewVerBtn.className = "primary";
		saveNewVerBtn.textContent = `새 버전으로 저장 (v${nextVersion})`;
		saveNewVerBtn.addEventListener("click", () => {
			docDraftDirty = false;
			onIntent({
				type: "save-table-doc",
				tableId: table.id,
				category: activeCategory,
				content: docTextarea.value,
				asNewVersion: true,
			});
		});

		editorActions.append(draftBtn, saveNewVerBtn);
		if (activeDoc) {
			const updateCurBtn = document.createElement("button");
			updateCurBtn.type = "button";
			updateCurBtn.textContent = `현재 v${activeDoc.version} 덮어쓰기`;
			updateCurBtn.addEventListener("click", () => {
				docDraftDirty = false;
				onIntent({
					type: "save-table-doc",
					tableId: table.id,
					category: activeCategory,
					content: docTextarea.value,
					docId: activeDoc.id,
					asNewVersion: false,
				});
			});
			editorActions.append(updateCurBtn);
		}

		editorPane.append(docTextarea, editorActions);
		editorGrid.append(editorPane, previewPane);

		// Version History
		const historyBox = document.createElement("div");
		historyBox.className = "docs-hub__versions";
		const histLabel = document.createElement("div");
		histLabel.className = "docs-hub__versions-title";
		histLabel.textContent = `'${activeCatMeta?.label ?? activeCategory}' 저장된 버전 (${docsInCategory.length}건)`;
		historyBox.append(histLabel);

		if (docsInCategory.length === 0) {
			const noVer = document.createElement("p");
			noVer.className = "docs-hub__hint";
			noVer.textContent =
				"아직 저장된 버전이 없습니다. 위 초안을 다듬어 '새 버전으로 저장 (v1)'을 눌러보세요.";
			historyBox.append(noVer);
		} else {
			for (const docItem of docsInCategory) {
				const vRow = document.createElement("div");
				vRow.className = `docs-hub__version-row${
					docItem.isActive ? " is-active" : ""
				}`;
				const vInfo = document.createElement("div");
				vInfo.className = "docs-hub__version-info";
				const vBadge = document.createElement("span");
				vBadge.className = `pill ${docItem.isActive ? "docs-pill--ok" : ""}`;
				vBadge.textContent = docItem.isActive
					? `v${docItem.version} · 활성`
					: `v${docItem.version}`;
				const vSnippet = document.createElement("span");
				vSnippet.className = "docs-hub__version-snippet";
				const firstLine =
					docItem.content.split(/\r?\n/).find((l) => l.trim()) ?? "";
				vSnippet.textContent = firstLine.slice(0, 72);
				vInfo.append(vBadge, vSnippet);

				const vBtns = document.createElement("div");
				vBtns.className = "docs-hub__version-actions";
				const loadBtn = document.createElement("button");
				loadBtn.type = "button";
				loadBtn.textContent = "편집기에 불러오기";
				loadBtn.addEventListener("click", () => {
					docDraft = docItem.content;
					docDraftDirty = true;
					docTextarea.value = docItem.content;
					renderSafeMarkdownPreview(previewBody, docItem.content);
				});
				vBtns.append(loadBtn);

				if (!docItem.isActive) {
					const activateBtn = document.createElement("button");
					activateBtn.type = "button";
					activateBtn.textContent = "이 버전 활성화";
					activateBtn.addEventListener("click", () => {
						docDraftDirty = false;
						onIntent({ type: "activate-table-doc", docId: docItem.id });
					});
					vBtns.append(activateBtn);
				}

				const delBtn = document.createElement("button");
				delBtn.type = "button";
				delBtn.className = "danger";
				delBtn.textContent = "삭제";
				delBtn.addEventListener("click", () => {
					docDraftDirty = false;
					onIntent({ type: "delete-table-doc", docId: docItem.id });
				});
				vBtns.append(delBtn);

				vRow.append(vInfo, vBtns);
				historyBox.append(vRow);
			}
		}

		docCard.append(docHead, catTabs, catHintEl, editorGrid, historyBox);
		containerEl.append(docCard);
	}

	return {
		id: "docs",
		label: "설명서",
		supports: () => true,
		mount(container, onIntent) {
			containerEl = container;
			emit = onIntent;
			if (latestSlice) render();
		},
		update(slice) {
			latestSlice = slice;
			render();
		},
		destroy() {
			if (containerEl) containerEl.textContent = "";
			containerEl = null;
			emit = null;
		},
	};
}
