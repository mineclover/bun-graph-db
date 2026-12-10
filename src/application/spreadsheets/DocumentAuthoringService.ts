import type { KeyIssuanceService } from "../services/KeyIssuanceService.js";
import type { CreateNodeUseCase } from "../use-cases/nodes/CreateNode.js";
import type { UpdateNodeUseCase } from "../use-cases/nodes/UpdateNode.js";
import type { IAttributeRepository } from "../../domain/repositories/IAttributeRepository.js";
import type { INodeAttributeRepository } from "../../domain/repositories/INodeAttributeRepository.js";
import type { INodeRepository } from "../../domain/repositories/INodeRepository.js";
import type { ITableRepository } from "../../domain/repositories/ITableRepository.js";
import { extractColumnConfig } from "../../domain/value-objects/ColumnConfig.js";
import type { SafeJsonValue } from "../../shared/utils/safeJson.js";
import {
	NotFoundException,
	ValidationException,
} from "../../shared/exceptions/DomainException.js";
import type { KeyDesignIssue } from "../../domain/services/KeyDesignGovernance.js";
import {
	fromAuthoringColumns,
	type FeedbackFieldRule,
	type FeedbackMessageCatalog,
	KO_DEFAULT_FEEDBACK_CATALOG,
	normalizeErrorFeedback,
	validateFeedback,
} from "../../core/feedback/index.js";

export const AUTHORING_AUTO_SENTINELS = new Set([
	"",
	"AUTO",
	"NEW",
	"자동",
	"신규",
]);

const SYSTEM_TABLE_PREFIXES = [
	"key_",
	"seq_",
	"ui_",
	"ia_",
	"workflow_",
];

function isSystemInternalTable(identifier: string): boolean {
	return SYSTEM_TABLE_PREFIXES.some((prefix) => identifier.startsWith(prefix));
}

export interface AuthoringSyncCapabilities {
	canWriteMarkdownFiles: boolean;
	canExportXlsx: boolean;
	canSyncGoogleSheets: boolean;
	defaultSpreadsheetId?: string;
	docsDir?: string;
	notesDir?: string;
	defaultXlsxPath?: string;
}

export interface AuthoringLinkInfo {
	localPath?: string;
	googleDocUrl?: string;
	googleDocTitle?: string;
	spreadsheetUrl?: string;
}

export interface AuthoringMarkdownWriteInput {
	tableIdentifier: string;
	code: string;
	title: string;
	summary: string;
	markdownBody: string;
	attributes: Record<string, unknown>;
}

export interface IDocumentAuthoringSyncPort {
	getCapabilities(): AuthoringSyncCapabilities;
	resolveLinks(code: string): AuthoringLinkInfo;
	readMarkdownArtifact?(
		code: string,
		tableIdentifier: string,
	): Promise<string | null>;
	writeMarkdownArtifact(
		doc: AuthoringMarkdownWriteInput,
	): Promise<{ localPath: string; markdown: string }>;
	exportWorkbook(options?: {
		linkMode?: "auto" | "drive" | "local";
		outPath?: string;
	}): Promise<{
		ok: boolean;
		xlsxPath: string;
		linkMode: string;
		output?: Record<string, unknown>;
	}>;
	syncGateway(options: {
		mode: "xlsx" | "google-sheets";
		spreadsheetId?: string;
		xlsxPath?: string;
		linkMode?: "auto" | "drive" | "local";
	}): Promise<{
		ok: boolean;
		output: Record<string, unknown>;
	}>;
	verifyLiveSheet(spreadsheetId: string): Promise<{
		ok: boolean;
		report: Record<string, unknown>;
	}>;
}

export interface AuthoringColumnOption {
	id: string;
	label: string;
	code?: string;
}

export interface AuthoringColumnSpec {
	identifier: string;
	name: string;
	description?: string | null;
	role?: string;
	isRequired: boolean;
	defaultValue?: SafeJsonValue;
	enumValues?: readonly string[];
	referenceTarget?: string;
	referenceOptions?: AuthoringColumnOption[];
	isKeyField: boolean;
}

export interface AuthoringTableSpec {
	id: string;
	identifier: string;
	description: string | null;
	keyRule?: {
		ruleCode: string;
		archetype: string;
		prefix: string;
		targetField: string;
		checkDigit: string;
	};
	columns: AuthoringColumnSpec[];
	itemCount: number;
}

