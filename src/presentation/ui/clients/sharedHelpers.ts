import { computeDiagramSubgraph } from "@/application/services/DiagramDotExporter.js";
import type {
	TableColumnProfile,
	TableColumnSummary,
} from "@/domain/value-objects/ColumnConfig.js";
import type {
	AutoQueryTemplateSummary,
	GraphSubgraph,
	PlatformDocCategory,
	PlatformRelation,
	PlatformRow,
	PlatformTableDoc,
	PlatformTableSummary,
	PlatformValidationIssue,
	PlatformValidationReport,
} from "@/presentation/ui/contracts.js";

export const UI_VIEWS_TABLE_IDENTIFIER = "ui_views";

export interface IdentifierValidationResult {
	valid: boolean;
	message?: string;
	suggestion?: string;
}

const TABLE_IDENTIFIER_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const COLUMN_IDENTIFIER_REGEX = /^[a-z][a-z0-9_]*$/;

export function suggestTableIdentifier(raw: string): string {
	let slug = raw
		.trim()
		.replace(/[\s./:]+/g, "_")
		.replace(/[^a-zA-Z0-9_-]+/g, "")
		.replace(/_+/g, "_")
		.replace(/^_+/, "");
	if (!slug || !/^[a-zA-Z]/.test(slug)) {
		slug = slug ? `tbl_${slug}` : "tbl_custom";
	}
	return slug.slice(0, 100);
}

export function validateTableIdentifier(
	raw: string,
	existingIdentifiers: readonly string[] = [],
): IdentifierValidationResult {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return {
			valid: false,
			message: "표 이름(identifier)을 입력해 주세요.",
		};
	}
	if (trimmed.length > 100) {
		return {
			valid: false,
			message: "표 이름은 100자를 초과할 수 없습니다.",
			suggestion: suggestTableIdentifier(trimmed),
		};
	}
	if (!TABLE_IDENTIFIER_REGEX.test(trimmed)) {
		const suggestion = suggestTableIdentifier(trimmed);
		return {
			valid: false,
			message:
				"표 이름은 영문자로 시작해야 하며, 영문·숫자·밑줄(_)·하이픈(-)만 사용할 수 있습니다. (공백·한글·특수문자 불가)",
			suggestion: suggestion !== trimmed ? suggestion : undefined,
		};
	}
	if (existingIdentifiers.some((id) => id === trimmed)) {
		return {
			valid: false,
			message: `이미 '${trimmed}' 이름의 표가 존재합니다. 다른 이름을 입력해 주세요.`,
			suggestion: `${trimmed}_2`.slice(0, 100),
		};
	}
	return { valid: true };
}

export function suggestColumnIdentifier(raw: string): string {
	let slug = raw
		.trim()
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.replace(/[\s./-]+/g, "_")
		.replace(/[^a-z0-9_]+/g, "")
		.replace(/_+/g, "_")
		.replace(/^_+/, "");
	if (!slug || !/^[a-z]/.test(slug)) {
		slug = slug ? `col_${slug}` : "col_field";
	}
	return slug.slice(0, 50);
}

export function validateColumnIdentifier(
	raw: string,
	existingIdentifiers: readonly string[] = [],
): IdentifierValidationResult {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return {
			valid: false,
			message: "칸 이름(identifier)을 입력해 주세요.",
		};
	}
	if (trimmed.length > 50) {
		return {
			valid: false,
			message: "칸 이름은 50자를 초과할 수 없습니다.",
			suggestion: suggestColumnIdentifier(trimmed),
		};
	}
	if (!COLUMN_IDENTIFIER_REGEX.test(trimmed)) {
		const suggestion = suggestColumnIdentifier(trimmed);
		return {
			valid: false,
			message:
				"칸 이름은 영문 소문자로 시작해야 하며, 소문자·숫자·밑줄(_)만 사용할 수 있습니다. (대문자·공백·하이픈 불가)",
			suggestion: suggestion !== trimmed ? suggestion : undefined,
		};
	}
	if (existingIdentifiers.some((id) => id === trimmed)) {
		return {
			valid: false,
			message: `중복된 칸 이름('${trimmed}')입니다. 서로 다른 이름을 사용해 주세요.`,
			suggestion: `${trimmed}_2`.slice(0, 50),
		};
	}
	return { valid: true };
}

