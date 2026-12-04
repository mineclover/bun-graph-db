import {
	GRAPHIFORGE_ROUTING_MODES,
	GRAPHIFORGE_THEME_PRESETS,
} from "@/application/services/DiagramDotExporter.js";
import {
	createFriendlyEmptyState,
	createUiIcon,
	createViewGuideBanner,
	decodeHtmlEntities,
} from "@/presentation/ui/clients/sharedHelpers.js";
import type {
	DiagramRendererKind,
	DiagramViewMode,
	IVisualizationPlugin,
	ViewDataSlice,
	ViewIntent,
} from "@/presentation/ui/contracts.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function sanitizeSvgElement(rawSvg: string): SVGElement | null {
	if (typeof DOMParser === "undefined") return null;
	const doc = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
	if (doc.querySelector("parsererror")) return null;
	const rootEl = doc.documentElement;
	if (rootEl?.tagName.toLowerCase() !== "svg") return null;

	const cleanElement = (el: Element): void => {
		const elTag = el.tagName.toLowerCase();
		for (const attr of [...el.attributes]) {
			const name = attr.name.toLowerCase();
			const val = attr.value.trim().toLowerCase();
			if (name.startsWith("on")) {
				el.removeAttribute(attr.name);
				continue;
			}
			if (name === "href" || name === "xlink:href") {
				if (
					val.startsWith("javascript:") ||
					val.startsWith("data:") ||
					(elTag === "use" &&
						(val.startsWith("http:") || val.startsWith("https:") || val.startsWith("//")))
				) {
					el.removeAttribute(attr.name);
				}
			}
		}
		for (const child of [...el.children]) {
			const tag = child.tagName.toLowerCase();
			if (
				tag === "script" ||
				tag === "foreignobject" ||
				tag === "animate" ||
				tag === "set" ||
				tag === "animatetransform" ||
				tag === "animatemotion"
			) {
				child.remove();
			} else {
				cleanElement(child);
			}
		}
	};
	cleanElement(rootEl);

	const adopted =
		typeof document.importNode === "function"
			? (document.importNode(rootEl, true) as Element)
			: rootEl;
	return adopted instanceof Element ? (adopted as unknown as SVGElement) : null;
}

/**
 * @doc [[SchemaFkGraphologySpec#REQ-GRAPH-001]]
 * @responsibility Built-in SVG, Graphology Interactive 카드, GraphiForge SVG 3중 렌더러 그래프/ERD 뷰
 */
function extractSvgIntrinsicWidth(svgEl: SVGElement): number {
	const viewBox = svgEl.getAttribute?.("viewBox");
	if (viewBox) {
		const parts = viewBox.trim().split(/[\s,]+/);
		if (parts.length === 4) {
			const w = Number(parts[2]);
			if (Number.isFinite(w) && w > 0) return w;
		}
	}
	const rawWidth = svgEl.getAttribute?.("width") ?? "";
	const match = rawWidth.match(/^([0-9.]+)/);
	if (match?.[1]) {
		const val = Number(match[1]);
		if (Number.isFinite(val) && val > 0) {
			return rawWidth.includes("pt") ? Math.round(val * 1.333) : val;
		}
	}
	return 960;
}