export interface AuthoringItemSummary {
	id: string;
	tableId: string;
	tableIdentifier: string;
	code: string;
	title: string;
	summary: string;
	attributes: Record<string, unknown>;
	links: AuthoringLinkInfo;
	createdAt: string;
	updatedAt: string;
}

export interface AuthoringItemDetail extends AuthoringItemSummary {
	markdownBody: string;
}

export interface AuthoringCatalogResponse {
	tables: AuthoringTableSpec[];
	items: AuthoringItemSummary[];
	syncCapabilities: AuthoringSyncCapabilities;
}

export interface SaveAuthoringDocumentInput {
	id?: string;
	tableIdentifier: string;
	code?: string;
	title: string;
	summary?: string;
	markdownBody: string;
	attributes?: Record<string, unknown>;
	writeMarkdown?: boolean;
	feedbackCatalog?: FeedbackMessageCatalog;
}

export interface SaveAuthoringDocumentResult {
	item: AuthoringItemDetail;
	autoAllocated: boolean;
	localPath?: string;
}

export interface DocumentAuthoringServiceDeps {
	tableRepository: ITableRepository;
	attributeRepository: IAttributeRepository;
	nodeRepository: INodeRepository;
	nodeAttributeRepository: INodeAttributeRepository;
	createNodeUseCase: CreateNodeUseCase;
	updateNodeUseCase: UpdateNodeUseCase;
	keyIssuanceService: KeyIssuanceService;
	syncPort?: IDocumentAuthoringSyncPort;
	feedbackCatalog?: FeedbackMessageCatalog;
}

function asTrimmedText(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value.trim();
	return String(value).trim();
}

function stripLeadingCodePrefix(title: string | null, code: string): string {
	const raw = (title ?? "").trim();
	if (!raw) return "";
	if (code && raw.startsWith(`${code} · `)) {
		return raw.slice(code.length + 3).trim();
	}
	if (code && raw.startsWith(`${code} - `)) {
		return raw.slice(code.length + 3).trim();
	}
	return raw;
}

function serializeFrontmatterValue(value: unknown): string {
	if (value === null || value === undefined) return '""';
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	const text = String(value);
	if (/^[a-zA-Z0-9_.\-가-힣 ]+$/.test(text) && text.trim() === text) {
		return text;
	}
	return JSON.stringify(text);
}

/**
 * Renders canonical Markdown with YAML frontmatter suitable for both local `.md` artifacts
 * and Google Docs Markdown import.
 */
export function renderAuthoringMarkdown(input: {
	codeField?: string;
	code: string;
	title: string;
	summary?: string;
	attributes: Record<string, unknown>;
	markdownBody: string;
}): string {
	const codeKey = input.codeField ?? "doc_code";
	const lines: string[] = ["---"];
	if (input.code) {
		lines.push(`${codeKey}: ${serializeFrontmatterValue(input.code)}`);
	}
	lines.push(`title: ${serializeFrontmatterValue(input.title)}`);
	for (const [key, val] of Object.entries(input.attributes)) {
		if (key === codeKey || val === undefined || val === null || val === "") {
			continue;
		}
		lines.push(`${key}: ${serializeFrontmatterValue(val)}`);
	}
	if (input.summary && input.summary.trim().length > 0) {
		lines.push(`summary: ${serializeFrontmatterValue(input.summary.trim())}`);
	}
	lines.push("---", "");

	const trimmedBody = input.markdownBody.trim();
	if (trimmedBody.length > 0) {
		lines.push(trimmedBody, "");
	} else {
		lines.push(
			`# ${input.code ? `${input.code} · ` : ""}${input.title}`,
			"",
			input.summary?.trim() || input.title,
			"",
		);
	}
	return lines.join("\n");
}

/**
 * Parses YAML frontmatter and Markdown body from a local `.md` file without Node dependencies.
 */
