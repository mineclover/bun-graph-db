import type { PresetBlueprintName } from "@/application/blueprints/PresetBlueprints.js";
import type {
	MemoryStatsOutput,
	RecalledMemoryHit,
} from "@/application/services/AiMemoryService.js";
import {
	buildSchemaErdRelations,
	computeDiagramSubgraph,
	type ErdSchemaTableInput,
	exportGraphToDot,
	exportSchemaToErdDot,
	GRAPHIFORGE_ROUTING_MODES,
	GRAPHIFORGE_THEME_PRESETS,
} from "@/application/services/DiagramDotExporter.js";
import {
	exportSchemaToGraphology,
	exportSubgraphToGraphology,
	type SerializedGraphologyGraph,
} from "@/application/services/GraphologyExporter.js";
import type {
	ArchitectureAuditResult,
	IaOutlineNode,
	IaOutlineResult,
} from "@/application/services/InformationArchitectureTypes.js";
import {
	classifyTablesForAudience,
	getWorkspaceAudiencePolicy,
	humanizeTableLabel,
	isViewAllowedInAudience,
	resolveInitialAudience,
	resolveInitialDensity,
	writeStoredAudience,
	writeStoredDensity,
} from "@/presentation/ui/aspects/WorkspaceAudienceAspect.js";
import { AuthoringCommandStack } from "@/presentation/ui/authoring/AuthoringController.js";
import { createDefaultFieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import {
	buildTableHandbookMarkdown,
	createUiIcon,
	decodeHtmlEntities,
	decodeOptionalHtmlEntities,
	type UiIconName,
	UI_VIEWS_TABLE_IDENTIFIER,
} from "@/presentation/ui/clients/sharedHelpers.js";
import { mountQuickCaptureDialog } from "@/presentation/ui/components/QuickCaptureDialog.js";
import { mountRightInspectorDrawer } from "@/presentation/ui/components/RightInspectorDrawer.js";
import { mountSchemaBuilderDialog } from "@/presentation/ui/components/SchemaBuilderDialog.js";
import type {
	AutoQueryTemplateSummary,
	DiagramRendererCapabilities,
	DiagramRendererKind,
	DiagramViewMode,
	DiagramViewState,
	GraphSubgraph,
	IGraphPlatformClient,
	IVisualizationPlugin,
	PlatformRelation,
	PlatformRelationType,
	PlatformRow,
	PlatformTableDoc,
	PlatformTableSummary,
	SavedViewConfig,
	UiAudienceMode,
	UiDensityMode,
	ViewDataSlice,
	ViewIntent,
	ViewPluginId,
} from "@/presentation/ui/contracts.js";
import { createDefaultViewRegistry } from "@/presentation/ui/views/ViewRegistry.js";
import {
	buildFilterQueryFromFacets,
	confirmDestructiveAction,
	downloadTextFile,
	installRovingFocusFallback,
	nextWorkspaceInstancePrefix,
	readQuickstartVisible,
	resolveInitialTheme,
	writeQuickstartVisible,
} from "@/presentation/ui/workspace/workspaceHelpers.js";

export interface MountGraphPlatformWorkspaceOptions {
	title?: string;
	version?: string;
	initialTable?: string;
	initialView?: ViewPluginId;
	initialSnapshotKey?: string;
	initialAudience?: UiAudienceMode;
	initialDensity?: UiDensityMode;
}

export interface GraphPlatformWorkspaceHandle {
	refresh(): Promise<void>;
	selectTable(tableIdentifier: string): Promise<void>;
	selectView(viewId: ViewPluginId): void;
	setAudience(audience: UiAudienceMode): void;
	setDensity(density: UiDensityMode): void;
	destroy(): void;
}

/**
 * @doc [[ArchitectureSpec#REQ-UI-001]]
 * @responsibility 8대 시각화 플러그인과 단방향 ViewDataSlice/ViewIntent 루프를 조율하는 플랫폼 워크스페이스 셸
 * @invariants 비동기 refresh() 경합 시 refreshSeq 시퀀스 가드로 오래된 응답을 폐기한다
 */
function decodeRowAttributes(
	raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!raw) return {};
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === "string") {
			out[k] = decodeHtmlEntities(v);
		} else if (Array.isArray(v)) {
			out[k] = v.map((item) =>
				typeof item === "string" ? decodeHtmlEntities(item) : item,
			);
		} else {
			out[k] = v;
		}
	}
	return out;
}

function decodeOutlineTree(outline: IaOutlineResult | undefined): IaOutlineResult | undefined {
	if (!outline) return undefined;
	const walk = (node: IaOutlineNode): IaOutlineNode => ({
		...node,
		title: decodeOptionalHtmlEntities(node.title) ?? null,
		content: decodeHtmlEntities(node.content),
		children: node.children.map(walk),
	});
	return {
		...outline,
		roots: outline.roots.map(walk),
	};
}