export function applyFieldValidationState(
	input: HTMLElement | null | undefined,
	isInvalid: boolean,
	wrapper?: HTMLElement | null,
): void {
	if (input) {
		if (isInvalid) {
			input.setAttribute("aria-invalid", "true");
			input.classList?.add("is-invalid");
		} else {
			if (typeof (input as { removeAttribute?: unknown }).removeAttribute === "function") {
				input.removeAttribute("aria-invalid");
			} else {
				input.setAttribute("aria-invalid", "false");
			}
			input.classList?.remove("is-invalid");
		}
	}
	if (wrapper) {
		if (isInvalid) {
			wrapper.classList?.add("is-invalid");
		} else {
			wrapper.classList?.remove("is-invalid");
		}
	}
}

export function focusFirstInvalidControl(root: HTMLElement | null | undefined): void {
	if (!root) return;
	const target =
		typeof (root as { querySelector?: unknown }).querySelector === "function"
			? (root.querySelector('[aria-invalid="true"]') as HTMLElement | null)
			: null;
	if (!target) return;
	if (typeof (target as { scrollIntoView?: unknown }).scrollIntoView === "function") {
		target.scrollIntoView({ behavior: "smooth", block: "center" });
	}
	if (typeof (target as { focus?: unknown }).focus === "function") {
		target.focus();
	}
}

export function localizeDomainErrorMessage(rawMessage: string): string {
	const msg = rawMessage.trim();
	if (/Table identifier must start with a letter/i.test(msg)) {
		return "표 이름은 영문자로 시작해야 하며, 영문·숫자·밑줄(_)·하이픈(-)만 사용할 수 있습니다.";
	}
	if (/Attribute identifier must start with lowercase letter/i.test(msg)) {
		return "칸 이름은 영문 소문자로 시작해야 하며, 소문자·숫자·밑줄(_)만 사용할 수 있습니다.";
	}
	if (/Table identifier cannot be empty/i.test(msg)) {
		return "표 이름을 입력해 주세요.";
	}
	if (/Attribute identifier cannot be empty/i.test(msg)) {
		return "칸 이름을 입력해 주세요.";
	}
	if (/Table with identifier .* already exists|already exists/i.test(msg)) {
		return `이미 같은 이름의 항목이 존재합니다. (${msg})`;
	}
	if (/Content cannot be empty/i.test(msg)) {
		return "내용(Content)을 입력해 주세요.";
	}
	return msg;
}

export function validateRowDraft(
	columns: readonly TableColumnSummary[],
	draft: { content?: string; attributes?: Record<string, unknown> },
	isCreate = false,
): PlatformValidationReport {
	const issues: PlatformValidationIssue[] = [];
	const attributes = draft.attributes ?? {};

	if (
		isCreate &&
		(typeof draft.content !== "string" || draft.content.trim().length === 0)
	) {
		issues.push({
			field: "content",
			message: "Content is required",
		});
	}

	for (const column of columns) {
		const rawValue = attributes[column.identifier];
		const isEmpty =
			rawValue === undefined ||
			rawValue === null ||
			(typeof rawValue === "string" && rawValue.trim().length === 0);

		if (column.isRequired && isEmpty && column.config.defaultValue === undefined) {
			issues.push({
				field: column.identifier,
				message: `${column.name || column.identifier} is required`,
			});
			continue;
		}

		if (isEmpty) continue;

		if (
			column.config.enumValues &&
			column.config.enumValues.length > 0 &&
			!column.config.enumValues.includes(String(rawValue))
		) {
			issues.push({
				field: column.identifier,
				message: `Must be one of: ${column.config.enumValues.join(", ")}`,
			});
		}

		if (
			column.config.role === "priority" ||
			column.config.role === "metric"
		) {
			const numeric = Number(rawValue);
			if (!Number.isFinite(numeric)) {
				issues.push({
					field: column.identifier,
					message: `${column.name || column.identifier} must be a finite number`,
				});
			}
		}
	}

	return {
		valid: issues.length === 0,
		issues,
	};
}

