import { describe, expect, test } from "vitest";
import { createHeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import { Database as SqliteDatabase } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import {
	classifyTablesForAudience,
	getWorkspaceAudiencePolicy,
	humanizeTableLabel,
	isSystemOrGovernanceTable,
	isViewAllowedInAudience,
} from "@/presentation/ui/aspects/WorkspaceAudienceAspect.js";
import { createDefaultFieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import { createLocalHeadlessClient } from "@/presentation/ui/clients/LocalHeadlessClient.js";
import { decodeHtmlEntities } from "@/presentation/ui/clients/sharedHelpers.js";
import { mountRightInspectorDrawer } from "@/presentation/ui/components/RightInspectorDrawer.js";
import type { ViewDataSlice } from "@/presentation/ui/contracts.js";
import { mountGraphPlatformWorkspace } from "@/presentation/ui/GraphPlatformWorkspace.js";
import { createGraphViewPlugin } from "@/presentation/ui/views/GraphViewPlugin.js";
import { createQueryComposerViewPlugin } from "@/presentation/ui/views/QueryComposerViewPlugin.js";
import { createTableViewPlugin } from "@/presentation/ui/views/TableViewPlugin.js";

class UiMockElement {
	tagName: string;
	id = "";
	className = "";
	textContent = "";
	value = "";
	type = "";
	placeholder = "";
	title = "";
	htmlFor = "";
	hidden = false;
	disabled = false;
	open = false;
	selected = false;
	checked = false;
	tabIndex = 0;
	rows = 0;
	draggable = false;
	noValidate = false;
	focused = false;
	isContentEditable = false;
	style: Record<string, string> = {};
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	children: UiMockElement[] = [];
	listeners = new Map<string, Array<(ev: unknown) => void>>();

	classList = {
		add: (...cls: string[]) => {
			const set = new Set(this.className.split(/\s+/).filter(Boolean));
			for (const c of cls) set.add(c);
			this.className = [...set].join(" ");
		},
		remove: (...cls: string[]) => {
			const rm = new Set(cls);
			this.className = this.className
				.split(/\s+/)
				.filter((c) => c && !rm.has(c))
				.join(" ");
		},
		toggle: (cls: string, force?: boolean) => {
			const has = this.classList.contains(cls);
			const next = force ?? !has;
			if (next) this.classList.add(cls);
			else this.classList.remove(cls);
			return next;
		},
		contains: (cls: string) => this.className.split(/\s+/).includes(cls),
	};

	constructor(tagName: string) {
		this.tagName = tagName.toUpperCase();
	}

	get options(): UiMockElement[] {
		return this.findAll((el) => el.tagName === "OPTION");
	}

	setAttribute(name: string, val: string): void {
		this.attributes.set(name, val);
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	toggleAttribute(name: string, force?: boolean): boolean {
		const next = force ?? !this.attributes.has(name);
		if (next) this.attributes.set(name, "");
		else this.attributes.delete(name);
		return next;
	}

	append(...nodes: Array<UiMockElement | string>): void {
		for (const node of nodes) {
			if (typeof node === "string") {
				this.textContent += node;
			} else if (node && typeof node === "object") {
				this.children.push(node);
			}
		}
	}

	appendChild(child: UiMockElement): UiMockElement {
		this.children.push(child);
		return child;
	}

	replaceChildren(...nodes: Array<UiMockElement | string>): void {
		this.children = [];
		this.textContent = "";
		this.append(...nodes);
	}

	addEventListener(type: string, fn: (ev: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}

	removeEventListener(type: string, fn: (ev: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		this.listeners.set(
			type,
			list.filter((item) => item !== fn),
		);
	}

	focus(): void {
		this.focused = true;
	}

	remove(): void {}

	click(): void {
		this.dispatch("click", { preventDefault: () => {} });
	}

	dispatch(type: string, eventObj: Record<string, unknown> = {}): void {
		const ev = { preventDefault: () => {}, target: this, ...eventObj };
		for (const fn of this.listeners.get(type) ?? []) {
			fn(ev);
		}
	}

	findAll(predicate: (el: UiMockElement) => boolean): UiMockElement[] {
		const out: UiMockElement[] = [];
		const walk = (node: UiMockElement): void => {
			if (predicate(node)) out.push(node);
			for (const ch of node.children) walk(ch);
		};
		walk(this);
		return out;
	}

	textDeep(): string {
		let txt = this.textContent;
		for (const ch of this.children) txt += ` ${ch.textDeep()}`;
		return txt.trim();
	}

	querySelectorAll(selector: string): UiMockElement[] {
		if (selector.startsWith(".")) {
			const cls = selector.slice(1);
			return this.findAll((el) => el.classList.contains(cls));
		}
		const upper = selector.toUpperCase();
		return this.findAll((el) => el.tagName === upper);
	}

	querySelector(selector: string): UiMockElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
}

async function withStudioMockDomAsync<T>(
	fn: () => Promise<T>,
): Promise<T> {
	const g = globalThis as unknown as {
		document?: unknown;
		Element?: unknown;
		HTMLElement?: unknown;
		SVGElement?: unknown;
	};
	const prev = {
		document: g.document,
		Element: g.Element,
		HTMLElement: g.HTMLElement,
		SVGElement: g.SVGElement,
	};
	g.Element = UiMockElement;
	g.HTMLElement = UiMockElement;
	g.SVGElement = UiMockElement;
	g.document = {
		documentElement: new UiMockElement("html"),
		body: new UiMockElement("body"),
		createElement: (tag: string) => new UiMockElement(tag),
		createElementNS: (_ns: string, tag: string) => new UiMockElement(tag),
	};
	try {
		return await fn();
	} finally {
		g.document = prev.document;
		g.Element = prev.Element;
		g.HTMLElement = prev.HTMLElement;
		g.SVGElement = prev.SVGElement;
	}
}

function withStudioMockDom<T>(fn: () => T): T {
	const g = globalThis as unknown as {
		document?: unknown;
		Element?: unknown;
		HTMLElement?: unknown;
		SVGElement?: unknown;
	};
	const prev = {
		document: g.document,
		Element: g.Element,
		HTMLElement: g.HTMLElement,
		SVGElement: g.SVGElement,
	};
	g.Element = UiMockElement;
	g.HTMLElement = UiMockElement;
	g.SVGElement = UiMockElement;
	g.document = {
		documentElement: new UiMockElement("html"),
		body: new UiMockElement("body"),
		createElement: (tag: string) => new UiMockElement(tag),
		createElementNS: (_ns: string, tag: string) => new UiMockElement(tag),
	};
	try {
		return fn();
	} finally {
		g.document = prev.document;
		g.Element = prev.Element;
		g.HTMLElement = prev.HTMLElement;
		g.SVGElement = prev.SVGElement;
	}
}

function createSampleSlice(
	audience: "user" | "developer",
): ViewDataSlice {
	return {
		mode: "local-headless",
		uiAudience: audience,
		uiDensity: "comfortable",
		table: {
			id: "t-shots",
			identifier: "shots_board",
			description: "샷 작업 보드",
			attributeCount: 1,
			nodeCount: 1,
		},
		tables: [
			{
				id: "t-shots",
				identifier: "shots_board",
				description: "샷 작업 보드",
				attributeCount: 1,
				nodeCount: 1,
			},
			{
				id: "t-sys",
				identifier: "atomic_artifacts",
				description: "원자 산출물",
				attributeCount: 2,
				nodeCount: 4,
			},
		],
		columns: [
			{
				id: "c1",
				identifier: "status",
				name: "상태",
				description: "진행 상태",
				attributeTypeId: "string",
				isRequired: true,
				config: { role: "status", enumValues: ["todo", "done"] },
			},
		],
		columnProfile: null,
		rows: [
			{
				id: "10",
				tableId: "t-shots",
				tableIdentifier: "shots_board",
				title: "오프닝 컷",
				content: "메인 타이틀 등장 컷",
				attributes: { status: "todo" },
			},
		],
		relations: [],
		relationTypes: [{ id: "rt1", identifier: "dependsOn" }],
		facets: {},
		autoTemplates: [
			{
				identifier: "auto-create-shots_board-node",
				name: "Create Shot",
				description: "Create shot node",
				operationType: "mutation",
				query: "mutation { createNode { success } }",
				defaultVariables: { input: { tableId: "t-shots", title: "", content: "" } },
			},
			{
				identifier: "auto-search-shots_board-nodes",
				name: "Search Shot",
				description: "Search shots",
				operationType: "query",
				query: "query { searchNodes { nodes { id } } }",
				defaultVariables: {},
			},
			{
				identifier: "auto-schema-shots_board",
				name: "Schema",
				description: "Schema introspect",
				operationType: "query",
				query: "query { table { id } }",
				defaultVariables: {},
			},
		],
		graph: {
			nodes: [
				{
					id: "10",
					label: "오프닝 컷",
					tableIdentifier: "shots_board",
					pageRank: 0.5,
					sccClusterId: 0,
					inImpactSet: false,
					degree: 0,
				},
			],
			edges: [],
			impactNodeIds: [],
			relationTypes: [],
		},
		diagram: {
			mode: "graph",
			renderer: "graphology",
			theme: "cloud-light",
			routing: "auto",
			lineJump: true,
			rankdir: "TB",
			graphology: {
				options: { type: "directed", multi: false, allowSelfLoops: true },
				attributes: { name: "shots_board Dependency Graph", mode: "graph" },
				nodes: [],
				edges: [],
			},
			capabilities: {
				available: true,
				dotAvailable: true,
				themes: [],
				routingModes: [],
			},
			loading: false,
		},
		selection: new Set(),
		activeSubtreeRootId: null,
		activeFacets: {},
		sortColumn: "id",
		sortDirection: "ascending",
		searchQuery: "",
		groupByColumn: null,
	};
}

describe("Studio UI Audience Separation & Readability", () => {
	test("WorkspaceAudienceAspect classifies system/user tables, views, and humanized labels", () => {
		expect(isSystemOrGovernanceTable("atomic_artifacts")).toBe(true);
		expect(isSystemOrGovernanceTable("ia_topics")).toBe(true);
		expect(isSystemOrGovernanceTable("shots_board")).toBe(false);

		const grouped = classifyTablesForAudience(
			[
				{ id: "1", identifier: "__ui_views__", description: null, attributeCount: 0, nodeCount: 0 },
				{ id: "2", identifier: "atomic_artifacts", description: null, attributeCount: 0, nodeCount: 2 },
				{ id: "3", identifier: "shots_board", description: null, attributeCount: 0, nodeCount: 5 },
			],
			"shots_board",
		);
		expect(grouped.userTables.map((t) => t.identifier)).toEqual(["shots_board"]);
		expect(grouped.systemTables.map((t) => t.identifier)).toEqual(["atomic_artifacts"]);

		expect(humanizeTableLabel("reference_masters")).toBe("기준 마스터");
		expect(humanizeTableLabel("shots_board")).toBe("shots board");

		const userPolicy = getWorkspaceAudiencePolicy("user");
		const devPolicy = getWorkspaceAudiencePolicy("developer");
		expect(userPolicy.showDevBadges).toBe(false);
		expect(userPolicy.showDevControls).toBe(false);
		expect(isViewAllowedInAudience("audit", "user")).toBe(false);
		expect(isViewAllowedInAudience("timeline", "user")).toBe(false);
		expect(isViewAllowedInAudience("table", "user")).toBe(true);
		expect(devPolicy.showDevBadges).toBe(true);
		expect(isViewAllowedInAudience("audit", "developer")).toBe(true);
	});

	test("View plugins and RightInspectorDrawer tailor noise and columns between user and developer modes", () => {
		withStudioMockDom(() => {
			const editors = createDefaultFieldEditorRegistry();

			// 1. TableViewPlugin
			const userTblRoot = new UiMockElement("div");
			const tblPlugin = createTableViewPlugin(editors);
			tblPlugin.mount(userTblRoot as unknown as HTMLElement, () => {});
			tblPlugin.update(createSampleSlice("user"));
			expect(
				userTblRoot.findAll((el) => el.classList.contains("view-guide-banner")),
			).toHaveLength(0);
			const userHeaders = userTblRoot
				.findAll((el) => el.tagName === "TH")
				.map((el) => el.textDeep());
			expect(userHeaders).not.toContain("ID");
			expect(userHeaders).toContain("제목");
			expect(userHeaders).toContain("작업");

			tblPlugin.update(createSampleSlice("developer"));
			expect(
				userTblRoot.findAll((el) => el.classList.contains("view-guide-banner")),
			).toHaveLength(1);
			const devHeaders = userTblRoot
				.findAll((el) => el.tagName === "TH")
				.map((el) => el.textDeep());
			expect(devHeaders.some((h) => h.startsWith("ID"))).toBe(true);
			expect(devHeaders).toContain("Title");
			tblPlugin.destroy();

			// 2. QueryComposerViewPlugin
			const queryRoot = new UiMockElement("div");
			const qPlugin = createQueryComposerViewPlugin({ editors });
			qPlugin.mount(queryRoot as unknown as HTMLElement, () => {});
			qPlugin.update(createSampleSlice("user"));
			expect(
				queryRoot.findAll((el) => el.classList.contains("dev-drawer")),
			).toHaveLength(0);
			expect(
				queryRoot.findAll((el) => el.classList.contains("query-action-pill")),
			).toHaveLength(2);
			expect(
				queryRoot
					.findAll((el) => el.tagName === "BUTTON")
					.some((b) => b.textDeep().trim() === "바로 실행"),
			).toBe(true);

			qPlugin.update(createSampleSlice("developer"));
			expect(
				queryRoot.findAll((el) => el.classList.contains("dev-drawer")),
			).toHaveLength(2);
			expect(
				queryRoot
					.findAll((el) => el.tagName === "BUTTON")
					.some((b) => b.textDeep().includes("Run GraphQL")),
			).toBe(true);
			qPlugin.destroy();

			// 3. GraphViewPlugin
			const graphRoot = new UiMockElement("div");
			const gPlugin = createGraphViewPlugin();
			gPlugin.mount(graphRoot as unknown as HTMLElement, () => {});
			gPlugin.update(createSampleSlice("user"));
			expect(
				graphRoot.findAll((el) => el.classList.contains("graph-diagram-status")),
			).toHaveLength(0);
			expect(
				graphRoot
					.findAll((el) => el.tagName === "BUTTON")
					.some((b) => b.textDeep().includes("Export .graphology")),
			).toBe(false);

			gPlugin.update(createSampleSlice("developer"));
			expect(
				graphRoot.findAll((el) => el.classList.contains("graph-diagram-status")),
			).toHaveLength(1);
			expect(
				graphRoot
					.findAll((el) => el.tagName === "BUTTON")
					.some((b) => b.textDeep().includes("Export .graphology")),
			).toBe(true);
			gPlugin.destroy();

			// 4. RightInspectorDrawer
			const inspRoot = new UiMockElement("aside");
			const insp = mountRightInspectorDrawer(
				inspRoot as unknown as HTMLElement,
				editors,
				() => {},
				() => {},
			);
			const sliceUser = createSampleSlice("user");
			insp.render(sliceUser.rows[0] ?? null, sliceUser);
			expect(inspRoot.findAll((el) => el.tagName === "H2")[0]?.textDeep()).toContain(
				"오프닝 컷",
			);
			expect(
				inspRoot
					.findAll((el) => el.tagName === "SUMMARY")
					.some((s) => s.textDeep().includes("Raw Node JSON")),
			).toBe(false);

			const sliceDev = createSampleSlice("developer");
			insp.render(sliceDev.rows[0] ?? null, sliceDev);
			expect(inspRoot.findAll((el) => el.tagName === "H2")[0]?.textDeep()).toContain(
				"Node #10",
			);
			expect(
				inspRoot
					.findAll((el) => el.tagName === "SUMMARY")
					.some((s) => s.textDeep().includes("Raw Node JSON")),
			).toBe(true);
			insp.destroy();
		});
	});

	test("mountGraphPlatformWorkspace switches cleanly between user and developer modes and toggles density", async () => {
		const db = new SqliteDatabase(":memory:");
		const headless = await createHeadlessGraphDb({
			database: db,
			databaseLabel: ":ui-audience-ws:",
		});
		try {
			const client = createLocalHeadlessClient(headless);
			await headless.sequenceLedger.ensureSchema();
			await client.createTableSchema?.({
				identifier: "scene_cards",
				description: "장면 카드",
				columns: [{ identifier: "status", typeIdentifier: "string", role: "status" }],
			});

			await withStudioMockDomAsync(async () => {
				const host = new UiMockElement("div");
				const handle = mountGraphPlatformWorkspace(
					host as unknown as HTMLElement,
					client,
					{ initialAudience: "user" },
				);

				await new Promise((r) => setTimeout(r, 40));

				const shell = host.findAll((el) =>
					el.classList.contains("workspace-shell"),
				)[0];
				expect(shell?.dataset.audience).toBe("user");
				expect(shell?.dataset.density).toBe("comfortable");

				const auditTab = host.findAll(
					(el) => el.classList.contains("view-tab") && el.dataset.viewId === "audit",
				)[0];
				expect(auditTab?.hidden).toBe(true);

				const rawDrawer = host.findAll(
					(el) =>
						el.tagName === "DETAILS" &&
						el.classList.contains("dev-drawer") &&
						el.textDeep().includes("Raw Slice JSON"),
				)[0];
				expect(rawDrawer?.hidden).toBe(true);

				const sysDetailsUser = host.findAll((el) =>
					el.classList.contains("rail-system-group"),
				)[0];
				expect(sysDetailsUser?.open).toBe(false);

				// Switch to developer mode and open audit tab
				handle.setAudience("developer");
				expect(shell?.dataset.audience).toBe("developer");
				expect(auditTab?.hidden).toBe(false);
				expect(rawDrawer?.hidden).toBe(false);
				handle.selectView("audit");
				await new Promise((r) => setTimeout(r, 20));

				// Switching back to user falls back from audit -> table
				handle.setAudience("user");
				expect(shell?.dataset.audience).toBe("user");
				expect(auditTab?.hidden).toBe(true);
				const tableTab = host.findAll(
					(el) => el.classList.contains("view-tab") && el.dataset.viewId === "table",
				)[0];
				expect(tableTab?.getAttribute("aria-selected")).toBe("true");

				// Toggle density
				handle.setDensity("compact");
				expect(shell?.dataset.density).toBe("compact");

				handle.destroy();
			});
		} finally {
			await headless.dispose();
			db.close();
		}
	});

	test("decodeHtmlEntities cleans stored entities in TableViewPlugin and RightInspectorDrawer without re-escaping", () => {
		expect(decodeHtmlEntities("DOC-2026-001 -&gt; 법무 감사 아카이브 봉인")).toBe(
			"DOC-2026-001 -> 법무 감사 아카이브 봉인",
		);
		expect(decodeHtmlEntities("A -&amp;gt; &lt;B&gt; &quot;C&quot; &#39;D&#39;")).toBe(
			"A -> <B> \"C\" 'D'",
		);

		withStudioMockDom(() => {
			const editors = createDefaultFieldEditorRegistry();
			const slice = createSampleSlice("user");
			slice.rows = [
				{
					id: "43",
					tableId: "t-shots",
					tableIdentifier: "erp_distributions",
					title: "DOC-2026-001 -&gt; 법무 감사 아카이브 봉인",
					content: "DIST-2026-002 · A &amp; B &lt;보존&gt;",
					attributes: { status: "acknowledged", note: "1 &gt; 0" },
				},
			];

			const tableRoot = new UiMockElement("div");
			const tPlugin = createTableViewPlugin(editors);
			tPlugin.mount(tableRoot as unknown as HTMLElement, () => {});
			tPlugin.update(slice);
			const tableText = tableRoot.textDeep();
			expect(tableText).toContain("DOC-2026-001 -> 법무 감사 아카이브 봉인");
			expect(tableText).toContain("DIST-2026-002 · A & B <보존>");
			expect(tableText).not.toContain("-&gt;");
			tPlugin.destroy();

			const inspRoot = new UiMockElement("aside");
			const insp = mountRightInspectorDrawer(
				inspRoot as unknown as HTMLElement,
				editors,
				() => {},
				() => {},
			);
			insp.render(slice.rows[0] ?? null, slice);
			expect(inspRoot.findAll((el) => el.tagName === "H2")[0]?.textDeep()).toContain(
				"DOC-2026-001 -> 법무 감사 아카이브 봉인",
			);
			const titleInput = inspRoot.findAll((el) => el.tagName === "INPUT")[0];
			expect(titleInput?.value).toBe("DOC-2026-001 -> 법무 감사 아카이브 봉인");
			const contentTextarea = inspRoot.findAll((el) => el.tagName === "TEXTAREA")[0];
			expect(contentTextarea?.value).toBe("DIST-2026-002 · A & B <보존>");
			insp.destroy();
		});
	});

	test("GraphViewPlugin exposes GraphiForge viewer in user & developer modes with loading, error, SVG, and lightbox states", () => {
		const g = globalThis as unknown as { DOMParser?: unknown };
		const prevParser = g.DOMParser;
		g.DOMParser = class MockDomParser {
			parseFromString(): unknown {
				const svg = new UiMockElement("svg");
				svg.setAttribute("viewBox", "0 0 800 400");
				svg.getAttribute = (name: string) =>
					name === "viewBox" ? "0 0 800 400" : null;
				svg.removeAttribute = () => {};
				Object.defineProperty(svg, "attributes", {
					value: [{ name: "viewBox", value: "0 0 800 400" }],
				});
				const rect = new UiMockElement("rect");
				rect.getAttribute = () => null;
				rect.removeAttribute = () => {};
				Object.defineProperty(rect, "attributes", { value: [] });
				svg.append(rect);
				return {
					documentElement: svg,
					querySelector: () => null,
				};
			}
		};

		try {
			withStudioMockDom(() => {
				const graphRoot = new UiMockElement("div");
				const intents: Array<{ type: string; renderer?: string }> = [];
				const gPlugin = createGraphViewPlugin();
				gPlugin.mount(graphRoot as unknown as HTMLElement, (intent) => {
					intents.push(intent as { type: string; renderer?: string });
				});

				// 1. User mode exposes renderer picker + GraphiForge viewer while keeping dev controls hidden
				const userLoadingSlice = createSampleSlice("user");
				if (userLoadingSlice.diagram) {
					userLoadingSlice.diagram.renderer = "graphiforge";
					userLoadingSlice.diagram.loading = true;
				}
				gPlugin.update(userLoadingSlice);
				expect(
					graphRoot.findAll((el) => el.classList.contains("graphiforge-state-card")),
				).toHaveLength(1);
				expect(
					graphRoot
						.findAll((el) => el.tagName === "SELECT")
						.some((s) => s.getAttribute("aria-label") === "Diagram renderer"),
				).toBe(true);
				expect(
					graphRoot
						.findAll((el) => el.tagName === "BUTTON")
						.some((b) => b.textDeep().includes("Export .graphology")),
				).toBe(false);

				// 2. Error state card with retry & fallback
				const errSlice = createSampleSlice("user");
				if (errSlice.diagram) {
					errSlice.diagram.renderer = "graphiforge";
					errSlice.diagram.loading = false;
					errSlice.diagram.error = "dot binary timeout";
				}
				gPlugin.update(errSlice);
				const errCard = graphRoot.findAll((el) =>
					el.classList.contains("is-error"),
				)[0];
				expect(errCard?.textDeep()).toContain("dot binary timeout");
				const fallbackBtn = graphRoot.findAll(
					(el) => el.tagName === "BUTTON" && el.textDeep().includes("Graphology"),
				)[0];
				fallbackBtn?.click();
				expect(intents.at(-1)).toEqual({
					type: "configure-diagram",
					renderer: "graphology",
				});

				// 3. Rendered GraphiForge SVG viewer + lightbox + fit toggle + DOT drawer in dev mode
				const devSvgSlice = createSampleSlice("developer");
				if (devSvgSlice.diagram) {
					devSvgSlice.diagram.renderer = "graphiforge";
					devSvgSlice.diagram.mode = "erd";
					devSvgSlice.diagram.renderedMode = "erd";
					devSvgSlice.diagram.renderedTheme = "cloud-light";
					devSvgSlice.diagram.elapsedMs = 42;
					devSvgSlice.diagram.svg = '<svg viewBox="0 0 800 400"><rect/></svg>';
					devSvgSlice.diagram.dot = "digraph ERP { erp_documents -> erp_departments }";
				}
				gPlugin.update(devSvgSlice);
				expect(
					graphRoot.findAll((el) => el.classList.contains("graphiforge-viewer")),
				).toHaveLength(1);
				expect(graphRoot.textDeep()).toContain("GraphiForge SVG");
				expect(graphRoot.textDeep()).toContain("42ms");
				expect(graphRoot.textDeep()).toContain("GraphiForge 입력 DOT 소스 보기");

				const lightboxBtn = graphRoot.findAll(
					(el) => el.tagName === "BUTTON" && el.textDeep().trim() === "크게 보기",
				)[0];
				lightboxBtn?.click();
				expect(
					graphRoot.findAll((el) => el.classList.contains("graphiforge-lightbox")),
				).toHaveLength(1);

				const saveSvgBtn = graphRoot.findAll(
					(el) => el.tagName === "BUTTON" && el.textDeep().includes("SVG 저장"),
				)[0];
				saveSvgBtn?.click();
				expect(intents.some((i) => i.type === "export-diagram-svg")).toBe(true);

				gPlugin.destroy();
			});
		} finally {
			g.DOMParser = prevParser;
		}
	});
});