export function mountGraphPlatformWorkspace(
	root: HTMLElement,
	client: IGraphPlatformClient,
	options: MountGraphPlatformWorkspaceOptions = {},
): GraphPlatformWorkspaceHandle {
	const editors = createDefaultFieldEditorRegistry();
	const plugins: IVisualizationPlugin[] = createDefaultViewRegistry(editors, client);
	const commandStack = new AuthoringCommandStack();
	const instancePrefix = nextWorkspaceInstancePrefix();

	let activeTableIdentifier: string | null = options.initialTable ?? null;
	let activeViewId: ViewPluginId = options.initialView ?? "table";
	let activeSubtreeRootId: string | null = null;
	let activeFacets: Record<string, string> = {};
	let filterQueryOverride: string | undefined;
	let sortColumn: string | null = "id";
	let sortDirection: "ascending" | "descending" = "ascending";
	let searchQuery = "";
	let selectedNodeId: string | null = null;
	let focusGraphNodeId: string | null = null;
	let graphRelationTypes: string[] = [];
	let groupByColumn: string | null = null;
	let refreshSeq = 0;
	let internalMutationDepth = 0;
	let externalRefreshTimer: ReturnType<typeof setTimeout> | null = null;
	let railCollapsed = false;
	let railSearchQuery = "";
	let mountedPlugin: IVisualizationPlugin | null = null;

	const withInternalMutation = async <T>(fn: () => Promise<T>): Promise<T> => {
		internalMutationDepth += 1;
		try {
			return await fn();
		} finally {
			internalMutationDepth -= 1;
		}
	};

	// Last fetched slice cache
	let tables: PlatformTableSummary[] = [];
	let currentOutline: IaOutlineResult | undefined;
	let currentTopicOutline: IaOutlineResult | undefined;
	let currentGraph: GraphSubgraph | undefined;
	let currentAudit: ArchitectureAuditResult | undefined;
	let currentMemoryHits: RecalledMemoryHit[] = [];
	let currentMemoryStats: MemoryStatsOutput | undefined;
	let currentRelations: PlatformRelation[] = [];
	let currentRelationTypes: PlatformRelationType[] = [];
	let savedViews: SavedViewConfig[] = [];
	let opsHealth: Record<string, unknown> | undefined;
	let opsMetrics: Record<string, unknown> | undefined;
	let opsAuditLog: Record<string, unknown> | undefined;
	let diagramMode: DiagramViewMode = "graph";
	let diagramRenderer: DiagramRendererKind = "builtin";
	let diagramTheme = "cloud-light";
	let diagramRouting = "auto";
	let diagramLineJump = true;
	let diagramRankdir: "TB" | "LR" = "TB";
	let diagramCapabilities: DiagramRendererCapabilities = {
		available: false,
		dotAvailable: false,
		themes: GRAPHIFORGE_THEME_PRESETS,
		routingModes: GRAPHIFORGE_ROUTING_MODES,
		reason:
			client.mode === "local-headless"
				? "GraphiForge styled SVG rendering requires Node HTTP Studio server; built-in SVG and DOT export work offline."
				: "Checking GraphiForge renderer capabilities...",
	};
	let diagramCapabilitiesLoaded = false;
	let diagramLoading = false;
	let diagramError: string | undefined;
	let diagramSvg: string | undefined;
	let diagramDot: string | undefined;
	let diagramGraphology: SerializedGraphologyGraph | undefined;
	let currentSchemaGraphology: SerializedGraphologyGraph | undefined;
	let currentAutoTemplates: AutoQueryTemplateSummary[] = [];
	let currentTableDocs: PlatformTableDoc[] = [];
	let currentRefCandidatesByTable: Record<
		string,
		Array<{ id: string; label: string }>
	> = {};
	let diagramRenderedTheme: string | undefined;
	let diagramRenderedRouting: string | undefined;
	let diagramRenderedMode: DiagramViewMode | undefined;
	let diagramElapsedMs: number | undefined;
	let diagramRequestSeq = 0;
	let currentSlice: ViewDataSlice = {
		mode: client.mode,
		table: null,
		tables: [],
		columns: [],
		columnProfile: null,
		rows: [],
		relations: [],
		relationTypes: [],
		facets: {},
		selection: new Set(),
		activeSubtreeRootId: null,
		activeFacets: {},
		sortColumn: "id",
		sortDirection: "ascending",
		searchQuery: "",
		groupByColumn: null,
		graphRelationTypes: [],
	};

	root.replaceChildren();
	const shell = document.createElement("div");
	shell.className = "workspace-shell";

	let uiTheme: "light" | "dark" = resolveInitialTheme();
	let uiAudience: UiAudienceMode = resolveInitialAudience(options.initialAudience);
	let uiDensity: UiDensityMode = resolveInitialDensity(options.initialDensity);
	shell.dataset.theme = uiTheme;
	shell.dataset.audience = uiAudience;
	shell.dataset.density = uiDensity;
	if (typeof document !== "undefined" && document.documentElement) {
		document.documentElement.dataset.theme = uiTheme;
	}
	let showQuickstart = readQuickstartVisible();

	// 1. Top Command Bar
	const header = document.createElement("header");
	header.className = "top-bar";

	const topLeft = document.createElement("div");
	topLeft.className = "top-bar__left";
	const toggleRailBtn = document.createElement("button");
	toggleRailBtn.type = "button";
	toggleRailBtn.setAttribute("aria-label", "Toggle navigation rail");
	toggleRailBtn.setAttribute("aria-expanded", "true");
	toggleRailBtn.textContent = "☰ Nav";

	const h1 = document.createElement("h1");
	h1.className = "top-bar__title";
	h1.textContent = options.title ?? "Bun Graph DB Platform";
	const verBadge = document.createElement("span");
	verBadge.className = "badge";
	verBadge.textContent = `v${options.version ?? "1.0.0"}`;
	const modeBadge = document.createElement("span");
	modeBadge.className = "badge badge--accent";
	modeBadge.textContent = client.mode;
	h1.append(verBadge, modeBadge);
	topLeft.append(toggleRailBtn, h1);

	const topCenter = document.createElement("div");
	topCenter.className = "top-bar__center";
	const tablist = document.createElement("div");
	tablist.className = "view-tablist";
	tablist.setAttribute("focusgroup", "tablist nomemory");
	tablist.setAttribute("aria-label", "Visualization views");
	const tabButtons = new Map<ViewPluginId, HTMLButtonElement>();
	const tabLabelSpans = new Map<ViewPluginId, HTMLSpanElement>();
	for (const plugin of plugins) {
		const tab = document.createElement("button");
		tab.type = "button";
		tab.className = "view-tab";
		tab.dataset.viewId = plugin.id;
		const labelSpan = document.createElement("span");
		labelSpan.textContent = plugin.label;
		tab.append(
			createUiIcon(plugin.id as UiIconName) as unknown as Node,
			labelSpan,
		);
		tab.setAttribute("aria-selected", plugin.id === activeViewId ? "true" : "false");
		if (plugin.id === activeViewId) tab.setAttribute("focusgroupstart", "");
		tab.addEventListener("click", () => {
			selectView(plugin.id);
		});
		tabButtons.set(plugin.id, tab);
		tabLabelSpans.set(plugin.id, labelSpan);
		tablist.append(tab);
	}
	const tabFocusHandle = installRovingFocusFallback(tablist, ".view-tab", "horizontal");
	topCenter.append(tablist);

	const topRight = document.createElement("div");
	topRight.className = "top-bar__right";
	const actionToolbar = document.createElement("div");
	actionToolbar.setAttribute("role", "toolbar");
	actionToolbar.setAttribute("focusgroup", "toolbar wrap");
	actionToolbar.setAttribute("aria-label", "Workspace authoring actions");

	const undoGroup = document.createElement("div");
	undoGroup.setAttribute("role", "group");
	undoGroup.setAttribute("aria-label", "History");
	const undoBtn = document.createElement("button");
	undoBtn.type = "button";
	undoBtn.textContent = "Undo";
	const redoBtn = document.createElement("button");
	redoBtn.type = "button";
	redoBtn.textContent = "Redo";
	undoGroup.append(undoBtn, redoBtn);

	const sep1 = document.createElement("span");
	sep1.setAttribute("role", "separator");
	sep1.setAttribute("aria-orientation", "vertical");

	const authorGroup = document.createElement("div");
	authorGroup.setAttribute("role", "group");
	authorGroup.setAttribute("aria-label", "Create and save");
	const newBtn = document.createElement("button");
	newBtn.type = "button";
	newBtn.className = "primary";
	newBtn.textContent = "+ New";
	const saveViewBtn = document.createElement("button");
	saveViewBtn.type = "button";
	saveViewBtn.textContent = "Save View";
	authorGroup.append(newBtn, saveViewBtn);

	const audienceSwitch = document.createElement("div");
	audienceSwitch.className = "audience-switch";
	audienceSwitch.setAttribute("role", "group");
	audienceSwitch.setAttribute("aria-label", "화면 모드 전환");
	const userModeBtn = document.createElement("button");
	userModeBtn.type = "button";
	userModeBtn.className = "audience-switch__btn";
	userModeBtn.dataset.audience = "user";
	userModeBtn.textContent = "일반";
	const devModeBtn = document.createElement("button");
	devModeBtn.type = "button";
	devModeBtn.className = "audience-switch__btn";
	devModeBtn.dataset.audience = "developer";
	devModeBtn.textContent = "개발자";
	audienceSwitch.append(userModeBtn, devModeBtn);

	let snapSepRef: HTMLSpanElement | null = null;
	let snapGroupRef: HTMLDivElement | null = null;
	let authBtnRef: HTMLButtonElement | null = null;

	actionToolbar.append(audienceSwitch, undoGroup, sep1, authorGroup);

	if (client.saveSnapshot) {
		const sep2 = document.createElement("span");
		sep2.setAttribute("role", "separator");
		sep2.setAttribute("aria-orientation", "vertical");
		const snapGroup = document.createElement("div");
		snapGroup.setAttribute("role", "group");
		snapGroup.setAttribute("aria-label", "Browser snapshots");
		const saveSnapBtn = document.createElement("button");
		saveSnapBtn.type = "button";
		saveSnapBtn.textContent = "Save Snapshot";
		const restoreSnapBtn = document.createElement("button");
		restoreSnapBtn.type = "button";
		restoreSnapBtn.textContent = "Restore Snapshot";
		saveSnapBtn.addEventListener("click", async () => {
			try {
				const res = await client.saveSnapshot?.(
					options.initialSnapshotKey ?? "latest",
				);
				setStatus(`Saved snapshot '${res?.key}' (${res?.bytes ?? 0} bytes).`);
			} catch (err) {
				setStatus(err instanceof Error ? err.message : String(err), true);
			}
		});
		restoreSnapBtn.addEventListener("click", async () => {
			try {
				await client.restoreSnapshot?.(options.initialSnapshotKey ?? "latest");
				await refresh();
				setStatus("Restored IndexedDB snapshot.");
			} catch (err) {
				setStatus(err instanceof Error ? err.message : String(err), true);
			}
		});
		snapGroup.append(saveSnapBtn, restoreSnapBtn);
		snapSepRef = sep2;
		snapGroupRef = snapGroup;
		actionToolbar.append(sep2, snapGroup);
	}

	if (client.setAuthToken) {
		const authPopoverId = `${instancePrefix}auth-popover`;
		const authBtn = document.createElement("button");
		authBtn.type = "button";
		authBtn.setAttribute("popovertarget", authPopoverId);
		authBtn.textContent = "Token";
		authBtnRef = authBtn;
		actionToolbar.append(authBtn);

		const authPop = document.createElement("div");
		authPop.id = authPopoverId;
		authPop.setAttribute("popover", "auto");
		authPop.className = "platform-popover";
		const authForm = document.createElement("form");
		authForm.className = "form-grid";
		const authLbl = document.createElement("label");
		authLbl.textContent = "Bearer Token (sessionStorage)";
		const authInput = document.createElement("input");
		authInput.type = "password";
		authInput.value = client.getAuthToken?.() ?? "";
		authInput.placeholder = "Paste access token...";
		const applyAuthBtn = document.createElement("button");
		applyAuthBtn.type = "submit";
		applyAuthBtn.className = "primary";
		applyAuthBtn.textContent = "Apply Token";
		authForm.append(authLbl, authInput, applyAuthBtn);
		authForm.addEventListener("submit", async (event) => {
			event.preventDefault();
			client.setAuthToken?.(authInput.value.trim());
			try {
				if (typeof sessionStorage !== "undefined") {
					sessionStorage.setItem("bun_graph_db_token", authInput.value.trim());
				}
			} catch {
				// Ignore sandbox storage errors
			}
			authPop.hidePopover?.();
			await refresh();
			setStatus("Applied Bearer token.");
		});
		authPop.append(authForm);
		shell.append(authPop);
	}

	const themeBtn = document.createElement("button");
	themeBtn.type = "button";
	themeBtn.className = "ghost";
	const syncThemeBtn = (): void => {
		themeBtn.replaceChildren(
			createUiIcon(uiTheme === "light" ? "moon" : "sun") as unknown as Node,
			uiTheme === "light" ? "어둡게" : "밝게",
		);
		themeBtn.setAttribute(
			"aria-label",
			uiTheme === "light" ? "Switch to dark theme" : "Switch to light theme",
		);
	};
	syncThemeBtn();
	themeBtn.addEventListener("click", () => {
		uiTheme = uiTheme === "light" ? "dark" : "light";
		shell.dataset.theme = uiTheme;
		if (typeof document !== "undefined" && document.documentElement) {
			document.documentElement.dataset.theme = uiTheme;
		}
		syncThemeBtn();
		try {
			if (typeof localStorage !== "undefined") {
				localStorage.setItem("bun_graph_db_theme", uiTheme);
			}
		} catch {
			// ignore sandbox storage restrictions
		}
	});

	const helpToggleBtn = document.createElement("button");
	helpToggleBtn.type = "button";
	helpToggleBtn.className = "ghost";
	helpToggleBtn.append(createUiIcon("help") as unknown as Node, "사용법");
	helpToggleBtn.setAttribute("aria-pressed", String(showQuickstart));
	helpToggleBtn.addEventListener("click", () => {
		showQuickstart = !showQuickstart;
		quickstartEl.hidden = !showQuickstart;
		helpToggleBtn.setAttribute("aria-pressed", String(showQuickstart));
		writeQuickstartVisible(showQuickstart);
	});

	const densityBtn = document.createElement("button");
	densityBtn.type = "button";
	densityBtn.className = "ghost";
	densityBtn.dataset.densityToggle = "true";
	const syncDensityBtn = (): void => {
		densityBtn.textContent =
			uiDensity === "comfortable" ? "편안하게" : "촘촘하게";
		densityBtn.setAttribute(
			"aria-pressed",
			uiDensity === "compact" ? "true" : "false",
		);
		densityBtn.setAttribute(
			"aria-label",
			uiDensity === "comfortable"
				? "Switch to compact table density"
				: "Switch to comfortable table density",
		);
	};
	syncDensityBtn();

	const refreshBtn = document.createElement("button");
	refreshBtn.type = "button";
	refreshBtn.append(createUiIcon("refresh") as unknown as Node, "새로고침");
	actionToolbar.append(densityBtn, themeBtn, helpToggleBtn, refreshBtn);
	installRovingFocusFallback(actionToolbar, "button", "horizontal");

	topRight.append(actionToolbar);
	header.append(topLeft, topCenter, topRight);

	// 2. Main 3-Zone Body
	const bodyGrid = document.createElement("div");
	bodyGrid.className = "workspace-body";

	const leftRail = document.createElement("aside");
	leftRail.className = "left-rail";
	leftRail.setAttribute("aria-label", "Tables, Topic Tree, and Saved Views");

	const centerStage = document.createElement("main");
	centerStage.className = "center-stage";

	// Center stage toolbar (search + KPIs)
	const stageToolbar = document.createElement("div");
	stageToolbar.className = "stage-toolbar";
	const searchForm = document.createElement("form");
	searchForm.className = "chip-list";
	const searchWrap = document.createElement("div");
	searchWrap.className = "search-input-wrap";
	const searchInput = document.createElement("input");
	searchInput.type = "search";
	searchInput.placeholder = "제목, 내용, 속성 검색... (/ 포커스 · ⌘K 빠른 추가)";
	searchInput.setAttribute("aria-label", "Search active table");
	const searchClearBtn = document.createElement("button");
	searchClearBtn.type = "button";
	searchClearBtn.className = "ghost search-clear-btn";
	searchClearBtn.setAttribute("aria-label", "Clear search query");
	searchClearBtn.textContent = "×";
	searchClearBtn.hidden = true;
	searchInput.addEventListener("input", () => {
		searchClearBtn.hidden = searchInput.value.length === 0;
	});
	searchClearBtn.addEventListener("click", async () => {
		searchInput.value = "";
		searchQuery = "";
		searchClearBtn.hidden = true;
		await refresh();
		setStatus("Cleared search query.");
	});
	searchWrap.append(searchInput, searchClearBtn);
	const searchBtn = document.createElement("button");
	searchBtn.type = "submit";
	searchBtn.textContent = "검색";
	const kpiStrip = document.createElement("div");
	kpiStrip.className = "kpi-strip";
	searchForm.append(searchWrap, searchBtn);
	stageToolbar.append(searchForm, kpiStrip);

	const quickstartEl = document.createElement("div");
	quickstartEl.className = "quickstart-strip";
	quickstartEl.setAttribute("aria-label", "3단계 빠른 시작 가이드");
	quickstartEl.hidden = !showQuickstart;
	const makeQuickStep = (
		num: string,
		title: string,
		desc: string,
		onClick: () => void,
	): HTMLButtonElement => {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "quickstart-step";
		const badge = document.createElement("span");
		badge.className = "quickstart-step__num";
		badge.textContent = num;
		const body = document.createElement("span");
		body.className = "quickstart-step__body";
		const t = document.createElement("span");
		t.className = "quickstart-step__title";
		t.textContent = title;
		const d = document.createElement("span");
		d.className = "quickstart-step__desc";
		d.textContent = desc;
		body.append(t, d);
		btn.append(badge, body);
		btn.addEventListener("click", onClick);
		return btn;
	};
	const closeGuideBtn = document.createElement("button");
	closeGuideBtn.type = "button";
	closeGuideBtn.className = "ghost";
	closeGuideBtn.textContent = "닫기 ×";
	closeGuideBtn.addEventListener("click", () => {
		showQuickstart = false;
		quickstartEl.hidden = true;
		helpToggleBtn.setAttribute("aria-pressed", "false");
		writeQuickstartVisible(false);
	});
	quickstartEl.append(
		makeQuickStep(
			"1",
			"표 만들기 (+ Table)",
			"저장할 칸 이름과 다른 표 연결(FK)을 정해요",
			() => schemaBuilder.open(currentSlice, "table"),
		),
		makeQuickStep(
			"2",
			"데이터 넣기 · 찾기",
			"API 코드 없이 빈칸만 채워서 바로 저장해요",
			() => selectView("query"),
		),
		makeQuickStep(
			"3",
			"관계 지도 보기",
			"모든 표가 선으로 연결된 그림을 확인해요",
			() => {
				diagramMode = "erd";
				diagramRenderer = "graphology";
				activeViewId = "graph";
				void refresh();
			},
		),
		closeGuideBtn,
	);

	const tableContextStrip = document.createElement("div");
	tableContextStrip.className = "table-context-strip";
	tableContextStrip.setAttribute("aria-label", "선택한 표의 요약과 설명 바로가기");

	const pluginCanvas = document.createElement("section");
	pluginCanvas.className = "stage-canvas";
	pluginCanvas.setAttribute("aria-label", "Active visualization panel");

	const footerBar = document.createElement("div");
	footerBar.className = "status-bar";
	const statusMsg = document.createElement("p");
	statusMsg.className = "status-message";
	statusMsg.setAttribute("role", "status");
	statusMsg.textContent = "Initializing workspace...";
	const footerMeta = document.createElement("span");
	footerMeta.className = "mono muted";
	footerBar.append(statusMsg, footerMeta);

	const rawDetails = document.createElement("details");
	rawDetails.className = "dev-drawer";
	const rawSummary = document.createElement("summary");
	rawSummary.textContent = "개발자용 전체 상태 (Raw Slice JSON)";
	const rawPre = document.createElement("pre");
	rawPre.className = "raw-json";
	rawDetails.append(rawSummary, rawPre);

	centerStage.append(
		stageToolbar,
		quickstartEl,
		tableContextStrip,
		pluginCanvas,
		footerBar,
		rawDetails,
	);

	const inspectorEl = document.createElement("aside");
	inspectorEl.className = "inspector-drawer";
	inspectorEl.setAttribute("aria-label", "Node detail and relation composer");
	inspectorEl.hidden = true;

	bodyGrid.append(leftRail, centerStage, inspectorEl);
	shell.append(header, bodyGrid);
	root.append(shell);

	const setStatus = (message: string, isError = false): void => {
		statusMsg.textContent = message;
		statusMsg.classList.toggle("is-error", isError);
	};

	const inspector = mountRightInspectorDrawer(
		inspectorEl,
		editors,
		(intent) => {
			void handleIntent(intent);
		},
		() => {
			selectedNodeId = null;
			bodyGrid.classList.remove("has-inspector");
			inspector.render(null, currentSlice);
			renderActivePlugin();
		},
	);

	const quickCapture = mountQuickCaptureDialog(
		shell,
		client,
		editors,
		async (msg, focusTable) => {
			if (focusTable) activeTableIdentifier = focusTable;
			await refresh();
			setStatus(msg);
		},
		(errMsg) => setStatus(errMsg, true),
		commandStack,
	);

	const schemaBuilder = mountSchemaBuilderDialog(
		shell,
		client,
		async (msg, selectTableIdentifier) => {
			if (selectTableIdentifier) {
				activeTableIdentifier = selectTableIdentifier;
				selectedNodeId = null;
				activeSubtreeRootId = null;
				activeFacets = {};
			}
			await refresh();
			setStatus(msg);
		},
		(errMsg) => setStatus(errMsg, true),
	);

	const renderTableNavItems = (listHost: HTMLElement): void => {
		listHost.replaceChildren();
		const q = railSearchQuery.trim().toLowerCase();
		const filteredTables = q
			? tables.filter(
					(t) =>
						t.identifier.toLowerCase().includes(q) ||
						humanizeTableLabel(t.identifier).toLowerCase().includes(q),
				)
			: tables;
		const { userTables, systemTables } = classifyTablesForAudience(
			filteredTables,
			activeTableIdentifier,
		);

		const makeTableNavLi = (
			t: PlatformTableSummary,
			useHumanLabel: boolean,
		): HTMLLIElement => {
			const li = document.createElement("li");
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = `nav-item-btn${t.identifier === activeTableIdentifier ? " is-active" : ""}`;
			btn.title = t.description?.trim()
				? `${t.identifier} — ${t.description.trim()}`
				: t.identifier;
			const nameSpan = document.createElement("span");
			nameSpan.textContent = useHumanLabel
				? humanizeTableLabel(t.identifier)
				: t.identifier;
			const countBadge = document.createElement("span");
			countBadge.className = "badge";
			countBadge.textContent = String(t.nodeCount);
			btn.append(nameSpan, countBadge);
			btn.addEventListener("click", () => {
				void selectTable(t.identifier);
			});
			li.append(btn);
			return li;
		};

		const useHumanLabels = uiAudience === "user";
		if (userTables.length > 0) {
			const userList = document.createElement("ul");
			userList.className = "nav-list";
			for (const t of userTables) {
				userList.append(makeTableNavLi(t, useHumanLabels));
			}
			listHost.append(userList);
		} else if (systemTables.length === 0) {
			const emptyMsg = document.createElement("p");
			emptyMsg.className = "muted";
			emptyMsg.style.fontSize = "0.78rem";
			emptyMsg.textContent = q
				? "일치하는 표가 없습니다."
				: "표가 없습니다. '+ Table'로 새 표를 만들어 보세요.";
			listHost.append(emptyMsg);
		}

		if (systemTables.length > 0) {
			const sysDetails = document.createElement("details");
			sysDetails.className = "rail-system-group";
			const hasActiveSystem = systemTables.some(
				(t) => t.identifier === activeTableIdentifier,
			);
			sysDetails.open =
				uiAudience === "developer" ||
				userTables.length === 0 ||
				hasActiveSystem ||
				q.length > 0;
			const sysSummary = document.createElement("summary");
			sysSummary.textContent = `시스템 · 워크플로우 표 (${systemTables.length})`;
			const sysList = document.createElement("ul");
			sysList.className = "nav-list";
			for (const t of systemTables) {
				sysList.append(makeTableNavLi(t, useHumanLabels));
			}
			sysDetails.append(sysSummary, sysList);
			listHost.append(sysDetails);
		}
	};

	const renderLeftRail = (): void => {
		leftRail.replaceChildren();
		const policy = getWorkspaceAudiencePolicy(uiAudience);

		// Tables section
		const tableSec = document.createElement("section");
		const tableHeaderRow = document.createElement("div");
		tableHeaderRow.className = "inspector-header";
		tableHeaderRow.style.marginBottom = "0.35rem";
		const tableTitle = document.createElement("h2");
		tableTitle.className = "rail-section-title";
		tableTitle.style.margin = "0";
		tableTitle.textContent =
			uiAudience === "user" ? "내 표 목록" : "내 표 목록 (Tables)";
		const addTableBtn = document.createElement("button");
		addTableBtn.type = "button";
		addTableBtn.className = "ghost";
		addTableBtn.textContent = "+ Table";
		addTableBtn.addEventListener("click", () => {
			schemaBuilder.open(currentSlice, "table");
		});
		tableHeaderRow.append(tableTitle, addTableBtn);
		tableSec.append(tableHeaderRow);

		const listHost = document.createElement("div");
		if (tables.length >= 4) {
			const railFilter = document.createElement("input");
			railFilter.type = "search";
			railFilter.className = "rail-search-input field-input";
			railFilter.placeholder = "표 찾기...";
			railFilter.setAttribute("aria-label", "표 목록 필터");
			railFilter.value = railSearchQuery;
			railFilter.addEventListener("input", () => {
				railSearchQuery = railFilter.value;
				renderTableNavItems(listHost);
			});
			tableSec.append(railFilter);
		}

		renderTableNavItems(listHost);
		tableSec.append(listHost);
		leftRail.append(tableSec);

		// Topic Tree section
		if (currentTopicOutline && currentTopicOutline.roots.length > 0) {
			const topicSec = document.createElement("section");
			const topicTitle = document.createElement("h2");
			topicTitle.className = "rail-section-title";
			topicTitle.textContent = `주제 폴더 (${currentTopicOutline.tableIdentifier})`;
			const topicList = document.createElement("ul");
			topicList.className = "nav-list";

			const visitTopic = (node: IaOutlineNode): void => {
				const li = document.createElement("li");
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = `nav-item-btn${activeSubtreeRootId === node.id ? " is-active" : ""}`;
				btn.style.paddingInlineStart = `${0.55 + node.depth * 0.6}rem`;
				btn.textContent = node.title || node.content.slice(0, 24);
				btn.addEventListener("click", () => {
					activeSubtreeRootId =
						activeSubtreeRootId === node.id ? null : node.id;
					void refresh();
				});
				li.append(btn);
				topicList.append(li);
				for (const child of node.children) visitTopic(child);
			};
			for (const r of currentTopicOutline.roots) visitTopic(r);
			topicSec.append(topicTitle, topicList);
			leftRail.append(topicSec);
		}

		// Saved Views section
		const viewSec = document.createElement("section");
		const viewTitle = document.createElement("h2");
		viewTitle.className = "rail-section-title";
		viewTitle.textContent = "저장한 화면";
		const viewList = document.createElement("ul");
		viewList.className = "nav-list";
		if (savedViews.length === 0) {
			const li = document.createElement("li");
			li.className = "muted";
			li.style.fontSize = "0.78rem";
			li.textContent = "저장된 화면이 없습니다.";
			viewList.append(li);
		} else {
			for (const sv of savedViews) {
				const li = document.createElement("li");
				li.className = "nav-item-row";
				const loadBtn = document.createElement("button");
				loadBtn.type = "button";
				loadBtn.className = "nav-item-btn";
				loadBtn.textContent = `${sv.name} (${sv.viewType})`;
				loadBtn.addEventListener("click", async () => {
					activeTableIdentifier = sv.tableIdentifier;
					activeViewId = sv.viewType;
					sortColumn = sv.sortColumn ?? "id";
					sortDirection = sv.sortDirection ?? "ascending";
					searchQuery = sv.searchQuery ?? "";
					activeFacets = { ...(sv.activeFacets ?? {}) };
					filterQueryOverride = sv.filterQuery;
					activeSubtreeRootId = sv.activeSubtreeRootId ?? null;
					groupByColumn = sv.groupByColumn ?? null;
					graphRelationTypes = [...(sv.graphRelationTypes ?? [])];
					searchInput.value = searchQuery;
					await refresh();
					setStatus(`Loaded saved view '${sv.name}'.`);
				});
				const delBtn = document.createElement("button");
				delBtn.type = "button";
				delBtn.className = "ghost danger";
				delBtn.textContent = "×";
				delBtn.setAttribute("aria-label", `Delete saved view ${sv.name}`);
				delBtn.addEventListener("click", async () => {
					if (
						!confirmDestructiveAction(
							`저장한 화면 '${sv.name}'을(를) 영구 삭제할까요?`,
						)
					) {
						return;
					}
					await withInternalMutation(() => client.deleteSavedView(sv.id));
					await refresh();
					setStatus(`Deleted saved view '${sv.name}'.`);
				});
				li.append(loadBtn, delBtn);
				viewList.append(li);
			}
		}
		viewSec.append(viewTitle, viewList);
		leftRail.append(viewSec);

		// Presets section (Developer mode only)
		if (policy.showDevControls) {
			const presetSec = document.createElement("section");
			const presetTitle = document.createElement("h2");
			presetTitle.className = "rail-section-title";
			presetTitle.textContent = "샘플 표 묶음 깔기";
			const presetList = document.createElement("div");
			presetList.className = "chip-list";
			for (const preset of [
				"knowledge",
				"product-spec",
				"decision-log",
			] as PresetBlueprintName[]) {
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = "facet-chip";
				btn.textContent = preset;
				btn.addEventListener("click", () => {
					void handleIntent({ type: "apply-preset", preset });
				});
				presetList.append(btn);
			}
			presetSec.append(presetTitle, presetList);
			leftRail.append(presetSec);
		}
	};

	const renderKpis = (): void => {
		const policy = getWorkspaceAudiencePolicy(uiAudience);
		kpiStrip.replaceChildren();
		const addPill = (label: string, val: string): void => {
			const span = document.createElement("span");
			span.className = "kpi-pill";
			span.textContent = label ? `${label}: ${val}` : val;
			kpiStrip.append(span);
		};
		if (uiAudience === "user") {
			addPill("", `총 ${currentSlice.rows.length}건`);
			if (currentSlice.activeSubtreeRootId) {
				addPill("폴더", `#${currentSlice.activeSubtreeRootId}`);
			}
		} else {
			addPill("Tables", String(tables.length));
			addPill("Table", currentSlice.table?.identifier ?? "none");
			addPill("Rows", String(currentSlice.rows.length));
			addPill("Cols", String(currentSlice.columns.length));
			if (currentSlice.activeSubtreeRootId) {
				addPill("Subtree", `#${currentSlice.activeSubtreeRootId}`);
			}
		}

		tableContextStrip.replaceChildren();
		if (currentSlice.table) {
			const activeTbl = currentSlice.table;
			const ctxMain = document.createElement("div");
			ctxMain.className = "table-context-strip__main";
			const tblBadge = document.createElement("span");
			tblBadge.className = "badge badge--accent";
			tblBadge.textContent =
				uiAudience === "user"
					? humanizeTableLabel(activeTbl.identifier)
					: activeTbl.identifier;
			tblBadge.title = activeTbl.identifier;
			const descSpan = document.createElement("span");
			descSpan.className = activeTbl.description?.trim()
				? "table-context-strip__desc"
				: "table-context-strip__desc is-missing";
			descSpan.textContent =
				activeTbl.description?.trim() ||
				(uiAudience === "user"
					? "이 표에 대한 한줄 설명을 추가하면 구성원이 쉽게 이해할 수 있어요."
					: "이 표의 설명이 아직 없습니다. '설명서'에서 한줄 소개를 추가해 보세요.");
			ctxMain.append(tblBadge, descSpan);

			const ctxMeta = document.createElement("div");
			ctxMeta.className = "table-context-strip__meta";
			if (policy.showDevControls) {
				const explainedCount = currentSlice.columns.filter((c) =>
					Boolean(c.description?.trim()),
				).length;
				const colInfo = document.createElement("span");
				colInfo.className = "kpi-pill";
				colInfo.textContent = `설명된 컬럼 ${explainedCount}/${currentSlice.columns.length}`;
				const activeDocCount = new Set(
					(currentSlice.tableDocs ?? [])
						.filter((d) => d.isActive)
						.map((d) => d.category),
				).size;
				const docInfo = document.createElement("span");
				docInfo.className = "kpi-pill";
				docInfo.textContent = `문서 ${activeDocCount}종`;
				ctxMeta.append(colInfo, docInfo);
			}
			const quickAddBtn = document.createElement("button");
			quickAddBtn.type = "button";
			quickAddBtn.textContent = "+ 항목 추가";
			quickAddBtn.addEventListener("click", () => {
				quickCapture.open(currentSlice, "row");
			});
			const openDocsBtn = document.createElement("button");
			openDocsBtn.type = "button";
			openDocsBtn.className = "ghost";
			openDocsBtn.textContent =
				uiAudience === "user" ? "설명서" : "설명서 관리";
			openDocsBtn.addEventListener("click", () => {
				selectView("docs");
			});
			ctxMeta.append(quickAddBtn, openDocsBtn);
			tableContextStrip.append(ctxMain, ctxMeta);
			tableContextStrip.hidden = false;
		} else {
			tableContextStrip.hidden = true;
		}

		footerMeta.textContent = `${currentSlice.rows.length} rows · sorted by ${sortColumn ?? "id"} (${sortDirection})`;
		rawPre.textContent = JSON.stringify(
			{
				mode: currentSlice.mode,
				table: currentSlice.table,
				columns: currentSlice.columns.map((c) => ({
					identifier: c.identifier,
					role: c.config.role,
					enumValues: c.config.enumValues,
				})),
				rows: currentSlice.rows.slice(0, 20),
				relationsCount: currentSlice.relations.length,
			},
			null,
			2,
		);
	};

	const syncAudienceShellChrome = (): void => {
		const policy = getWorkspaceAudiencePolicy(uiAudience);
		shell.dataset.audience = uiAudience;
		shell.dataset.density = uiDensity;
		userModeBtn.setAttribute(
			"aria-pressed",
			uiAudience === "user" ? "true" : "false",
		);
		devModeBtn.setAttribute(
			"aria-pressed",
			uiAudience === "developer" ? "true" : "false",
		);
		verBadge.hidden = !policy.showDevBadges;
		modeBadge.hidden = !policy.showDevBadges;
		rawDetails.hidden = !policy.showDevControls;
		saveViewBtn.hidden = !policy.showDevControls;
		if (snapSepRef) snapSepRef.hidden = !policy.showDevControls;
		if (snapGroupRef) snapGroupRef.hidden = !policy.showDevControls;
		if (authBtnRef) authBtnRef.hidden = !policy.showDevControls;
		currentSlice = { ...currentSlice, uiAudience, uiDensity };
	};

	const updateViewTabs = (): void => {
		const policy = getWorkspaceAudiencePolicy(uiAudience);
		for (const plugin of plugins) {
			const btn = tabButtons.get(plugin.id);
			if (!btn) continue;
			const labelSpan = tabLabelSpans.get(plugin.id);
			if (labelSpan) {
				labelSpan.textContent = policy.viewLabels[plugin.id] ?? plugin.label;
			}
			const allowed = isViewAllowedInAudience(plugin.id, uiAudience);
			const supported =
				allowed &&
				plugin.supports(currentSlice.table, currentSlice.columns, currentSlice);
			btn.hidden = !supported;
			const isSelected = plugin.id === activeViewId;
			btn.setAttribute("aria-selected", isSelected ? "true" : "false");
			btn.toggleAttribute("focusgroupstart", isSelected);
		}
		tabFocusHandle.sync();
	};

	const renderActivePlugin = (): void => {
		updateViewTabs();
		const targetPlugin =
			plugins.find(
				(p) =>
					p.id === activeViewId &&
					isViewAllowedInAudience(p.id, uiAudience) &&
					p.supports(currentSlice.table, currentSlice.columns, currentSlice),
			) ?? plugins[0];
		if (!targetPlugin) return;
		activeViewId = targetPlugin.id;
		updateViewTabs();

		if (mountedPlugin !== targetPlugin) {
			mountedPlugin?.destroy();
			pluginCanvas.replaceChildren();
			targetPlugin.mount(pluginCanvas, (intent) => {
				void handleIntent(intent);
			});
			mountedPlugin = targetPlugin;
		}
		targetPlugin.update(currentSlice);

		const selectedRow =
			selectedNodeId !== null
				? currentSlice.rows.find((r) => r.id === selectedNodeId) ?? null
				: null;
		bodyGrid.classList.toggle("has-inspector", selectedRow !== null);
		inspector.render(selectedRow, currentSlice);
	};

	const computeErdInputs = async (
		schemaTables: readonly PlatformTableSummary[],
		activeTable: PlatformTableSummary | null,
		activeCols: readonly import("@/domain/value-objects/ColumnConfig.js").TableColumnSummary[],
	): Promise<ErdSchemaTableInput[]> => {
		return await Promise.all(
			schemaTables.map(async (t) => ({
				id: t.id,
				identifier: t.identifier,
				description: t.description,
				nodeCount: t.nodeCount,
				columns:
					t.id === activeTable?.id
						? [...activeCols]
						: await client
								.getTableColumns(t.identifier)
								.then((p) => p?.columns ?? [])
								.catch(() => []),
			})),
		);
	};

	const refresh = async (): Promise<void> => {
		if (externalRefreshTimer) {
			clearTimeout(externalRefreshTimer);
			externalRefreshTimer = null;
		}
		const seq = ++refreshSeq;
		const fetchedTables = await client.inspectArchitecture();
		if (seq !== refreshSeq) return;
		tables = fetchedTables.map((t) => ({
			...t,
			description: decodeOptionalHtmlEntities(t.description) ?? null,
		}));
		if (
			!activeTableIdentifier ||
			!tables.some((t) => t.identifier === activeTableIdentifier)
		) {
			const nonMeta = tables.find(
				(t) => t.identifier !== UI_VIEWS_TABLE_IDENTIFIER,
			);
			activeTableIdentifier = nonMeta?.identifier ?? tables[0]?.identifier ?? null;
		}
		const activeTable =
			tables.find((t) => t.identifier === activeTableIdentifier) ?? null;

		const [
			columnProfile,
			queryRes,
			relations,
			relationTypes,
			audit,
			views,
			topicOutline,
			tableDocs,
		] = await Promise.all([
			activeTable
				? client.getTableColumns(activeTable.identifier).catch(() => null)
				: Promise.resolve(null),
			activeTable
				? client.queryTable({
						tableIdentifier: activeTable.identifier,
						underNodeId: activeSubtreeRootId ?? undefined,
						filterQuery: filterQueryOverride ?? buildFilterQueryFromFacets(activeFacets),
						textQuery: searchQuery.trim() || undefined,
						limit: 100,
					})
				: Promise.resolve(null),
			client.listRelations(activeTable?.identifier).catch(() => []),
			client.listRelationTypes().catch(() => []),
			activeViewId === "audit"
				? client.auditArchitecture().catch(() => undefined)
				: Promise.resolve(currentAudit),
			client.listSavedViews().catch(() => []),
			tables.some((t) => t.identifier === "ia_topics")
				? client
						.getOutline({ tableIdentifier: "ia_topics", maxDepth: 4 })
						.catch(() => undefined)
				: Promise.resolve(undefined),
			activeTable && client.listTableDocs
				? client.listTableDocs(activeTable.id).catch(() => [])
				: Promise.resolve([]),
		]);
		if (seq !== refreshSeq) return;

		currentRelations = relations;
		currentRelationTypes = relationTypes;
		currentAudit = audit;
		savedViews = views;
		currentTopicOutline = decodeOutlineTree(topicOutline);
		currentTableDocs = tableDocs;

		const rows: PlatformRow[] = (queryRes?.hits ?? []).map((hit) => ({
			id: hit.node.id,
			tableId: hit.node.tableId,
			tableIdentifier: queryRes?.tableIdentifier ?? activeTable?.identifier ?? "",
			title: decodeOptionalHtmlEntities(hit.node.title ?? null) ?? null,
			content: decodeHtmlEntities(hit.node.content),
			description: decodeOptionalHtmlEntities(hit.node.description ?? null) ?? null,
			attributes: decodeRowAttributes(hit.node.attributes),
			createdAt: hit.node.createdAt,
			updatedAt: hit.node.updatedAt,
			score: hit.combinedScore,
			breadcrumbs: hit.breadcrumbs,
			topicBreadcrumbs: hit.topicBreadcrumbs,
		}));

		if (
			activeTable &&
			(activeViewId === "outline" ||
				(activeTable.treeValidation?.totalEdges ?? 0) > 0)
		) {
			currentOutline = decodeOutlineTree(
				await client
					.getOutline({ tableIdentifier: activeTable.identifier, maxDepth: 6 })
					.catch(() => undefined),
			);
		} else {
			currentOutline = undefined;
		}
		if (seq !== refreshSeq) return;

		if (activeTable && activeViewId === "graph") {
			const rawGraph = await client
				.getDependencyGraph({
					tableIdentifier: activeTable.identifier,
					focusNodeId: focusGraphNodeId ?? selectedNodeId ?? undefined,
					relationTypes:
						graphRelationTypes.length > 0 ? graphRelationTypes : undefined,
				})
				.catch(() => undefined);
			currentGraph = rawGraph
				? {
						...rawGraph,
						nodes: rawGraph.nodes.map((n) => ({
							...n,
							label: decodeHtmlEntities(n.label),
						})),
					}
				: undefined;
		} else if (!activeTable) {
			currentGraph = undefined;
		}
		if (seq !== refreshSeq) return;

		if (
			activeTable?.identifier === "ai_memories" ||
			activeViewId === "timeline"
		) {
			const [recallRes, memStats] = await Promise.all([
				client
					.recall({
						query: searchQuery.trim() || undefined,
						includeSuperseded: true,
						limit: 30,
					})
					.catch(() => ({ hits: [], total: 0 })),
				client.getMemoryStats().catch(() => undefined),
			]);
			currentMemoryHits = recallRes.hits.map((h) => ({
				...h,
				memory: {
					...h.memory,
					content: decodeHtmlEntities(h.memory.content),
				},
			}));
			currentMemoryStats = memStats;
		} else {
			currentMemoryHits = [];
			currentMemoryStats = undefined;
		}
		if (seq !== refreshSeq) return;

		if (client.mode !== "local-headless" && activeViewId === "audit") {
			const [h, m, a] = await Promise.all([
				client.getHealth?.().catch(() => undefined),
				client.getMetricsJson?.().catch(() => undefined),
				client.getAuditLog?.(30).catch(() => undefined),
			]);
			opsHealth = h;
			opsMetrics = m;
			opsAuditLog = a;
		}
		if (seq !== refreshSeq) return;

		if (!diagramCapabilitiesLoaded && activeViewId === "graph") {
			if (client.getDiagramCapabilities) {
				try {
					diagramCapabilities = await client.getDiagramCapabilities();
					diagramCapabilitiesLoaded = true;
				} catch (err) {
					diagramCapabilities = {
						available: false,
						dotAvailable: false,
						themes: GRAPHIFORGE_THEME_PRESETS,
						routingModes: GRAPHIFORGE_ROUTING_MODES,
						reason: err instanceof Error ? err.message : String(err),
					};
				}
			} else {
				diagramCapabilitiesLoaded = true;
			}
			if (seq !== refreshSeq) return;
		}

		const buildDiagramViewState = (): DiagramViewState => ({
			mode: diagramMode,
			renderer: diagramRenderer,
			theme: diagramTheme,
			routing: diagramRouting,
			lineJump: diagramLineJump,
			rankdir: diagramRankdir,
			capabilities: diagramCapabilities,
			loading: diagramLoading,
			...(diagramError ? { error: diagramError } : {}),
			...(diagramSvg ? { svg: diagramSvg } : {}),
			...(diagramDot ? { dot: diagramDot } : {}),
			...(diagramGraphology ? { graphology: diagramGraphology } : {}),
			...(diagramRenderedTheme ? { renderedTheme: diagramRenderedTheme } : {}),
			...(diagramRenderedRouting
				? { renderedRouting: diagramRenderedRouting }
				: {}),
			...(diagramRenderedMode ? { renderedMode: diagramRenderedMode } : {}),
			...(diagramElapsedMs !== undefined
				? { elapsedMs: diagramElapsedMs }
				: {}),
		});

		if (activeTable && columnProfile?.foreignKeyColumns?.length) {
			const fkTargets = [
				...new Set(
					columnProfile.foreignKeyColumns.map((f) => f.reference.targetTable),
				),
			];
			const entries = await Promise.all(
				fkTargets.map(async (targetIdent) => {
					const fkRes = await client
						.queryTable({ tableIdentifier: targetIdent, limit: 100 })
						.catch(() => null);
					const list = (fkRes?.hits ?? []).map((h) => ({
						id: h.node.id,
						label: `${decodeHtmlEntities(h.node.title || h.node.content.slice(0, 28) || `#${h.node.id}`)} (#${h.node.id})`,
					}));
					return [targetIdent, list] as const;
				}),
			);
			if (seq !== refreshSeq) return;
			currentRefCandidatesByTable = Object.fromEntries(entries);
		} else {
			currentRefCandidatesByTable = {};
		}

		if (activeTable && activeViewId === "query" && client.listAutoTemplates) {
			currentAutoTemplates = await client
				.listAutoTemplates(activeTable.identifier)
				.catch(() => []);
			if (seq !== refreshSeq) return;
		} else if (!activeTable) {
			currentAutoTemplates = [];
		}

		const needsSchemaGraphology =
			activeViewId === "docs" ||
			(activeViewId === "graph" && diagramMode === "erd");
		const schemaTables = tables.filter(
			(t) => t.identifier !== UI_VIEWS_TABLE_IDENTIFIER,
		);
		if (needsSchemaGraphology && schemaTables.length > 0) {
			let fetchedServerGraphology = false;
			if (client.getGraphologyGraph) {
				try {
					currentSchemaGraphology = await client.getGraphologyGraph({
						mode: "schema",
					});
					fetchedServerGraphology = true;
				} catch {
					fetchedServerGraphology = false;
				}
				if (seq !== refreshSeq) return;
			}
			if (!fetchedServerGraphology) {
				const erdInputs = await computeErdInputs(
					schemaTables,
					activeTable,
					columnProfile?.columns ?? [],
				);
				if (seq !== refreshSeq) return;
				const nodeTableById = new Map(
					rows.map((r) => [r.id, r.tableIdentifier]),
				);
				const erdRelations = buildSchemaErdRelations(
					erdInputs,
					currentRelations,
					nodeTableById,
				);
				currentSchemaGraphology = exportSchemaToGraphology(
					erdInputs,
					erdRelations,
				);
				if (activeViewId === "graph" && diagramMode === "erd") {
					diagramDot = exportSchemaToErdDot(erdInputs, erdRelations, {
						rankdir: diagramRankdir,
					});
				}
			} else if (
				activeViewId === "graph" &&
				diagramMode === "erd" &&
				diagramRenderer === "builtin"
			) {
				const erdInputs = await computeErdInputs(
					schemaTables,
					activeTable,
					columnProfile?.columns ?? [],
				);
				if (seq !== refreshSeq) return;
				const nodeTableById = new Map(
					rows.map((r) => [r.id, r.tableIdentifier]),
				);
				const erdRelations = buildSchemaErdRelations(
					erdInputs,
					currentRelations,
					nodeTableById,
				);
				diagramDot = exportSchemaToErdDot(erdInputs, erdRelations, {
					rankdir: diagramRankdir,
				});
			}
		}

		if (activeViewId === "graph") {
			if (diagramMode === "erd" && schemaTables.length > 0) {
				diagramGraphology = currentSchemaGraphology;
			} else if (activeTable) {
				const subgraph =
					currentGraph ??
					computeDiagramSubgraph(
						rows.map((r) => ({
							id: r.id,
							label: r.title?.trim() || r.content.slice(0, 42) || `#${r.id}`,
							tableIdentifier: r.tableIdentifier,
						})),
						currentRelations,
						focusGraphNodeId ?? selectedNodeId ?? undefined,
						graphRelationTypes.length > 0 ? graphRelationTypes : undefined,
					);
				diagramDot = exportGraphToDot(subgraph, {
					title: `${activeTable.identifier} graph`,
					rankdir: diagramRankdir,
				});
				diagramGraphology = exportSubgraphToGraphology(subgraph, {
					name: `${activeTable.identifier} Dependency Graph`,
				});
			}
		}

		const selection = new Set<string>();
		if (selectedNodeId) selection.add(selectedNodeId);

		currentSlice = {
			mode: client.mode,
			table: activeTable,
			tables,
			columns: columnProfile?.columns ?? [],
			columnProfile,
			rows,
			relations: currentRelations,
			relationTypes: currentRelationTypes,
			facets: queryRes?.facets ?? {},
			outline: currentOutline,
			graph: currentGraph,
			diagram: buildDiagramViewState(),
			autoTemplates: currentAutoTemplates,
			tableDocs: currentTableDocs,
			referenceCandidatesByTable: currentRefCandidatesByTable,
			memoryHits: currentMemoryHits,
			memoryStats: currentMemoryStats,
			audit: currentAudit,
			opsHealth,
			opsMetrics,
			opsAuditLog,
			selection,
			activeSubtreeRootId,
			activeFacets: { ...activeFacets },
			sortColumn,
			sortDirection,
			searchQuery,
			groupByColumn,
			graphRelationTypes: [...graphRelationTypes],
			schemaGraphology: currentSchemaGraphology,
			uiAudience,
			uiDensity,
		};

		syncAudienceShellChrome();
		renderLeftRail();
		renderKpis();
		renderActivePlugin();

		if (activeViewId === "graph" && diagramRenderer === "graphiforge") {
			if (!client.renderStyledDiagram || !diagramCapabilities.available) {
				diagramError =
					diagramCapabilities.reason ??
					"GraphiForge styled SVG rendering is unavailable in this environment.";
				diagramLoading = false;
				currentSlice = { ...currentSlice, diagram: buildDiagramViewState() };
				renderActivePlugin();
			} else {
				const dSeq = ++diagramRequestSeq;
				diagramLoading = true;
				diagramError = undefined;
				currentSlice = { ...currentSlice, diagram: buildDiagramViewState() };
				renderActivePlugin();
				void client
					.renderStyledDiagram({
						mode: diagramMode,
						tableIdentifier:
							diagramMode === "graph" ? activeTable?.identifier : undefined,
						focusNodeId: focusGraphNodeId ?? selectedNodeId ?? undefined,
						relationTypes:
							graphRelationTypes.length > 0 ? graphRelationTypes : undefined,
						theme: diagramTheme,
						routing: diagramRouting,
						lineJump: diagramLineJump,
						rankdir: diagramRankdir,
					})
					.then((res) => {
						if (dSeq !== diagramRequestSeq || seq !== refreshSeq) return;
						diagramSvg = res.svg;
						diagramDot = res.dot;
						diagramRenderedTheme = res.theme;
						diagramRenderedRouting = res.routing;
						diagramRenderedMode = res.mode;
						diagramElapsedMs = res.elapsedMs;
						diagramLoading = false;
						diagramError = undefined;
						currentSlice = { ...currentSlice, diagram: buildDiagramViewState() };
						renderActivePlugin();
					})
					.catch((err) => {
						if (dSeq !== diagramRequestSeq || seq !== refreshSeq) return;
						diagramLoading = false;
						diagramError = err instanceof Error ? err.message : String(err);
						currentSlice = { ...currentSlice, diagram: buildDiagramViewState() };
						renderActivePlugin();
					});
			}
		}
	};

	const selectTable = async (tableIdentifier: string): Promise<void> => {
		activeTableIdentifier = tableIdentifier;
		activeSubtreeRootId = null;
		activeFacets = {};
		filterQueryOverride = undefined;
		selectedNodeId = null;
		focusGraphNodeId = null;
		await refresh();
		setStatus(`Loaded table '${tableIdentifier}'.`);
	};

	const selectView = (viewId: ViewPluginId): void => {
		activeViewId = isViewAllowedInAudience(viewId, uiAudience)
			? viewId
			: "table";
		if (
			viewId === "docs" ||
			viewId === "outline" ||
			viewId === "graph" ||
			viewId === "timeline" ||
			viewId === "query" ||
			viewId === "audit"
		) {
			void refresh();
		} else {
			renderActivePlugin();
		}
	};

	const setAudience = (nextAudience: UiAudienceMode): void => {
		if (uiAudience === nextAudience) {
			syncAudienceShellChrome();
			return;
		}
		uiAudience = nextAudience;
		writeStoredAudience(uiAudience);
		if (!isViewAllowedInAudience(activeViewId, uiAudience)) {
			activeViewId = "table";
		}
		syncAudienceShellChrome();
		renderLeftRail();
		renderKpis();
		renderActivePlugin();
		setStatus(
			uiAudience === "user"
				? "일반 사용자 화면 모드로 전환했습니다."
				: "개발자 화면 모드로 전환했습니다.",
		);
	};

	const setDensity = (nextDensity: UiDensityMode): void => {
		uiDensity = nextDensity;
		writeStoredDensity(uiDensity);
		syncDensityBtn();
		syncAudienceShellChrome();
		renderActivePlugin();
	};

	userModeBtn.addEventListener("click", () => setAudience("user"));
	devModeBtn.addEventListener("click", () => setAudience("developer"));
	densityBtn.addEventListener("click", () =>
		setDensity(uiDensity === "comfortable" ? "compact" : "comfortable"),
	);
	syncAudienceShellChrome();

	const handleIntent = async (intent: ViewIntent): Promise<void> => {
		try {
			await withInternalMutation(async () => {
				switch (intent.type) {
					case "select":
						selectedNodeId = intent.nodeIds[0] ?? null;
						renderActivePlugin();
						break;
					case "select-view":
						selectView(intent.viewId);
						break;
				case "open-detail":
					selectedNodeId = intent.nodeId;
					focusGraphNodeId = intent.nodeId;
					await refresh();
					break;
				case "sort":
					sortColumn = intent.columnKey;
					sortDirection = intent.direction;
					currentSlice = { ...currentSlice, sortColumn, sortDirection };
					renderKpis();
					renderActivePlugin();
					break;
				case "filter-facet":
					filterQueryOverride = undefined;
					if (intent.value === null) delete activeFacets[intent.key];
					else activeFacets[intent.key] = intent.value;
					await refresh();
					break;
				case "clear-facets":
					filterQueryOverride = undefined;
					activeFacets = {};
					await refresh();
					break;
				case "set-group-by":
					groupByColumn = intent.columnKey;
					currentSlice = { ...currentSlice, groupByColumn };
					renderActivePlugin();
					break;
				case "inline-update": {
					const existing = currentSlice.rows.find(
						(r) => r.id === intent.nodeId,
					);
					const prevAttributes: Record<string, unknown> = {};
					if (existing && intent.patch.attributes) {
						for (const key of Object.keys(intent.patch.attributes)) {
							prevAttributes[key] = existing.attributes[key] ?? null;
						}
					}
					await commandStack.execute({
						label: `Update #${intent.nodeId}`,
						async execute() {
							return await client.updateRow(intent.nodeId, {
								tableId: currentSlice.table?.id,
								tableIdentifier: currentSlice.table?.identifier,
								...intent.patch,
							});
						},
						async undo() {
							if (!existing) return;
							await client.updateRow(intent.nodeId, {
								tableId: existing.tableId,
								tableIdentifier: existing.tableIdentifier,
								...(intent.patch.title !== undefined
									? { title: existing.title }
									: {}),
								...(intent.patch.content !== undefined
									? { content: existing.content }
									: {}),
								...(intent.patch.attributes
									? { attributes: prevAttributes }
									: {}),
							});
						},
					});
					await refresh();
					setStatus(`Updated node #${intent.nodeId}.`);
					break;
				}
				case "delete-row": {
					const backup = currentSlice.rows.find((r) => r.id === intent.nodeId);
					const relationBackup = currentRelations.filter((r) => r.sourceNodeId === intent.nodeId || r.targetNodeId === intent.nodeId);
					let currentNodeId = intent.nodeId;
					await commandStack.execute({
						label: `Delete #${intent.nodeId}`,
						async execute() {
							await client.deleteRow(currentNodeId);
						},
						async undo() {
							if (!backup) return;
							const recreated = await client.createRow({
								tableId: backup.tableId,
								tableIdentifier: backup.tableIdentifier,
								title: backup.title,
								content: backup.content,
								description: backup.description,
								attributes: backup.attributes,
							});
							currentNodeId = recreated.id;
							for (const relation of relationBackup) {
								await client.upsertRelation({
									tableId: relation.tableId,
									sourceNodeId: relation.sourceNodeId === backup.id ? recreated.id : relation.sourceNodeId,
									targetNodeId: relation.targetNodeId === backup.id ? recreated.id : relation.targetNodeId,
									relationType: relation.relationType,
									strength: relation.strength ?? undefined,
									confidence: relation.confidence ?? undefined,
									properties: relation.properties ?? null,
								});
							}
						},
					});
					if (selectedNodeId === intent.nodeId) selectedNodeId = null;
					await refresh();
					setStatus(`Deleted node #${intent.nodeId}.`);
					break;
				}
				case "reparent": {
					const relationType = intent.relationType ?? "parentOf";
					const previousParentId = currentRelations.find((r) => r.targetNodeId === intent.nodeId && r.relationType === relationType)?.sourceNodeId ?? null;
					await commandStack.execute({
						label: `Reparent #${intent.nodeId}`,
						async execute() { await client.moveHierarchyNode({ nodeId: intent.nodeId, newParentId: intent.newParentId, relationType }); },
						async undo() { await client.moveHierarchyNode({ nodeId: intent.nodeId, newParentId: previousParentId, relationType }); },
					});
					await refresh();
					setStatus(
						`Reparented node #${intent.nodeId} -> ${intent.newParentId ?? "root"}.`,
					);
					break;
				}
				case "focus-subtree":
					activeSubtreeRootId = intent.rootNodeId;
					await refresh();
					setStatus(`Scoped view to subtree #${intent.rootNodeId}.`);
					break;
				case "clear-subtree":
					activeSubtreeRootId = null;
					await refresh();
					setStatus("Cleared subtree scope.");
					break;
				case "create-relation":
					if (!currentSlice.table) break;
					{
						let createdRelationId: string | null = null;
						const relationTableId = currentSlice.table.id;
						await commandStack.execute({
							label: `Create relation ${intent.relationType}`,
							async execute() {
								const relation = await client.upsertRelation({ tableId: relationTableId, sourceNodeId: intent.sourceNodeId, targetNodeId: intent.targetNodeId, relationType: intent.relationType, strength: intent.strength, confidence: intent.confidence });
								createdRelationId = relation?.id ?? null;
							},
							async undo() { if (createdRelationId) await client.deleteRelation(createdRelationId); },
						});
					}
					await refresh();
					setStatus(
						`Linked #${intent.sourceNodeId} --[${intent.relationType}]--> #${intent.targetNodeId}.`,
					);
					break;
				case "delete-relation":
					{
						const snapshot = currentRelations.find((r) => r.id === intent.relationId);
						let currentRelationId = intent.relationId;
						await commandStack.execute({
							label: `Delete relation #${intent.relationId}`,
							async execute() { await client.deleteRelation(currentRelationId); },
							async undo() {
								if (!snapshot) return;
								const recreated = await client.upsertRelation({ tableId: snapshot.tableId, sourceNodeId: snapshot.sourceNodeId, targetNodeId: snapshot.targetNodeId, relationType: snapshot.relationType, strength: snapshot.strength ?? undefined, confidence: snapshot.confidence ?? undefined, properties: snapshot.properties ?? null });
								if (recreated) currentRelationId = recreated.id;
							},
						});
					}
					await refresh();
					setStatus(`Removed relation #${intent.relationId}.`);
					break;
				case "focus-graph-node":
					focusGraphNodeId = intent.nodeId;
					await refresh();
					break;
				case "filter-graph-relations":
					graphRelationTypes = intent.relationTypes;
					await refresh();
					break;
				case "configure-diagram":
					if (intent.mode) diagramMode = intent.mode;
					if (intent.renderer) diagramRenderer = intent.renderer;
					if (intent.theme) diagramTheme = intent.theme;
					if (intent.routing) diagramRouting = intent.routing;
					if (intent.lineJump !== undefined) diagramLineJump = intent.lineJump;
					if (intent.rankdir) diagramRankdir = intent.rankdir;
					if (
						(intent.mode === "erd" || intent.renderer === "graphiforge") &&
						activeViewId !== "graph"
					) {
						activeViewId = "graph";
					}
					diagramError = undefined;
					await refresh();
					setStatus(
						`Updated diagram config: ${diagramMode} · ${diagramRenderer} · ${diagramTheme} · ${diagramRouting}.`,
					);
					break;
				case "export-diagram-dot": {
					let dotText = diagramDot ?? currentSlice.diagram?.dot;
					if (!dotText && diagramMode === "erd") {
						const schemaTables = tables.filter(
							(t) => t.identifier !== UI_VIEWS_TABLE_IDENTIFIER,
						);
						if (schemaTables.length > 0) {
							const erdInputs = await computeErdInputs(
								schemaTables,
								currentSlice.table,
								currentSlice.columns,
							);
							const nodeTableById = new Map(
								currentSlice.rows.map((r) => [r.id, r.tableIdentifier]),
							);
							const erdRelations = buildSchemaErdRelations(
								erdInputs,
								currentRelations,
								nodeTableById,
							);
							dotText = exportSchemaToErdDot(erdInputs, erdRelations, {
								rankdir: diagramRankdir,
							});
							diagramDot = dotText;
						}
					}
					if (!dotText) {
						setStatus("No DOT diagram output available to export.", true);
						break;
					}
					const filename = `${currentSlice.table?.identifier ?? "schema"}-${diagramMode}.dot`;
					const downloaded = downloadTextFile(
						filename,
						dotText,
						"text/vnd.graphviz;charset=utf-8",
					);
					setStatus(
						downloaded
							? `Exported ${filename} (${dotText.length} chars).`
							: `Prepared ${filename} (${dotText.length} chars).`,
					);
					break;
				}
				case "export-diagram-svg": {
					let svgText = diagramSvg ?? currentSlice.diagram?.svg;
					if (!svgText && diagramRenderer === "builtin") {
						const builtinSvgEl = pluginCanvas.querySelector("svg.graph-svg");
						if (builtinSvgEl && typeof XMLSerializer !== "undefined") {
							svgText = new XMLSerializer().serializeToString(builtinSvgEl);
						}
					}
					if (
						!svgText &&
						client.renderStyledDiagram &&
						diagramCapabilities.available
					) {
						const rendered = await client.renderStyledDiagram({
							mode: diagramMode,
							tableIdentifier:
								diagramMode === "graph"
									? currentSlice.table?.identifier
									: undefined,
							focusNodeId: focusGraphNodeId ?? selectedNodeId ?? undefined,
							relationTypes:
								graphRelationTypes.length > 0 ? graphRelationTypes : undefined,
							theme: diagramTheme,
							routing: diagramRouting,
							lineJump: diagramLineJump,
							rankdir: diagramRankdir,
						});
						svgText = rendered.svg;
						diagramSvg = rendered.svg;
						diagramDot = rendered.dot;
					}
					if (!svgText) {
						setStatus(
							diagramCapabilities.reason ??
								"No rendered SVG diagram available to export.",
							true,
						);
						break;
					}
					const filename = `${currentSlice.table?.identifier ?? "schema"}-${diagramMode}-${diagramTheme}.svg`;
					const downloaded = downloadTextFile(
						filename,
						svgText,
						"image/svg+xml;charset=utf-8",
					);
					setStatus(
						downloaded
							? `Exported ${filename} (${svgText.length} bytes).`
							: `Prepared ${filename} (${svgText.length} bytes).`,
					);
					break;
				}
				case "export-diagram-graphology": {
					const gJson = diagramGraphology ?? currentSlice.diagram?.graphology;
					if (!gJson) {
						setStatus("No Graphology JSON output available to export.", true);
						break;
					}
					const jsonStr = JSON.stringify(gJson, null, 2);
					const filename = `${diagramMode === "erd" ? "schema" : currentSlice.table?.identifier ?? "graph"}-${diagramMode}.graphology.json`;
					const downloaded = downloadTextFile(
						filename,
						jsonStr,
						"application/json;charset=utf-8",
					);
					setStatus(
						downloaded
							? `Exported ${filename} (${gJson.nodes.length} nodes, ${gJson.edges.length} edges).`
							: `Prepared ${filename} (${gJson.nodes.length} nodes, ${gJson.edges.length} edges).`,
					);
					break;
				}
				case "select-table":
					await selectTable(intent.tableIdentifier);
					break;
				case "open-schema-builder":
					schemaBuilder.open(currentSlice, intent.mode ?? "table");
					break;
				case "open-table-docs":
					if (
						intent.tableIdentifier &&
						intent.tableIdentifier !== activeTableIdentifier
					) {
						activeTableIdentifier = intent.tableIdentifier;
						selectedNodeId = null;
					}
					activeViewId = "docs";
					await refresh();
					setStatus(
						`'${currentSlice.table?.identifier ?? ""}' 설명서 허브를 열었습니다.`,
					);
					break;
				case "update-table-description":
					if (!client.updateTableDescription) {
						setStatus("현재 클라이언트는 테이블 설명 수정을 지원하지 않습니다.", true);
						break;
					}
					await client.updateTableDescription(intent.tableId, intent.description);
					await refresh();
					setStatus("테이블 설명을 저장했습니다.");
					break;
				case "update-column-description":
					if (!client.updateColumnDescription) {
						setStatus("현재 클라이언트는 컬럼 설명 수정을 지원하지 않습니다.", true);
						break;
					}
					await client.updateColumnDescription(intent.attributeId, {
						description: intent.description,
						...(intent.name !== undefined ? { name: intent.name } : {}),
						...(intent.isRequired !== undefined
							? { isRequired: intent.isRequired }
							: {}),
					});
					await refresh();
					setStatus(`컬럼 '${intent.identifier}' 설명을 저장했습니다.`);
					break;
				case "save-table-doc": {
					if (!client.saveTableDoc) {
						setStatus("현재 클라이언트는 문서 저장을 지원하지 않습니다.", true);
						break;
					}
					const savedDoc = await client.saveTableDoc({
						tableId: intent.tableId,
						category: intent.category,
						content: intent.content,
						docId: intent.docId,
						asNewVersion: intent.asNewVersion,
					});
					await refresh();
					setStatus(
						`설명서(${savedDoc.category} v${savedDoc.version})를 저장했습니다.`,
					);
					break;
				}
				case "activate-table-doc": {
					if (!client.activateTableDoc) {
						setStatus("현재 클라이언트는 문서 버전 활성화를 지원하지 않습니다.", true);
						break;
					}
					const activated = await client.activateTableDoc(intent.docId);
					await refresh();
					setStatus(`설명서 v${activated.version} 버전을 활성화했습니다.`);
					break;
				}
				case "delete-table-doc":
					if (!client.deleteTableDoc) {
						setStatus("현재 클라이언트는 문서 삭제를 지원하지 않습니다.", true);
						break;
					}
					if (
						!confirmDestructiveAction(
							"이 설명서 버전을 영구 삭제할까요?",
						)
					) {
						break;
					}
					await client.deleteTableDoc(intent.docId);
					await refresh();
					setStatus("설명서 버전을 삭제했습니다.");
					break;
				case "export-table-docs-markdown": {
					const targetTbl =
						(intent.tableIdentifier
							? tables.find((t) => t.identifier === intent.tableIdentifier)
							: currentSlice.table) ?? currentSlice.table;
					if (!targetTbl) {
						setStatus("내보낼 테이블이 선택되지 않았습니다.", true);
						break;
					}
					const md = buildTableHandbookMarkdown({
						table: targetTbl,
						columns:
							targetTbl.id === currentSlice.table?.id
								? currentSlice.columns
								: await client
										.getTableColumns(targetTbl.identifier)
										.then((p) => p.columns)
										.catch(() => []),
						docs:
							targetTbl.id === currentSlice.table?.id
								? (currentSlice.tableDocs ?? [])
								: await (client.listTableDocs?.(targetTbl.id) ??
										Promise.resolve([])),
						allTables: tables,
					});
					const filename = `${targetTbl.identifier}-handbook.md`;
					const downloaded = downloadTextFile(
						filename,
						md,
						"text/markdown;charset=utf-8",
					);
					setStatus(
						downloaded
							? `${filename} 핸드북을 다운로드했습니다.`
							: `${filename} 핸드북 마크다운을 생성했습니다.`,
					);
					break;
				}
				case "consolidate-memory": {
					const activeIds = currentMemoryHits
						.filter((h) => h.memory.status === "active")
						.slice(0, 3)
						.map((h) => h.memory.id);
					if (activeIds.length < 2) {
						setStatus("Need at least 2 active memories to consolidate.", true);
						break;
					}
					const summaryContent = `Consolidated summary of memories #${activeIds.join(", #")}`;
					await client.consolidate({
						sourceMemoryIds: activeIds,
						content: summaryContent,
						kind: "semantic",
						markSourcesAsSuperseded: true,
					});
					await refresh();
					setStatus(`Consolidated ${activeIds.length} active memories.`);
					break;
				}
				case "apply-preset":
					await client.applyPreset(intent.preset);
					await refresh();
					setStatus(`Applied preset blueprint '${intent.preset}'.`);
					break;
				case "refresh-ops":
					if (client.mode !== "local-headless") {
						const [h, m, a] = await Promise.all([
							client.getHealth?.().catch(() => undefined),
							client.getMetricsJson?.().catch(() => undefined),
							client.getAuditLog?.(30).catch(() => undefined),
						]);
						opsHealth = h;
						opsMetrics = m;
						opsAuditLog = a;
					}
					await refresh();
					setStatus("Refreshed audit & ops telemetry.");
					break;
				case "refresh":
					await refresh();
					break;
				}
			});
		} catch (error) {
			setStatus(error instanceof Error ? error.message : String(error), true);
		}
	};

	// Wire top-level UI controls
	toggleRailBtn.addEventListener("click", () => {
		railCollapsed = !railCollapsed;
		leftRail.hidden = railCollapsed;
		bodyGrid.classList.toggle("is-rail-collapsed", railCollapsed);
		toggleRailBtn.setAttribute("aria-expanded", railCollapsed ? "false" : "true");
	});

	const unsubHistory = commandStack.subscribe((state) => {
		undoBtn.disabled = !state.canUndo;
		undoBtn.title = state.undoLabel ? `Undo: ${state.undoLabel}` : "Nothing to undo";
		redoBtn.disabled = !state.canRedo;
		redoBtn.title = state.redoLabel ? `Redo: ${state.redoLabel}` : "Nothing to redo";
	});

	undoBtn.addEventListener("click", async () => {
		try {
			const label = await withInternalMutation(() => commandStack.undo());
			if (label) {
				await refresh();
				setStatus(`Undid: ${label}`);
			}
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err), true);
		}
	});
	redoBtn.addEventListener("click", async () => {
		try {
			const label = await withInternalMutation(() => commandStack.redo());
			if (label) {
				await refresh();
				setStatus(`Redid: ${label}`);
			}
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err), true);
		}
	});

	newBtn.addEventListener("click", () => quickCapture.open(currentSlice, "row"));
	saveViewBtn.addEventListener("click", async () => {
		if (!currentSlice.table) return;
		const name = `${currentSlice.table.identifier} (${activeViewId})`;
		try {
			await withInternalMutation(() =>
				client.saveView({
					id: `tmp-${Date.now()}`,
					name,
					tableIdentifier: currentSlice.table?.identifier ?? "",
					viewType: activeViewId,
					sortColumn: sortColumn ?? undefined,
					sortDirection,
					filterQuery:
						filterQueryOverride ?? buildFilterQueryFromFacets(activeFacets),
					activeFacets: { ...activeFacets },
					activeSubtreeRootId,
					groupByColumn: groupByColumn ?? undefined,
					graphRelationTypes: [...graphRelationTypes],
					searchQuery: searchQuery || undefined,
				}),
			);
			await refresh();
			setStatus(`Saved view '${name}'.`);
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err), true);
		}
	});

	refreshBtn.addEventListener("click", async () => {
		try {
			await refresh();
			setStatus("Workspace refreshed.");
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err), true);
		}
	});

	searchForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		searchQuery = searchInput.value;
		searchClearBtn.hidden = searchQuery.length === 0;
		await refresh();
		setStatus(
			searchQuery.trim()
				? `Filtered by "${searchQuery.trim()}".`
				: "Cleared search query.",
		);
	});

	const onWindowKeydown = (event: KeyboardEvent): void => {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
			event.preventDefault();
			quickCapture.open(currentSlice, activeTableIdentifier ? "row" : "memory");
			return;
		}
		const target = event.target as HTMLElement | null;
		const tag = target?.tagName?.toUpperCase();
		const isTypingTarget =
			tag === "INPUT" ||
			tag === "TEXTAREA" ||
			tag === "SELECT" ||
			Boolean(target?.isContentEditable);
		if (event.key === "/" && !isTypingTarget) {
			event.preventDefault();
			searchInput.focus();
			return;
		}
		if (event.key === "Escape" && selectedNodeId !== null && !isTypingTarget) {
			selectedNodeId = null;
			bodyGrid.classList.remove("has-inspector");
			inspector.render(null, currentSlice);
			renderActivePlugin();
		}
	};
	if (typeof window !== "undefined") {
		window.addEventListener("keydown", onWindowKeydown);
	}

	const unsubClient = client.subscribe(() => {
		if (internalMutationDepth > 0) return;
		if (externalRefreshTimer) clearTimeout(externalRefreshTimer);
		externalRefreshTimer = setTimeout(() => {
			externalRefreshTimer = null;
			void refresh().catch((err) => {
				setStatus(err instanceof Error ? err.message : String(err), true);
			});
		}, 80);
	});

	void refresh()
		.then(() => {
			setStatus(`Ready (${client.mode}).`);
		})
		.catch((err) => {
			setStatus(err instanceof Error ? err.message : String(err), true);
		});

	return {
		refresh,
		selectTable,
		selectView,
		setAudience,
		setDensity,
		destroy() {
			if (externalRefreshTimer) {
				clearTimeout(externalRefreshTimer);
				externalRefreshTimer = null;
			}
			unsubHistory();
			unsubClient();
			if (typeof window !== "undefined") {
				window.removeEventListener("keydown", onWindowKeydown);
			}
			mountedPlugin?.destroy();
			inspector.destroy();
			quickCapture.destroy();
			schemaBuilder.destroy();
			root.replaceChildren();
		},
	};
}