export function buildFallbackColumnProfile(
	tableId: string,
	tableIdentifier: string,
	rows: readonly PlatformRow[],
): TableColumnProfile {
	const seenKeys = new Set<string>();
	for (const row of rows) {
		for (const key of Object.keys(row.attributes ?? {})) {
			seenKeys.add(key);
		}
	}
	const sortedKeys = [...seenKeys].sort();
	const columns: TableColumnSummary[] = sortedKeys.map((key, index) => ({
		id: key,
		identifier: key,
		name: key,
		description: null,
		attributeTypeId: "string",
		isRequired: false,
		config: { displayOrder: index + 1, filterable: true, sortable: true },
	}));

	return {
		tableId,
		tableIdentifier,
		columns,
		facetableColumns: [],
		searchableColumns: [...sortedKeys],
		sortableColumns: [...sortedKeys],
		filterableColumns: [...sortedKeys],
		visibleColumns: [...sortedKeys],
		hiddenColumns: [],
		enumConstraints: {},
		defaultValues: {},
		embeddingColumns: [],
		foreignKeyColumns: [],
	};
}

export function synthesizeSchemaTemplates(
	tableId: string,
	tableIdentifier: string,
	columns: readonly TableColumnSummary[],
): AutoQueryTemplateSummary[] {
	const sampleAttrList: Array<{ attributeId: string; value: string }> = [];
	for (const col of columns) {
		let val = "";
		let include = Boolean(col.isRequired);
		if (col.config.defaultValue !== undefined) {
			val = String(col.config.defaultValue);
			include = true;
		} else if (col.config.enumValues && col.config.enumValues.length > 0) {
			val = col.config.enumValues[0] ?? "";
			include = true;
		} else if (
			col.attributeTypeId === "number" ||
			col.attributeTypeId === "integer"
		) {
			val = "1";
			include = true;
		} else if (col.attributeTypeId === "boolean") {
			val = "false";
			include = true;
		}
		if (include || col.config.reference) {
			sampleAttrList.push({
				attributeId: col.id,
				value: val,
			});
		}
	}

	const safeName = tableIdentifier.replace(/[^a-zA-Z0-9_]/g, "_");
	const createTemplate: AutoQueryTemplateSummary = {
		identifier: `auto-create-${tableIdentifier}-node`,
		name: `Create ${tableIdentifier} Node (Schema-Aware)`,
		description: `Create a node in '${tableIdentifier}' with schema-gated attributes and automatic FK relation sync.`,
		operationType: "mutation",
		query: [
			`mutation Create_${safeName}(`,
			`  $input: CreateNodeInput!`,
			`) {`,
			`  createNode(input: $input) {`,
			`    success`,
			`    node {`,
			`      id`,
			`      title`,
			`      content`,
			`      attributes {`,
			`        attributeId`,
			`        value`,
			`        attribute {`,
			`          identifier`,
			`        }`,
			`      }`,
			`      createdAt`,
			`    }`,
			`    errors {`,
			`      message`,
			`      code`,
			`      field`,
			`    }`,
			`  }`,
			`}`,
		].join("\n"),
		defaultVariables: {
			input: {
				tableId,
				title: "",
				content: "",
				attributes: sampleAttrList,
			},
		},
	};

	const searchTemplate: AutoQueryTemplateSummary = {
		identifier: `auto-search-${tableIdentifier}-nodes`,
		name: `Search ${tableIdentifier} Nodes`,
		description: `Query nodes and attributes in '${tableIdentifier}' without writing GraphQL manually.`,
		operationType: "query",
		query: [
			`query Search_${safeName}(`,
			`  $filter: NodesFilter`,
			`  $pagination: NodesPagination`,
			`) {`,
			`  nodes(filter: $filter, pagination: $pagination) {`,
			`    nodes {`,
			`      id`,
			`      title`,
			`      content`,
			`      attributes {`,
			`        attributeId`,
			`        value`,
			`        attribute {`,
			`          identifier`,
			`        }`,
			`      }`,
			`      createdAt`,
			`    }`,
			`    totalCount`,
			`    hasNextPage`,
			`  }`,
			`}`,
		].join("\n"),
		defaultVariables: {
			filter: {
				tableId,
			},
			pagination: {
				limit: 25,
				offset: 0,
			},
		},
	};

	const schemaOverviewTemplate: AutoQueryTemplateSummary = {
		identifier: `auto-schema-${tableIdentifier}-dependencies`,
		name: `Inspect ${tableIdentifier} Table & Relations`,
		description: `Inspect table schema, attributes, and dependency relations for '${tableIdentifier}'.`,
		operationType: "query",
		query: [
			`query InspectTable($id: ID!) {`,
			`  table(id: $id) {`,
			`    id`,
			`    identifier`,
			`    description`,
			`    nodeCount`,
			`    attributes {`,
			`      id`,
			`      identifier`,
			`      isRequired`,
			`      attributeType {`,
			`        identifier`,
			`        jsonType`,
			`      }`,
			`    }`,
			`  }`,
			`}`,
		].join("\n"),
		defaultVariables: {
			id: tableId,
		},
	};

	return [createTemplate, searchTemplate, schemaOverviewTemplate];
}

