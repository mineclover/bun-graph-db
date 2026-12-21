/**
 * Live occupancy viewer (`/studio/occupancy`): a virtualized grid of one
 * table where every cell shows who holds it (workspace claim), who plans to
 * touch it, whole-row locks, and each write as it lands (ok, warned, blocked),
 * plus a whole-table minimap, the agents at work, and an event log.
 *
 * Data: `GET /api/workspace/board` snapshot pages, `GET /api/workspace/events`
 * (SSE) for changes, and `GET /api/workspace/board/rows` to refresh rows after
 * writes. Same origin only; nothing here writes. When the server requires
 * a token, the Studio's bearer token (tab session storage) is sent, and one
 * can be entered here when the server answers 401/403.
 */

import type {
	WorkspaceBoardRow,
	WorkspaceBoardSnapshot,
} from "@/application/services/WorkspaceBoard.js";
import type { WorkspaceEvent } from "@/application/services/WorkspaceEvents.js";
import { EventStreamClient, type StreamMessage } from "./EventStreamClient.js";
import {
	AGENT_COLOR_COUNT,
	type BoardLogEntry,
	type CellView,
	FLASH_MS,
	formatBoardClaimDetail,
	formatBoardLockDetail,
	formatEpochSuffix,
	type LogFilter,
	OccupancyBoardState,
} from "./OccupancyBoardState.js";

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
const ID_W = 64;
/** Minimum widths; spare width is shared out so the columns fill the grid. */
const TITLE_W = 170;
const COL_W = 110;
const OVERSCAN = 8;
const PAGE_SIZE = 1_000;
const REFRESH_DELAY_MS = 150;
const MINIMAP_INTERVAL_MS = 100;
const EVENT_TYPES = ["plan", "claim", "lock", "change", "write", "resync"] as const;
const LOG_ITEMS = 120;
/** How often follow mode may move the grid, and how far back it looks. */
const FOLLOW_INTERVAL_MS = 1_200;
const FOLLOW_WINDOW_MS = 4_000;
/** Follow mode leaves the grid alone while the center is this far inside the view. */
const FOLLOW_MARGIN = 0.2;
const SCROLL_KEYS: ReadonlySet<string> = new Set([
	"ArrowUp",
	"ArrowDown",
	"PageUp",
	"PageDown",
	"Home",
	"End",
	" ",
]);
const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);
/** Same key the Studio keeps its bearer token under. */
const TOKEN_STORAGE_KEY = "bun_graph_db_token";

interface ApiEnvelope<T> {
	success: boolean;
	data?: T;
	error?: string;
}

