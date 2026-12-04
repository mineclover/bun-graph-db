import type { TableColumnSummary } from "@/domain/value-objects/ColumnConfig.js";
import type { FieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import {
	createFriendlyEmptyState,
	createViewGuideBanner,
	decodeHtmlEntities,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type {
	IVisualizationPlugin,
	PlatformRow,
	ViewDataSlice,
	ViewIntent,
} from "@/presentation/ui/contracts.js";

function cellDisplayText(val: unknown): string {
	if (val === null || val === undefined) return "—";
	if (typeof val === "string") return decodeHtmlEntities(val);
	if (Array.isArray(val)) {
		return val
			.map((v) => (typeof v === "string" ? decodeHtmlEntities(v) : String(v)))
			.join(", ");
	}
	if (typeof val === "object") return JSON.stringify(val);
	return String(val);
}

function getComparableValue(row: PlatformRow, key: string): string | number {
	if (key === "id") {
		const num = Number(row.id);
		return Number.isFinite(num) ? num : row.id;
	}
	if (key === "title") return row.title ?? "";
	if (key === "content") return row.content ?? "";
	const raw = row.attributes?.[key];
	if (typeof raw === "number") return raw;
	if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) {
		return Number(raw);
	}
	return cellDisplayText(raw);
}

let tableIdSeq = 0;

export function createTableViewPlugin(
	editors: FieldEditorRegistry,
): IVisualizationPlugin {
	let root: HTMLElement | null = null;
	let emit: (intent: ViewIntent) => void = () => {};
	let editingKey: { nodeId: string; colKey: string } | null = null;
	let latestSlice: ViewDataSlice | null = null;
	let showAllColumns = false;
	const tableDomId = `bgdb-data-table-${++tableIdSeq}`;

	const render = (slice: ViewDataSlice): void => {
		if (!root) return;
		root.replaceChildren();
		const isUserMode = (slice.uiAudience ?? "developer") === "user";

		if (!isUserMode) {
			const tableSummaryPrefix = slice.table?.description?.trim()
				? `표 설명: ${decodeHtmlEntities(slice.table.description.trim())} · `
				: "";
			root.append(
				createViewGuideBanner({
					icon: "table",
					title: slice.table
						? `표 보기 — ${slice.table.identifier}`
						: "표 보기 — 엑셀처럼 데이터를 한눈에 보고 바로 고칠 수 있어요",
					description: `${tableSummaryPrefix}표 안의 칸을 클릭하면 바로 수정되고, 'Inspect'를 누르면 연결된 다른 데이터도 추가할 수 있습니다.`,
					...(slice.table
						? {
								actionLabel: "표/컬럼 설명 편집",
								onAction: () =>
									emit({
										type: "open-table-docs",
										tableIdentifier: slice.table?.identifier,
									}),
							}
						: {}),
				}),
			);
		}

		// Facet chip bar
		const facetEntries = Object.entries(slice.facets ?? {}).filter(
			([, buckets]) => buckets.length > 0,
		);
		if (facetEntries.length > 0) {
			const facetBar = document.createElement("div");
			facetBar.className = "chip-list";
			facetBar.style.marginBottom = "0.75rem";
			for (const [key, buckets] of facetEntries) {
				const groupLabel = document.createElement("span");
				groupLabel.className = "muted";
				groupLabel.style.fontSize = "0.75rem";
				groupLabel.textContent = `${key}:`;
				facetBar.append(groupLabel);
				for (const bucket of buckets.slice(0, 6)) {
					const active = slice.activeFacets[key] === bucket.value;
					const chip = document.createElement("button");
					chip.type = "button";
					chip.className = "facet-chip";
					chip.setAttribute("aria-pressed", active ? "true" : "false");
					chip.textContent = `${bucket.value} (${bucket.count})`;
					chip.addEventListener("click", () => {
						emit({
							type: "filter-facet",
							key,
							value: active ? null : bucket.value,
						});
					});
					facetBar.append(chip);
				}
			}
			if (Object.keys(slice.activeFacets).length > 0) {
				const clearBtn = document.createElement("button");
				clearBtn.type = "button";
				clearBtn.className = "facet-chip ghost";
				clearBtn.textContent = "Clear filters";
				clearBtn.addEventListener("click", () => emit({ type: "clear-facets" }));
				facetBar.append(clearBtn);
			}
			root.append(facetBar);
		}

		if (slice.rows.length === 0) {
			root.append(
				createFriendlyEmptyState({
					title: slice.table
						? `'${slice.table.identifier}' 표가 아직 비어 있어요`
						: "왼쪽 목록에서 표를 선택해 주세요",
					description: slice.table
						? "위쪽 '+ New' 버튼이나 '간편 입력' 탭을 누르면 빈칸을 채워 첫 데이터를 쉽게 추가할 수 있어요."
						: "왼쪽 '내 표 목록'에서 보고 싶은 표를 클릭하거나 '+ Table'로 새 표를 만들어 보세요.",
					...(slice.table
						? {
								actionLabel: "+ 새 항목 추가",
								onAction: () =>
									emit({ type: "select-view", viewId: "query" }),
							}
						: {}),
				}),
			);
			return;
		}

		const visibleCols: TableColumnSummary[] = slice.columns.filter(
			(col) => !col.config.hidden,
		);
		const displayedCols = showAllColumns ? visibleCols : visibleCols.slice(0, 8);
		if (visibleCols.length > 8) {
			const colToggleRow = document.createElement("div");
			colToggleRow.className = "board-controls";
			const colToggleBtn = document.createElement("button");
			colToggleBtn.type = "button";
			colToggleBtn.className = "ghost";
			colToggleBtn.textContent = showAllColumns
				? "기본 8개 컬럼만 보기"
				: `모든 컬럼 보기 (+${visibleCols.length - 8})`;
			colToggleBtn.addEventListener("click", () => {
				showAllColumns = !showAllColumns;
				if (latestSlice) render(latestSlice);
			});
			colToggleRow.append(colToggleBtn);
			root.append(colToggleRow);
		}
		const tableCols: Array<{
			key: string;
			label: string;
			col?: TableColumnSummary;
			sortable: boolean;
			editable: boolean;
		}> = [
			...(isUserMode
				? []
				: [{ key: "id", label: "ID", sortable: true, editable: false }]),
			{
				key: "title",
				label: isUserMode ? "제목" : "Title",
				sortable: true,
				editable: false,
			},
			{
				key: "content",
				label: isUserMode ? "내용" : "Content",
				sortable: true,
				editable: false,
			},
			...displayedCols.map((col) => ({
				key: col.identifier,
				label: col.name || col.identifier,
				col,
				sortable: col.config.sortable !== false,
				editable: true,
			})),
		];

		const sortCol = slice.sortColumn ?? "id";
		const sortDir = slice.sortDirection ?? "ascending";
		const sortedRows = [...slice.rows].sort((a, b) => {
			const va = getComparableValue(a, sortCol);
			const vb = getComparableValue(b, sortCol);
			let cmp = 0;
			if (typeof va === "number" && typeof vb === "number") {
				cmp = va - vb;
			} else {
				cmp = String(va).localeCompare(String(vb));
			}
			return sortDir === "ascending" ? cmp : -cmp;
		});

		const wrapper = document.createElement("div");
		wrapper.className = "table-wrapper";
		wrapper.tabIndex = 0;
		wrapper.setAttribute("role", "region");
		wrapper.setAttribute(
			"aria-label",
			`${slice.table?.identifier ?? "Records"} data table`,
		);

		const table = document.createElement("table");
		table.className = "data-table";
		table.id = tableDomId;

		const thead = document.createElement("thead");
		const headTr = document.createElement("tr");
		for (const def of tableCols) {
			const th = document.createElement("th");
			th.scope = "col";
			const isSorted = sortCol === def.key;
			th.setAttribute("aria-sort", isSorted ? sortDir : "none");
			if (def.col?.description?.trim()) {
				th.title = def.col.description.trim();
			}
			if (def.sortable) {
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = "table-sort-btn";
				btn.setAttribute("commandfor", tableDomId);
				btn.setAttribute("command", "--sort");
				btn.dataset.sortKey = def.key;
				const indicator = isSorted
					? sortDir === "ascending"
						? " ▲"
						: " ▼"
					: "";
				btn.textContent = `${def.label}${indicator}`;
				btn.addEventListener("click", () => {
					const nextDir =
						isSorted && sortDir === "ascending"
							? "descending"
							: "ascending";
					emit({ type: "sort", columnKey: def.key, direction: nextDir });
				});
				th.append(btn);
			} else {
				th.textContent = def.label;
			}
			if (!isUserMode && def.col?.description?.trim()) {
				const colHint = document.createElement("div");
				colHint.className = "table-col-hint";
				colHint.textContent = def.col.description.trim();
				th.append(colHint);
			}
			headTr.append(th);
		}
		const actionTh = document.createElement("th");
		actionTh.scope = "col";
		actionTh.textContent = isUserMode ? "작업" : "Actions";
		headTr.append(actionTh);
		thead.append(headTr);
		table.append(thead);

		const tbody = document.createElement("tbody");
		for (const row of sortedRows) {
			const tr = document.createElement("tr");
			if (slice.selection.has(row.id)) {
				tr.classList.add("is-selected");
			}

			for (const def of tableCols) {
				const td = document.createElement("td");
				td.dataset.label = def.label;

				if (def.key === "id") {
					const idBtn = document.createElement("button");
					idBtn.type = "button";
					idBtn.className = "ghost mono";
					idBtn.textContent = `#${row.id}`;
					idBtn.title = "Open node inspector";
					idBtn.addEventListener("click", () =>
						emit({ type: "open-detail", nodeId: row.id }),
					);
					td.append(idBtn);
				} else if (def.key === "title") {
					const decodedTitle = row.title ? decodeHtmlEntities(row.title) : "";
					const titleBtn = document.createElement("button");
					titleBtn.type = "button";
					titleBtn.className = "ghost table-title-btn";
					titleBtn.style.textAlign = "start";
					titleBtn.textContent = decodedTitle || "—";
					titleBtn.addEventListener("click", () =>
						emit({ type: "open-detail", nodeId: row.id }),
					);
					td.append(titleBtn);
				} else if (def.key === "content") {
					const decodedContent = decodeHtmlEntities(row.content);
					if (decodedContent.length > 96) {
						td.textContent = `${decodedContent.slice(0, 93)}...`;
						td.title = decodedContent;
					} else {
						td.textContent = decodedContent;
					}
				} else if (def.col) {
					const colSpec = def.col;
					const attrVal = row.attributes?.[def.key];
					const isEditing =
						editingKey?.nodeId === row.id &&
						editingKey?.colKey === def.key;

					if (isEditing) {
						td.dataset.editingCell = "true";
						let draftVal: unknown = attrVal;
						const editor = editors.resolve(colSpec);
						const fkTarget = colSpec.config.reference?.targetTable;
						const refCandidates =
							fkTarget && slice.referenceCandidatesByTable?.[fkTarget]
								? slice.referenceCandidatesByTable[fkTarget]
								: colSpec.config.role === "reference"
									? slice.rows.map((r) => ({
											id: r.id,
											label: `${r.title || r.content.slice(0, 28) || `#${r.id}`} (#${r.id})`,
										}))
									: undefined;
						const widget = editor.renderEditor({
							column: colSpec,
							value: attrVal,
							referenceCandidates: refCandidates,
							onChange(next) {
								draftVal = next;
							},
							onCommit() {
								editingKey = null;
								emit({
									type: "inline-update",
									nodeId: row.id,
									patch: { attributes: { [def.key]: draftVal } },
								});
							},
							onCancel() {
								editingKey = null;
								if (latestSlice) render(latestSlice);
							},
						});
						td.append(widget);
					} else {
						td.classList.add("cell-editable");
						td.title = `Click to edit ${def.label}`;
						const editor = editors.resolve(colSpec);
						td.append(editor.renderCell(attrVal, colSpec));
						td.addEventListener("click", () => {
							editingKey = { nodeId: row.id, colKey: def.key };
							if (latestSlice) render(latestSlice);
							const input = root?.querySelector?.<HTMLElement>(
								'td[data-editing-cell="true"] input, td[data-editing-cell="true"] select, td[data-editing-cell="true"] textarea',
							);
							input?.focus?.();
						});
					}
				}
				tr.append(td);
			}

			const actionTd = document.createElement("td");
			actionTd.dataset.label = isUserMode ? "작업" : "Actions";
			const actions = document.createElement("div");
			actions.className = "cell-actions";

			const inspectBtn = document.createElement("button");
			inspectBtn.type = "button";
			inspectBtn.textContent = isUserMode ? "상세" : "Inspect";
			inspectBtn.addEventListener("click", () =>
				emit({ type: "open-detail", nodeId: row.id }),
			);

			const delBtn = document.createElement("button");
			delBtn.type = "button";
			delBtn.className = "danger";
			delBtn.textContent = isUserMode ? "삭제" : "Delete";
			delBtn.addEventListener("click", () =>
				emit({ type: "delete-row", nodeId: row.id }),
			);

			actions.append(inspectBtn, delBtn);
			actionTd.append(actions);
			tr.append(actionTd);
			tbody.append(tr);
		}
		table.append(tbody);
		wrapper.append(table);
		root.append(wrapper);
	};

	return {
		id: "table",
		label: "표 보기",
		supports() {
			return true;
		},
		mount(container, onIntent) {
			root = container;
			emit = onIntent;
		},
		update(slice) {
			latestSlice = slice;
			render(slice);
		},
		destroy() {
			editingKey = null;
			latestSlice = null;
			showAllColumns = false;
			root?.replaceChildren();
			root = null;
		},
	};
}