export function computeGraphAnalytics(
	inputNodes: ReadonlyArray<{
		id: string;
		label: string;
		tableIdentifier: string;
	}>,
	inputRelations: readonly PlatformRelation[],
	focusNodeId?: string,
	allowedRelationTypes?: readonly string[],
): GraphSubgraph {
	return computeDiagramSubgraph(
		inputNodes,
		inputRelations,
		focusNodeId,
		allowedRelationTypes,
	);
}

export type UiIconName =
	| "table"
	| "docs"
	| "outline"
	| "board"
	| "graph"
	| "timeline"
	| "query"
	| "audit"
	| "sun"
	| "moon"
	| "help"
	| "refresh"
	| "code"
	| "download"
	| "play"
	| "check"
	| "alert"
	| "link"
	| "plus";

const UI_ICON_PATHS: Record<UiIconName, string> = {
	table:
		"M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Zm0 4h18M9 9v12M3 15h18",
	docs:
		"M6 3.5h8.5L19.5 8.5V19a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2Zm8 0V9h5.5M8 13h8M8 17h6",
	outline:
		"M6 5h14M6 12h14M10 19h10M3 5h.01M3 12h.01M6 19h.01",
	board:
		"M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Zm6-2v18M15 3v12",
	graph:
		"M6 6m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M18 7m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M12 18m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M8.2 6.4l7.3.5M7.5 8l3.2 8M16.5 9.1l-3.2 6.8",
	timeline:
		"M12 3a9 9 0 1 0 9 9a9 9 0 0 0-9-9Zm0 4v5l3.5 2",
	query:
		"M4 17.5V20h2.5L17.9 8.6l-2.5-2.5L4 17.5ZM19.7 6.8a1 1 0 0 0 0-1.4l-1.1-1.1a1 1 0 0 0-1.4 0l-1 1 2.5 2.5 1-1Z",
	audit:
		"M9 12l2 2 4-4M12 3l8 3.5v5.5c0 4.6-3.4 8.6-8 9.8-4.6-1.2-8-5.2-8-9.8V6.5L12 3Z",
	sun:
		"M12 4V2m0 20v-2M4.9 4.9L3.5 3.5m17 17-1.4-1.4M4 12H2m20 0h-2M4.9 19.1l-1.4 1.4M20.5 3.5l-1.4 1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
	moon:
		"M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z",
	help:
		"M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18Zm0 13.5h.01M9.5 9.5a2.5 2.5 0 0 1 4.9.8c0 1.7-2.4 2-2.4 3.5",
	refresh:
		"M20 11a8.1 8.1 0 0 0-15.5-2M4 5v4h4M4 13a8.1 8.1 0 0 0 15.5 2M20 19v-4h-4",
	code:
		"M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14",
	download:
		"M12 4v11m0 0-4-4m4 4 4-4M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2",
	play:
		"M6 4.5v15l13-7.5L6 4.5Z",
	check:
		"M5 12.5l4.2 4.2L19 7",
	alert:
		"M12 3L2.5 19.5h19L12 3Zm0 6v5m0 3.5h.01",
	link:
		"M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11 7.3M14 10a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7L13 16.7",
	plus:
		"M12 5v14M5 12h14",
};