export function createGraphViewPlugin(): IVisualizationPlugin {
	let root: HTMLElement | null = null;
	let emit: (intent: ViewIntent) => void = () => {};
	let zoom = 1;
	let graphiForgeFitMode: "fit" | "actual" = "fit";
	let selectedTypes: Set<string> | null = null;
	let selectedGraphologyKey: string | null = null;
	let lastTableIdentifier: string | null = null;
	let lastDiagramMode: DiagramViewMode | null = null;
	let activeDragCleanup: (() => void) | null = null;
	let lightboxDialog: HTMLDialogElement | null = null;
	const dragOffsets = new Map<string, { dx: number; dy: number }>();

	const render = (slice: ViewDataSlice): void => {
		if (!root) return;
		activeDragCleanup?.();
		activeDragCleanup = null;

		const nextTableIdentifier = slice.table?.identifier ?? null;
		const nextDiagramMode = slice.diagram?.mode ?? "graph";
		if (
			(lastTableIdentifier !== null &&
				lastTableIdentifier !== nextTableIdentifier) ||
			(lastDiagramMode !== null && lastDiagramMode !== nextDiagramMode)
		) {
			dragOffsets.clear();
			selectedGraphologyKey = null;
		}
		lastTableIdentifier = nextTableIdentifier;
		lastDiagramMode = nextDiagramMode;
		if (slice.graphRelationTypes) {
			selectedTypes =
				slice.graphRelationTypes.length > 0
					? new Set(slice.graphRelationTypes)
					: null;
		}

		root.replaceChildren();

		const graph = slice.graph;
		const diagram = slice.diagram;
		const activeMode = diagram?.mode ?? "graph";
		const activeRenderer = diagram?.renderer ?? "builtin";
		const hasGraphNodes = Boolean(graph && graph.nodes.length > 0);
		const isUserMode = (slice.uiAudience ?? "developer") === "user";

		if (!isUserMode || (!hasGraphNodes && activeMode !== "erd")) {
			root.append(
				createViewGuideBanner({
					icon: "graph",
					title: "관계 지도 — 표와 데이터가 어떻게 연결되어 있는지 한눈에 보세요",
					description:
						activeMode === "erd"
							? "전체 표(테이블)들이 외래 키(FK)와 관계선으로 어떻게 이어져 있는지 보여줍니다. 카드를 드래그해 배치하고, 클릭하면 연결된 표가 강조됩니다."
							: `'${slice.table?.identifier ?? "선택한 표"}' 안의 데이터들이 서로 어떻게 연결되어 있는지 보여줍니다. 노드를 누르면 자세한 내용을 볼 수 있어요.`,
					actionLabel:
						activeMode === "erd" ? "현재 표 연결만 보기" : "전체 표 연결 지도 보기",
					onAction: () => {
						emit({
							type: "configure-diagram",
							mode: activeMode === "erd" ? "graph" : "erd",
							renderer: activeMode === "erd" ? activeRenderer : "graphology",
						});
					},
				}),
			);
		}

		if (!hasGraphNodes && activeMode !== "erd" && activeRenderer !== "graphiforge") {
			root.append(
				createFriendlyEmptyState({
					title: "아직 연결된 데이터가 없습니다",
					description:
						"먼저 '간편 입력' 탭에서 데이터를 넣거나, 위 버튼으로 '전체 표 연결 지도'를 열어보세요.",
					actionLabel: "전체 표 연결 지도 열기",
					onAction: () => {
						emit({
							type: "configure-diagram",
							mode: "erd",
							renderer: "graphology",
						});
					},
				}),
			);
			return;
		}

		// Toolbar
		const toolbar = document.createElement("div");
		toolbar.className = "graph-toolbar";

		const zoomGroup = document.createElement("div");
		zoomGroup.setAttribute("role", "toolbar");
		zoomGroup.setAttribute("aria-label", "Graph zoom and focus controls");

		const zoomOutBtn = document.createElement("button");
		zoomOutBtn.type = "button";
		zoomOutBtn.textContent = "− 축소";
		zoomOutBtn.addEventListener("click", () => {
			zoom = Math.max(0.6, Number((zoom - 0.15).toFixed(2)));
			render(slice);
		});

		const zoomInBtn = document.createElement("button");
		zoomInBtn.type = "button";
		zoomInBtn.textContent = "+ 확대";
		zoomInBtn.addEventListener("click", () => {
			zoom = Math.min(2, Number((zoom + 0.15).toFixed(2)));
			render(slice);
		});

		const resetBtn = document.createElement("button");
		resetBtn.type = "button";
		resetBtn.textContent = "↺ 원래대로";
		resetBtn.addEventListener("click", () => {
			zoom = 1;
			selectedGraphologyKey = null;
			dragOffsets.clear();
			emit({ type: "focus-graph-node", nodeId: null });
		});

		zoomGroup.append(zoomOutBtn, zoomInBtn, resetBtn);
		toolbar.append(zoomGroup);

		// Diagram & GraphiForge style controls
		const diagramControls = document.createElement("div");
		diagramControls.className = "graph-controls-group";
		diagramControls.setAttribute("role", "group");
		diagramControls.setAttribute("aria-label", "Diagram and theme controls");

		const modeSelect = document.createElement("select");
		modeSelect.className = "graph-select";
		modeSelect.setAttribute("aria-label", "Diagram mode");
		for (const opt of [
			{ value: "graph", label: "이 표의 데이터 연결 (Graph)" },
			{ value: "erd", label: "전체 표 연결 지도 (Schema ERD)" },
		]) {
			const el = document.createElement("option");
			el.value = opt.value;
			el.textContent = opt.label;
			el.selected = activeMode === opt.value;
			modeSelect.append(el);
		}
		modeSelect.addEventListener("change", () => {
			emit({
				type: "configure-diagram",
				mode: modeSelect.value as DiagramViewMode,
			});
		});

		const rendererSelect = document.createElement("select");
		rendererSelect.className = "graph-select";
		rendererSelect.setAttribute("aria-label", "Diagram renderer");
		for (const opt of [
			{ value: "builtin", label: "기본 그래프 (Built-in)" },
			{ value: "graphology", label: "카드 지도 (Graphology)" },
			{ value: "graphiforge", label: "도표 미리보기 (GraphiForge)" },
		]) {
			const el = document.createElement("option");
			el.value = opt.value;
			el.textContent = opt.label;
			el.selected = activeRenderer === opt.value;
			rendererSelect.append(el);
		}
		rendererSelect.addEventListener("change", () => {
			emit({
				type: "configure-diagram",
				renderer: rendererSelect.value as DiagramRendererKind,
			});
		});

		const exportGraphologyBtn = document.createElement("button");
		exportGraphologyBtn.type = "button";
		exportGraphologyBtn.append(
			createUiIcon("download") as unknown as Node,
			".graphology 저장 (Export .graphology)",
		);
		exportGraphologyBtn.addEventListener("click", () => {
			emit({ type: "export-diagram-graphology" });
		});

		const themeSelect = document.createElement("select");
		themeSelect.className = "graph-select";
		themeSelect.setAttribute("aria-label", "Diagram theme");
		const themes = diagram?.capabilities.themes ?? GRAPHIFORGE_THEME_PRESETS;
		for (const preset of themes) {
			const el = document.createElement("option");
			el.value = preset.id;
			el.textContent = preset.name;
			el.selected = (diagram?.theme ?? "cloud-light") === preset.id;
			themeSelect.append(el);
		}
		themeSelect.addEventListener("change", () => {
			emit({
				type: "configure-diagram",
				renderer: "graphiforge",
				theme: themeSelect.value,
			});
		});

		if (isUserMode) {
			diagramControls.append(modeSelect, rendererSelect);
			if (activeRenderer === "graphiforge") {
				diagramControls.append(themeSelect);
			}
		} else {
			diagramControls.append(modeSelect, rendererSelect, exportGraphologyBtn);
		}

		// Progressive disclosure: show advanced GraphiForge styling controls in developer mode
		if (!isUserMode && activeRenderer === "graphiforge") {

			const routingSelect = document.createElement("select");
			routingSelect.className = "graph-select";
			routingSelect.setAttribute("aria-label", "Edge routing");
			const routings =
				diagram?.capabilities.routingModes ?? GRAPHIFORGE_ROUTING_MODES;
			for (const mode of routings) {
				const el = document.createElement("option");
				el.value = mode;
				el.textContent = `선 모양: ${mode}`;
				el.selected = (diagram?.routing ?? "auto") === mode;
				routingSelect.append(el);
			}
			routingSelect.addEventListener("change", () => {
				emit({
					type: "configure-diagram",
					renderer: "graphiforge",
					routing: routingSelect.value,
				});
			});

			const dirSelect = document.createElement("select");
			dirSelect.className = "graph-select";
			dirSelect.setAttribute("aria-label", "Layout direction");
			for (const dir of [
				{ value: "TB", label: "방향: 위→아래" },
				{ value: "LR", label: "방향: 왼→오른" },
			] as const) {
				const el = document.createElement("option");
				el.value = dir.value;
				el.textContent = dir.label;
				el.selected = (diagram?.rankdir ?? "TB") === dir.value;
				dirSelect.append(el);
			}
			dirSelect.addEventListener("change", () => {
				emit({
					type: "configure-diagram",
					rankdir: dirSelect.value as "TB" | "LR",
				});
			});

			const lineJumpLabel = document.createElement("label");
			lineJumpLabel.className = "graph-toggle";
			const lineJumpCheck = document.createElement("input");
			lineJumpCheck.type = "checkbox";
			lineJumpCheck.checked = diagram?.lineJump ?? true;
			lineJumpCheck.addEventListener("change", () => {
				emit({
					type: "configure-diagram",
					renderer: "graphiforge",
					lineJump: lineJumpCheck.checked,
				});
			});
			lineJumpLabel.append(lineJumpCheck, "교차선 넘기");

			const exportDotBtn = document.createElement("button");
			exportDotBtn.type = "button";
			exportDotBtn.textContent = "Export .dot";
			exportDotBtn.addEventListener("click", () => {
				emit({ type: "export-diagram-dot" });
			});

			const exportSvgBtn = document.createElement("button");
			exportSvgBtn.type = "button";
			exportSvgBtn.textContent = "Export .svg";
			exportSvgBtn.addEventListener("click", () => {
				emit({ type: "export-diagram-svg" });
			});

			diagramControls.append(
				themeSelect,
				routingSelect,
				dirSelect,
				lineJumpLabel,
				exportDotBtn,
				exportSvgBtn,
			);
		}
		toolbar.append(diagramControls);

		if (graph && graph.relationTypes.length > 0) {
			const relFilterBar = document.createElement("div");
			relFilterBar.className = "chip-list";
			for (const relType of graph.relationTypes) {
				const isChecked = selectedTypes === null || selectedTypes.has(relType);
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = "facet-chip";
				btn.setAttribute("aria-pressed", isChecked ? "true" : "false");
				btn.textContent = relType;
				btn.addEventListener("click", () => {
					const next = new Set(selectedTypes ?? graph.relationTypes);
					if (next.has(relType) && next.size > 1) {
						next.delete(relType);
					} else {
						next.add(relType);
					}
					selectedTypes = next;
					emit({ type: "filter-graph-relations", relationTypes: [...next] });
				});
				relFilterBar.append(btn);
			}
			toolbar.append(relFilterBar);
		}
		root.append(toolbar);

		if (!isUserMode && diagram) {
			const statusBar = document.createElement("div");
			statusBar.className = `graph-diagram-status${diagram.error ? " is-error" : ""}`;
			if (diagram.loading) {
				statusBar.textContent = `Rendering GraphiForge SVG (${diagram.mode} · ${diagram.theme} · ${diagram.routing})...`;
			} else if (diagram.error) {
				statusBar.textContent = `GraphiForge fallback: ${diagram.error}`;
			} else if (diagram.renderer === "graphology" && diagram.graphology) {
				const g = diagram.graphology;
				statusBar.textContent = `Graphology (${g.attributes.mode} · ${g.nodes.length} nodes · ${g.edges.length} edges${g.attributes.hasCycles ? " · cycles detected" : ""}) — drag cards/nodes to inspect dependencies`;
			} else if (diagram.renderer === "graphiforge" && diagram.svg) {
				const timing =
					diagram.elapsedMs !== undefined ? ` · ${diagram.elapsedMs}ms` : "";
				statusBar.textContent = `GraphiForge SVG (${diagram.renderedMode ?? diagram.mode} · ${diagram.renderedTheme ?? diagram.theme} · ${diagram.renderedRouting ?? diagram.routing}${timing})`;
			} else if (!diagram.capabilities.available && diagram.capabilities.reason) {
				statusBar.textContent = diagram.capabilities.reason;
			}
			if (statusBar.textContent) {
				root.append(statusBar);
			}
		}

		// Visual Legend & Graphology Selection Callout
		const legend = document.createElement("div");
		legend.className = "graph-legend";
		const fkLeg = document.createElement("span");
		fkLeg.className = "graph-legend__item";
		const fkLine = document.createElement("span");
		fkLine.className = "graph-legend__line";
		fkLeg.append(fkLine, "외래 키 연결 (FK)");
		const relLeg = document.createElement("span");
		relLeg.className = "graph-legend__item";
		const relLine = document.createElement("span");
		relLine.className = "graph-legend__line is-dashed";
		relLeg.append(relLine, "데이터 관계선");
		const tipLeg = document.createElement("span");
		tipLeg.textContent = "카드를 끌어 옮기거나 클릭해 연결선을 강조하세요";
		legend.append(fkLeg, relLeg, tipLeg);
		root.append(legend);

		if (
			diagram?.renderer === "graphology" &&
			diagram.graphology &&
			selectedGraphologyKey
		) {
			const linkedCount = diagram.graphology.edges.filter(
				(e) =>
					e.source === selectedGraphologyKey ||
					e.target === selectedGraphologyKey,
			).length;
			const callout = document.createElement("div");
			callout.className = "graphology-selection-callout";
			const selectedTableMeta =
				diagram.graphology.attributes.mode === "schema"
					? slice.tables.find((t) => t.identifier === selectedGraphologyKey)
					: undefined;
			const descSuffix = selectedTableMeta?.description?.trim()
				? ` · ${selectedTableMeta.description.trim()}`
				: "";
			const msg = document.createElement("span");
			msg.textContent = `선택됨: ${selectedGraphologyKey} — 연결선 ${linkedCount}개 강조 중${descSuffix}`;
			const actions = document.createElement("div");
			actions.className = "chip-list";
			if (diagram.graphology.attributes.mode === "schema") {
				const selectedKey = selectedGraphologyKey;
				const openTblBtn = document.createElement("button");
				openTblBtn.type = "button";
				openTblBtn.className = "primary";
				openTblBtn.textContent = `'${selectedKey}' 표 열기`;
				openTblBtn.addEventListener("click", () => {
					emit({ type: "select-table", tableIdentifier: selectedKey });
				});
				const openDocsBtn = document.createElement("button");
				openDocsBtn.type = "button";
				openDocsBtn.textContent = "설명서 보기";
				openDocsBtn.addEventListener("click", () => {
					emit({ type: "open-table-docs", tableIdentifier: selectedKey });
				});
				actions.append(openTblBtn, openDocsBtn);
			}
			const clearBtn = document.createElement("button");
			clearBtn.type = "button";
			clearBtn.textContent = "선택 해제";
			clearBtn.addEventListener("click", () => {
				selectedGraphologyKey = null;
				render(slice);
			});
			actions.append(clearBtn);
			callout.append(msg, actions);
			root.append(callout);
		}

		let renderedSpecial = false;
		if (diagram?.renderer === "graphology" && diagram.graphology) {
			const g = diagram.graphology;
			const isSchemaMode = g.attributes.mode === "schema";
			const wrap = document.createElement("div");
			wrap.className = "graph-canvas-wrap";

			const cardW = 268;
			const headerH = 34;
			const rowH = 22;
			const padding = 95;
			const nodePos = new Map<string, { x: number; y: number; h: number }>();

			for (const n of g.nodes) {
				const baseX = Number(n.attributes.x ?? 0);
				const baseY = Number(n.attributes.y ?? 0);
				const delta = dragOffsets.get(n.key) ?? { dx: 0, dy: 0 };
				const cols = Array.isArray(n.attributes.columns)
					? (n.attributes.columns as Array<Record<string, unknown>>)
					: [];
				const cardH = isSchemaMode
					? headerH + 16 + Math.min(5, Math.max(1, cols.length)) * rowH + (cols.length > 5 ? 18 : 0)
					: 38;
				nodePos.set(n.key, {
					x: baseX + delta.dx,
					y: baseY + delta.dy,
					h: cardH,
				});
			}

			let minX = Number.POSITIVE_INFINITY;
			let maxX = Number.NEGATIVE_INFINITY;
			let minY = Number.POSITIVE_INFINITY;
			let maxY = Number.NEGATIVE_INFINITY;
			for (const p of nodePos.values()) {
				minX = Math.min(minX, p.x - (isSchemaMode ? cardW / 2 : 60));
				maxX = Math.max(maxX, p.x + (isSchemaMode ? cardW / 2 : 60));
				minY = Math.min(minY, p.y - 30);
				maxY = Math.max(maxY, p.y + p.h + 30);
			}
			if (!Number.isFinite(minX)) {
				minX = -300;
				maxX = 300;
				minY = -200;
				maxY = 200;
			}
			const vbW = Math.max(680, Math.round((maxX - minX + padding * 2) / zoom));
			const vbH = Math.max(460, Math.round((maxY - minY + padding * 2) / zoom));
			const vbX = Math.round(minX - padding);
			const vbY = Math.round(minY - padding);

			const svg = document.createElementNS(SVG_NS, "svg");
			svg.setAttribute("class", "graph-svg graphology-stage");
			svg.setAttribute("viewBox", `${vbX} ${vbY} ${vbW} ${vbH}`);
			svg.setAttribute("role", "img");
			svg.setAttribute(
				"aria-label",
				`Interactive Graphology ${g.attributes.mode} view with ${g.nodes.length} nodes and ${g.edges.length} edges`,
			);

			const defs = document.createElementNS(SVG_NS, "defs");
			const marker = document.createElementNS(SVG_NS, "marker");
			marker.setAttribute("id", "graphology-arrow");
			marker.setAttribute("viewBox", "0 0 10 10");
			marker.setAttribute("refX", "9");
			marker.setAttribute("refY", "5");
			marker.setAttribute("markerWidth", "6");
			marker.setAttribute("markerHeight", "6");
			marker.setAttribute("orient", "auto-start-reverse");
			const arrowPath = document.createElementNS(SVG_NS, "path");
			arrowPath.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
			arrowPath.setAttribute("fill", "currentColor");
			marker.append(arrowPath);
			defs.append(marker);
			svg.append(defs);

			const connectedKeys = new Set<string>();
			if (selectedGraphologyKey) {
				connectedKeys.add(selectedGraphologyKey);
				for (const e of g.edges) {
					if (e.source === selectedGraphologyKey) connectedKeys.add(e.target);
					if (e.target === selectedGraphologyKey) connectedKeys.add(e.source);
				}
			}

			const edgesGroup = document.createElementNS(SVG_NS, "g");
			const nodesGroup = document.createElementNS(SVG_NS, "g");

			const redrawEdges = (): void => {
				edgesGroup.replaceChildren();
				for (const edge of g.edges) {
					const src = nodePos.get(edge.source);
					const dst = nodePos.get(edge.target);
					if (!src || !dst) continue;
					const sy = isSchemaMode ? src.y + src.h / 2 : src.y;
					const dy = isSchemaMode ? dst.y + dst.h / 2 : dst.y;
					const isFk = edge.attributes.edgeKind === "foreign-key";
					const highlighted =
						!selectedGraphologyKey ||
						edge.source === selectedGraphologyKey ||
						edge.target === selectedGraphologyKey;

					const path = document.createElementNS(SVG_NS, "path");
					if (edge.source === edge.target) {
						const rX = src.x + (isSchemaMode ? cardW / 2 : 16);
						path.setAttribute(
							"d",
							`M ${rX} ${sy - 10} C ${rX + 55} ${sy - 45}, ${rX + 55} ${sy + 45}, ${rX} ${sy + 10}`,
						);
					} else {
						const mx = (src.x + dst.x) / 2;
						const my = (sy + dy) / 2 - 22;
						path.setAttribute(
							"d",
							`M ${src.x} ${sy} Q ${mx} ${my} ${dst.x} ${dy}`,
						);
					}
					path.setAttribute(
						"stroke",
						String(edge.attributes.color ?? (isFk ? "#38bdf8" : "#94a3b8")),
					);
					path.setAttribute("stroke-width", isFk ? "2.2" : "1.5");
					if (!isFk) path.setAttribute("stroke-dasharray", "5 4");
					path.setAttribute("fill", "none");
					path.setAttribute("stroke-opacity", highlighted ? "0.9" : "0.18");
					path.setAttribute("marker-end", "url(#graphology-arrow)");

					const lblText = String(edge.attributes.label ?? "");
					const lx =
						edge.source === edge.target
							? src.x + (isSchemaMode ? cardW / 2 + 48 : 45)
							: (src.x + dst.x) / 2;
					const ly =
						edge.source === edge.target ? sy : (sy + dy) / 2 - 12;

					edgesGroup.append(path);
					if (lblText) {
						const approxW = Math.max(34, Math.min(180, lblText.length * 6.4 + 14));
						const pillRect = document.createElementNS(SVG_NS, "rect");
						pillRect.setAttribute("class", "graphology-edge-pill");
						pillRect.setAttribute("x", String(lx - approxW / 2));
						pillRect.setAttribute("y", String(ly - 11));
						pillRect.setAttribute("width", String(approxW));
						pillRect.setAttribute("height", "16");
						pillRect.setAttribute("rx", "8");
						pillRect.setAttribute("opacity", highlighted ? "0.95" : "0.25");

						const lbl = document.createElementNS(SVG_NS, "text");
						lbl.setAttribute("class", "graphology-edge-label");
						lbl.setAttribute("x", String(lx));
						lbl.setAttribute("y", String(ly));
						lbl.setAttribute("text-anchor", "middle");
						lbl.setAttribute("opacity", highlighted ? "1" : "0.25");
						lbl.textContent =
							lblText.length > 24 ? `${lblText.slice(0, 22)}…` : lblText;
						edgesGroup.append(pillRect, lbl);
					}
				}
			};
			redrawEdges();

			let nodeIdx = 0;
			for (const node of g.nodes) {
				nodeIdx += 1;
				const p = nodePos.get(node.key);
				if (!p) continue;
				const isSelected = selectedGraphologyKey === node.key;
				const dimmed =
					Boolean(selectedGraphologyKey) && !connectedKeys.has(node.key);

				const nodeG = document.createElementNS(SVG_NS, "g");
				nodeG.setAttribute("transform", `translate(${p.x}, ${p.y})`);

				if (isSchemaMode) {
					nodeG.setAttribute(
						"class",
						`graphology-table-card${isSelected ? " is-selected" : ""}${dimmed ? " is-dimmed" : ""}`,
					);
					const x0 = -cardW / 2;
					const clipId = `bgdb-card-clip-${nodeIdx}`;
					const clipEl = document.createElementNS(SVG_NS, "clipPath");
					clipEl.setAttribute("id", clipId);
					const clipRect = document.createElementNS(SVG_NS, "rect");
					clipRect.setAttribute("x", String(x0));
					clipRect.setAttribute("y", "0");
					clipRect.setAttribute("width", String(cardW));
					clipRect.setAttribute("height", String(p.h));
					clipRect.setAttribute("rx", "10");
					clipEl.append(clipRect);
					defs.append(clipEl);

					const frame = document.createElementNS(SVG_NS, "rect");
					frame.setAttribute("class", "card-frame");
					frame.setAttribute("x", String(x0));
					frame.setAttribute("y", "0");
					frame.setAttribute("width", String(cardW));
					frame.setAttribute("height", String(p.h));
					frame.setAttribute("rx", "10");

					const innerG = document.createElementNS(SVG_NS, "g");
					innerG.setAttribute("clip-path", `url(#${clipId})`);

					const hdr = document.createElementNS(SVG_NS, "rect");
					hdr.setAttribute("x", String(x0));
					hdr.setAttribute("y", "0");
					hdr.setAttribute("width", String(cardW));
					hdr.setAttribute("height", String(headerH));
					hdr.setAttribute("fill", String(node.attributes.color ?? "#38bdf8"));
					hdr.setAttribute("fill-opacity", "0.22");

					const titleTxt = document.createElementNS(SVG_NS, "text");
					titleTxt.setAttribute("x", String(x0 + 12));
					titleTxt.setAttribute("y", "21");
					titleTxt.setAttribute("fill", "currentColor");
					titleTxt.setAttribute("font-size", "12.5");
					titleTxt.setAttribute("font-weight", "700");
					const layerNum = Number(node.attributes.layer ?? 0);
					const rowCnt = Number(node.attributes.nodeCount ?? 0);
					const shortKey =
						node.key.length > 18 ? `${node.key.slice(0, 16)}…` : node.key;
					titleTxt.textContent = `${shortKey} (${rowCnt}) · L${layerNum}`;
					const titleTip = document.createElementNS(SVG_NS, "title");
					titleTip.textContent = `${node.key} (${rowCnt} rows · Layer ${layerNum})`;
					titleTxt.append(titleTip);

					const openPillBg = document.createElementNS(SVG_NS, "rect");
					openPillBg.setAttribute("class", "graphology-open-pill");
					openPillBg.setAttribute("x", String(x0 + cardW - 58));
					openPillBg.setAttribute("y", "8");
					openPillBg.setAttribute("width", "48");
					openPillBg.setAttribute("height", "19");
					openPillBg.setAttribute("rx", "9.5");
					openPillBg.setAttribute("fill", "#2563eb");
					openPillBg.setAttribute("fill-opacity", "0.14");

					const openPill = document.createElementNS(SVG_NS, "text");
					openPill.setAttribute("class", "graphology-open-pill");
					openPill.setAttribute("x", String(x0 + cardW - 34));
					openPill.setAttribute("y", "21");
					openPill.setAttribute("text-anchor", "middle");
					openPill.setAttribute("font-size", "10.5");
					openPill.setAttribute("font-weight", "700");
					openPill.setAttribute("fill", "#2563eb");
					openPill.textContent = "열기 →";
					const onOpenClick = (ev: Event): void => {
						ev.stopPropagation();
						emit({ type: "select-table", tableIdentifier: node.key });
					};
					openPillBg.addEventListener("click", onOpenClick);
					openPill.addEventListener("click", onOpenClick);

					innerG.append(hdr, titleTxt, openPillBg, openPill);

					const cols = Array.isArray(node.attributes.columns)
						? (node.attributes.columns as Array<Record<string, unknown>>)
						: [];
					if (cols.length === 0) {
						const noCol = document.createElementNS(SVG_NS, "text");
						noCol.setAttribute("x", String(x0 + 12));
						noCol.setAttribute("y", String(headerH + 18));
						noCol.setAttribute("font-size", "11");
						noCol.setAttribute("opacity", "0.65");
						noCol.textContent = "(속성 칸 없음)";
						innerG.append(noCol);
					} else {
						cols.slice(0, 5).forEach((col, cIdx) => {
							const cy = headerH + 18 + cIdx * rowH;
							const cTxt = document.createElementNS(SVG_NS, "text");
							cTxt.setAttribute("x", String(x0 + 12));
							cTxt.setAttribute("y", String(cy));
							cTxt.setAttribute("font-size", "11");
							const fkTarget = col.foreignKeyTarget
								? ` → FK:${String(col.foreignKeyTarget)}`
								: "";
							cTxt.setAttribute(
								"fill",
								fkTarget ? "#2563eb" : "currentColor",
							);
							const req = col.isRequired ? "*" : "";
							const fullColStr = `${String(col.identifier)}${req} : ${String(col.type ?? "string")}${fkTarget}`;
							cTxt.textContent =
								fullColStr.length > 32
									? `${fullColStr.slice(0, 30)}…`
									: fullColStr;
							innerG.append(cTxt);
						});
					}
					if (cols.length > 5) {
						const moreTxt = document.createElementNS(SVG_NS, "text");
						moreTxt.setAttribute("x", String(x0 + 12));
						moreTxt.setAttribute("y", String(headerH + 18 + 5 * rowH));
						moreTxt.setAttribute("font-size", "10.5");
						moreTxt.setAttribute("opacity", "0.7");
						moreTxt.textContent = `+ ${cols.length - 5}개 항목 더 보기`;
						innerG.append(moreTxt);
					}
					nodeG.append(frame, innerG);
				} else {
					nodeG.setAttribute(
						"class",
						`graph-node${isSelected ? " is-impact" : ""}${dimmed ? " is-dimmed" : ""}`,
					);
					const r = Number(node.attributes.size ?? 14);
					const circle = document.createElementNS(SVG_NS, "circle");
					circle.setAttribute("cx", "0");
					circle.setAttribute("cy", "0");
					circle.setAttribute("r", String(r));
					circle.setAttribute(
						"style",
						`fill: ${String(node.attributes.color ?? "#38bdf8")}; fill-opacity: 0.28; stroke: ${String(node.attributes.color ?? "#38bdf8")};`,
					);
					const lbl = document.createElementNS(SVG_NS, "text");
					lbl.setAttribute("x", "0");
					lbl.setAttribute("y", String(r + 14));
					lbl.setAttribute("text-anchor", "middle");
					const rawLabel = decodeHtmlEntities(
						String(node.attributes.label ?? node.key),
					);
					lbl.textContent =
						rawLabel.length > 22 ? `${rawLabel.slice(0, 19)}...` : rawLabel;
					nodeG.append(circle, lbl);
				}

				let dragged = false;
				nodeG.addEventListener("pointerdown", (startEv) => {
					if ((startEv.target as Element | null)?.classList?.contains("graphology-open-pill")) {
						return;
					}
					dragged = false;
					const startX = startEv.clientX;
					const startY = startEv.clientY;
					const origDelta = dragOffsets.get(node.key) ?? { dx: 0, dy: 0 };
					const baseX = p.x - origDelta.dx;
					const baseY = p.y - origDelta.dy;
					const scaleX = vbW / Math.max(1, svg.clientWidth || vbW);
					const scaleY = vbH / Math.max(1, svg.clientHeight || vbH);

					const onMove = (mv: PointerEvent): void => {
						const mx = (mv.clientX - startX) * scaleX;
						const my = (mv.clientY - startY) * scaleY;
						if (Math.hypot(mx, my) > 3) dragged = true;
						const nextDelta = { dx: origDelta.dx + mx, dy: origDelta.dy + my };
						dragOffsets.set(node.key, nextDelta);
						const nx = baseX + nextDelta.dx;
						const ny = baseY + nextDelta.dy;
						nodePos.set(node.key, { x: nx, y: ny, h: p.h });
						nodeG.setAttribute("transform", `translate(${nx}, ${ny})`);
						redrawEdges();
					};
					const cleanupDrag = (): void => {
						if (typeof window !== "undefined") {
							window.removeEventListener("pointermove", onMove);
							window.removeEventListener("pointerup", onUp);
							window.removeEventListener("pointercancel", onCancel);
						}
						if (activeDragCleanup === cleanupDrag) {
							activeDragCleanup = null;
						}
					};
					const onUp = (): void => {
						cleanupDrag();
						if (!dragged) {
							selectedGraphologyKey =
								selectedGraphologyKey === node.key ? null : node.key;
							if (!isSchemaMode && selectedGraphologyKey) {
								emit({ type: "focus-graph-node", nodeId: node.key });
							} else {
								render(slice);
							}
						}
					};
					const onCancel = (): void => {
						cleanupDrag();
					};
					activeDragCleanup?.();
					activeDragCleanup = cleanupDrag;
					if (typeof window !== "undefined") {
						window.addEventListener("pointermove", onMove);
						window.addEventListener("pointerup", onUp);
						window.addEventListener("pointercancel", onCancel);
					}
				});

				nodesGroup.append(nodeG);
			}

			svg.append(edgesGroup, nodesGroup);
			wrap.append(svg);
			root.append(wrap);
			renderedSpecial = true;
		} else if (diagram?.renderer === "graphiforge") {
			if (diagram.loading && !diagram.svg) {
				const stateCard = document.createElement("div");
				stateCard.className = "graphiforge-state-card";
				const titleEl = document.createElement("strong");
				titleEl.textContent = "GraphiForge 도표를 생성하는 중입니다...";
				const subEl = document.createElement("span");
				subEl.className = "muted";
				subEl.textContent = `모드: ${diagram.mode.toUpperCase()} · 테마: ${diagram.theme} · 라우팅: ${diagram.routing}`;
				stateCard.append(titleEl, subEl);
				root.append(stateCard);
				renderedSpecial = true;
			} else if (!diagram.svg && (diagram.error || !diagram.capabilities.available)) {
				const errCard = document.createElement("div");
				errCard.className = "graphiforge-state-card is-error";
				const titleEl = document.createElement("strong");
				titleEl.textContent = "GraphiForge 도표를 생성할 수 없습니다";
				const descEl = document.createElement("span");
				descEl.textContent =
					diagram.error ||
					diagram.capabilities.reason ||
					"GraphiForge 렌더러를 사용할 수 없습니다.";
				const actions = document.createElement("div");
				actions.className = "chip-list";
				const retryBtn = document.createElement("button");
				retryBtn.type = "button";
				retryBtn.className = "primary";
				retryBtn.textContent = "다시 시도";
				retryBtn.addEventListener("click", () => {
					emit({ type: "configure-diagram", renderer: "graphiforge" });
				});
				const fallbackBtn = document.createElement("button");
				fallbackBtn.type = "button";
				fallbackBtn.textContent = "카드 지도(Graphology)로 보기";
				fallbackBtn.addEventListener("click", () => {
					emit({ type: "configure-diagram", renderer: "graphology" });
				});
				actions.append(retryBtn, fallbackBtn);
				errCard.append(titleEl, descEl, actions);
				root.append(errCard);
				renderedSpecial = true;
			} else if (diagram.svg) {
				const viewer = document.createElement("div");
				viewer.className = "graphiforge-viewer";

				const bar = document.createElement("div");
				bar.className = "graphiforge-viewer__bar";

				const meta = document.createElement("div");
				meta.className = "graphiforge-viewer__meta";
				const gfBadge = document.createElement("span");
				gfBadge.className = "badge badge--accent";
				gfBadge.textContent = "GraphiForge SVG";
				const themeBadge = document.createElement("span");
				themeBadge.className = "badge";
				themeBadge.textContent = diagram.renderedTheme ?? diagram.theme;
				const modeBadge = document.createElement("span");
				modeBadge.className = "badge";
				modeBadge.textContent = (diagram.renderedMode ?? diagram.mode).toUpperCase();
				meta.append(gfBadge, themeBadge, modeBadge);
				if (diagram.elapsedMs !== undefined) {
					const timingBadge = document.createElement("span");
					timingBadge.className = "badge badge--muted mono";
					timingBadge.textContent = `${diagram.elapsedMs}ms`;
					meta.append(timingBadge);
				}
				if (diagram.loading) {
					const loadingBadge = document.createElement("span");
					loadingBadge.className = "badge badge--warn";
					loadingBadge.textContent = "갱신 중...";
					meta.append(loadingBadge);
				}

				const actions = document.createElement("div");
				actions.className = "graphiforge-viewer__actions";
				const zoomReadout = document.createElement("span");
				zoomReadout.className = "badge badge--muted mono";
				zoomReadout.textContent = `${Math.round(zoom * 100)}%`;

				const fitBtn = document.createElement("button");
				fitBtn.type = "button";
				fitBtn.textContent =
					graphiForgeFitMode === "fit" ? "100% 원본 크기" : "화면에 맞추기";
				fitBtn.addEventListener("click", () => {
					graphiForgeFitMode =
						graphiForgeFitMode === "fit" ? "actual" : "fit";
					render(slice);
				});

				const openLightboxBtn = document.createElement("button");
				openLightboxBtn.type = "button";
				openLightboxBtn.className = "primary";
				openLightboxBtn.textContent = "크게 보기";

				const openTabBtn = document.createElement("button");
				openTabBtn.type = "button";
				openTabBtn.textContent = "새 탭 열기";
				openTabBtn.addEventListener("click", () => {
					if (
						typeof URL === "undefined" ||
						typeof URL.createObjectURL !== "function" ||
						!diagram.svg
					) {
						return;
					}
					const blob = new Blob([diagram.svg], {
						type: "image/svg+xml;charset=utf-8",
					});
					const blobUrl = URL.createObjectURL(blob);
					if (typeof window !== "undefined" && typeof window.open === "function") {
						window.open(blobUrl, "_blank", "noopener,noreferrer");
					}
					setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
				});

				const saveSvgBtn = document.createElement("button");
				saveSvgBtn.type = "button";
				saveSvgBtn.append(
					createUiIcon("download") as unknown as Node,
					"SVG 저장",
				);
				saveSvgBtn.addEventListener("click", () => {
					emit({ type: "export-diagram-svg" });
				});

				const rerenderBtn = document.createElement("button");
				rerenderBtn.type = "button";
				rerenderBtn.textContent = "다시 생성";
				rerenderBtn.addEventListener("click", () => {
					emit({ type: "configure-diagram", renderer: "graphiforge" });
				});

				actions.append(
					zoomReadout,
					fitBtn,
					openLightboxBtn,
					openTabBtn,
					saveSvgBtn,
					rerenderBtn,
				);
				bar.append(meta, actions);
				viewer.append(bar);

				const stage = document.createElement("div");
				stage.className = `graph-canvas-wrap graphiforge-viewer__stage ${
					graphiForgeFitMode === "fit" ? "is-fit" : "is-actual"
				}`;

				const sanitizedSvg = sanitizeSvgElement(diagram.svg);
				if (sanitizedSvg) {
					const intrinsicW = extractSvgIntrinsicWidth(sanitizedSvg);
					sanitizedSvg.style.inlineSize =
						graphiForgeFitMode === "fit"
							? `${Math.round(zoom * 100)}%`
							: `${Math.round(intrinsicW * zoom)}px`;
					stage.append(sanitizedSvg);

					openLightboxBtn.addEventListener("click", () => {
						lightboxDialog?.remove?.();
						const dlg = document.createElement(
							"dialog",
						) as HTMLDialogElement;
						dlg.className = "platform-dialog graphiforge-lightbox";
						const dlgHead = document.createElement("div");
						dlgHead.className = "inspector-header";
						const dlgTitle = document.createElement("h2");
						dlgTitle.textContent = `GraphiForge 도표 (${(diagram.renderedMode ?? diagram.mode).toUpperCase()} · ${diagram.renderedTheme ?? diagram.theme})`;
						const dlgBtns = document.createElement("div");
						dlgBtns.className = "chip-list";
						const dlgSave = document.createElement("button");
						dlgSave.type = "button";
						dlgSave.textContent = "SVG 저장";
						dlgSave.addEventListener("click", () =>
							emit({ type: "export-diagram-svg" }),
						);
						const dlgClose = document.createElement("button");
						dlgClose.type = "button";
						dlgClose.className = "primary";
						dlgClose.textContent = "닫기";
						const closeDlg = (): void => {
							if (typeof dlg.close === "function") dlg.close();
							else dlg.removeAttribute("open");
							dlg.remove?.();
							if (lightboxDialog === dlg) lightboxDialog = null;
						};
						dlgClose.addEventListener("click", closeDlg);
						dlgBtns.append(dlgSave, dlgClose);
						dlgHead.append(dlgTitle, dlgBtns);

						const dlgStage = document.createElement("div");
						dlgStage.className = "graphiforge-lightbox__stage";
						const clonedSvg = sanitizeSvgElement(diagram.svg ?? "");
						if (clonedSvg) {
							clonedSvg.style.inlineSize = "100%";
							dlgStage.append(clonedSvg);
						}
						dlg.append(dlgHead, dlgStage);
						root?.append(dlg);
						lightboxDialog = dlg;
						if (typeof dlg.showModal === "function") {
							dlg.showModal();
						} else {
							dlg.setAttribute("open", "true");
						}
					});

					stage.addEventListener("mousedown", (startEv) => {
						const startX = startEv.clientX;
						const startY = startEv.clientY;
						const startLeft = stage.scrollLeft;
						const startTop = stage.scrollTop;
						stage.classList.add("is-dragging");
						const onMove = (mv: MouseEvent): void => {
							stage.scrollLeft = startLeft - (mv.clientX - startX);
							stage.scrollTop = startTop - (mv.clientY - startY);
						};
						const cleanup = (): void => {
							stage.classList.remove("is-dragging");
							if (typeof window !== "undefined") {
								window.removeEventListener("mousemove", onMove);
								window.removeEventListener("mouseup", cleanup);
							}
							if (activeDragCleanup === cleanup) {
								activeDragCleanup = null;
							}
						};
						activeDragCleanup?.();
						activeDragCleanup = cleanup;
						if (typeof window !== "undefined") {
							window.addEventListener("mousemove", onMove);
							window.addEventListener("mouseup", cleanup);
						}
					});
				} else {
					const fallbackMsg = document.createElement("p");
					fallbackMsg.className = "muted";
					fallbackMsg.textContent =
						"SVG 미리보기를 표시할 수 있는 브라우저 파서가 준비되지 않았습니다 ('SVG 저장'으로 다운로드 가능).";
					stage.append(fallbackMsg);
				}

				viewer.append(stage);

				if (!isUserMode && diagram.dot) {
					const dotDetails = document.createElement("details");
					dotDetails.className = "dev-drawer";
					const dotSummary = document.createElement("summary");
					dotSummary.textContent = "GraphiForge 입력 DOT 소스 보기";
					const dotPre = document.createElement("pre");
					dotPre.className = "raw-json";
					dotPre.textContent = diagram.dot;
					dotDetails.append(dotSummary, dotPre);
					viewer.append(dotDetails);
				}

				root.append(viewer);
				renderedSpecial = true;
			}
		}

		if (!renderedSpecial && hasGraphNodes && graph) {
			const wrap = document.createElement("div");
			wrap.className = "graph-canvas-wrap";

			const width = Math.round(760 * zoom);
			const height = Math.round(380 * zoom);
			const svg = document.createElementNS(SVG_NS, "svg");
			svg.setAttribute("class", "graph-svg");
			svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
			svg.setAttribute("role", "img");
			svg.setAttribute(
				"aria-label",
				`Graph visualization with ${graph.nodes.length} nodes and ${graph.edges.length} edges`,
			);

			const defs = document.createElementNS(SVG_NS, "defs");
			const marker = document.createElementNS(SVG_NS, "marker");
			marker.setAttribute("id", "graph-arrow");
			marker.setAttribute("viewBox", "0 0 10 10");
			marker.setAttribute("refX", "18");
			marker.setAttribute("refY", "5");
			marker.setAttribute("markerWidth", "6");
			marker.setAttribute("markerHeight", "6");
			marker.setAttribute("orient", "auto-start-reverse");
			const path = document.createElementNS(SVG_NS, "path");
			path.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
			path.setAttribute("fill", "currentColor");
			marker.append(path);
			defs.append(marker);
			svg.append(defs);

			const cx = width / 2;
			const cy = height / 2;
			const radiusX = Math.max(110, width * 0.36);
			const radiusY = Math.max(90, height * 0.34);

			const coords = new Map<string, { x: number; y: number }>();
			const total = graph.nodes.length;
			graph.nodes.forEach((node, idx) => {
				const angle =
					total === 1 ? 0 : (2 * Math.PI * idx) / total - Math.PI / 2;
				coords.set(node.id, {
					x: cx + Math.cos(angle) * radiusX,
					y: cy + Math.sin(angle) * radiusY,
				});
			});

			const hasFocus = Boolean(graph.focusNodeId);

			for (const edge of graph.edges) {
				const src = coords.get(edge.sourceId);
				const dst = coords.get(edge.targetId);
				if (!src || !dst) continue;
				const line = document.createElementNS(SVG_NS, "line");
				line.setAttribute("x1", String(src.x));
				line.setAttribute("y1", String(src.y));
				line.setAttribute("x2", String(dst.x));
				line.setAttribute("y2", String(dst.y));
				const isImpactEdge =
					hasFocus &&
					graph.impactNodeIds.includes(edge.sourceId) &&
					graph.impactNodeIds.includes(edge.targetId);
				line.setAttribute(
					"class",
					`graph-edge${isImpactEdge ? " is-impact" : ""}`,
				);
				line.setAttribute("stroke-width", isImpactEdge ? "2.4" : "1.4");
				line.setAttribute("marker-end", "url(#graph-arrow)");
				const titleEl = document.createElementNS(SVG_NS, "title");
				titleEl.textContent = `${edge.sourceId} --[${edge.relationType}]--> ${edge.targetId}`;
				line.append(titleEl);
				svg.append(line);
			}

			for (const node of graph.nodes) {
				const pt = coords.get(node.id);
				if (!pt) continue;
				const g = document.createElementNS(SVG_NS, "g");
				const dimmed = hasFocus && !node.inImpactSet;
				g.setAttribute(
					"class",
					`graph-node${node.inImpactSet ? " is-impact" : ""}${dimmed ? " is-dimmed" : ""}`,
				);
				g.setAttribute("tabindex", "0");

				const r = Math.min(
					26,
					Math.max(12, Math.round(12 + node.pageRank * 24)),
				);
				const circle = document.createElementNS(SVG_NS, "circle");
				circle.setAttribute("cx", String(pt.x));
				circle.setAttribute("cy", String(pt.y));
				circle.setAttribute("r", String(r));

				const label = document.createElementNS(SVG_NS, "text");
				label.setAttribute("x", String(pt.x));
				label.setAttribute("y", String(pt.y + r + 14));
				label.setAttribute("text-anchor", "middle");
				const cleanLabel = decodeHtmlEntities(node.label);
				const shortLabel =
					cleanLabel.length > 22 ? `${cleanLabel.slice(0, 19)}...` : cleanLabel;
				label.textContent = shortLabel;

				const tooltip = document.createElementNS(SVG_NS, "title");
				tooltip.textContent = `${cleanLabel} (#${node.id}) · PR ${node.pageRank.toFixed(3)} · SCC #${node.sccClusterId} · degree ${node.degree}`;

				const triggerSelect = (): void => {
					emit({ type: "open-detail", nodeId: node.id });
				};
				g.addEventListener("click", triggerSelect);
				g.addEventListener("keydown", (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						triggerSelect();
					}
				});

				g.append(tooltip, circle, label);
				svg.append(g);
			}

			wrap.append(svg);
			root.append(wrap);
		} else if (!renderedSpecial && diagram?.dot) {
			const pre = document.createElement("pre");
			pre.className = "graph-canvas-wrap";
			pre.style.padding = "0.75rem";
			pre.style.fontSize = "0.76rem";
			pre.style.overflow = "auto";
			pre.textContent = diagram.dot;
			root.append(pre);
		}

		// Accessible metric summary under details
		if (hasGraphNodes && graph) {
			const summaryDetails = document.createElement("details");
			summaryDetails.style.marginTop = "0.75rem";
			const sumLabel = document.createElement("summary");
			sumLabel.textContent = `Graph Analytics (${graph.nodes.length} nodes · ${graph.edges.length} edges · ${graph.impactNodeIds.length} in focus impact)`;
			summaryDetails.append(sumLabel);

			const metricList = document.createElement("ul");
			metricList.className = "relation-list";
			metricList.style.marginTop = "0.5rem";
			const ranked = [...graph.nodes].sort((a, b) => b.pageRank - a.pageRank);
			for (const n of ranked) {
				const li = document.createElement("li");
				li.className = "relation-item";
				li.textContent = `${n.label} (#${n.id}) — PageRank ${n.pageRank.toFixed(4)} · SCC #${n.sccClusterId} · Degree ${n.degree}`;
				metricList.append(li);
			}
			summaryDetails.append(metricList);
			root.append(summaryDetails);
		}
	};

	return {
		id: "graph",
		label: "관계 지도",
		supports(table, _columns, slice) {
			if (!table) return false;
			return (
				(slice?.relations.length ?? 0) > 0 ||
				(slice?.rows.length ?? 0) > 0 ||
				slice?.diagram?.mode === "erd"
			);
		},
		mount(container, onIntent) {
			root = container;
			emit = onIntent;
		},
		update(slice) {
			render(slice);
		},
		destroy() {
			activeDragCleanup?.();
			activeDragCleanup = null;
			lightboxDialog?.remove?.();
			lightboxDialog = null;
			zoom = 1;
			graphiForgeFitMode = "fit";
			selectedTypes = null;
			selectedGraphologyKey = null;
			lastTableIdentifier = null;
			lastDiagramMode = null;
			dragOffsets.clear();
			root?.replaceChildren();
			root = null;
		},
	};
}