class UnauthorizedError extends Error {
	constructor(readonly status: number) {
		super(status === 401 ? "인증이 필요합니다." : "이 표를 볼 권한이 없습니다.");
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
	return PALETTE[index % AGENT_COLOR_COUNT] ?? PALETTE[0] ?? "#888";
}

function initials(agentId: string): string {
	const parts = agentId.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	const letters = parts.length > 1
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

interface CellSlot {
	element: HTMLDivElement;
	signature: string;
}

interface RowSlot {
	element: HTMLDivElement;
	cells: CellSlot[];
}

class OccupancyViewer {
	private state = new OccupancyBoardState();
	private readonly agentItems = new Map<string, HTMLLIElement>();
	private lastLogId = 0;
	private tableKey: string | null = null;
	private stream: EventStreamClient | null = null;
	private loadAbort: AbortController | null = null;
	private loading = false;
	private queued: WorkspaceEvent[] = [];
	private readonly pendingRefresh = new Set<string>();
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private focusAgent: string | null = null;
	private target: { nodeId: string; untilMs: number } | null = null;
	private follow = true;
	private lastFollowMs = 0;
	private logFilter: LogFilter = "all";
	private logPaused = false;
	private logHovered = false;
	private frameRequested = false;
	private renderedVersion = -1;
	private renderedFocus: string | null = null;
	private lastMinimapMs = 0;
	private rowSlots: RowSlot[] = [];
	private columnSignature = "";
	private widths: number[] = [];

	private readonly statusEl = el("span", "occ-status", "연결 대기");
	private readonly authForm = el("form", "occ-auth");
	private readonly authInput = el("input");
	private readonly statsEl = el("div", "occ-stats");
	private readonly tableSelect = el("select");
	private readonly headRow = el("div", "occ-head-row");
	private readonly head = el("div", "occ-head");
	private readonly scroller = el("div", "occ-scroll");
	private readonly spacer = el("div", "occ-spacer");
	private readonly rowsEl = el("div", "occ-rows");
	private readonly minimap = el("canvas", "occ-minimap");
	private readonly agentsEl = el("ul", "occ-agents");
	private readonly logEl = el("ul", "occ-log");
	private readonly tip = el("div", "occ-tip");
	private readonly followButton = el("button", "occ-toggle", "활동 따라가기");
	private readonly logAllButton = el("button", "occ-seg", "전체");
	private readonly logConflictButton = el("button", "occ-seg", "충돌만");
	private readonly logPauseButton = el("button", "occ-toggle", "일시정지");

	constructor(private readonly root: HTMLElement) {}

	start(): void {
		this.buildLayout();
		const params = new URLSearchParams(window.location.search);
		this.tableKey = params.get("tableId")?.trim() || null;
		void this.loadTableList();
		if (this.tableKey) this.connect();
		else this.showEmpty("위에서 표를 고르세요.");
		window.setInterval(() => {
			this.followActivity();
			if (this.state.prune()) this.scheduleRender();
			if (this.target && this.target.untilMs < Date.now()) {
				this.target = null;
				this.scheduleRender();
			}
		}, 250);
		window.addEventListener("resize", () => this.scheduleRender(true));
	}

	private buildLayout(): void {
		const app = el("div", "occ-app");
		const top = el("header", "occ-top");
		const title = el("h1", "occ-title", "점유 실시간 보기");
		const form = el("form", "occ-table-form");
		this.tableSelect.setAttribute("aria-label", "표 선택");
		const open = el("button", undefined, "열기");
		open.type = "submit";
		form.append(this.tableSelect, open);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			const key = this.tableSelect.value;
			if (!key) return;
			const url = new URL(window.location.href);
			url.searchParams.set("tableId", key);
			window.history.replaceState(null, "", url);
			if (key !== this.tableKey) this.resetBoard();
			this.tableKey = key;
			this.connect();
		});
		const legend = el("div", "occ-legend");
		for (const [cls, label] of [
			["lg-claim", "점유"],
			["lg-plan", "계획"],
			["lg-lock", "행 락"],
			["lg-contested", "겹침"],
			["lg-ok", "쓰기"],
			["lg-warn", "경고 후 쓰기"],
			["lg-block", "차단"],
		] as const) {
			const item = el("span");
			item.append(el("i", cls), document.createTextNode(label));
			legend.append(item);
		}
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
			void this.loadTableList();
			this.connect();
		});
		this.followButton.type = "button";
		this.followButton.title = "가장 활발한 곳으로 표를 자동으로 옮깁니다. 직접 스크롤하면 멈춥니다.";
		this.followButton.addEventListener("click", () => this.setFollow(!this.follow));
		this.syncFollowButton();
		top.append(
			title,
			form,
			this.statusEl,
			this.authForm,
			this.followButton,
			this.statsEl,
			legend,
		);

		const main = el("main", "occ-main");
		const grid = el("section", "occ-grid");
		grid.setAttribute("aria-label", "표");
		this.head.append(this.headRow);
		this.spacer.append(this.rowsEl);
		this.scroller.append(this.spacer);
		grid.append(this.head, this.scroller);
		this.scroller.addEventListener("scroll", () => {
			this.head.scrollLeft = this.scroller.scrollLeft;
			this.scheduleRender(true);
		});
		// Scrolling by hand means the user wants to look somewhere: stop following.
		const stopFollowing = () => this.setFollow(false);
		this.scroller.addEventListener("wheel", stopFollowing, { passive: true });
		this.scroller.addEventListener("touchmove", stopFollowing, { passive: true });
		this.scroller.addEventListener("keydown", (event) => {
			if (SCROLL_KEYS.has(event.key)) stopFollowing();
		});
		this.scroller.addEventListener("pointerdown", (event) => {
			// Only the scrollbars belong to the scroller itself; cells are children.
			if (event.target === this.scroller) stopFollowing();
		});
		this.scroller.tabIndex = 0;
		this.rowsEl.addEventListener("mousemove", (event) => this.showTip(event));
		this.rowsEl.addEventListener("mouseleave", () => {
			this.tip.hidden = true;
		});

		const side = el("aside", "occ-side");
		const mapWrap = el("div", "occ-minimap-wrap");
		this.minimap.setAttribute("role", "img");
		this.minimap.setAttribute("aria-label", "표 전체 점유 미니맵");
		mapWrap.append(el("h2", undefined, "표 전체 미니맵"), this.minimap);
		this.minimap.addEventListener("click", (event) => {
			this.setFollow(false);
			this.jumpFromMinimap(event);
		});
		const agentsWrap = el("div");
		agentsWrap.append(el("h2", undefined, "에이전트"), this.agentsEl);
		this.agentsEl.addEventListener("click", (event) => {
			const item = (event.target as HTMLElement).closest<HTMLElement>("[data-agent]");
			if (!item) return;
			const agent = item.dataset.agent ?? null;
			this.focusAgent = this.focusAgent === agent ? null : agent;
			this.lastFollowMs = 0;
			this.scheduleRender(true);
		});
		const logWrap = el("div", "occ-log-wrap");
		const logHead = el("div", "occ-log-head");
		const filters = el("div", "occ-segs");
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
		this.logConflictButton.title = "경고 후 쓰기와 차단된 쓰기만 봅니다.";
		this.logPauseButton.type = "button";
		this.logPauseButton.addEventListener("click", () => this.setLogPaused(!this.logPaused));
		logHead.append(el("h2", undefined, "이벤트"), filters, this.logPauseButton);
		logWrap.append(logHead, this.logEl);
		this.syncLogControls();
		this.logEl.addEventListener("click", (event) => {
			const item = (event.target as HTMLElement).closest<HTMLElement>("[data-node]");
			const nodeId = item?.dataset.node;
			if (!nodeId) return;
			this.setFollow(false);
			this.scrollToNode(nodeId);
		});
		// Hold the list still under the pointer so an entry can be read and clicked.
		this.logEl.addEventListener("mouseenter", () => {
			this.logHovered = true;
		});
		this.logEl.addEventListener("mouseleave", () => {
			this.logHovered = false;
			this.scheduleRender(true);
		});
		side.append(mapWrap, agentsWrap, logWrap);
		main.append(grid, side);

		this.tip.hidden = true;
		app.append(top, main);
		this.root.replaceChildren(app, this.tip);
	}

	private async loadTableList(): Promise<void> {
		try {
			const data = await getJson<{ tables?: Array<{ id: string | number; identifier: string }> }>(
				"/api/tables?limit=100",
			);
			const tables = data.tables ?? [];
			const placeholder = el("option", undefined, "표 선택…");
			placeholder.value = "";
			this.tableSelect.replaceChildren(placeholder);
			for (const table of tables) {
				const option = el("option", undefined, `${table.identifier} (#${table.id})`);
				option.value = table.identifier;
				if (
					this.tableKey !== null &&
					(this.tableKey === table.identifier || this.tableKey === String(table.id))
				) {
					option.selected = true;
				}
				this.tableSelect.append(option);
			}
		} catch (error) {
			// The selector stays empty; a table can still be opened with ?tableId=.
			if (error instanceof UnauthorizedError) this.needAuth(error.message);
		}
	}

	/** Forgets the previous table: state, agents, and log. */
	private resetBoard(): void {
		this.loadAbort?.abort();
		this.state = new OccupancyBoardState();
		this.queued = [];
		this.pendingRefresh.clear();
		this.agentItems.clear();
		this.agentsEl.replaceChildren();
		this.logEl.replaceChildren();
		this.lastLogId = 0;
		this.focusAgent = null;
		this.columnSignature = "";
		this.rowSlots = [];
		this.rowsEl.replaceChildren();
		this.scroller.scrollTop = 0;
	}

	private connect(): void {
		if (!this.tableKey) return;
		this.stream?.close();
		this.setStatus("connecting", "연결 중");
		const stream = new EventStreamClient(
			`/api/workspace/events?tableId=${encodeURIComponent(this.tableKey)}`,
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
		this.onEvent(event as unknown as WorkspaceEvent);
	}

	private needAuth(reason: string): void {
		this.stream?.close();
		this.setStatus("offline", reason);
		this.authForm.hidden = false;
		this.authInput.focus();
	}

	/**
	 * Loads the snapshot after `ready`, so every event from then on is either
	 * reflected in it (id at or below its cursor) or applied after it.
	 */
	private async loadSnapshot(): Promise<void> {
		if (!this.tableKey) return;
		this.loadAbort?.abort();
		const abort = new AbortController();
		this.loadAbort = abort;
		this.loading = true;
		this.setStatus("connecting", "불러오는 중");
		const base = `/api/workspace/board?tableId=${encodeURIComponent(this.tableKey)}`;
		try {
			const first = await getJson<WorkspaceBoardSnapshot>(
				`${base}&offset=0&limit=${PAGE_SIZE}`,
				abort.signal,
			);
			this.state.loadSnapshot(first);
			this.stream?.seedCursor(first.eventCursor);
			this.loading = false;
			const queued = this.queued;
			this.queued = [];
			for (const event of queued) this.applyEvent(event);
			this.setStatus("live", "실시간");
			this.scheduleRender(true);
			for (
				let offset = first.rows.length;
				offset < first.totalRows && !abort.signal.aborted;
				offset += PAGE_SIZE
			) {
				const page = await getJson<WorkspaceBoardSnapshot>(
					`${base}&offset=${offset}&limit=${PAGE_SIZE}`,
					abort.signal,
				);
				if (page.rows.length === 0) break;
				this.state.appendRows(page.rows);
				this.scheduleRender(true);
			}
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

	private onEvent(event: WorkspaceEvent): void {
		if (this.loading) {
			this.queued.push(event);
			return;
		}
		this.applyEvent(event);
	}

	private applyEvent(event: WorkspaceEvent): void {
		const result = this.state.apply(event);
		if (result.resync) {
			void this.loadSnapshot();
			return;
		}
		for (const nodeId of result.refreshNodeIds) this.pendingRefresh.add(nodeId);
		if (this.pendingRefresh.size > 0 && this.refreshTimer === null) {
			this.refreshTimer = setTimeout(() => void this.refreshRows(), REFRESH_DELAY_MS);
		}
		this.scheduleRender();
	}

	private async refreshRows(): Promise<void> {
		this.refreshTimer = null;
		if (!this.tableKey) return;
		const ids = [...this.pendingRefresh].slice(0, 500);
		for (const id of ids) this.pendingRefresh.delete(id);
		try {
			const rows = await getJson<WorkspaceBoardRow[]>(
				`/api/workspace/board/rows?tableId=${encodeURIComponent(this.tableKey)}&nodeIds=${ids.map(encodeURIComponent).join(",")}`,
			);
			const found = new Set(rows.map((row) => row.id));
			this.state.upsertRows(rows);
			this.state.removeRows(ids.filter((id) => !found.has(id) && this.state.hasRow(id)));
			this.scheduleRender();
		} catch {
			// The next write to these rows refreshes them again.
		}
		if (this.pendingRefresh.size > 0 && this.refreshTimer === null) {
			this.refreshTimer = setTimeout(() => void this.refreshRows(), REFRESH_DELAY_MS);
		}
	}

	private setStatus(state: "connecting" | "live" | "offline", label: string): void {
		this.statusEl.dataset.state = state;
		this.statusEl.textContent = label;
	}

	private showEmpty(message: string): void {
		this.rowsEl.replaceChildren(el("div", "occ-empty", message));
		this.rowSlots = [];
	}

	private scheduleRender(force = false): void {
		if (force) this.renderedVersion = -1;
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
			this.renderedFocus !== this.focusAgent;
		this.renderGrid();
		if (versionChanged) {
			this.renderStats();
			this.renderAgents();
			this.renderLog();
			this.renderedVersion = this.state.version;
			this.renderedFocus = this.focusAgent;
		}
		const now = performance.now();
		if (now - this.lastMinimapMs >= MINIMAP_INTERVAL_MS) {
			this.lastMinimapMs = now;
			this.renderMinimap();
		} else {
			// Draw the latest state once the interval passes.
			setTimeout(() => this.scheduleRender(), MINIMAP_INTERVAL_MS);
		}
	}

	private columnWidths(): number[] {
		const base = [ID_W, TITLE_W, ...this.state.columns.map(() => COL_W)];
		const minimum = base.reduce((sum, width) => sum + width, 0);
		const spare = Math.max(0, this.scroller.clientWidth - minimum);
		const flexible = base.length - 1;
		if (spare === 0 || flexible === 0) return base;
		const share = Math.floor(spare / flexible);
		return base.map((width, index) => (index === 0 ? width : width + share));
	}

	private renderHeader(): void {
		const widths = this.columnWidths();
		const signature = `${this.state.properties.join("\u0000")}|${widths.join(",")}`;
		if (signature === this.columnSignature) return;
		this.columnSignature = signature;
		this.widths = widths;
		const labels = [
			"#",
			"title",
			...this.state.columns.map((column) => column.name || column.identifier),
		];
		this.headRow.replaceChildren(
			...labels.map((label, index) => {
				const cell = el("div", "occ-hcell", label);
				cell.style.width = `${widths[index]}px`;
				return cell;
			}),
		);
		const total = widths.reduce((sum, width) => sum + width, 0);
		this.headRow.style.width = `${total}px`;
		this.spacer.style.width = `${total}px`;
		this.rowSlots = [];
		this.rowsEl.replaceChildren();
	}

	private renderGrid(): void {
		if (this.state.properties.length === 0 || this.state.totalRows === 0) {
			if (!this.loading && this.tableKey && this.state.tableLabel) {
				this.showEmpty("행이 없습니다.");
			}
			return;
		}
		this.renderHeader();
		const total = this.state.totalRows;
		this.spacer.style.height = `${total * ROW_H}px`;
		const viewport = this.scroller.clientHeight || 600;
		const first = Math.max(0, Math.floor(this.scroller.scrollTop / ROW_H) - OVERSCAN);
		const count = Math.min(total - first, Math.ceil(viewport / ROW_H) + OVERSCAN * 2);
		this.ensureRowSlots(Math.max(0, count));
		this.rowsEl.style.transform = `translateY(${first * ROW_H}px)`;
		const nowMs = this.state.now();
		this.rowSlots.forEach((slot, offset) => {
			const index = first + offset;
			if (index >= total) {
				slot.element.hidden = true;
				return;
			}
			slot.element.hidden = false;
			this.renderRow(slot, index, nowMs);
		});
	}

	private ensureRowSlots(count: number): void {
		// Clears an empty-state message left from before rows arrived.
		if (this.rowSlots.length === 0) this.rowsEl.replaceChildren();
		const widths = this.widths;
		while (this.rowSlots.length < count) {
			const row = el("div", "occ-row");
			const cells: CellSlot[] = widths.map((width) => {
				const cell = el("div", "occ-cell");
				cell.style.width = `${width}px`;
				row.append(cell);
				return { element: cell, signature: "" };
			});
			this.rowsEl.append(row);
			this.rowSlots.push({ element: row, cells });
		}
		while (this.rowSlots.length > count) {
			this.rowSlots.pop()?.element.remove();
		}
	}

	private renderRow(slot: RowSlot, index: number, nowMs: number): void {
		const row = this.state.rowAt(index);
		const [idCell, ...propertyCells] = slot.cells;
		if (!row) {
			slot.element.classList.remove("is-locked", "is-target");
			delete slot.element.dataset.node;
			if (idCell) this.paintCell(idCell, "occ-cell is-id", "…", null, null);
			for (const cell of propertyCells) {
				this.paintCell(cell, "occ-cell is-pending", "", null, null);
			}
			return;
		}
		slot.element.dataset.node = row.id;
		const lock = this.state.rowLock(row.id);
		slot.element.classList.toggle("is-locked", lock !== null);
		slot.element.classList.toggle("is-target", this.target?.nodeId === row.id);
		if (idCell) this.paintCell(idCell, "occ-cell is-id", row.id, null, null);
		this.state.properties.forEach((property, column) => {
			const cell = propertyCells[column];
			if (!cell) return;
			const text = column === 0 ? (row.title ?? row.content) : (row.values[property] ?? "");
			const view = this.state.cell(row.id, property);
			this.paintCell(cell, this.cellClass(view), text, view, nowMs, property);
		});
	}

	private cellClass(view: CellView): string {
		const classes = ["occ-cell"];
		if (view.claim) classes.push("is-claimed");
		const otherPlan = view.plans.find((plan) => plan.agentId !== view.claim?.agentId);
		if (otherPlan) classes.push("is-planned");
		if (view.contested) classes.push("is-contested");
		if (view.flash) classes.push(`flash-${view.flash.outcome}`);
		if (this.focusAgent) {
			const involved =
				view.claim?.agentId === this.focusAgent ||
				view.plans.some((plan) => plan.agentId === this.focusAgent) ||
				view.lock?.ownerId === this.focusAgent ||
				view.flash?.actorId === this.focusAgent;
			if (!involved) classes.push("is-dimmed");
		}
		return classes.join(" ");
	}

	private paintCell(
		slot: CellSlot,
		className: string,
		text: string,
		view: CellView | null,
		nowMs: number | null,
		property?: string,
	): void {
		const claimAgent = view?.claim?.agentId ?? "";
		const planAgent = view?.plans.find((plan) => plan.agentId !== claimAgent)?.agentId ?? "";
		const flashStart = view?.flash?.startedMs ?? 0;
		const signature = [className, text, claimAgent, planAgent, flashStart].join("\u0000");
		if (signature === slot.signature) return;
		slot.signature = signature;
		const cell = slot.element;
		cell.className = className;
		cell.textContent = text;
		if (property) cell.dataset.prop = property;
		else delete cell.dataset.prop;
		cell.style.removeProperty("--agent");
		cell.style.removeProperty("--plan-agent");
		cell.style.removeProperty("animation-delay");
		if (claimAgent) {
			cell.style.setProperty("--agent", agentColor(this.state.agentColor(claimAgent)));
			const badge = el("span", "occ-badge", initials(claimAgent));
			cell.append(badge);
		}
		if (planAgent) {
			cell.style.setProperty("--plan-agent", agentColor(this.state.agentColor(planAgent)));
		}
		if (view?.flash && nowMs !== null) {
			// Resume the flash where it is, even when the cell is repainted mid-way.
			const elapsed = Math.min(FLASH_MS, Math.max(0, nowMs - view.flash.startedMs));
			cell.style.animationDelay = `-${elapsed}ms`;
		}
	}

	private renderStats(): void {
		const claims = this.state.activeClaims().length;
		const plans = this.state.activePlans().length;
		const locks = this.state.activeLocks().length;
		const loaded = this.state.loadedRowCount;
		const total = this.state.totalRows;
		const rowsLabel = loaded < total ? `${loaded.toLocaleString()} / ${total.toLocaleString()}` : total.toLocaleString();
		const stats: Array<[string, string]> = [
			["표", this.state.tableLabel || "-"],
			["행", rowsLabel],
			["점유", String(claims)],
			["계획", String(plans)],
			["행 락", String(locks)],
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

	/**
	 * Updates agent rows in place, in order of first appearance, so a row stays
	 * under the pointer and clickable while the feed is busy.
	 */
	private renderAgents(): void {
		const nowMs = this.state.now();
		for (const agent of this.state.agentList()) {
			let item = this.agentItems.get(agent.agentId);
			if (!item) {
				item = el("li", "occ-agent");
				item.dataset.agent = agent.agentId;
				item.style.setProperty("--agent", agentColor(agent.colorIndex));
				const meta = el("span", "meta");
				meta.title = "점유 셀 · 쓰기 정상/경고/차단 · 마지막 활동";
				item.append(el("i"), el("span", "name", agent.agentId), meta);
				this.agentItems.set(agent.agentId, item);
				this.agentsEl.append(item);
			}
			item.classList.toggle("is-focus", this.focusAgent === agent.agentId);
			const held = this.state.heldCellCount(agent.agentId);
			const idle = agent.lastSeenMs > 0 ? `${Math.max(0, Math.round((nowMs - agent.lastSeenMs) / 1000))}초 전` : "-";
			const meta = item.querySelector(".meta");
			const text = `셀 ${held} · 쓰기 ${agent.writes.ok}/${agent.writes.warned}/${agent.writes.blocked} · ${idle}`;
			if (meta && meta.textContent !== text) meta.textContent = text;
		}
	}

	/**
	 * Prepends entries not shown yet; existing items are never rebuilt. While
	 * paused or under the pointer the list holds still and counts what waits.
	 */
	private renderLog(): void {
		const fresh = this.state
			.recentLog(this.logFilter)
			.filter((entry) => entry.id > this.lastLogId)
			.slice(0, LOG_ITEMS);
		this.syncLogControls(fresh.length);
		if (fresh.length === 0 || this.logPaused || this.logHovered) return;
		this.lastLogId = fresh[0]?.id ?? this.lastLogId;
		this.logEl.prepend(...fresh.map((entry) => this.logItem(entry)));
		while (this.logEl.children.length > LOG_ITEMS) this.logEl.lastElementChild?.remove();
	}

	private setLogFilter(filter: LogFilter): void {
		if (filter === this.logFilter) return;
		this.logFilter = filter;
		const entries = this.state.recentLog(filter).slice(0, LOG_ITEMS);
		this.logEl.replaceChildren(...entries.map((entry) => this.logItem(entry)));
		this.lastLogId = this.state.recentLog("all")[0]?.id ?? 0;
		this.syncLogControls();
	}

	private setLogPaused(paused: boolean): void {
		this.logPaused = paused;
		this.scheduleRender(true);
		this.syncLogControls();
	}

	private syncLogControls(waiting = 0): void {
		this.logAllButton.setAttribute("aria-pressed", String(this.logFilter === "all"));
		this.logConflictButton.setAttribute("aria-pressed", String(this.logFilter === "conflict"));
		this.logConflictButton.textContent =
			this.state.conflictCount > 0 ? `충돌만 ${this.state.conflictCount}` : "충돌만";
		this.logPauseButton.setAttribute("aria-pressed", String(this.logPaused));
		this.logPauseButton.textContent = this.logPaused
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
		this.followButton.textContent = this.follow ? "활동 따라가는 중" : "활동 따라가기";
	}

	/**
	 * Keeps the middle of recent activity (of the focused agent, if any) in
	 * view. Moves only when it drifts near an edge, at most once per interval,
	 * so the grid stays readable.
	 */
	private followActivity(): void {
		if (!this.follow || this.loading) return;
		const nowMs = Date.now();
		if (nowMs - this.lastFollowMs < FOLLOW_INTERVAL_MS) return;
		const center = this.state.activityCenter(FOLLOW_WINDOW_MS, this.focusAgent);
		if (center === null) return;
		const viewRows = this.scroller.clientHeight / ROW_H;
		const topRow = this.scroller.scrollTop / ROW_H;
		const margin = viewRows * FOLLOW_MARGIN;
		if (center >= topRow + margin && center <= topRow + viewRows - margin) return;
		this.lastFollowMs = nowMs;
		const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		this.scroller.scrollTo({
			top: Math.max(0, center * ROW_H - this.scroller.clientHeight / 2),
			behavior: reduceMotion ? "auto" : "smooth",
		});
	}

	private logItem(entry: BoardLogEntry): HTMLLIElement {
		const item = el("li");
		item.dataset.tone = entry.tone;
		if (entry.nodeId) item.dataset.node = entry.nodeId;
		item.append(el("time", undefined, clockTime(entry.atMs)), document.createTextNode(entry.text));
		return item;
	}

	private renderMinimap(): void {
		const canvas = this.minimap;
		const ratio = window.devicePixelRatio || 1;
		const width = canvas.clientWidth;
		const height = canvas.clientHeight;
		if (width === 0 || height === 0) return;
		if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
			canvas.width = Math.round(width * ratio);
			canvas.height = Math.round(height * ratio);
		}
		const context = canvas.getContext("2d");
		if (!context) return;
		context.setTransform(ratio, 0, 0, ratio, 0, 0);
		context.clearRect(0, 0, width, height);
		const total = Math.max(1, this.state.totalRows);
		const columns = Math.max(1, this.state.properties.length);
		const rowH = Math.max(1.5, height / total);
		const colW = width / columns;
		const yOf = (nodeId: string): number | null => {
			const index = this.state.indexOf(nodeId);
			return index === null ? null : (index / total) * height;
		};
		const xOf = (property: string): number => {
			const index = this.state.properties.indexOf(property);
			return index < 0 ? 0 : index * colW;
		};
		const fillScope = (nodeId: string, properties: readonly string[], color: string, alpha: number) => {
			const y = yOf(nodeId);
			if (y === null) return;
			context.globalAlpha = alpha;
			context.fillStyle = color;
			if (properties.includes("*")) {
				context.fillRect(0, y, width, Math.max(rowH, 2));
				return;
			}
			for (const property of properties) {
				context.fillRect(xOf(property), y, Math.max(colW - 1, 1), Math.max(rowH, 2));
			}
		};
		const dim = (agentId: string) => (this.focusAgent && this.focusAgent !== agentId ? 0.2 : 1);

		const loaded = this.state.loadedRowCount;
		context.globalAlpha = 0.08;
		context.fillStyle = "#888";
		context.fillRect(0, 0, width, (loaded / total) * height);

		for (const lock of this.state.activeLocks()) {
			fillScope(lock.nodeId, ["*"], "#888", 0.55 * dim(lock.ownerId));
		}
		for (const plan of this.state.activePlans()) {
			fillScope(plan.nodeId, plan.properties, agentColor(this.state.agentColor(plan.agentId)), 0.35 * dim(plan.agentId));
		}
		for (const claim of this.state.activeClaims()) {
			fillScope(claim.nodeId, claim.properties, agentColor(this.state.agentColor(claim.agentId)), 0.95 * dim(claim.agentId));
		}
		const nowMs = this.state.now();
		for (const { nodeId, property, flash } of this.state.activeFlashes()) {
			if (flash.outcome === "ok") continue;
			const y = yOf(nodeId);
			if (y === null) continue;
			const fade = 1 - Math.min(1, (nowMs - flash.startedMs) / FLASH_MS);
			context.globalAlpha = fade;
			context.fillStyle = flash.outcome === "blocked" ? "#d33b3b" : "#ba7517";
			context.beginPath();
			context.arc(xOf(property) + colW / 2, y + rowH / 2, 4, 0, Math.PI * 2);
			context.fill();
		}
		context.globalAlpha = 1;
		const top = (this.scroller.scrollTop / ROW_H / total) * height;
		const span = Math.max(4, (this.scroller.clientHeight / ROW_H / total) * height);
		context.strokeStyle = getComputedStyle(document.body).color;
		context.lineWidth = 1;
		context.strokeRect(0.5, top + 0.5, width - 1, span);
	}

	private jumpFromMinimap(event: MouseEvent): void {
		const rect = this.minimap.getBoundingClientRect();
		const fraction = (event.clientY - rect.top) / rect.height;
		const row = Math.floor(fraction * this.state.totalRows);
		this.scroller.scrollTop = Math.max(0, row * ROW_H - this.scroller.clientHeight / 2);
	}

	private scrollToNode(nodeId: string): void {
		const index = this.state.indexOf(nodeId);
		if (index === null) return;
		this.scroller.scrollTop = Math.max(0, index * ROW_H - this.scroller.clientHeight / 2);
		this.target = { nodeId, untilMs: Date.now() + 2_500 };
		this.scheduleRender(true);
	}

	private showTip(event: MouseEvent): void {
		const cell = (event.target as HTMLElement).closest<HTMLElement>(".occ-cell");
		const row = cell?.closest<HTMLElement>(".occ-row");
		const nodeId = row?.dataset.node;
		const property = cell?.dataset.prop;
		if (!cell || !nodeId || !property) {
			this.tip.hidden = true;
			return;
		}
		const view = this.state.cell(nodeId, property);
		const nowMs = this.state.now();
		const lines: string[] = [`#${nodeId} · ${property}`];
		if (view.claim) {
			lines.push(formatBoardClaimDetail(view.claim, nowMs));
		}
		for (const plan of view.plans) {
			lines.push(`계획: ${plan.agentId}${plan.notice ? ` · ${plan.notice}` : ""}`);
		}
		if (view.lock) lines.push(formatBoardLockDetail(view.lock, nowMs));
		if (view.flash) {
			const label = view.flash.outcome === "blocked" ? "차단" : view.flash.outcome === "warned" ? "경고 후 쓰기" : "쓰기";
			lines.push(
				`최근 ${label}: ${view.flash.actorId ?? "익명"}${formatEpochSuffix(view.flash.epoch)}`,
			);
		}
		if (view.contested) lines.push("여러 에이전트가 이 칸을 노립니다");
		if (lines.length === 1) {
			this.tip.hidden = true;
			return;
		}
		this.tip.replaceChildren(...lines.map((line) => el("p", undefined, line)));
		this.tip.hidden = false;
		const x = Math.min(event.clientX + 14, window.innerWidth - 330);
		this.tip.style.left = `${x}px`;
		this.tip.style.top = `${event.clientY + 14}px`;
	}
}

const mount = document.getElementById("occupancy-viewer");
if (mount) new OccupancyViewer(mount).start();