export function createUiIcon(name: UiIconName): SVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("class", "ui-icon");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.9");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	const path = document.createElementNS(ns, "path");
	path.setAttribute("d", UI_ICON_PATHS[name]);
	svg.append(path);
	return svg as unknown as SVGElement;
}

export function createViewGuideBanner(options: {
	icon?: UiIconName;
	title: string;
	description: string;
	actionLabel?: string;
	onAction?: () => void;
}): HTMLElement {
	const banner = document.createElement("div");
	banner.className = "view-guide-banner";
	const textWrap = document.createElement("div");
	textWrap.className = "view-guide-banner__text";
	const titleEl = document.createElement("div");
	titleEl.className = "view-guide-banner__title";
	if (options.icon) {
		titleEl.append(createUiIcon(options.icon) as unknown as Node);
	}
	titleEl.append(options.title);
	const descEl = document.createElement("div");
	descEl.className = "view-guide-banner__desc";
	descEl.textContent = options.description;
	textWrap.append(titleEl, descEl);
	banner.append(textWrap);
	if (options.actionLabel && options.onAction) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.textContent = options.actionLabel;
		btn.addEventListener("click", options.onAction);
		banner.append(btn);
	}
	return banner;
}

export function createFriendlyEmptyState(options: {
	title: string;
	description: string;
	actionLabel?: string;
	onAction?: () => void;
}): HTMLElement {
	const box = document.createElement("div");
	box.className = "friendly-empty-card";
	const titleEl = document.createElement("div");
	titleEl.className = "friendly-empty-card__title";
	titleEl.textContent = options.title;
	const descEl = document.createElement("div");
	descEl.className = "friendly-empty-card__desc";
	descEl.textContent = options.description;
	box.append(titleEl, descEl);
	if (options.actionLabel && options.onAction) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "primary";
		btn.textContent = options.actionLabel;
		btn.addEventListener("click", options.onAction);
		box.append(btn);
	}
	return box;
}

const DOC_CATEGORY_LABELS: Record<PlatformDocCategory, string> = {
	usage: "사용법 (Usage)",
	guide: "가이드 (Guide)",
	example: "예시 (Example)",
	spec: "구조 명세 (Spec)",
	general: "일반 메모 (General)",
};

function renderColumnDictMarkdown(columns: readonly TableColumnSummary[]): string {
	if (columns.length === 0) {
		return "- 등록된 사용자 정의 컬럼이 아직 없습니다. `+ 새 컬럼`으로 필드를 추가하세요.";
	}
	const lines = [
		"| 컬럼 식별자 | 표시 이름 | 타입 / 역할 | 필수 | 외래키(FK) | 설명 |",
		"| --- | --- | --- | --- | --- | --- |",
	];
	for (const col of columns) {
		const roleLabel = col.config?.role ? `${col.attributeTypeId} (${col.config.role})` : col.attributeTypeId;
		const reqLabel = col.isRequired ? "필수" : "선택";
		const fkLabel = col.config?.reference?.targetTable
			? `-> ${col.config.reference.targetTable}`
			: "-";
		const descLabel = (col.description ?? "").trim() || "(설명 미입력)";
		lines.push(
			`| \`${col.identifier}\` | ${col.name || col.identifier} | ${roleLabel} | ${reqLabel} | ${fkLabel} | ${descLabel.replace(/\|/g, "\\|")} |`,
		);
	}
	return lines.join("\n");
}

