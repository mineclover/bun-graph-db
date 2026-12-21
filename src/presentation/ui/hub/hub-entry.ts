/**
 * Live agent-hub tree viewer (`/studio/hub`): a virtualized fixed-row grid
 * of one space's indexed paths where every row shows who claims, plans, or
 * locks it, each write as it lands (ok, warned, blocked), untracked changes,
 * and rollup badges on collapsed directories so descendant conflicts stay
 * visible. Reuses the occupancy viewer's stream client, conflict tones, and
 * activity-follow logic.
 *
 * Data: `GET /api/hub/board?space=` snapshot once, `GET /api/hub/events?space=`
 * (SSE) for changes, and `GET /api/hub/spaces` for the space picker. Same
 * origin only; nothing here writes. When the server requires a token, the
 * Studio's bearer token (tab session storage) is sent, and one can be entered
 * here when the server answers 401/403.
 */

import type { HubSpaceRecord } from "@/application/hub/PathIndexService.js";
import type { WorkspaceEvent } from "@/application/services/WorkspaceEvents.js";
import { EventStreamClient, type StreamMessage } from "../occupancy/EventStreamClient.js";
import {
	AGENT_COLOR_COUNT,
	FLASH_MS,
	formatEpochSuffix,
	type LogFilter,
} from "../occupancy/OccupancyBoardState.js";
import {
	eventToApplySliLabel,
	eventToApplySliStatus,
	type FlatTreeRow,
	formatEventToApplyDiagnostic,
	formatEventToApplyMs,
	formatHubClaimDetail,
	formatHubLockDetail,
	formatHubPlanDetail,
	type HubBoardSnapshot,
	type HubTreeLogEntry,
	HubTreeState,
} from "./HubTreeState.js";

const PALETTE: readonly string[] = [
	"#7f77dd",
	"#1d9e75",
	"#d85a30",
	"#378add",
	"#d4537e",
	"#639922",
	"#0e9aa7",
	"#9b59b6",
	"#c99a06",
	"#5b6ee1",
	"#8d6e63",
	"#607d8b",
];
const ROW_H = 28;
const OVERSCAN = 10;
const LOG_ITEMS = 120;
const SEARCH_DEBOUNCE_MS = 120;
const FOLLOW_INTERVAL_MS = 1_200;
const FOLLOW_WINDOW_MS = 4_000;
const FOLLOW_MARGIN = 0.2;
const EVENT_TYPES = [
	"plan",
	"claim",
	"lock",
	"change",
	"write",
	"path",
	"untracked",
	"resync",
] as const;
const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);
const SCROLL_KEYS: ReadonlySet<string> = new Set([
	"ArrowUp",
	"ArrowDown",
	"PageUp",
	"PageDown",
	"Home",
	"End",
	" ",
]);
/** Same key the Studio keeps its bearer token under. */
const TOKEN_STORAGE_KEY = "bun_graph_db_token";

interface ApiEnvelope<T> {
	success: boolean;
	data?: T;
	error?: string;
}

class UnauthorizedError extends Error {
	constructor(readonly status: number) {
		super(status === 401 ? "인증이 필요합니다." : "이 공간을 볼 권한이 없습니다.");
		this.name = "UnauthorizedError";
	}
}

function storedToken(): string {
	try {
		return sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? "";
	} catch {
		return "";
	}
}

