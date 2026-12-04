import { describe, expect, test } from "vitest";
import type { ILogger } from "@/application/ports/ILogger.js";
import { createHeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import type { TableColumnSummary } from "@/domain/value-objects/ColumnConfig.js";
import { createPortableGraphNode } from "@/infrastructure/container/PortableBootstrap.js";
import { Database as SqliteDatabase } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { AuthoringCommandStack } from "@/presentation/ui/authoring/AuthoringController.js";
import { createDefaultFieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import { createLocalHeadlessClient } from "@/presentation/ui/clients/LocalHeadlessClient.js";
import { createRemoteHttpClient } from "@/presentation/ui/clients/RemoteHttpClient.js";
import { validateRowDraft } from "@/presentation/ui/clients/sharedHelpers.js";
import { mountRightInspectorDrawer } from "@/presentation/ui/components/RightInspectorDrawer.js";
import type {
	IGraphPlatformClient,
	ViewDataSlice,
	ViewIntent,
} from "@/presentation/ui/contracts.js";
import { createDocsViewPlugin } from "@/presentation/ui/views/DocsViewPlugin.js";
import { createGraphViewPlugin } from "@/presentation/ui/views/GraphViewPlugin.js";
import { createQueryComposerViewPlugin } from "@/presentation/ui/views/QueryComposerViewPlugin.js";
import { createTableViewPlugin } from "@/presentation/ui/views/TableViewPlugin.js";
import { createDefaultViewRegistry } from "@/presentation/ui/views/ViewRegistry.js";
import { SearchQueryParser } from "@/application/services/SearchQueryParser.js";

const silentLogger: ILogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

async function runSharedClientSuite(
	client: IGraphPlatformClient,
): Promise<void> {
	const events: string[] = [];
	const unsub = client.subscribe((ev) => events.push(ev.scope));

	await client.applyPreset("knowledge");

	const tables = await client.inspectArchitecture();
	expect(tables.map((t) => t.identifier)).toEqual(
		expect.arrayContaining(["ia_topics", "ia_documents", "ia_concepts"]),
	);

	const docCols = await client.getTableColumns("ia_documents");
	expect(docCols.columns.length).toBeGreaterThan(0);

	const docTable = tables.find((t) => t.identifier === "ia_documents");
	const topicTable = tables.find((t) => t.identifier === "ia_topics");
	expect(docTable).toBeDefined();
	expect(topicTable).toBeDefined();

	const created = await client.createRow({
		tableId: docTable?.id ?? "",
		tableIdentifier: "ia_documents",
		title: "Platform Spec",
		content: "Unified UI platform client verification row",
		attributes: {
			domain: "engineering",
			audience: "developer",
			status: "draft",
			priority: 1,
			topic_slug: "web-edge",
		},
	});
	expect(created.id).toBeTruthy();

	const updated = await client.updateRow(created.id, {
		tableId: docTable?.id ?? "",
		tableIdentifier: "ia_documents",
		attributes: {
			status: "published",
		},
	});
	expect(updated.id).toBe(created.id);

	const queried = await client.queryTable({
		tableIdentifier: "ia_documents",
		textQuery: "Unified UI platform",
		facets: "auto",
		limit: 10,
	});
	expect(queried.hits.length).toBeGreaterThanOrEqual(1);
	expect(queried.hits[0]?.node.attributes?.status).toBe("published");

	// Upsert & delete relation
	const docIds = queried.hits.map((h) => h.node.id);
	const allDocs = await client.queryTable({
		tableIdentifier: "ia_documents",
		limit: 20,
	});
	const otherId = allDocs.hits.find((h) => h.node.id !== created.id)?.node.id;
	if (otherId) {
		const rel = await client.upsertRelation({
			tableId: docTable?.id ?? "",
			sourceNodeId: created.id,
			targetNodeId: otherId,
			relationType: "dependsOn",
			strength: 3,
		});
		expect(rel?.id).toBeTruthy();

		const graph = await client.getDependencyGraph({
			tableIdentifier: "ia_documents",
			focusNodeId: created.id,
		});
		expect(graph.nodes.length).toBeGreaterThanOrEqual(2);
		expect(graph.edges.length).toBeGreaterThanOrEqual(1);
		expect(graph.impactNodeIds).toContain(created.id);
		expect(graph.impactNodeIds).toContain(otherId);

		if (rel?.id) {
			await client.deleteRelation(rel.id);
		}
	}
	expect(docIds.length).toBeGreaterThanOrEqual(1);

	// Outline & hierarchy move (including cycle guard)
	const outline = await client.getOutline({
		tableIdentifier: "ia_topics",
		maxDepth: 5,
	});
	expect(outline.roots.length).toBeGreaterThanOrEqual(1);
	const rootTopic = outline.roots[0];
	const childTopic = rootTopic?.children[0];
	if (rootTopic && childTopic) {
		await expect(
			client.moveHierarchyNode({
				nodeId: rootTopic.id,
				newParentId: childTopic.id,
				relationType: "parentOf",
			}),
		).rejects.toThrow(/cycle/i);
	}

	// AI Memory remember / recall / consolidate / stats
	const mem1 = await client.remember({
		content: "UI memory one for consolidation check",
		kind: "episodic",
		topicPath: ["ui", "platform"],
		importance: 0.85,
	});
	const mem2 = await client.remember({
		content: "UI memory two for consolidation check",
		kind: "episodic",
		topicPath: ["ui", "platform"],
		importance: 0.85,
	});
	const recalled = await client.recall({
		query: "consolidation check",
		limit: 10,
	});
	expect(recalled.hits.length).toBeGreaterThanOrEqual(2);
	const consolidated = await client.consolidate({
		sourceMemoryIds: [mem1.memory.id, mem2.memory.id],
		content: "Consolidated UI memory check",
		kind: "semantic",
		markSourcesAsSuperseded: true,
	});
	expect(consolidated.supersededIds).toEqual(
		expect.arrayContaining([mem1.memory.id, mem2.memory.id]),
	);
	const stats = await client.getMemoryStats();
	expect(stats.total).toBeGreaterThanOrEqual(1);

	// Saved Views SSOT CRUD
	const saved = await client.saveView({
		id: "tmp-1",
		name: "Approved Docs Table",
		tableIdentifier: "ia_documents",
		viewType: "table",
		sortColumn: "id",
		sortDirection: "ascending",
	});
	expect(saved.id).toBeTruthy();
	const views = await client.listSavedViews();
	expect(views.some((v) => v.name === "Approved Docs Table")).toBe(true);
	await client.deleteSavedView(saved.id);
	const afterDeleteViews = await client.listSavedViews();
	expect(afterDeleteViews.some((v) => v.id === saved.id)).toBe(false);

	// Cleanup created doc row
	await client.deleteRow(created.id);

	const audit = await client.auditArchitecture();
	expect(audit.totalTables).toBeGreaterThanOrEqual(3);

	expect(events.length).toBeGreaterThan(0);
	unsub();
}

describe("Platform UI Architecture (Contracts, Clients, Authoring, View Plugins)", () => {
	test("preserves command stacks on failed undo/redo and parses quoted logical values", async () => {
		const stack = new AuthoringCommandStack();
		let failUndo = true;
		await stack.execute({ label: "unstable", execute: async () => {}, undo: async () => { if (failUndo) throw new Error("undo failed"); } });
		await expect(stack.undo()).rejects.toThrow("undo failed");
		expect(stack.getState().canUndo).toBe(true);
		failUndo = false;
		await stack.undo();
		let failRedo = false;
		const redoStack = new AuthoringCommandStack();
		await redoStack.execute({ label: "redo", execute: async () => { if (failRedo) throw new Error("redo failed"); }, undo: async () => {} });
		await redoStack.undo();
		failRedo = true;
		await expect(redoStack.redo()).rejects.toThrow("redo failed");
		expect(redoStack.getState().canRedo).toBe(true);
		const parser = new SearchQueryParser([{ identifier: "status", dataType: "string" }]);
		const parsed = parser.parse(String.raw`status:"A AND B \"quoted\"" OR status:"C"`);
		expect(parsed.conditions[0]?.filters[0]?.value).toBe('A AND B "quoted"');
	});

	test("LocalHeadlessClient executes full platform contract parity", async () => {
		const db = new SqliteDatabase(":memory:");
		const headless = await createHeadlessGraphDb({
			database: db,
			databaseLabel: ":ui-local-test:",
		});
		try {
			const client = createLocalHeadlessClient(headless);
			await runSharedClientSuite(client);
		} finally {
			await headless.dispose();
			db.close();
		}
	});

	test("RemoteHttpClient executes full platform contract parity over PortableGraphNode", async () => {
		const db = new SqliteDatabase(":memory:");
		const node = await createPortableGraphNode(db, {
			databaseLabel: ":ui-remote-test:",
			logger: silentLogger,
		});
		try {
			const client = createRemoteHttpClient({
				baseUrl: "http://localhost",
				fetchImpl: (input, init) => {
					const req =
						input instanceof Request ? input : new Request(String(input), init);
					return node.fetch(req);
				},
			});
			await runSharedClientSuite(client);
			const health = await client.getHealth?.();
			expect(health?.status).toBe("OK");
		} finally {
			await node.dispose();
			db.close();
		}
	});

	test("Authoring validation, FieldEditorRegistry, AuthoringCommandStack, and ViewRegistry behave deterministically", async () => {
		const columns: TableColumnSummary[] = [
			{
				id: "1",
				identifier: "status",
				name: "Status",
				description: null,
				attributeTypeId: "string",
				isRequired: true,
				config: { role: "status", enumValues: ["draft", "approved"] },
			},
			{
				id: "2",
				identifier: "priority",
				name: "Priority",
				description: null,
				attributeTypeId: "number",
				isRequired: false,
				config: { role: "priority" },
			},
			{
				id: "3",
				identifier: "tags",
				name: "Tags",
				description: null,
				attributeTypeId: "json",
				isRequired: false,
				config: { role: "tag" },
			},
		];

		const badReport = validateRowDraft(
			columns,
			{ content: "", attributes: { status: "invalid", priority: "NaN" } },
			true,
		);
		expect(badReport.valid).toBe(false);
		expect(badReport.issues.map((i) => i.field)).toEqual(
			expect.arrayContaining(["content", "status", "priority"]),
		);

		const okReport = validateRowDraft(
			columns,
			{ content: "Valid", attributes: { status: "draft", priority: 2 } },
			true,
		);
		expect(okReport.valid).toBe(true);

		const editors = createDefaultFieldEditorRegistry();
		expect(editors.resolve(columns[0] as TableColumnSummary).id).toBe(
			"enum-select",
		);
		expect(editors.resolve(columns[1] as TableColumnSummary).id).toBe(
			"number-metric",
		);
		expect(editors.resolve(columns[2] as TableColumnSummary).id).toBe(
			"tag-chips",
		);

		const views = createDefaultViewRegistry(editors);
		expect(views.map((v) => v.id)).toEqual([
			"table",
			"docs",
			"outline",
			"board",
			"graph",
			"timeline",
			"query",
			"audit",
		]);
		const mockTable = {
			id: "1",
			identifier: "ia_documents",
			description: null,
			attributeCount: 3,
			nodeCount: 2,
		};
		expect(views.find((v) => v.id === "board")?.supports(mockTable, columns)).toBe(
			true,
		);
		expect(
			views.find((v) => v.id === "timeline")?.supports(mockTable, columns),
		).toBe(false);

		let counter = 0;
		const stack = new AuthoringCommandStack();
		await stack.execute({
			label: "inc",
			async execute() {
				counter += 1;
			},
			async undo() {
				counter -= 1;
			},
		});
		expect(counter).toBe(1);
		expect(stack.canUndo()).toBe(true);
		await stack.undo();
		expect(counter).toBe(0);
		expect(stack.canRedo()).toBe(true);
		await stack.redo();
		expect(counter).toBe(1);
	});

	test("RemoteHttpClient deduplicates concurrent metadata reads and invalidates on mutation", async () => {
		const counts = { tables: 0, audit: 0, relationTypes: 0 };
		const client = createRemoteHttpClient({
			baseUrl: "http://localhost",
			fetchImpl: async (input, init) => {
				const url = typeof input === "string" ? input : input.url;
				const method = init?.method ?? "GET";
				const bodyText = typeof init?.body === "string" ? init.body : "";
				if (url.includes("/api/tables?")) {
					counts.tables += 1;
					return new Response(
						JSON.stringify({
							success: true,
							data: {
								tables: [
									{
										id: "1",
										identifier: "tasks",
										description: null,
									},
								],
								hasNextPage: false,
							},
						}),
						{ status: 200 },
					);
				}
				if (url.includes("/api/relation-types")) {
					counts.relationTypes += 1;
					return new Response(
						JSON.stringify({
							success: true,
							data: {
								relationTypes: [
									{ id: "1", identifier: "dependsOn" },
								],
							},
						}),
						{ status: 200 },
					);
				}
				if (url.includes("/api/relations/search")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { relations: [], hasNextPage: false },
						}),
						{ status: 200 },
					);
				}
				if (url.endsWith("/mcp")) {
					const payload = JSON.parse(bodyText || "{}") as {
						params?: { name?: string };
					};
					if (payload.params?.name === "ia-audit") {
						counts.audit += 1;
						return new Response(
							JSON.stringify({
								result: {
									structuredContent: {
										healthy: true,
										totalTables: 1,
										errorCount: 0,
										warningCount: 0,
										tables: [
											{
												identifier: "tasks",
												attributeCount: 1,
												nodeCount: 2,
												hierarchyValidation: {
													valid: true,
													totalEdges: 0,
												},
											},
										],
										issues: [],
									},
								},
							}),
							{ status: 200 },
						);
					}
				}
				if (method === "POST" && url.endsWith("/api/nodes")) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { id: "99", tableId: "1", content: "new row" },
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ success: true, data: {} }), {
					status: 200,
				});
			},
		});

		await Promise.all([
			client.inspectArchitecture(),
			client.listRelations("tasks"),
			client.listRelationTypes(),
			client.listSavedViews(),
		]);

		expect(counts.tables).toBe(1);
		expect(counts.audit).toBe(1);
		expect(counts.relationTypes).toBe(1);

		await client.createRow({
			tableId: "1",
			tableIdentifier: "tasks",
			content: "invalidate cache",
		});

		await client.inspectArchitecture();
		expect(counts.tables).toBe(2);
		expect(counts.audit).toBe(2);
	});

	test("UI plugins & RightInspectorDrawer handle focus, FK options, column toggle, view switch, docs reverse deps, and single graph click intent", async () => {
		class FakeDomEl {
			tagName: string;
			id = "";
			className = "";
			textContent = "";
			value = "";
			type = "";
			placeholder = "";
			title = "";
			scope = "";
			htmlFor = "";
			hidden = false;
			disabled = false;
			selected = false;
			rows = 0;
			tabIndex = 0;
			focused = false;
			style: Record<string, string> = {};
			dataset: Record<string, string> = {};
			attributes = new Map<string, string>();
			children: FakeDomEl[] = [];
			listeners = new Map<string, Array<(ev: unknown) => void>>();
			classList = {
				add: (...cls: string[]) => {
					const set = new Set(this.className.split(/\s+/).filter(Boolean));
					for (const c of cls) set.add(c);
					this.className = [...set].join(" ");
				},
				remove: (...cls: string[]) => {
					const removeSet = new Set(cls);
					this.className = this.className
						.split(/\s+/)
						.filter((c) => c && !removeSet.has(c))
						.join(" ");
				},
				contains: (cls: string) => this.className.split(/\s+/).includes(cls),
			};

			constructor(tagName: string) {
				this.tagName = tagName.toUpperCase();
			}

			get options(): FakeDomEl[] {
				return this.children.filter((c) => c.tagName === "OPTION");
			}

			setAttribute(name: string, val: string): void {
				this.attributes.set(name, String(val));
				if (name === "class") {
					this.className = String(val);
				}
			}

			getAttribute(name: string): string | null {
				return this.attributes.get(name) ?? null;
			}

			append(...nodes: Array<FakeDomEl | string>): void {
				for (const n of nodes) {
					if (typeof n === "string") {
						this.textContent += n;
					} else {
						this.children.push(n);
					}
				}
			}

			replaceChildren(...nodes: Array<FakeDomEl | string>): void {
				this.children = [];
				this.textContent = "";
				this.append(...nodes);
			}

			addEventListener(type: string, fn: (ev: unknown) => void): void {
				const list = this.listeners.get(type) ?? [];
				list.push(fn);
				this.listeners.set(type, list);
			}

			dispatch(type: string, ev: unknown = {}): void {
				for (const fn of this.listeners.get(type) ?? []) {
					fn(ev);
				}
			}

			click(): void {
				this.dispatch("click", { preventDefault: () => {} });
			}

			focus(): void {
				this.focused = true;
			}

			findAll(pred: (el: FakeDomEl) => boolean): FakeDomEl[] {
				const out: FakeDomEl[] = [];
				const walk = (node: FakeDomEl): void => {
					if (pred(node)) out.push(node);
					for (const ch of node.children) walk(ch);
				};
				walk(this);
				return out;
			}

			querySelector(selector: string): FakeDomEl | null {
				if (selector.includes("data-editing-cell")) {
					const editingTd = this.findAll(
						(el) => el.tagName === "TD" && el.dataset.editingCell === "true",
					)[0];
					return (
						editingTd?.findAll(
							(el) =>
								el.tagName === "INPUT" ||
								el.tagName === "SELECT" ||
								el.tagName === "TEXTAREA",
						)[0] ?? null
					);
				}
				return (
					this.findAll(
						(el) =>
							el.tagName === "INPUT" ||
							el.tagName === "SELECT" ||
							el.tagName === "TEXTAREA",
					)[0] ?? null
				);
			}
		}

		const g = globalThis as unknown as {
			document?: unknown;
			Element?: unknown;
			SVGElement?: unknown;
			HTMLTextAreaElement?: unknown;
		};
		const prev = {
			document: g.document,
			Element: g.Element,
			SVGElement: g.SVGElement,
			HTMLTextAreaElement: g.HTMLTextAreaElement,
		};
		g.Element = FakeDomEl;
		g.SVGElement = FakeDomEl;
		g.HTMLTextAreaElement = class FakeTextArea extends FakeDomEl {};
		g.document = {
			createElement: (tag: string) => new FakeDomEl(tag),
			createElementNS: (_ns: string, tag: string) => new FakeDomEl(tag),
		};

		try {
			const editors = createDefaultFieldEditorRegistry();
			const manyCols: TableColumnSummary[] = [
				{
					id: "c-ref",
					identifier: "service_id",
					name: "Service",
					description: "Target service FK",
					attributeTypeId: "string",
					isRequired: false,
					config: {
						role: "reference",
						reference: { targetTable: "services", cardinality: "N:1" },
					},
				},
				{
					id: "c-status",
					identifier: "status",
					name: "Status",
					description: "Current state",
					attributeTypeId: "string",
					isRequired: false,
					config: { role: "status", enumValues: ["draft", "active"] },
				},
				...Array.from({ length: 8 }, (_, idx) => ({
					id: `c-extra-${idx}`,
					identifier: `extra_${idx}`,
					name: `Extra ${idx}`,
					description: null,
					attributeTypeId: "string",
					isRequired: false,
					config: {},
				})),
			];

			const baseSlice: ViewDataSlice = {
				mode: "local-headless",
				table: {
					id: "t1",
					identifier: "deployments",
					description: "Deployments",
					attributeCount: manyCols.length,
					nodeCount: 1,
				},
				tables: [
					{
						id: "t1",
						identifier: "deployments",
						description: "Deployments",
						attributeCount: manyCols.length,
						nodeCount: 1,
					},
					{
						id: "t2",
						identifier: "services",
						description: "Services",
						attributeCount: 1,
						nodeCount: 1,
					},
				],
				columns: manyCols,
				columnProfile: null,
				rows: [
					{
						id: "r1",
						tableId: "t1",
						tableIdentifier: "deployments",
						title: "deploy-1",
						content: "Deploy body",
						attributes: { service_id: "s1", status: "draft" },
					},
				],
				relations: [],
				relationTypes: [{ id: "rt1", identifier: "dependsOn" }],
				facets: {},
				referenceCandidatesByTable: {
					services: [{ id: "s1", label: "auth-service (#s1)" }],
				},
				graph: {
					nodes: [
						{
							id: "r1",
							label: "deploy-1",
							tableIdentifier: "deployments",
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
				schemaGraphology: {
					options: { type: "directed", multi: true, allowSelfLoops: true },
					attributes: { name: "Schema", mode: "schema" },
					nodes: [],
					edges: [
						{
							key: "e1",
							source: "incidents",
							target: "deployments",
							attributes: {
								source: "incidents",
								target: "deployments",
								relationType: "impacts",
							},
						},
					],
				},
				autoTemplates: [
					{
						identifier: "auto-search-deployments-nodes",
						name: "Search",
						description: "Search deployments",
						operationType: "query",
						query: "query { nodes { nodes { id } } }",
						defaultVariables: {},
					},
				],
				selection: new Set(),
				activeSubtreeRootId: null,
				activeFacets: {},
				sortColumn: "id",
				sortDirection: "ascending",
				searchQuery: "",
				groupByColumn: null,
			};

			// 1. TableViewPlugin: column toggle + inline FK select + new DOM focus
			const tableRoot = new FakeDomEl("div");
			const tablePlugin = createTableViewPlugin(editors);
			tablePlugin.mount(tableRoot as unknown as HTMLElement, () => {});
			tablePlugin.update(baseSlice);

			const expandBtn = tableRoot.findAll(
				(el) => el.tagName === "BUTTON" && el.textContent.includes("모든 컬럼 보기 (+2)"),
			)[0];
			expect(expandBtn).toBeDefined();

			const editableTds = tableRoot.findAll((el) => el.classList.contains("cell-editable"));
			expect(editableTds.length).toBeGreaterThan(0);
			editableTds[0]?.click();
			const focusedSelect = tableRoot.findAll(
				(el) => el.tagName === "SELECT" && el.focused,
			)[0];
			expect(focusedSelect).toBeDefined();
			expect(
				focusedSelect?.findAll(
					(opt) => opt.tagName === "OPTION" && opt.textContent.includes("auth-service"),
				).length,
			).toBe(1);
			tablePlugin.destroy();

			// 2. RightInspectorDrawer: changing enum select marks dirty without auto-submitting
			const inspRoot = new FakeDomEl("aside");
			const inspIntents: ViewIntent[] = [];
			const inspector = mountRightInspectorDrawer(
				inspRoot as unknown as HTMLElement,
				editors,
				(intent) => inspIntents.push(intent),
				() => {},
			);
			inspector.render(baseSlice.rows[0] ?? null, baseSlice);
			const statusSelect = inspRoot.findAll((el) => el.tagName === "SELECT")[1];
			expect(statusSelect).toBeDefined();
			if (statusSelect) {
				statusSelect.value = "active";
				statusSelect.dispatch("change");
			}
			expect(inspIntents.some((i) => i.type === "inline-update")).toBe(false);
			const saveBtn = inspRoot.findAll(
				(el) => el.tagName === "BUTTON" && el.type === "submit",
			)[0];
			expect(saveBtn?.textContent).toBe("Save Changes *");
			inspRoot.findAll((el) => el.tagName === "FORM")[0]?.dispatch("submit", {
				preventDefault: () => {},
			});
			expect(inspIntents.some((i) => i.type === "inline-update")).toBe(true);
			inspector.destroy();

			// 3. QueryComposerViewPlugin: "표에서 데이터 보기" emits select-view table
			const queryRoot = new FakeDomEl("div");
			const queryIntents: ViewIntent[] = [];
			const queryPlugin = createQueryComposerViewPlugin({ editors });
			queryPlugin.mount(queryRoot as unknown as HTMLElement, (intent) =>
				queryIntents.push(intent),
			);
			queryPlugin.update(baseSlice);
			const viewTableBtn = queryRoot.findAll(
				(el) => el.tagName === "BUTTON" && el.textContent.includes("표에서 데이터 보기"),
			)[0];
			viewTableBtn?.click();
			expect(queryIntents).toContainEqual({ type: "select-view", viewId: "table" });
			queryPlugin.destroy();

			// 4. DocsViewPlugin: renders reverse dependencies from slice.schemaGraphology
			const docsRoot = new FakeDomEl("div");
			const docsPlugin = createDocsViewPlugin();
			docsPlugin.mount(docsRoot as unknown as HTMLElement, () => {});
			docsPlugin.update(baseSlice);
			expect(
				docsRoot.findAll(
					(el) => el.textContent.includes("incidents -> deployments"),
				).length,
			).toBeGreaterThan(0);
			docsPlugin.destroy();

			// 5. GraphViewPlugin: built-in node click emits only open-detail
			const graphRoot = new FakeDomEl("div");
			const graphIntents: ViewIntent[] = [];
			const graphPlugin = createGraphViewPlugin();
			graphPlugin.mount(graphRoot as unknown as HTMLElement, (intent) =>
				graphIntents.push(intent),
			);
			graphPlugin.update(baseSlice);
			const nodeGroup = graphRoot.findAll(
				(el) => el.tagName === "G" && el.classList.contains("graph-node"),
			)[0];
			expect(nodeGroup).toBeDefined();
			nodeGroup?.click();
			expect(graphIntents).toEqual([{ type: "open-detail", nodeId: "r1" }]);
			graphPlugin.destroy();
		} finally {
			g.document = prev.document;
			g.Element = prev.Element;
			g.SVGElement = prev.SVGElement;
			g.HTMLTextAreaElement = prev.HTMLTextAreaElement;
		}
	});
});