export function synthesizeTableDocDraft(options: {
	table: PlatformTableSummary;
	columns: readonly TableColumnSummary[];
	category: PlatformDocCategory;
	allTables?: readonly PlatformTableSummary[];
}): string {
	const { table, columns, category } = options;
	const tableDesc =
		table.description?.trim() ||
		`${table.identifier} 테이블의 레코드와 관계를 관리하는 데이터 집합입니다.`;
	const fkCols = columns.filter((col) => Boolean(col.config?.reference?.targetTable));
	const templates = synthesizeSchemaTemplates(table.id, table.identifier, columns);
	const createTpl = templates.find((tpl) => tpl.operationType === "mutation");
	const readTpl = templates.find((tpl) => tpl.operationType === "query");

	if (category === "spec") {
		const fkLines =
			fkCols.length > 0
				? fkCols
						.map(
							(col) =>
								`- \`${col.identifier}\` -> \`${col.config?.reference?.targetTable}\` (관계: \`${col.config?.reference?.relationType ?? "references"}\`)`,
						)
						.join("\n")
				: "- 연결된 외래키(FK) 컬럼이 없습니다.";
		return [
			`# ${table.identifier} 구조 명세`,
			"",
			`> ${tableDesc}`,
			"",
			"## 1. 테이블 메타 정보",
			`- Table ID: \`${table.id}\``,
			`- 컬럼 수: ${columns.length}개 (현재 행 ${table.nodeCount}건)`,
			"",
			"## 2. 컬럼 사전",
			renderColumnDictMarkdown(columns),
			"",
			"## 3. 외부 테이블 참조(FK) 의존성",
			fkLines,
		].join("\n");
	}

	if (category === "example") {
		const sampleAttrLines =
			columns.length > 0
				? columns
						.map((col) => {
							if (col.config?.reference?.targetTable) {
								return `  "${col.identifier}": "<${col.config.reference.targetTable} 행 ID 선택>"`;
							}
							if (col.config?.enumValues && col.config.enumValues.length > 0) {
								return `  "${col.identifier}": "${col.config.enumValues[0]}"`;
							}
							return `  "${col.identifier}": "예시_${col.identifier}"`;
						})
						.join(",\n")
				: '  "note": "예시 값"';
		return [
			`# ${table.identifier} 입력 및 조회 예시`,
			"",
			`이 문서는 \`${table.identifier}\` 테이블에 값을 넣거나 조회할 때 쓰는 입력 예시입니다.`,
			"",
			"## 1. JSON 입력 예시",
			"```json",
			"{",
			sampleAttrLines,
			"}",
			"```",
			"",
			"## 2. 자동 생성 GraphQL 예시",
			createTpl ? `\`\`\`graphql\n${createTpl.query}\n\`\`\`` : "- 생성 템플릿이 없습니다.",
		].join("\n");
	}

	if (category === "guide") {
		const requiredCols = columns.filter((col) => col.isRequired);
		const requiredList =
			requiredCols.length > 0
				? requiredCols
						.map(
							(col) =>
								`- **${col.name || col.identifier}** (\`${col.identifier}\`): ${col.description?.trim() || "필수 입력 값입니다."}`,
						)
						.join("\n")
				: "- 현재 필수 컬럼이 없어 자유롭게 초안을 입력할 수 있습니다.";
		return [
			`# ${table.identifier} 운영 가이드`,
			"",
			tableDesc,
			"",
			"## 입력 전 확인 사항",
			requiredList,
			"",
			"## 권장 관리 습관",
			"- 새로운 컬럼을 추가할 때마다 `설명서` 탭에서 한 줄 설명을 남겨 두면 `간편 입력` 폼에도 자동으로 힌트가 표시됩니다.",
			"- 외래키(FK) 컬럼으로 다른 테이블과 연결한 뒤 `연결 지도` 탭에서 의존성을 점검하세요.",
		].join("\n");
	}

	if (category === "general") {
		return [
			`# ${table.identifier} 일반 메모`,
			"",
			`- 목적 요약: ${tableDesc}`,
			`- 컬럼 수: ${columns.length}개 / 행 수: ${table.nodeCount}건`,
			"- 변경 이력이나 팀 약속을 여기에 자유롭게 기록하세요.",
		].join("\n");
	}

	// Default: "usage"
	return [
		`# ${table.identifier} 사용법`,
		"",
		tableDesc,
		"",
		"## 빠른 시작",
		`1. **데이터 입력**: 상단 \`간편 입력\` 탭에서 \`제목\`과 컬럼 값을 입력한 뒤 \`테이블에 바로 저장\`을 누릅니다.`,
		`2. **표에서 수정**: \`표\` 탭에서 행을 고르고 우측 상세 패널에서 값을 수정합니다.`,
		`3. **연결 확인**: \`연결 지도\` 탭에서 다른 테이블(FK)과의 연결 구조를 확인합니다.`,
		"",
		"## 주요 컬럼 한눈에 보기",
		renderColumnDictMarkdown(columns),
		...(readTpl
			? ["", "## 자동 조회 쿼리", "```graphql", readTpl.query, "```"]
			: []),
	].join("\n");
}