function authHeaders(): Record<string, string> {
	const token = storedToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
	const response = await fetch(url, {
		headers: { Accept: "application/json", ...authHeaders() },
		signal,
	});
	if (response.status === 401 || response.status === 403) {
		throw new UnauthorizedError(response.status);
	}
	const body = (await response.json()) as ApiEnvelope<T>;
	if (!response.ok || !body.success || body.data === undefined) {
		throw new Error(body.error ?? `${response.status} ${response.statusText}`);
	}
	return body.data;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function agentColor(index: number): string {
	const color = PALETTE[index % AGENT_COLOR_COUNT] ?? PALETTE[0];
	return color ?? "#888";
}

function initials(agentId: string): string {
	const parts = agentId.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	const letters =
		parts.length > 1
			? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`
			: agentId.slice(0, 2);
	return letters.toUpperCase();
}

function clockTime(ms: number): string {
	const date = new Date(ms);
	return [date.getHours(), date.getMinutes(), date.getSeconds()]
		.map((part) => String(part).padStart(2, "0"))
		.join(":");
}

interface RowSlot {
	element: HTMLDivElement;
	signature: string;
}

class HubTreeViewer {
	private state = new HubTreeState();
	private readonly agentItems = new Map<string, HTMLLIElement>();
	private lastLogId = 0;
	private spaceKey: string | null = null;
	private stream: EventStreamClient | null = null;
	private loadAbort: AbortController | null = null;
	private loading = false;
	private queued: WorkspaceEvent[] = [];
	private focusAgent: string | null = null;
	private target: { path: string; untilMs: number } | null = null;
	private follow = true;
	private lastFollowMs = 0;
	private searchTimer: ReturnType<typeof setTimeout> | null = null;
	private frameRequested = false;
	private renderedVersion = -1;
	private renderedFocus: string | null = null;
	private renderedSearch = "";
	private rowSlots: RowSlot[] = [];
	private diagnosticsOpen = false;
	private streamState: "connecting" | "live" | "offline" = "offline";
	private streamLabel = "연결 대기";
	private readonly diagnosticsValues = new Map<string, HTMLElement>();

	private readonly statusEl = el("span", "hub-status", "연결 대기");
	private readonly footerStatusEl = el("span", "hub-status", "연결 대기");
	private readonly authForm = el("form", "hub-auth");
	private readonly authInput = el("input");
	private readonly statsEl = el("div", "hub-stats");
	private readonly spaceSelect = el("select");
	private readonly searchInput = el("input", "hub-search");
	private readonly scroller = el("div", "hub-scroll");
	private readonly spacer = el("div", "hub-spacer");
	private readonly rowsEl = el("div", "hub-rows");
	private readonly agentsEl = el("ul", "hub-agents");
	private readonly logEl = el("ul", "hub-log");
	private readonly tip = el("div", "hub-tip");
	private readonly followButton = el("button", "hub-toggle", "활동 따라가기");
	private readonly expandButton = el("button", "hub-toggle", "모두 펼치기");
	private readonly collapseButton = el("button", "hub-toggle", "모두 접기");
	private readonly logAllButton = el("button", "hub-seg", "전체");
	private readonly logConflictButton = el("button", "hub-seg", "충돌만");
	private readonly logPauseButton = el("button", "hub-toggle", "일시정지");
	private readonly logQueuedEl = el("span", "hub-log-queued");
	private readonly diagnosticsButton = el(
		"button",
		"hub-toggle hub-diagnostics-toggle",
		"진단",
	);
	private readonly diagnosticsPanel = el("section", "hub-diagnostics");
	private readonly diagnosticsSummaryEl = el("p", "hub-diag-summary");

	constructor(private readonly root: HTMLElement) {}

	start(): void {
		this.buildLayout();
		const params = new URLSearchParams(window.location.search);
		this.spaceKey = params.get("space")?.trim() || null;
		void this.loadSpaceList();
		if (this.spaceKey) this.connect();
		else this.showEmpty("위에서 공간을 고르세요.");
		window.setInterval(() => {
			this.followActivity();
			if (this.state.prune()) this.scheduleRender();
			if (this.diagnosticsOpen) this.scheduleRender();
			if (this.target && this.target.untilMs < Date.now()) {
				this.target = null;
				this.scheduleRender(true);
			}
		}, 250);
		window.addEventListener("resize", () => this.scheduleRender(true));
	}

	private buildLayout(): void {
		const app = el("div", "hub-app");
		const top = el("header", "hub-top");
		const title = el("h1", "hub-title", "에이전트 허브");
		const spaceForm = el("form", "hub-space-form");
		this.spaceSelect.setAttribute("aria-label", "공간 선택");
		const spaceOpen = el("button", undefined, "열기");
		spaceOpen.type = "submit";
		spaceForm.append(this.spaceSelect, spaceOpen);
		spaceForm.addEventListener("submit", (event) => {
			event.preventDefault();
			this.openSelectedSpace();
		});
		this.spaceSelect.addEventListener("change", () => {
			if (this.spaceSelect.value) this.openSelectedSpace();
		});

		this.authInput.type = "password";
		this.authInput.autocomplete = "off";
		this.authInput.placeholder = "Bearer 토큰";
		this.authInput.setAttribute("aria-label", "Bearer 토큰");
		const useToken = el("button", undefined, "연결");
		useToken.type = "submit";
		this.authForm.append(this.authInput, useToken);
		this.authForm.hidden = true;
		this.authForm.addEventListener("submit", (event) => {
			event.preventDefault();
			const token = this.authInput.value.trim();
			if (!token) return;
			try {
				sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
			} catch {
				return;
			}
			this.authInput.value = "";
			this.authForm.hidden = true;
			void this.loadSpaceList();
			if (this.spaceKey) this.connect();
		});

		this.searchInput.type = "search";
		this.searchInput.placeholder = "경로 검색";
		this.searchInput.setAttribute("aria-label", "경로 검색");
		this.searchInput.addEventListener("input", () => {
			if (this.searchTimer !== null) clearTimeout(this.searchTimer);
			this.searchTimer = setTimeout(() => {
				this.searchTimer = null;
				this.applySearch();
			}, SEARCH_DEBOUNCE_MS);
		});
		this.searchInput.addEventListener("keydown", (event) => {
			if (event.key !== "Enter") return;
			event.preventDefault();
			if (this.searchTimer !== null) {
				clearTimeout(this.searchTimer);
				this.searchTimer = null;
			}
			this.applySearch();
		});

		this.expandButton.type = "button";
		this.collapseButton.type = "button";
		this.expandButton.title = "모든 디렉터리를 펼칩니다.";
		this.collapseButton.title = "모든 디렉터리를 접습니다. (검색 중에는 검색 결과와 조상이 유지됩니다.)";
		this.expandButton.addEventListener("click", () => {
			this.state.expandAll();
			this.scheduleRender(true);
		});
		this.collapseButton.addEventListener("click", () => {
			this.state.collapseAll();
			this.scroller.scrollTop = 0;
			this.scheduleRender(true);
		});
		this.followButton.type = "button";
		this.followButton.title =
			"최근 활동이 일어난 트리 위치로 자동으로 옮깁니다. 직접 스크롤하거나 클릭하면 멈춥니다.";
		this.followButton.addEventListener("click", () => this.setFollow(!this.follow));
		this.syncFollowButton();
		const toolbar = el("div", "hub-toolbar");
		toolbar.append(this.expandButton, this.collapseButton, this.followButton);

		const legend = el("div", "hub-legend");
		for (const [cls, label] of [
			["lg-claim", "점유"],
			["lg-plan", "계획"],
			["lg-lock", "락"],
			["lg-conflict", "충돌"],
			["lg-untracked", "미추적"],
			["lg-ok", "쓰기"],
			["lg-warn", "경고 후 쓰기"],
			["lg-block", "차단"],
		] as const) {
			const item = el("span");
			item.append(el("i", cls), document.createTextNode(label));
			legend.append(item);
		}
		top.append(
			title,
			spaceForm,
			this.statusEl,
			this.authForm,
			this.searchInput,
			toolbar,
			legend,
		);

		const main = el("main", "hub-main");
		const grid = el("section", "hub-grid");
		grid.setAttribute("aria-label", "경로 트리");
		const head = el("div", "hub-head");
		const headRow = el("div", "hub-head-row");
		headRow.append(
			el("span", undefined, "경로"),
			el("span", undefined, "점유 · 충돌"),
			el("span", undefined, "마지막 쓰기"),
		);
		head.append(headRow);
		this.spacer.append(this.rowsEl);
		this.scroller.append(this.spacer);
		grid.append(head, this.scroller);
		this.scroller.tabIndex = 0;
		this.scroller.addEventListener("scroll", () => this.scheduleRender(true));
		const stopFollowing = () => this.setFollow(false);
		this.scroller.addEventListener("wheel", stopFollowing, { passive: true });
		this.scroller.addEventListener("touchmove", stopFollowing, { passive: true });
		this.scroller.addEventListener("keydown", (event) => {
			if (SCROLL_KEYS.has(event.key)) stopFollowing();
		});
		this.scroller.addEventListener("pointerdown", stopFollowing);
		this.rowsEl.addEventListener("click", (event) => this.onRowClick(event));
		this.rowsEl.addEventListener("mousemove", (event) => this.showTip(event));
		this.rowsEl.addEventListener("mouseleave", () => {
			this.tip.hidden = true;
		});

		const side = el("aside", "hub-side");
		const agentsWrap = el("div", "hub-agents-wrap");
		agentsWrap.append(el("h2", undefined, "에이전트"), this.agentsEl);
		this.agentsEl.addEventListener("click", (event) => {
			const item = (event.target as HTMLElement | null)?.closest<HTMLElement>(
				"[data-agent]",
			);
			if (!item) return;
			const agent = item.dataset.agent ?? null;
			this.focusAgent = this.focusAgent === agent ? null : agent;
			this.state.setFocusAgent(this.focusAgent);
			this.lastFollowMs = 0;
			this.scheduleRender(true);
		});

		const logWrap = el("div", "hub-log-wrap");
		const logHead = el("div", "hub-log-head");
		const filters = el("div", "hub-segs");
		filters.setAttribute("role", "group");
		filters.setAttribute("aria-label", "이벤트 거르기");
		for (const [button, filter] of [
			[this.logAllButton, "all"],
			[this.logConflictButton, "conflict"],
		] as const) {
			button.type = "button";
			button.addEventListener("click", () => this.setLogFilter(filter));
			filters.append(button);
		}
		this.logConflictButton.title =
			"경고 후 쓰기·차단된 쓰기·미추적 변경만 봅니다.";
		this.logPauseButton.type = "button";
		this.logPauseButton.addEventListener("click", () =>
			this.setLogPaused(!this.state.logPaused),
		);
		logHead.append(
			el("h2", undefined, "이벤트"),
			filters,
			this.logQueuedEl,
			this.logPauseButton,
		);
		logWrap.append(logHead, this.logEl);
		this.syncLogControls();
		this.logEl.addEventListener("click", (event) => {
			const item = (event.target as HTMLElement | null)?.closest<HTMLElement>(
				"[data-path]",
			);
			const path = item?.dataset.path;
			if (!path) return;
			this.setFollow(false);
			this.scrollToPath(path);
		});
		this.logEl.addEventListener("mouseenter", () => {
			this.state.setLogHovered(true);
			this.scheduleRender(true);
		});
		this.logEl.addEventListener("mouseleave", () => {
			this.state.setLogHovered(false);
			this.scheduleRender(true);
		});
		side.append(agentsWrap, logWrap);
		main.append(grid, side);

		this.diagnosticsButton.type = "button";
		this.diagnosticsButton.dataset.role = "diagnostics-toggle";
		this.diagnosticsButton.setAttribute("aria-expanded", "false");
		this.diagnosticsButton.setAttribute(
			"aria-controls",
			"hub-diagnostics-panel",
		);
		this.diagnosticsButton.title =
			"이벤트→보기 지연과 실시간 상태 진단을 엽니다.";
		this.diagnosticsButton.addEventListener("click", () => {
			this.setDiagnosticsOpen(!this.diagnosticsOpen);
		});

		this.diagnosticsPanel.id = "hub-diagnostics-panel";
		this.diagnosticsPanel.dataset.role = "diagnostics-panel";
		this.diagnosticsPanel.setAttribute("role", "region");
		this.diagnosticsPanel.setAttribute("aria-label", "진단 정보");
		this.diagnosticsPanel.hidden = true;
		const diagTitle = el("h2", "hub-diag-title", "진단");
		this.diagnosticsSummaryEl.dataset.role = "diagnostics-event-latency";
		const diagGrid = el("dl", "hub-diag-grid");
		for (const [label, role] of [
			["count", "diagnostics-count"],
			["p50Ms", "diagnostics-p50"],
			["p95Ms", "diagnostics-p95"],
			["maxMs", "diagnostics-max"],
			["SLI-11", "diagnostics-sli11"],
			["stream", "diagnostics-stream"],
			["eventCursor", "diagnostics-cursor"],
			["eventCount", "diagnostics-event-count"],
			["space", "diagnostics-space"],
			["nodes", "diagnostics-nodes"],
			["claims", "diagnostics-claims"],
			["plans", "diagnostics-plans"],
			["locks", "diagnostics-locks"],
			["untracked", "diagnostics-untracked"],
		] as const) {
			const value = el("span", "hub-diag-value");
			value.dataset.role = role;
			this.diagnosticsValues.set(role, value);
			const valueCell = el("dd");
			valueCell.append(value);
			diagGrid.append(el("dt", undefined, label), valueCell);
		}
		this.diagnosticsPanel.append(
			diagTitle,
			this.diagnosticsSummaryEl,
			diagGrid,
		);

		const statusbar = el("footer", "hub-statusbar");
		statusbar.append(
			this.statsEl,
			this.diagnosticsButton,
			this.footerStatusEl,
		);

		this.tip.hidden = true;
		app.append(top, main, statusbar);
		this.root.replaceChildren(app, this.diagnosticsPanel, this.tip);
	}

	private openSelectedSpace(): void {
		const key = this.spaceSelect.value;
		if (!key) return;
		const url = new URL(window.location.href);
		url.searchParams.set("space", key);
		window.history.replaceState(null, "", url);
		if (key !== this.spaceKey) this.resetTree();
		this.spaceKey = key;
		this.connect();
	}

	private async loadSpaceList(): Promise<void> {
		try {
			const spaces = await getJson<HubSpaceRecord[]>("/api/hub/spaces");
			const placeholder = el("option", undefined, "공간 선택…");
			placeholder.value = "";
			this.spaceSelect.replaceChildren(placeholder);
			for (const space of spaces) {
				const option = el(
					"option",
					undefined,
					`${space.identifier} · ${space.mode}`,
				);
				option.value = space.identifier;
				option.title = space.rootPath;
				if (this.spaceKey === space.identifier || this.spaceKey === space.tableId) {
					option.selected = true;
				}
				this.spaceSelect.append(option);
			}
			if (this.spaceKey) {
				const has = spaces.some(
					(space) =>
						space.identifier === this.spaceKey || space.tableId === this.spaceKey,
				);
				if (has) this.spaceSelect.value = this.spaceKey;
			}
		} catch (error) {
			if (error instanceof UnauthorizedError) this.needAuth(error.message);
		}
	}

	private resetTree(): void {
		this.loadAbort?.abort();
		if (this.searchTimer !== null) {
			clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
		this.state = new HubTreeState();
		this.queued = [];
		this.agentItems.clear();
		this.agentsEl.replaceChildren();
		this.logEl.replaceChildren();
		this.lastLogId = 0;
		this.focusAgent = null;
		this.target = null;
		this.rowSlots = [];
		this.rowsEl.replaceChildren();
		this.scroller.scrollTop = 0;
		this.renderedVersion = -1;
		this.renderedFocus = null;
		this.renderedSearch = "";
	}

	private connect(): void {
		if (!this.spaceKey) return;
		this.stream?.close();
		this.setStatus("connecting", "연결 중");
		const stream = new EventStreamClient(
			`/api/hub/events?space=${encodeURIComponent(this.spaceKey)}`,
			{
				onMessage: (message) => this.onStreamMessage(message),
				onEvent: (event) => this.onStreamEvent(event),
				onResync: () => {
					void this.loadSnapshot();
				},
				onFailure: (failure) => {
					this.loadAbort?.abort();
					if (failure.kind === "unauthorized") {
						this.needAuth(new UnauthorizedError(failure.status).message);
						return;
					}
					this.setStatus(
						"offline",
						`끊김 · ${Math.ceil(failure.retryInMs / 1000)}초 뒤 재연결`,
					);
				},
			},
			{
				headers: authHeaders,
				eventCursor: this.state.eventCursor > 0 ? this.state.eventCursor : null,
			},
		);
		this.stream = stream;
		stream.open();
	}

	private onStreamMessage(message: StreamMessage): void {
		if (message.event === "ready") {
			void this.loadSnapshot();
		}
	}

	private onStreamEvent(event: Record<string, unknown>): void {
		const type = typeof event.type === "string" ? event.type : "";
		if (type === "resync" || !EVENT_TYPE_SET.has(type)) return;
		const workspaceEvent = event as unknown as WorkspaceEvent;
		if (this.loading) {
			this.queued.push(workspaceEvent);
			return;
		}
		this.applyEvent(workspaceEvent);
	}

	private needAuth(reason: string): void {
		this.stream?.close();
		this.setStatus("offline", reason);
		this.authForm.hidden = false;
		this.authInput.focus();
	}

	/** Loads the snapshot after `ready`, then applies queued and later events. */
	private async loadSnapshot(): Promise<void> {
		if (!this.spaceKey) return;
		this.loadAbort?.abort();
		const abort = new AbortController();
		this.loadAbort = abort;
		this.loading = true;
		this.setStatus("connecting", "불러오는 중");
		try {
			const snapshot = await getJson<HubBoardSnapshot>(
				`/api/hub/board?space=${encodeURIComponent(this.spaceKey)}`,
				abort.signal,
			);
			if (abort.signal.aborted) return;
			this.state.loadSnapshot(snapshot);
			this.stream?.seedCursor(snapshot.eventCursor);
			this.loading = false;
			const queued = this.queued;
			this.queued = [];
			for (const event of queued) this.applyEvent(event);
			this.setStatus("live", "실시간");
			this.scheduleRender(true);
		} catch (error) {
			if (abort.signal.aborted) return;
			this.loading = false;
			if (error instanceof UnauthorizedError) {
				this.needAuth(error.message);
				return;
			}
			this.setStatus("offline", "불러오기 실패");
			this.showEmpty(error instanceof Error ? error.message : String(error));
		}
	}

	private applyEvent(event: WorkspaceEvent): void {
		const result = this.state.apply(event);
		if (result.resync) {
			void this.loadSnapshot();
			return;
		}
		if (!result.changed) return;
		this.scheduleRender();
	}

	private setStatus(state: "connecting" | "live" | "offline", label: string): void {
		this.streamState = state;
		this.streamLabel = label;
		this.statusEl.dataset.state = state;
		this.statusEl.textContent = label;
		this.footerStatusEl.dataset.state = state;
		this.footerStatusEl.textContent = label;
		if (this.diagnosticsOpen) this.scheduleRender();
	}

	private setDiagnosticsOpen(open: boolean): void {
		if (this.diagnosticsOpen === open) return;
		this.diagnosticsOpen = open;
		this.diagnosticsButton.setAttribute("aria-expanded", String(open));
		this.diagnosticsPanel.hidden = !open;
		if (open) {
			this.renderDiagnostics();
			this.scheduleRender();
		}
	}

	private setDiagnosticValue(role: string, text: string): void {
		const node = this.diagnosticsValues.get(role);
		if (node && node.textContent !== text) node.textContent = text;
	}

	private renderDiagnostics(): void {
		const stats = this.state.eventToApplyStats();
		const status = eventToApplySliStatus(stats);
		const sliLabel = eventToApplySliLabel(status);
		this.diagnosticsSummaryEl.textContent =
			formatEventToApplyDiagnostic(stats);
		this.diagnosticsPanel.dataset.sli11 = status;
		this.setDiagnosticValue("diagnostics-count", String(stats.count));
		this.setDiagnosticValue(
			"diagnostics-p50",
			formatEventToApplyMs(stats.p50Ms),
		);
		this.setDiagnosticValue(
			"diagnostics-p95",
			formatEventToApplyMs(stats.p95Ms),
		);
		this.setDiagnosticValue(
			"diagnostics-max",
			formatEventToApplyMs(stats.maxMs),
		);
		this.setDiagnosticValue("diagnostics-sli11", sliLabel);
		const sliNode = this.diagnosticsValues.get("diagnostics-sli11");
		if (sliNode) sliNode.dataset.state = status;
		this.setDiagnosticValue(
			"diagnostics-stream",
			`${this.streamLabel} (${this.streamState})`,
		);
		this.setDiagnosticValue(
			"diagnostics-cursor",
			String(this.state.eventCursor),
		);
		this.setDiagnosticValue(
			"diagnostics-event-count",
			String(this.state.eventCount),
		);
		this.setDiagnosticValue(
			"diagnostics-space",
			this.state.tableLabel || this.spaceKey || "-",
		);
		this.setDiagnosticValue(
			"diagnostics-nodes",
			String(this.state.nodeCount),
		);
		this.setDiagnosticValue(
			"diagnostics-claims",
			String(this.state.activeClaims().length),
		);
		this.setDiagnosticValue(
			"diagnostics-plans",
			String(this.state.activePlans().length),
		);
		this.setDiagnosticValue(
			"diagnostics-locks",
			String(this.state.activeLocks().length),
		);
		this.setDiagnosticValue(
			"diagnostics-untracked",
			String(this.state.untrackedCount),
		);
	}

	private showEmpty(message: string): void {
		this.rowsEl.replaceChildren(el("div", "hub-empty", message));
		this.rowSlots = [];
	}

	private scheduleRender(force = false): void {
		if (force) {
			this.renderedVersion = -1;
			this.renderedFocus = null;
			this.renderedSearch = "";
		}
		if (this.frameRequested) return;
		this.frameRequested = true;
		requestAnimationFrame(() => {
			this.frameRequested = false;
			this.render();
		});
	}

	private render(): void {
		const versionChanged =
			this.renderedVersion !== this.state.version ||
			this.renderedFocus !== this.focusAgent ||
			this.renderedSearch !== this.state.searchQuery;
		this.renderGrid();
		if (versionChanged) {
			this.renderStats();
			this.renderAgents();
			this.renderLog();
			this.renderedVersion = this.state.version;
			this.renderedFocus = this.focusAgent;
			this.renderedSearch = this.state.searchQuery;
		}
		if (this.diagnosticsOpen) this.renderDiagnostics();
	}

	private applySearch(): void {
		this.state.setSearchQuery(this.searchInput.value);
		this.scheduleRender(true);
	}

	private renderGrid(): void {
		const rows = this.state.visibleRows();
		if (rows.length === 0) {
			if (!this.loading && this.spaceKey) {
				if (this.state.searchActive) this.showEmpty("검색 결과가 없습니다.");
				else this.showEmpty("경로가 없습니다.");
			}
			this.spacer.style.height = "0px";
			return;
		}
		if (this.rowSlots.length === 0) this.rowsEl.replaceChildren();
		const total = rows.length;
		this.spacer.style.height = `${total * ROW_H}px`;
		const viewport = this.scroller.clientHeight || 600;
		const first = Math.max(
			0,
			Math.floor(this.scroller.scrollTop / ROW_H) - OVERSCAN,
		);
		const count = Math.min(
			total - first,
			Math.ceil(viewport / ROW_H) + OVERSCAN * 2,
		);
		this.ensureRowSlots(Math.max(0, count));
		this.rowsEl.style.transform = `translateY(${first * ROW_H}px)`;
		const nowMs = this.state.now();
		this.rowSlots.forEach((slot, offset) => {
			const index = first + offset;
			const row = rows[index];
			if (!row) {
				slot.element.hidden = true;
				return;
			}
			slot.element.hidden = false;
			this.paintRow(slot, row, nowMs);
		});
	}

	private ensureRowSlots(count: number): void {
		while (this.rowSlots.length < count) {
			const row = el("div", "hub-row");
			row.setAttribute("role", "treeitem");
			this.rowsEl.append(row);
			this.rowSlots.push({ element: row, signature: "" });
		}
		while (this.rowSlots.length > count) {
			this.rowSlots.pop()?.element.remove();
		}
	}

	private paintRow(slot: RowSlot, row: FlatTreeRow, nowMs: number): void {
		const claimsSignature = row.claims
			.map((claim) => `${claim.claimId}:${claim.agentId}:${claim.scope}`)
			.join(",");
		const plansSignature = row.plans
			.map((plan) => `${plan.planId}:${plan.agentId}`)
			.join(",");
		const flash = row.flash;
		const signature = [
			row.path,
			row.index,
			row.kind,
			row.expanded ? "e" : "c",
			row.isSearchMatch ? "m" : "",
			row.isAncestorContext ? "a" : "",
			claimsSignature,
			plansSignature,
			row.lock?.ownerId ?? "",
			row.lock?.expiresAtMs ?? "",
			flash ? `${flash.outcome}:${flash.startedMs}:${flash.actorId ?? ""}:${flash.source}` : "",
			row.untracked ? `${row.untracked.count}:${row.untracked.atMs}` : "",
			row.lastWriter ?? "",
			row.source ?? "",
			row.directClaimCount,
			row.subtreeClaimCount,
			row.directPlanCount,
			row.subtreePlanCount,
			row.subtreeConflictCount,
			row.subtreeUntrackedCount,
			row.subtreeLockCount,
			row.hasSubtreeActivity ? "1" : "0",
			row.contested ? "1" : "0",
			this.focusAgent ?? "",
			this.state.searchActive ? "s" : "",
		].join("\u0000");
		if (signature === slot.signature) return;
		slot.signature = signature;

		const element = slot.element;
		element.className = "hub-row";
		element.dataset.path = row.path;
		element.dataset.kind = row.kind;
		element.setAttribute("aria-level", String(row.depth + 1));
		if (row.isDirectory) {
			element.setAttribute("aria-expanded", String(row.expanded));
		} else {
			element.removeAttribute("aria-expanded");
		}
		element.style.paddingLeft = `${8 + row.depth * 14}px`;
		element.style.removeProperty("animation-delay");
		element.classList.add(`kind-${row.kind}`);
		if (row.isDirectory) element.classList.add("is-dir");
		if (row.expanded) element.classList.add("is-expanded");
		else if (row.isDirectory) element.classList.add("is-collapsed");
		if (row.isSearchMatch) element.classList.add("is-search-match");
		if (row.isAncestorContext) element.classList.add("is-ancestor-context");
		if (row.untracked) element.classList.add("is-untracked");
		if (this.target?.path === row.path) element.classList.add("is-target");
		if (row.contested || row.subtreeConflictCount > 0) {
			element.classList.add("has-conflict");
		}
		if (flash) {
			element.classList.add(`flash-${flash.outcome}`);
			const elapsed = Math.min(
				FLASH_MS,
				Math.max(0, nowMs - flash.startedMs),
			);
			element.style.animationDelay = `-${elapsed}ms`;
		} else if (row.untracked) {
			element.classList.add("flash-untracked");
			const elapsed = Math.min(
				FLASH_MS,
				Math.max(0, nowMs - row.untracked.atMs),
			);
			element.style.animationDelay = `-${elapsed}ms`;
		}
		if (this.focusAgent) {
			const involved =
				row.claims.some((claim) => claim.agentId === this.focusAgent) ||
				row.plans.some((plan) => plan.agentId === this.focusAgent) ||
				row.lock?.ownerId === this.focusAgent ||
				row.flash?.actorId === this.focusAgent ||
				(row.untracked?.holders.includes(this.focusAgent) ?? false);
			if (involved) element.classList.add("is-focus");
			else element.classList.add("is-dimmed");
		}

		const children: HTMLElement[] = [];
		const caret = el("span", "hub-caret");
		if (row.isDirectory) {
			caret.textContent = row.expanded ? "▾" : "▸";
		}
		children.push(caret);
		const kind = el("span", `hub-kind kind-${row.kind}`, row.kind);
		children.push(kind);
		const name = el(
			"span",
			"hub-name",
			row.path === "" ? this.state.tableLabel || "/" : row.name || row.path,
		);
		name.title = row.path || "/";
		children.push(name);
		if (this.state.searchActive) {
			const pathText = el("span", "hub-path", row.path || "/");
			pathText.title = row.path;
			children.push(pathText);
		}
		const chips = el("span", "hub-chips");
		for (const claim of row.claims) {
			const chip = el("span", "hub-chip claim");
			chip.style.setProperty("--agent", agentColor(this.state.agentColor(claim.agentId)));
			chip.dataset.agent = claim.agentId;
			chip.title = `점유: ${claim.agentId}${formatEpochSuffix(claim.epoch)} · ${claim.scope}${claim.notice ? ` · ${claim.notice}` : ""}`;
			chip.append(el("span", "dot"), document.createTextNode(`${initials(claim.agentId)} ${claim.scope}`));
			chips.append(chip);
		}
		for (const plan of row.plans) {
			const chip = el("span", "hub-chip plan");
			chip.style.setProperty("--agent", agentColor(this.state.agentColor(plan.agentId)));
			chip.dataset.agent = plan.agentId;
			chip.title = formatHubPlanDetail(plan);
			chip.textContent = `계획 ${initials(plan.agentId)}`;
			chips.append(chip);
		}
		if (row.lock) {
			const chip = el("span", "hub-chip lock", `락 ${row.lock.ownerId}`);
			chip.title = formatHubLockDetail(row.lock, nowMs);
			chips.append(chip);
		}
		if (flash) {
			const label =
				flash.outcome === "blocked"
					? "차단"
					: flash.outcome === "warned"
						? "경고"
						: "쓰기";
			const chip = el("span", `hub-chip flash-${flash.outcome}`, label);
			chip.title = `최근 ${label}: ${flash.actorId ?? "익명"}${formatEpochSuffix(flash.epoch)} (${flash.source})`;
			chips.append(chip);
		}
		if (row.untracked) {
			const chip = el("span", "hub-chip untracked", `미추적 ${row.untracked.count}`);
			chip.title = `미보고 변경${row.untracked.holders.length > 0 ? ` · 점유: ${row.untracked.holders.join(", ")}` : ""}`;
			chips.append(chip);
		}
		if (row.isDirectory) {
			if (row.subtreeClaimCount > 0) {
				chips.append(
					el(
						"span",
						"hub-chip rollup rollup-claim",
						`점유 ${row.subtreeClaimCount}`,
					),
				);
			}
			if (row.subtreePlanCount > 0) {
				chips.append(
					el(
						"span",
						"hub-chip rollup rollup-plan",
						`계획 ${row.subtreePlanCount}`,
					),
				);
			}
			if (row.subtreeConflictCount > 0) {
				chips.append(
					el(
						"span",
						"hub-chip rollup rollup-conflict",
						`충돌 ${row.subtreeConflictCount}`,
					),
				);
			}
			if (row.subtreeUntrackedCount > 0) {
				chips.append(
					el(
						"span",
						"hub-chip rollup rollup-untracked",
						`미추적 ${row.subtreeUntrackedCount}`,
					),
				);
			}
			if (row.subtreeLockCount > 0) {
				chips.append(
					el(
						"span",
						"hub-chip rollup rollup-lock",
						`락 ${row.subtreeLockCount}`,
					),
				);
			}
		}
		if (chips.childNodes.length > 0) children.push(chips);
		if (row.lastWriter) {
			const writer = el("span", "hub-writer", row.lastWriter);
			writer.title = `마지막 쓰기 주체: ${row.lastWriter}${row.lastWriteAt ? ` · ${row.lastWriteAt}` : ""}`;
			children.push(writer);
		}
		if (row.source) {
			const source = el("span", "hub-source", row.source);
			source.dataset.source = row.source;
			source.title = `쓰기 출처: ${row.source}`;
			children.push(source);
		}
		element.replaceChildren(...children);
	}

	private onRowClick(event: MouseEvent): void {
		const target = event.target as HTMLElement | null;
		const rowEl = target?.closest<HTMLElement>(".hub-row");
		if (!rowEl) return;
		const path = rowEl.dataset.path;
		if (path === undefined) return;
		this.setFollow(false);
		const row = this.state.rowForPath(path);
		if (!row?.isDirectory) {
			this.target = { path, untilMs: Date.now() + 2_500 };
			this.scheduleRender(true);
			return;
		}
		this.state.toggleExpanded(path);
		this.target = { path, untilMs: Date.now() + 2_500 };
		this.scheduleRender(true);
	}

	private renderStats(): void {
		const rows = this.state.visibleRows();
		const stats: Array<[string, string]> = [
			["경로", this.state.nodeCount.toLocaleString()],
			["표시", rows.length.toLocaleString()],
			["점유", String(this.state.activeClaims().length)],
			["계획", String(this.state.activePlans().length)],
			["락", String(this.state.activeLocks().length)],
			["충돌", String(this.state.conflictCount)],
			["미추적", String(this.state.untrackedCount)],
			["이벤트", this.state.eventCount.toLocaleString()],
		];
		this.statsEl.replaceChildren(
			...stats.map(([label, value]) => {
				const item = el("span", undefined, `${label} `);
				item.append(el("b", undefined, value));
				return item;
			}),
		);
	}

	private renderAgents(): void {
		const nowMs = this.state.now();
		for (const agent of this.state.agentList()) {
			let item = this.agentItems.get(agent.agentId);
			if (!item) {
				item = el("li", "hub-agent");
				item.dataset.agent = agent.agentId;
				item.style.setProperty("--agent", agentColor(agent.colorIndex));
				item.append(
					el("i"),
					el("span", "name", agent.agentId),
					el("span", "meta"),
				);
				this.agentItems.set(agent.agentId, item);
				this.agentsEl.append(item);
			}
			item.classList.toggle("is-focus", this.focusAgent === agent.agentId);
			const idle =
				agent.lastSeenMs > 0
					? `${Math.max(0, Math.round((nowMs - agent.lastSeenMs) / 1000))}초 전`
					: "-";
			const meta = item.querySelector(".meta");
			const text = `점유 ${agent.claimCount} · 계획 ${agent.planCount} · 쓰기 ${agent.writes.ok}/${agent.writes.warned}/${agent.writes.blocked} · ${idle}`;
			if (meta && meta.textContent !== text) meta.textContent = text;
		}
	}

	private renderLog(): void {
		const fresh = this.state
			.recentLog(this.state.logFilter)
			.filter((entry) => entry.id > this.lastLogId)
			.slice(0, LOG_ITEMS);
		this.syncLogControls();
		if (fresh.length === 0 || this.state.isLogHeld()) return;
		this.lastLogId = fresh[0]?.id ?? this.lastLogId;
		this.logEl.prepend(...fresh.map((entry) => this.logItem(entry)));
		while (this.logEl.children.length > LOG_ITEMS) {
			this.logEl.lastElementChild?.remove();
		}
	}

	private logItem(entry: HubTreeLogEntry): HTMLLIElement {
		const item = el("li");
		item.dataset.tone = entry.tone;
		if (entry.path) item.dataset.path = entry.path;
		item.append(
			el("time", undefined, clockTime(entry.atMs)),
			document.createTextNode(entry.text),
		);
		return item;
	}

	private setLogFilter(filter: LogFilter): void {
		if (filter === this.state.logFilter) return;
		this.state.setLogFilter(filter);
		const entries = this.state.recentLog(filter).slice(0, LOG_ITEMS);
		this.logEl.replaceChildren(...entries.map((entry) => this.logItem(entry)));
		this.lastLogId = this.state.recentLog("all")[0]?.id ?? 0;
		this.syncLogControls();
		this.scheduleRender(true);
	}

	private setLogPaused(paused: boolean): void {
		this.state.setLogPaused(paused);
		this.syncLogControls();
		this.scheduleRender(true);
	}

	private syncLogControls(): void {
		this.logAllButton.setAttribute(
			"aria-pressed",
			String(this.state.logFilter === "all"),
		);
		this.logConflictButton.setAttribute(
			"aria-pressed",
			String(this.state.logFilter === "conflict"),
		);
		this.logConflictButton.textContent =
			this.state.conflictCount > 0
				? `충돌만 ${this.state.conflictCount}`
				: "충돌만";
		const waiting = this.state.queuedLogCount(this.state.logFilter);
		this.logQueuedEl.textContent =
			waiting > 0
				? `새 ${waiting >= LOG_ITEMS ? `${LOG_ITEMS}+` : waiting}`
				: "";
		this.logPauseButton.setAttribute(
			"aria-pressed",
			String(this.state.logPaused),
		);
		this.logPauseButton.textContent = this.state.logPaused
			? waiting > 0
				? `재개 · 새 ${waiting >= LOG_ITEMS ? `${LOG_ITEMS}+` : waiting}`
				: "재개"
			: "일시정지";
	}

	private setFollow(follow: boolean): void {
		if (follow === this.follow) return;
		this.follow = follow;
		this.lastFollowMs = 0;
		this.syncFollowButton();
		if (follow) this.followActivity();
	}

	private syncFollowButton(): void {
		this.followButton.setAttribute("aria-pressed", String(this.follow));
		this.followButton.textContent = this.follow
			? "활동 따라가는 중"
			: "활동 따라가기";
	}

	private followActivity(): void {
		if (!this.follow || this.loading) return;
		const nowMs = Date.now();
		if (nowMs - this.lastFollowMs < FOLLOW_INTERVAL_MS) return;
		const center = this.state.activityCenter(
			FOLLOW_WINDOW_MS,
			this.focusAgent,
		);
		if (center === null) return;
		const viewRows = this.scroller.clientHeight / ROW_H;
		const topRow = this.scroller.scrollTop / ROW_H;
		const margin = viewRows * FOLLOW_MARGIN;
		if (center >= topRow + margin && center <= topRow + viewRows - margin) {
			return;
		}
		this.lastFollowMs = nowMs;
		const targetTop = Math.max(
			0,
			center * ROW_H - this.scroller.clientHeight / 2,
		);
		const jumpPx = Math.abs(targetTop - this.scroller.scrollTop);
		const reduceMotion = window.matchMedia(
			"(prefers-reduced-motion: reduce)",
		).matches;
		const useInstant =
			reduceMotion || jumpPx > Math.max(this.scroller.clientHeight * 2, 1);
		this.scroller.scrollTo({
			top: targetTop,
			behavior: useInstant ? "instant" : "smooth",
		});
	}

	private scrollToPath(path: string): void {
		if (this.state.searchActive && this.state.indexOfPath(path) === null) {
			this.state.setSearchQuery("");
			this.searchInput.value = "";
		}
		this.state.expandAncestors(path);
		const index = this.state.indexOfPath(path);
		if (index === null) return;
		this.scroller.scrollTo({
			top: Math.max(0, index * ROW_H - this.scroller.clientHeight / 2),
			behavior: "instant",
		});
		this.target = { path, untilMs: Date.now() + 2_500 };
		this.scheduleRender(true);
	}

	private showTip(event: MouseEvent): void {
		const target = event.target as HTMLElement | null;
		const rowEl = target?.closest<HTMLElement>(".hub-row");
		const path = rowEl?.dataset.path;
		if (!rowEl || path === undefined) {
			this.tip.hidden = true;
			return;
		}
		const row = this.state.rowForPath(path);
		if (!row) {
			this.tip.hidden = true;
			return;
		}
		const nowMs = this.state.now();
		const lines: string[] = [
			`${row.path || "/"} · ${row.kind}${row.isDirectory ? ` · ${row.childCount}개 자식` : ""}`,
		];
		for (const claim of row.claims) {
			lines.push(
				formatHubClaimDetail(claim, nowMs),
			);
		}
		for (const plan of row.plans) {
			lines.push(formatHubPlanDetail(plan));
		}
		if (row.lock) {
			lines.push(formatHubLockDetail(row.lock, nowMs));
		}
		if (row.flash) {
			const label =
				row.flash.outcome === "blocked"
					? "차단"
					: row.flash.outcome === "warned"
						? "경고 후 쓰기"
						: "쓰기";
			lines.push(
				`최근 ${label}: ${row.flash.actorId ?? "익명"}${formatEpochSuffix(row.flash.epoch)} (${row.flash.source})${row.flash.holders.length > 0 ? ` · 점유: ${row.flash.holders.join(", ")}` : ""}`,
			);
		}
		if (row.untracked) {
			lines.push(
				`미추적 변경 ${row.untracked.count}회${row.untracked.holders.length > 0 ? ` · 점유: ${row.untracked.holders.join(", ")}` : ""}`,
			);
		}
		if (row.isDirectory && row.hasSubtreeActivity) {
			lines.push(
				`하위 롤업: 점유 ${row.subtreeClaimCount} · 계획 ${row.subtreePlanCount} · 충돌 ${row.subtreeConflictCount} · 미추적 ${row.subtreeUntrackedCount} · 락 ${row.subtreeLockCount}`,
			);
		}
		if (row.lastWriter) {
			lines.push(
				`마지막 쓰기: ${row.lastWriter}${row.lastWriteAt ? ` · ${row.lastWriteAt}` : ""}`,
			);
		}
		if (lines.length === 1 && !row.claim && !row.lock) {
			this.tip.hidden = true;
			return;
		}
		this.tip.replaceChildren(...lines.map((line) => el("p", undefined, line)));
		this.tip.hidden = false;
		const x = Math.min(event.clientX + 14, window.innerWidth - 350);
		this.tip.style.left = `${x}px`;
		this.tip.style.top = `${event.clientY + 14}px`;
	}
}

const mount = document.getElementById("hub-viewer");
if (mount) new HubTreeViewer(mount).start();
