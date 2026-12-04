import { describe, expect, test } from "vitest";
import { createDefaultFieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import {
	localizeDomainErrorMessage,
	suggestColumnIdentifier,
	suggestTableIdentifier,
	validateColumnIdentifier,
	validateTableIdentifier,
} from "@/presentation/ui/clients/sharedHelpers.js";
import { mountQuickCaptureDialog } from "@/presentation/ui/components/QuickCaptureDialog.js";
import { mountRightInspectorDrawer } from "@/presentation/ui/components/RightInspectorDrawer.js";
import { mountSchemaBuilderDialog } from "@/presentation/ui/components/SchemaBuilderDialog.js";
import type {
	IGraphPlatformClient,
	ViewDataSlice,
} from "@/presentation/ui/contracts.js";

class MockDomElement {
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
	required = false;
	checked = false;
	selected = false;
	noValidate = false;
	rows = 0;
	style: Record<string, string> = {};
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	children: MockDomElement[] = [];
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
		contains: (cls: string) => this.className.split(/\s+/).includes(cls),
	};

	constructor(tagName: string) {
		this.tagName = tagName.toUpperCase();
	}

	get options(): MockDomElement[] {
		return this.children.filter((c) => c.tagName === "OPTION");
	}

	setAttribute(name: string, val: string): void {
		this.attributes.set(name, String(val));
		if (name === "class") this.className = String(val);
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	append(...nodes: Array<MockDomElement | string>): void {
		for (const n of nodes) {
			if (typeof n === "string") this.textContent += n;
			else this.children.push(n);
		}
	}

	replaceChildren(...nodes: Array<MockDomElement | string>): void {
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
		this.dispatch("click", { target: this, preventDefault: () => {} });
	}

	close(): void {
		this.removeAttribute("open");
	}

	showModal(): void {
		this.setAttribute("open", "true");
	}

	remove(): void {}

	querySelector(selector: string): MockDomElement | null {
		if (selector === '[aria-invalid="true"]') {
			return this.findAll((el) => el.getAttribute("aria-invalid") === "true")[0] ?? null;
		}
		return null;
	}

	findAll(predicate: (el: MockDomElement) => boolean): MockDomElement[] {
		const hits: MockDomElement[] = [];
		const walk = (node: MockDomElement): void => {
			if (predicate(node)) hits.push(node);
			for (const child of node.children) walk(child);
		};
		walk(this);
		return hits;
	}
}

function withMockDom<T>(fn: () => T): T {
	const g = globalThis as Record<string, unknown>;
	const prev = {
		document: g.document,
		Element: g.Element,
		HTMLTextAreaElement: g.HTMLTextAreaElement,
	};
	g.Element = MockDomElement;
	g.HTMLTextAreaElement = MockDomElement;
	g.document = {
		createElement: (tag: string) => new MockDomElement(tag),
	};
	try {
		return fn();
	} finally {
		g.document = prev.document;
		g.Element = prev.Element;
		g.HTMLTextAreaElement = prev.HTMLTextAreaElement;
	}
}

const dummyClient = {
	mode: "remote-http",
	async createRow() {
		throw new Error("not used");
	},
	async createTableSchema() {
		throw new Error(
			"Table identifier must start with a letter and contain only alphanumeric characters, underscores, and hyphens",
		);
	},
} as unknown as IGraphPlatformClient;

const sampleSlice: ViewDataSlice = {
	tables: [
		{ id: "1", identifier: "existing_table", description: "Existing", nodeCount: 1 },
	],
	table: { id: "1", identifier: "existing_table", description: "Existing", nodeCount: 1 },
	columns: [
		{
			id: "1",
			identifier: "status",
			name: "Status",
			description: "Status column",
			attributeTypeId: "string",
			isRequired: true,
			config: { role: "status", enumValues: ["draft", "active"] },
		},
	],
	rows: [
		{
			id: "10",
			tableId: "1",
			title: "Sample",
			content: "Initial content",
			createdAt: "2026-12-04T00:00:00Z",
			updatedAt: "2026-12-04T00:00:00Z",
			attributes: { status: "draft" },
		},
	],
	relations: [],
	relationTypes: [],
	activeFilters: {},
	searchQuery: "",
};

describe("Studio UI identifier validators & form error highlighting", () => {
	test("validates & suggests clean table and column identifiers matching backend rules", () => {
		expect(validateTableIdentifier("valid_table-1").valid).toBe(true);
		expect(validateTableIdentifier("123 bad table")).toEqual({
			valid: false,
			message:
				"표 이름은 영문자로 시작해야 하며, 영문·숫자·밑줄(_)·하이픈(-)만 사용할 수 있습니다. (공백·한글·특수문자 불가)",
			suggestion: "tbl_123_bad_table",
		});
		expect(validateTableIdentifier("existing_table", ["existing_table"]).valid).toBe(false);
		expect(suggestTableIdentifier("할일 표")).toBe("tbl_custom");

		expect(validateColumnIdentifier("director_id").valid).toBe(true);
		const camelCheck = validateColumnIdentifier("directorId");
		expect(camelCheck.valid).toBe(false);
		expect(camelCheck.suggestion).toBe("director_id");
		expect(suggestColumnIdentifier("123-bad Name")).toBe("col_123_bad_name");
		expect(
			localizeDomainErrorMessage(
				"Table identifier must start with a letter and contain only alphanumeric characters, underscores, and hyphens",
			),
		).toContain("영문자로 시작해야 하며");
	});

	test("SchemaBuilderDialog highlights invalid table/column inputs, offers 1-click fix suggestion, and clears highlights", () => {
		withMockDom(() => {
			const host = new MockDomElement("div");
			const errors: string[] = [];
			const ctrl = mountSchemaBuilderDialog(
				host as unknown as HTMLElement,
				dummyClient,
				async () => {},
				(msg) => errors.push(msg),
			);
			ctrl.open(sampleSlice, "table");

			const dialog = host.children[0];
			expect(dialog).toBeDefined();
			const identInput = dialog?.findAll(
				(el) => el.tagName === "INPUT" && el.getAttribute("aria-label") === "Table identifier",
			)[0];
			expect(identInput).toBeDefined();

			// Enter invalid table identifier with leading digits and space
			if (identInput) {
				identInput.value = "123 bad table";
				identInput.dispatch("input");
			}
			expect(identInput?.getAttribute("aria-invalid")).toBe("true");
			expect(identInput?.classList.contains("is-invalid")).toBe(true);

			const suggestBtn = dialog?.findAll((el) =>
				el.classList.contains("field-suggestion-btn"),
			)[0];
			expect(suggestBtn?.textContent).toContain("tbl_123_bad_table");

			// Submit while invalid -> error banner populated & input remains highlighted
			const form = dialog?.findAll((el) => el.tagName === "FORM")[0];
			form?.dispatch("submit", { preventDefault: () => {} });
			const banner = dialog?.findAll((el) =>
				el.classList.contains("field-error-banner"),
			)[0];
			expect(banner?.textContent).toContain("붉게 표시된 입력칸");

			// Click 1-click suggestion -> value updated and aria-invalid cleared
			suggestBtn?.click();
			expect(identInput?.value).toBe("tbl_123_bad_table");
			expect(identInput?.getAttribute("aria-invalid")).toBeNull();
			expect(identInput?.classList.contains("is-invalid")).toBe(false);

			// Enter invalid camelCase column identifier -> highlights column input AND .schema-col-card
			const colInput = dialog?.findAll(
				(el) =>
					el.tagName === "INPUT" &&
					el.getAttribute("aria-label") === "Column 1 identifier",
			)[0];
			if (colInput) {
				colInput.value = "UserStatus";
				colInput.dispatch("input");
			}
			expect(colInput?.getAttribute("aria-invalid")).toBe("true");
			const invalidCards = dialog?.findAll(
				(el) =>
					el.classList.contains("schema-col-card") &&
					el.classList.contains("is-invalid"),
			);
			expect(invalidCards?.length).toBe(1);

			ctrl.destroy();
		});
	});

	test("QuickCaptureDialog and RightInspectorDrawer highlight empty required content fields", () => {
		withMockDom(() => {
			const editors = createDefaultFieldEditorRegistry();

			// 1. QuickCaptureDialog row mode empty content submit
			const qcHost = new MockDomElement("div");
			const qc = mountQuickCaptureDialog(
				qcHost as unknown as HTMLElement,
				dummyClient,
				editors,
				async () => {},
				() => {},
			);
			qc.open(sampleSlice, "row");
			const qcForm = qcHost.findAll((el) => el.tagName === "FORM")[0];
			const qcTextarea = qcHost.findAll((el) => el.tagName === "TEXTAREA")[0];
			qcForm?.dispatch("submit", { preventDefault: () => {} });
			expect(qcTextarea?.getAttribute("aria-invalid")).toBe("true");
			expect(qcTextarea?.classList.contains("is-invalid")).toBe(true);

			// Typing valid content clears highlight immediately
			if (qcTextarea) {
				qcTextarea.value = "Valid body content";
				qcTextarea.dispatch("input");
			}
			expect(qcTextarea?.getAttribute("aria-invalid")).toBeNull();
			qc.destroy();

			// 2. RightInspectorDrawer empty content submit
			const inspHost = new MockDomElement("aside");
			const insp = mountRightInspectorDrawer(
				inspHost as unknown as HTMLElement,
				editors,
				() => {},
				() => {},
			);
			insp.render(sampleSlice.rows[0] ?? null, sampleSlice);
			const inspTextarea = inspHost.findAll((el) => el.tagName === "TEXTAREA")[0];
			if (inspTextarea) {
				inspTextarea.value = "   ";
				inspTextarea.dispatch("input");
			}
			const inspForm = inspHost.findAll((el) => el.tagName === "FORM")[0];
			inspForm?.dispatch("submit", { preventDefault: () => {} });
			expect(inspTextarea?.getAttribute("aria-invalid")).toBe("true");
			expect(
				inspHost
					.findAll((el) => el.classList.contains("field-error-banner"))[0]
					?.textContent.includes("붉게 표시된 입력값"),
			).toBe(true);
			insp.destroy();
		});
	});
});