export function buildTableHandbookMarkdown(options: {
	table: PlatformTableSummary;
	columns: readonly TableColumnSummary[];
	docs: readonly PlatformTableDoc[];
	allTables?: readonly PlatformTableSummary[];
}): string {
	const { table, columns, docs } = options;
	const sections: string[] = [
		`# ${table.identifier} 테이블 설명서 핸드북`,
		"",
		`- 설명: ${table.description?.trim() || "(설명 미입력)"}`,
		`- 테이블 ID: \`${table.id}\``,
		`- 컬럼 수: ${columns.length}개`,
		`- 현재 행 수: ${table.nodeCount}건`,
		"",
		"## 컬럼 사전",
		renderColumnDictMarkdown(columns),
	];

	const categories: PlatformDocCategory[] = [
		"usage",
		"guide",
		"spec",
		"example",
		"general",
	];
	for (const category of categories) {
		const activeDoc =
			docs.find((d) => d.category === category && d.isActive) ??
			docs.find((d) => d.category === category);
		if (!activeDoc) continue;
		sections.push(
			"",
			`## ${DOC_CATEGORY_LABELS[category]} (v${activeDoc.version}${activeDoc.isActive ? ", 활성" : ""})`,
			"",
			activeDoc.content.trim(),
		);
	}

	return `${sections.join("\n")}\n`;
}

/**
 * Decodes HTML entities produced by server-side sanitization (`&lt;`, `&gt;`, `&quot;`, `&#39;`, `&amp;`)
 * for safe plain-text rendering via `.textContent` / `.value` (never `.innerHTML`).
 * Runs up to 2 passes so both single-encoded and double-encoded values normalize cleanly.
 */
export function decodeHtmlEntities(value: string): string {
	if (!value.includes("&")) return value;
	let current = value;
	for (let pass = 0; pass < 2; pass += 1) {
		const next = current
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&quot;", '"')
			.replaceAll("&#39;", "'")
			.replaceAll("&#x27;", "'")
			.replaceAll("&amp;", "&");
		if (next === current) break;
		current = next;
	}
	return current;
}

export function decodeOptionalHtmlEntities(
	value: string | null | undefined,
): string | null | undefined {
	if (value === null || value === undefined) return value;
	return decodeHtmlEntities(value);
}
