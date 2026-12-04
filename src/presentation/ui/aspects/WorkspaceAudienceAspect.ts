import type {
	PlatformTableSummary,
	UiAudienceMode,
	UiDensityMode,
	ViewPluginId,
} from "@/presentation/ui/contracts.js";

export const SYSTEM_LEDGER_TABLE_IDENTIFIERS: ReadonlySet<string> = new Set([
	"ia_topics",
	"ia_documents",
	"ia_concepts",
	"ai_memories",
	"artifact_type_defs",
	"atomic_artifacts",
	"sequence_workspaces",
	"placement_slots",
	"slot_attachments",
	"assembly_snapshots",
	"workflow_archetype_specs",
	"reference_masters",
	"upstream_plans",
	"upstream_plan_items",
]);

const KNOWN_TABLE_LABELS: Readonly<Record<string, string>> = {
	reference_masters: "기준 마스터",
	atomic_artifacts: "원자 산출물",
	placement_slots: "배치 슬롯",
	sequence_workspaces: "작업공간",
	assembly_snapshots: "확정 스냅샷",
	artifact_type_defs: "유형 정의",
	slot_attachments: "슬롯 첨부",
	workflow_archetype_specs: "원형 명세",
	upstream_plans: "전단 기획안",
	upstream_plan_items: "기획 항목",
	ai_memories: "AI 기억",
	ia_topics: "주제 트리",
	ia_documents: "문서",
	ia_concepts: "개념",
};

const ALL_VIEW_IDS: readonly ViewPluginId[] = [
	"table",
	"docs",
	"outline",
	"board",
	"graph",
	"timeline",
	"query",
	"audit",
];

const USER_VISIBLE_VIEWS: readonly ViewPluginId[] = [
	"table",
	"board",
	"outline",
	"graph",
	"docs",
	"query",
];

export interface WorkspaceAudiencePolicy {
	readonly mode: UiAudienceMode;
	readonly label: string;
	readonly visibleViews: readonly ViewPluginId[];
	readonly viewLabels: Readonly<Record<ViewPluginId, string>>;
	readonly showDevBadges: boolean;
	readonly showDevControls: boolean;
	readonly collapseSystemTables: boolean;
	readonly showViewGuideBanners: boolean;
	readonly showIdColumn: boolean;
}

const USER_POLICY: WorkspaceAudiencePolicy = {
	mode: "user",
	label: "일반 사용자",
	visibleViews: USER_VISIBLE_VIEWS,
	viewLabels: {
		table: "표 보기",
		board: "카드 보드",
		outline: "계층",
		graph: "관계 지도",
		docs: "설명서",
		query: "간편 입력",
		timeline: "기억 기록",
		audit: "시스템 점검",
	},
	showDevBadges: false,
	showDevControls: false,
	collapseSystemTables: true,
	showViewGuideBanners: false,
	showIdColumn: false,
};

const DEVELOPER_POLICY: WorkspaceAudiencePolicy = {
	mode: "developer",
	label: "개발자",
	visibleViews: ALL_VIEW_IDS,
	viewLabels: {
		table: "표 보기",
		docs: "설명서",
		outline: "계층",
		board: "카드 보드",
		graph: "관계 지도",
		timeline: "AI 메모리",
		query: "쿼리 · GraphQL",
		audit: "시스템 점검",
	},
	showDevBadges: true,
	showDevControls: true,
	collapseSystemTables: false,
	showViewGuideBanners: true,
	showIdColumn: true,
};

export function getWorkspaceAudiencePolicy(
	audience: UiAudienceMode,
): WorkspaceAudiencePolicy {
	return audience === "developer" ? DEVELOPER_POLICY : USER_POLICY;
}

export function isViewAllowedInAudience(
	viewId: ViewPluginId,
	audience: UiAudienceMode,
): boolean {
	return getWorkspaceAudiencePolicy(audience).visibleViews.includes(viewId);
}

export function isSystemOrGovernanceTable(identifier: string): boolean {
	return (
		SYSTEM_LEDGER_TABLE_IDENTIFIERS.has(identifier) ||
		identifier.startsWith("ia_") ||
		identifier.startsWith("_")
	);
}

export function classifyTablesForAudience(
	tables: readonly PlatformTableSummary[],
	activeTableIdentifier?: string | null,
): {
	userTables: PlatformTableSummary[];
	systemTables: PlatformTableSummary[];
} {
	const userTables: PlatformTableSummary[] = [];
	const systemTables: PlatformTableSummary[] = [];
	for (const table of tables) {
		if (
			table.identifier === "__ui_views__" &&
			activeTableIdentifier !== "__ui_views__"
		) {
			continue;
		}
		if (isSystemOrGovernanceTable(table.identifier)) {
			systemTables.push(table);
		} else {
			userTables.push(table);
		}
	}
	return { userTables, systemTables };
}

export function humanizeTableLabel(identifier: string): string {
	const known = KNOWN_TABLE_LABELS[identifier];
	if (known) return known;
	return identifier.replace(/[_-]+/g, " ").trim() || identifier;
}

export function resolveInitialAudience(
	explicit?: string | null,
): UiAudienceMode {
	if (explicit === "developer" || explicit === "dev") return "developer";
	if (explicit === "user") return "user";
	try {
		if (typeof window !== "undefined" && window.location) {
			const pathname = window.location.pathname ?? "";
			if (pathname === "/studio/dev" || pathname.endsWith("/studio/dev")) {
				return "developer";
			}
			if (pathname === "/studio/user" || pathname.endsWith("/studio/user")) {
				return "user";
			}
			const search = window.location.search ?? "";
			if (search) {
				const params = new URLSearchParams(search);
				const q = params.get("mode") ?? params.get("audience");
				if (q === "developer" || q === "dev") return "developer";
				if (q === "user") return "user";
			}
		}
	} catch {
		// Ignore restricted location access
	}
	try {
		if (typeof localStorage !== "undefined") {
			const stored = localStorage.getItem("bun_graph_db_audience");
			if (stored === "developer" || stored === "user") {
				return stored;
			}
		}
	} catch {
		// Ignore sandbox storage restrictions
	}
	return "user";
}

export function writeStoredAudience(audience: UiAudienceMode): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem("bun_graph_db_audience", audience);
		}
	} catch {
		// Ignore sandbox storage restrictions
	}
}

export function resolveInitialDensity(
	explicit?: string | null,
): UiDensityMode {
	if (explicit === "compact" || explicit === "comfortable") return explicit;
	try {
		if (typeof localStorage !== "undefined") {
			const stored = localStorage.getItem("bun_graph_db_density");
			if (stored === "compact" || stored === "comfortable") {
				return stored;
			}
		}
	} catch {
		// Ignore sandbox storage restrictions
	}
	return "comfortable";
}

export function writeStoredDensity(density: UiDensityMode): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem("bun_graph_db_density", density);
		}
	} catch {
		// Ignore sandbox storage restrictions
	}
}