export function parseAuthoringMarkdown(raw: string): {
	frontmatter: Record<string, string>;
	body: string;
} {
	const normalized = raw.replace(/\r\n/g, "\n");
	const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
	if (!match) {
		return { frontmatter: {}, body: normalized.trim() };
	}
	const frontmatter: Record<string, string> = {};
	for (const line of (match[1] ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const colonIdx = trimmed.indexOf(":");
		if (colonIdx <= 0) continue;
		const key = trimmed.slice(0, colonIdx).trim();
		let val = trimmed.slice(colonIdx + 1).trim();
		if (
			(val.startsWith('"') && val.endsWith('"')) ||
			(val.startsWith("'") && val.endsWith("'"))
		) {
			val = val.slice(1, -1);
		}
		frontmatter[key] = val;
	}
	return {
		frontmatter,
		body: (match[2] ?? "").trim(),
	};
}

/**
 * Domain-level portable Document & Note Authoring workbench service (`node:*`-free).
 */
export class DocumentAuthoringService {
	private syncPort?: IDocumentAuthoringSyncPort;
	private feedbackCatalog: FeedbackMessageCatalog;

	constructor(private readonly deps: DocumentAuthoringServiceDeps) {
		this.syncPort = deps.syncPort;
		this.feedbackCatalog = deps.feedbackCatalog ?? KO_DEFAULT_FEEDBACK_CATALOG;
	}

	setSyncPort(port: IDocumentAuthoringSyncPort | undefined): void {
		this.syncPort = port;
	}

	setFeedbackCatalog(catalog: FeedbackMessageCatalog): void {
		this.feedbackCatalog = catalog;
	}

	getSyncCapabilities(): AuthoringSyncCapabilities {
		return (
			this.syncPort?.getCapabilities() ?? {
				canWriteMarkdownFiles: false,
				canExportXlsx: false,
				canSyncGoogleSheets: false,
			}
		);
	}

	async getCatalog(options?: {
		tableIdentifier?: string;
	}): Promise<AuthoringCatalogResponse> {
		const [tablesPage, allRules] = await Promise.all([
			this.deps.tableRepository.findAll({ limit: 200 }),
			this.deps.keyIssuanceService.listRules(),
		]);

		const ruleByTable = new Map<string, (typeof allRules)[number]>();
		for (const rule of allRules) {
			if (rule.targetTable && !ruleByTable.has(rule.targetTable)) {
				ruleByTable.set(rule.targetTable, rule);
			}
		}

		const userTables = (tablesPage.nodes ?? []).filter(
			(t) => !isSystemInternalTable(t.identifier),
		);

		const tableSpecs: AuthoringTableSpec[] = [];
		const allItems: AuthoringItemSummary[] = [];

		const targetOptionsCache = new Map<string, AuthoringColumnOption[]>();
		const resolveTargetOptions = async (
			targetTableIdentifier: string,
		): Promise<AuthoringColumnOption[]> => {
			const cached = targetOptionsCache.get(targetTableIdentifier);
			if (cached) return cached;
			const targetTable = userTables.find(
				(t) => t.identifier === targetTableIdentifier,
			);
			if (!targetTable) {
				targetOptionsCache.set(targetTableIdentifier, []);
				return [];
			}
			const [targetAttrsPage, targetNodes] = await Promise.all([
				this.deps.attributeRepository.findByParentId(targetTable.id),
				this.deps.nodeRepository.findByTableId(targetTable.id, { limit: 200 }),
			]);
			const targetAttrs = targetAttrsPage.nodes ?? [];
			const targetRule = ruleByTable.get(targetTableIdentifier);
			const targetNodeIds = (targetNodes.nodes ?? []).map((n) => n.getId());
			const targetNAs =
				targetNodeIds.length > 0
					? await this.deps.nodeAttributeRepository.findByNodeIds(targetNodeIds)
					: [];
			const attrIdByIdent = new Map(
				targetAttrs.map((a) => [a.getId(), a.getIdentifier()] as const),
			);
			const naMap = new Map<string, Record<string, unknown>>();
			for (const na of targetNAs) {
				const rec = naMap.get(na.getNodeId()) ?? {};
				const ident = attrIdByIdent.get(na.getAttributeId());
				if (ident) rec[ident] = na.getParsedValue();
				naMap.set(na.getNodeId(), rec);
			}
			const opts: AuthoringColumnOption[] = (targetNodes.nodes ?? []).map(
				(n) => {
					const attrs = naMap.get(n.getId()) ?? {};
					const codeField = targetRule?.targetColumn;
					const code = codeField ? asTrimmedText(attrs[codeField]) : undefined;
					return {
						id: n.getId(),
						label: n.getTitle() ?? n.getContent(),
						...(code ? { code } : {}),
					};
				},
			);
			targetOptionsCache.set(targetTableIdentifier, opts);
			return opts;
		};

		const sortedTables = [...userTables].sort((a, b) => {
			const ra = ruleByTable.get(a.identifier);
			const rb = ruleByTable.get(b.identifier);
			const score = (rule: typeof ra) => {
				if (!rule) return 99;
				if (rule.archetype === "ATOMIC") return 0;
				if (rule.archetype === "DOWNSTREAM_ARRANGEMENT") return 1;
				if (rule.archetype === "REFERENCE_MASTER") return 2;
				return 3;
			};
			const diff = score(ra) - score(rb);
			return diff !== 0 ? diff : a.identifier.localeCompare(b.identifier);
		});

		const filterTable = options?.tableIdentifier?.trim();

		for (const table of sortedTables) {
			const [attrsPage, nodesPage] = await Promise.all([
				this.deps.attributeRepository.findByParentId(table.id),
				this.deps.nodeRepository.findByTableId(table.id, { limit: 200 }),
			]);
			const attrs = attrsPage.nodes ?? [];
			const rule = ruleByTable.get(table.identifier);
			const targetField = rule?.targetColumn ?? "";

			const columns: AuthoringColumnSpec[] = [];
			const attrIdentById = new Map<string, string>();
			let firstSlugIdent = "";

			for (const attr of attrs) {
				const ident = attr.getIdentifier();
				attrIdentById.set(attr.getId(), ident);
				const colCfg = extractColumnConfig(attr.getParsedMetadata());
				if (!firstSlugIdent && colCfg?.role === "slug") {
					firstSlugIdent = ident;
				}
				const refTarget = colCfg?.reference?.targetTable;
				const referenceOptions = refTarget
					? await resolveTargetOptions(refTarget)
					: undefined;
				columns.push({
					identifier: ident,
					name: attr.getName(),
					...(attr.getDescription() ? { description: attr.getDescription() } : {}),
					...(colCfg?.role ? { role: colCfg.role } : {}),
					isRequired: attr.getIsRequired(),
					...(colCfg?.defaultValue !== undefined
						? { defaultValue: colCfg.defaultValue }
						: {}),
					...(colCfg?.enumValues ? { enumValues: colCfg.enumValues } : {}),
					...(refTarget ? { referenceTarget: refTarget } : {}),
					...(referenceOptions ? { referenceOptions } : {}),
					isKeyField: ident === targetField || colCfg?.role === "slug",
				});
			}

			const effectiveCodeField = targetField || firstSlugIdent;
			const nodes = nodesPage.nodes ?? [];

			tableSpecs.push({
				id: table.id,
				identifier: table.identifier,
				description: table.description,
				...(rule?.targetColumn
					? {
							keyRule: {
								ruleCode: rule.ruleCode,
								archetype: rule.archetype,
								prefix: rule.prefix,
								targetField: rule.targetColumn,
								checkDigit: rule.checkDigit,
							},
						}
					: {}),
				columns,
				itemCount: nodes.length,
			});

			if (filterTable && table.identifier !== filterTable) {
				continue;
			}

			const nodeIds = nodes.map((n) => n.getId());
			const allNAs =
				nodeIds.length > 0
					? await this.deps.nodeAttributeRepository.findByNodeIds(nodeIds)
					: [];
			const attrValuesByNode = new Map<string, Record<string, unknown>>();
			for (const na of allNAs) {
				const rec = attrValuesByNode.get(na.getNodeId()) ?? {};
				const ident = attrIdentById.get(na.getAttributeId());
				if (ident) rec[ident] = na.getParsedValue();
				attrValuesByNode.set(na.getNodeId(), rec);
			}

			for (const node of nodes) {
				const attrsObj = attrValuesByNode.get(node.getId()) ?? {};
				const code = effectiveCodeField
					? asTrimmedText(attrsObj[effectiveCodeField])
					: "";
				const rawTitle = node.getTitle() ?? node.getContent();
				const displayTitle = stripLeadingCodePrefix(rawTitle, code);
				const links =
					code && this.syncPort ? this.syncPort.resolveLinks(code) : {};
				allItems.push({
					id: node.getId(),
					tableId: table.id,
					tableIdentifier: table.identifier,
					code,
					title: displayTitle || node.getContent(),
					summary: node.getContent(),
					attributes: attrsObj,
					links,
					createdAt: node.getCreatedAt().toISOString(),
					updatedAt: node.getUpdatedAt().toISOString(),
				});
			}
		}

		return {
			tables: tableSpecs,
			items: allItems,
			syncCapabilities: this.getSyncCapabilities(),
		};
	}

	async getItem(nodeId: string): Promise<AuthoringItemDetail> {
		const node = await this.deps.nodeRepository.findById(nodeId);
		if (!node) {
			throw new NotFoundException(`Document node '${nodeId}' not found`);
		}
		const table = await this.deps.tableRepository.findById(node.getTableId());
		if (!table) {
			throw new NotFoundException(
				`Parent table '${node.getTableId()}' not found`,
			);
		}
		const [attrsPage, nodeAttrs, rules] = await Promise.all([
			this.deps.attributeRepository.findByParentId(table.id),
			this.deps.nodeAttributeRepository.findByNodeId(node.getId()),
			this.deps.keyIssuanceService.listRules({ targetTable: table.identifier }),
		]);
		const attrs = attrsPage.nodes ?? [];

		const attrIdentById = new Map(
			attrs.map((a) => [a.getId(), a.getIdentifier()] as const),
		);
		const attrsObj: Record<string, unknown> = {};
		for (const na of nodeAttrs) {
			const ident = attrIdentById.get(na.getAttributeId());
			if (ident) attrsObj[ident] = na.getParsedValue();
		}

		let codeField = rules[0]?.targetColumn ?? "";
		if (!codeField) {
			for (const attr of attrs) {
				if (extractColumnConfig(attr.getParsedMetadata())?.role === "slug") {
					codeField = attr.getIdentifier();
					break;
				}
			}
		}
		const code = codeField ? asTrimmedText(attrsObj[codeField]) : "";
		const rawTitle = node.getTitle() ?? node.getContent();
		const displayTitle = stripLeadingCodePrefix(rawTitle, code);

		let markdownBody = (node.getDescription() ?? "").trim();
		if (!markdownBody && code && this.syncPort?.readMarkdownArtifact) {
			const diskRaw = await this.syncPort.readMarkdownArtifact(
				code,
				table.identifier,
			);
			if (diskRaw) {
				markdownBody = parseAuthoringMarkdown(diskRaw).body;
			}
		}
		if (!markdownBody) {
			markdownBody = `# ${code ? `${code} · ` : ""}${displayTitle}\n\n${node.getContent()}`;
		}

		const links =
			code && this.syncPort ? this.syncPort.resolveLinks(code) : {};

		return {
			id: node.getId(),
			tableId: table.id,
			tableIdentifier: table.identifier,
			code,
			title: displayTitle,
			summary: node.getContent(),
			markdownBody,
			attributes: attrsObj,
			links,
			createdAt: node.getCreatedAt().toISOString(),
			updatedAt: node.getUpdatedAt().toISOString(),
		};
	}

	async allocateKey(
		tableIdentifier: string,
		context?: { scopeKey?: string; idempotencyKey?: string },
	): Promise<{
		key: string;
		ruleCode: string;
		archetype: string;
		checkDigit: string;
		idempotentReplay: boolean;
	}> {
		const table =
			await this.deps.tableRepository.findByIdentifier(tableIdentifier);
		if (!table) {
			throw new NotFoundException(`Table '${tableIdentifier}' not found`);
		}
		const rules = await this.deps.keyIssuanceService.listRules({
			targetTable: tableIdentifier,
		});
		const rule = rules[0];
		if (!rule) {
			throw new ValidationException(
				`No @keyRule registered for table '${tableIdentifier}'`,
			);
		}
		const res = await this.deps.keyIssuanceService.allocateKey({
			ruleCode: rule.ruleCode,
			targetTable: tableIdentifier,
			targetColumn: rule.targetColumn ?? undefined,
			...(context?.scopeKey ? { domainKey: context.scopeKey } : {}),
			...(context?.idempotencyKey
				? { idempotencyKey: context.idempotencyKey }
				: {}),
			issuedBy: "authoring-workbench",
		});
		return {
			key: res.record.issuedKey,
			ruleCode: res.record.ruleCode,
			archetype: res.record.archetype,
			checkDigit: rule.checkDigit,
			idempotentReplay: res.idempotentReplay,
		};
	}

	async verifyKey(
		tableIdentifier: string,
		key: string,
	): Promise<{
		valid: boolean;
		key: string;
		ruleCode: string | null;
		issues: KeyDesignIssue[];
	}> {
		const rules = await this.deps.keyIssuanceService.listRules({
			targetTable: tableIdentifier,
		});
		const rule = rules[0];
		const res = await this.deps.keyIssuanceService.verifyKey({
			key,
			...(rule ? { ruleCode: rule.ruleCode, archetype: rule.archetype } : {}),
		});
		return {
			valid: res.valid,
			key: res.key,
			ruleCode: res.ruleCode,
			issues: res.issues,
		};
	}

	async saveDocument(
		input: SaveAuthoringDocumentInput,
	): Promise<SaveAuthoringDocumentResult> {
		const tableIdent = asTrimmedText(input.tableIdentifier);
		const rawTitle = asTrimmedText(input.title);
		if (!tableIdent) {
			throw new ValidationException("tableIdentifier is required");
		}

		const table = await this.deps.tableRepository.findByIdentifier(tableIdent);
		if (!table) {
			throw new NotFoundException(`Table '${tableIdent}' not found`);
		}

		const [tableAttrsPage, rules] = await Promise.all([
			this.deps.attributeRepository.findByParentId(table.id),
			this.deps.keyIssuanceService.listRules({ targetTable: tableIdent }),
		]);
		const tableAttrs = tableAttrsPage.nodes ?? [];
		const rule = rules[0];
		const allowedAttrSet = new Set(tableAttrs.map((a) => a.getIdentifier()));
		const activeCatalog = input.feedbackCatalog ?? this.feedbackCatalog;

		let codeField = rule?.targetColumn ?? "";
		if (!codeField) {
			for (const attr of tableAttrs) {
				if (extractColumnConfig(attr.getParsedMetadata())?.role === "slug") {
					codeField = attr.getIdentifier();
					break;
				}
			}
		}

		const incomingAttrs: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(input.attributes ?? {})) {
			if (allowedAttrSet.has(k) && v !== undefined && v !== null && v !== "") {
				incomingAttrs[k] = v;
			}
		}

		const isNewDocument = !input.id?.trim();
		let resolvedCode = asTrimmedText(
			input.code ?? (codeField ? incomingAttrs[codeField] : ""),
		);
		const needsAutoAllocation = Boolean(
			rule && AUTHORING_AUTO_SENTINELS.has(resolvedCode.toUpperCase()),
		);

		// Verify explicit non-AUTO keys before checking field completeness so key governance fails first.
		if (rule && resolvedCode && !needsAutoAllocation) {
			const verify = await this.deps.keyIssuanceService.verifyKey({
				key: resolvedCode,
				ruleCode: rule.ruleCode,
				archetype: rule.archetype,
			});
			if (!verify.valid) {
				const detail = verify.issues
					.map((i) => `${i.code}: ${i.message}`)
					.join("; ");
				throw new ValidationException(
					`Key '${resolvedCode}' rejected by ${rule.ruleCode} governance (${detail})`,
				);
			}
		}

		const feedbackFields: FeedbackFieldRule[] = [
			{
				field: "title",
				label: activeCatalog.fieldLabels?.title ?? "제목",
				kind: "text",
				required: true,
			},
			...fromAuthoringColumns(
				tableAttrs.map((attr) => {
					const ident = attr.getIdentifier();
					const colCfg = extractColumnConfig(attr.getParsedMetadata());
					return {
						identifier: ident,
						name: attr.getName(),
						description: attr.getDescription(),
						role: colCfg?.role,
						isRequired: attr.getIsRequired(),
						defaultValue: colCfg?.defaultValue,
						enumValues: colCfg?.enumValues,
						isKeyField: ident === codeField,
					};
				}),
				{ prefix: "attributes.", includeKeyField: false },
			),
		];

		// Validate title + attributes & apply schema defaults before allocating a sequence key so failed saves do not burn keys.
		const preflight = validateFeedback({
			fields: feedbackFields,
			values: {
				title: rawTitle,
				attributes: incomingAttrs,
			},
			isNew: isNewDocument,
			applyDefaults: true,
			catalog: activeCatalog,
			resourceLabel: tableIdent,
		});
		if (!preflight.valid) {
			throw new ValidationException(preflight.banner, {
				tableIdentifier: tableIdent,
				validationErrors: preflight.errors,
				feedbackReport: preflight,
			});
		}

		const normalizedAttrs = preflight.normalizedValues?.attributes;
		if (
			normalizedAttrs &&
			typeof normalizedAttrs === "object" &&
			!Array.isArray(normalizedAttrs)
		) {
			for (const [k, v] of Object.entries(
				normalizedAttrs as Record<string, unknown>,
			)) {
				if (allowedAttrSet.has(k) && v !== undefined && v !== null && v !== "") {
					incomingAttrs[k] = v;
				}
			}
		}

		let autoAllocated = false;
		if (needsAutoAllocation && rule) {
			const alloc = await this.allocateKey(tableIdent);
			resolvedCode = alloc.key;
			autoAllocated = true;
		}

		if (codeField && resolvedCode) {
			incomingAttrs[codeField] = resolvedCode;
		}

		const cleanTitle = stripLeadingCodePrefix(rawTitle, resolvedCode);
		const summary = asTrimmedText(input.summary) || cleanTitle;
		const storedTitle = resolvedCode
			? `${resolvedCode} · ${cleanTitle}`
			: cleanTitle;
		const markdownBody = (input.markdownBody ?? "").trim();

		let nodeId: string;
		try {
			if (!isNewDocument && input.id?.trim()) {
				const updated = await this.deps.updateNodeUseCase.execute(
					input.id.trim(),
					{
						tableId: table.id,
						tableIdentifier: table.identifier,
						title: storedTitle,
						content: summary,
						description: markdownBody,
						attributes: incomingAttrs,
					},
				);
				nodeId = updated.node.id;
			} else {
				const created = await this.deps.createNodeUseCase.execute({
					tableId: table.id,
					title: storedTitle,
					content: summary,
					description: markdownBody,
					attributes: incomingAttrs as Record<string, SafeJsonValue>,
				});
				nodeId = created.node.id;
			}
		} catch (error) {
			if (
				error instanceof ValidationException &&
				Array.isArray(error.context?.validationErrors)
			) {
				const normalized = normalizeErrorFeedback(error, {
					fields: feedbackFields,
					catalog: activeCatalog,
					resourceLabel: tableIdent,
				});
				throw new ValidationException(normalized.banner, {
					...error.context,
					validationErrors:
						normalized.errors.length > 0 ? normalized.errors : normalized.issues,
					feedbackReport: normalized,
				});
			}
			throw error;
		}

		let localPath: string | undefined;
		if (
			this.syncPort &&
			input.writeMarkdown !== false &&
			resolvedCode.length > 0
		) {
			const written = await this.syncPort.writeMarkdownArtifact({
				tableIdentifier: tableIdent,
				code: resolvedCode,
				title: cleanTitle,
				summary,
				markdownBody,
				attributes: incomingAttrs,
			});
			localPath = written.localPath;
		}

		const detail = await this.getItem(nodeId);
		return {
			item: detail,
			autoAllocated,
			...(localPath ? { localPath } : {}),
		};
	}

	async exportWorkbook(options?: {
		linkMode?: "auto" | "drive" | "local";
		outPath?: string;
	}): Promise<{
		ok: boolean;
		xlsxPath: string;
		linkMode: string;
		output?: Record<string, unknown>;
	}> {
		if (!this.syncPort) {
			throw new ValidationException(
				"Workbook export requires Node runtime sync adapter (unavailable in browser/worker embedded mode)",
			);
		}
		return this.syncPort.exportWorkbook(options);
	}

	async syncGateway(options: {
		mode: "xlsx" | "google-sheets";
		spreadsheetId?: string;
		xlsxPath?: string;
		linkMode?: "auto" | "drive" | "local";
	}): Promise<{ ok: boolean; output: Record<string, unknown> }> {
		if (!this.syncPort) {
			throw new ValidationException(
				"Spreadsheet gateway sync requires Node runtime sync adapter",
			);
		}
		return this.syncPort.syncGateway(options);
	}

	async verifyLiveSheet(
		spreadsheetId?: string,
	): Promise<{ ok: boolean; report: Record<string, unknown> }> {
		if (!this.syncPort) {
			throw new ValidationException(
				"Live sheet verification requires Node runtime sync adapter",
			);
		}
		const targetId =
			spreadsheetId?.trim() || this.syncPort.getCapabilities().defaultSpreadsheetId;
		if (!targetId) {
			throw new ValidationException("spreadsheetId is required for verification");
		}
		return this.syncPort.verifyLiveSheet(targetId);
	}
}
