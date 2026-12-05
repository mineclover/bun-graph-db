import { parseTypeSpecToSchemaOrThrow } from "../../core/schema/TypeSpecBidirectionalCodec.js";
import type { ColumnSemanticRole } from "../../domain/value-objects/ColumnConfig.js";

export interface DocLinksManifest {
	driveFolderId: string;
	driveFolderUrl: string;
	docsFolderId?: string;
	docsFolderUrl?: string;
	notesFolderId?: string;
	notesFolderUrl?: string;
	items: Record<
		string,
		{
			docId: string;
			url: string;
			title?: string;
			localPath?: string;
			folderId?: string;
		}
	>;
}

export interface TabPlacementSpec {
	name: string;
	index: number;
	hidden: boolean;
	tabColor: string;
}

export interface SystemTabProtectionSpec {
	title: string;
	label: string;
}

export interface NamedRangeBindingSpec {
	name: string;
	sheetKey: string;
	mappingKey: string;
}

export interface DataTabSpec {
	name: string;
	accentColor: string;
	colWidths: number[];
	rowHeightPx: number;
	monoCols: number[];
	centerCols: number[];
	trimRowCount: number;
	collapseCols?: { startIndex: number; endIndex: number };
	applyBasicFilter?: boolean;
}

export interface ConditionalBadgeRule {
	sheetName: string;
	colIndex: number;
	conditionType: "TEXT_EQ" | "TEXT_CONTAINS";
	matchValue: string;
	backgroundColor: string;
	foregroundColor: string;
	bold?: boolean;
}

export interface DataValidationRuleSpec {
	sheetName: string;
	colIndex: number;
	values: readonly string[];
	strict: boolean;
	showCustomUi: boolean;
}

export interface LinkColumnSpec {
	sheetName: string;
	colIndex: number;
	header: string;
	pkColIndex: number;
	placeholder: string;
	requiredPrefix?: string;
}

export interface DashboardLinkSpec {
	sheetName: string;
	rowIndex: number;
	colIndex: number;
	label: string;
	requiredPrefix?: string;
}

export interface DashboardVisibleColRangeSpec {
	sheetName: string;
	startCol: number;
	endCol: number;
}

export interface SpreadsheetContract {
	contractId: string;
	systemProtectPrefix: string;
	legacyTabRenames: ReadonlyArray<readonly [string, string]>;
	tabPlacements: readonly TabPlacementSpec[];
	systemTabProtections: readonly SystemTabProtectionSpec[];
	namedRangeBindings: readonly NamedRangeBindingSpec[];
	dataTabSpecs: readonly DataTabSpec[];
	conditionalBadgeRules: readonly ConditionalBadgeRule[];
	dataValidationRules: readonly DataValidationRuleSpec[];
	linkColumns: readonly LinkColumnSpec[];
	dashboardLinks: readonly DashboardLinkSpec[];
	dashboardVisibleColRange?: DashboardVisibleColRangeSpec;
	derivedEnums: Readonly<Record<string, readonly string[]>>;
}

export type ColumnLayerRole = "human" | "system";

export interface BadgeStyleSpec {
	matchValue: string;
	backgroundColor: string;
	foregroundColor: string;
	bold?: boolean;
	conditionType?: "TEXT_EQ" | "TEXT_CONTAINS";
}

export interface DeclarativeColumnInput {
	key: string;
	header: string;
	layer: ColumnLayerRole;
	widthPx?: number;
	mono?: boolean;
	center?: boolean;
	sourceTable?: string;
	sourceField?: string;
	badges?: readonly BadgeStyleSpec[];
	dropdown?: {
		strict?: boolean;
		showCustomUi?: boolean;
		values?: readonly string[];
	};
	link?: {
		pkColIndex: number;
		placeholder: string;
		requiredPrefix?: string;
	};
}

export interface DeclarativeDataTabInput {
	name: string;
	accentColor: string;
	hidden?: boolean;
	tabColor?: string;
	protectionLabel?: string;
	rowHeightPx?: number;
	trimRowCount?: number;
	applyBasicFilter?: boolean;
	columns: readonly DeclarativeColumnInput[];
}

export interface DeclarativeContractInput {
	contractId: string;
	systemProtectPrefix?: string;
	legacyTabRenames?: ReadonlyArray<readonly [string, string]>;
	frontTabs?: readonly Omit<TabPlacementSpec, "index">[];
	dataTabs: readonly DeclarativeDataTabInput[];
	namedRangeBindings: readonly NamedRangeBindingSpec[];
	dashboardLinks?: readonly DashboardLinkSpec[];
	dashboardVisibleColRange?: DashboardVisibleColRangeSpec;
}

const DEFAULT_WIDTH_BY_ROLE: Readonly<Record<ColumnSemanticRole, number>> = {
	slug: 140,
	title: 200,
	category: 110,
	status: 95,
	summary: 280,
	reference: 160,
	metric: 85,
	tag: 165,
	priority: 100,
	owner: 140,
	date: 120,
	body: 320,
	embedding: 160,
	custom: 150,
};

function defaultWidthForRole(role?: ColumnSemanticRole): number {
	if (!role) return 150;
	return DEFAULT_WIDTH_BY_ROLE[role] ?? 150;
}

function defaultMonoForRole(role?: ColumnSemanticRole): boolean {
	return role === "slug" || role === "tag";
}

function defaultCenterForRole(role?: ColumnSemanticRole): boolean {
	return (
		role === "slug" ||
		role === "status" ||
		role === "category" ||
		role === "metric"
	);
}

/**
 * Derives a unified, fail-closed `SpreadsheetContract` from a TypeSpec SSOT source
 * combined with declarative human/system layer tab layouts.
 */
export function deriveSpreadsheetContractFromTypeSpec(
	tspSource: string,
	input: DeclarativeContractInput,
): SpreadsheetContract {
	const bundle = parseTypeSpecToSchemaOrThrow(tspSource);

	const attrMetaByKey = new Map<
		string,
		{ role?: ColumnSemanticRole; enumValues?: readonly string[] }
	>();
	const derivedEnums: Record<string, readonly string[]> = {};

	for (const table of bundle.blueprint?.tables ?? []) {
		for (const attr of table.attributes ?? []) {
			const fieldKey = `${table.identifier}.${attr.identifier}`;
			const enumValues = attr.options?.enumValues
				? ([...attr.options.enumValues] as const)
				: undefined;
			attrMetaByKey.set(fieldKey, {
				...(attr.options?.role ? { role: attr.options.role } : {}),
				...(enumValues ? { enumValues } : {}),
			});
			if (enumValues && enumValues.length > 0) {
				derivedEnums[fieldKey] = enumValues;
			}
		}
	}

	const dataTabSpecs: DataTabSpec[] = [];
	const conditionalBadgeRules: ConditionalBadgeRule[] = [];
	const dataValidationRules: DataValidationRuleSpec[] = [];
	const linkColumns: LinkColumnSpec[] = [];
	const systemTabProtections: SystemTabProtectionSpec[] = [];
	const rawPlacements: Array<Omit<TabPlacementSpec, "index">> = [
		...(input.frontTabs ?? []),
	];

	for (const tab of input.dataTabs) {
		const isHidden = Boolean(tab.hidden);
		if (tab.columns.length === 0) {
			throw new Error(`Data tab '${tab.name}' must define at least one column`);
		}

		let seenSystemCol = false;
		let firstSystemIdx: number | undefined;
		const colWidths: number[] = [];
		const monoCols: number[] = [];
		const centerCols: number[] = [];

		for (let colIdx = 0; colIdx < tab.columns.length; colIdx += 1) {
			const col = tab.columns[colIdx];
			if (!col) continue;

			if (!isHidden) {
				if (col.layer === "system") {
					if (!seenSystemCol) {
						seenSystemCol = true;
						firstSystemIdx = colIdx;
					}
				} else if (seenSystemCol) {
					throw new Error(
						`Tab '${tab.name}' column '${col.key}' (${col.header}) is declared as 'human' after a 'system' column. Keep human columns contiguous on the left.`,
					);
				}
			}

			const tspKey =
				col.sourceTable && col.sourceField
					? `${col.sourceTable}.${col.sourceField}`
					: undefined;
			const tspMeta = tspKey ? attrMetaByKey.get(tspKey) : undefined;
			if (tspKey && !tspMeta) {
				throw new Error(
					`Tab '${tab.name}' column '${col.key}' references unknown TypeSpec field '${tspKey}'`,
				);
			}

			colWidths.push(col.widthPx ?? defaultWidthForRole(tspMeta?.role));
			const isMono = col.mono ?? defaultMonoForRole(tspMeta?.role);
			const isCenter = col.center ?? defaultCenterForRole(tspMeta?.role);
			if (isMono) monoCols.push(colIdx);
			if (isCenter) centerCols.push(colIdx);

			for (const badge of col.badges ?? []) {
				conditionalBadgeRules.push({
					sheetName: tab.name,
					colIndex: colIdx,
					conditionType: badge.conditionType ?? "TEXT_EQ",
					matchValue: badge.matchValue,
					backgroundColor: badge.backgroundColor,
					foregroundColor: badge.foregroundColor,
					...(badge.bold !== undefined ? { bold: badge.bold } : {}),
				});
			}

			if (col.dropdown) {
				const dropdownValues = col.dropdown.values ?? tspMeta?.enumValues;
				if (!dropdownValues || dropdownValues.length === 0) {
					throw new Error(
						`Tab '${tab.name}' column '${col.key}' requested dropdown validation without explicit values or TypeSpec enumValues`,
					);
				}
				dataValidationRules.push({
					sheetName: tab.name,
					colIndex: colIdx,
					values: dropdownValues,
					strict: col.dropdown.strict ?? false,
					showCustomUi: col.dropdown.showCustomUi ?? true,
				});
			}

			if (col.link) {
				linkColumns.push({
					sheetName: tab.name,
					colIndex: colIdx,
					header: col.header,
					pkColIndex: col.link.pkColIndex,
					placeholder: col.link.placeholder,
					...(col.link.requiredPrefix
						? { requiredPrefix: col.link.requiredPrefix }
						: {}),
				});
			}
		}

		const collapseCols =
			!isHidden && firstSystemIdx !== undefined
				? { startIndex: firstSystemIdx, endIndex: tab.columns.length }
				: undefined;

		dataTabSpecs.push({
			name: tab.name,
			accentColor: tab.accentColor,
			colWidths,
			rowHeightPx: tab.rowHeightPx ?? 44,
			monoCols,
			centerCols,
			trimRowCount: tab.trimRowCount ?? 60,
			...(collapseCols ? { collapseCols } : {}),
			...(tab.applyBasicFilter !== undefined
				? { applyBasicFilter: tab.applyBasicFilter }
				: {}),
		});

		rawPlacements.push({
			name: tab.name,
			hidden: isHidden,
			tabColor: tab.tabColor ?? tab.accentColor,
		});

		if (isHidden) {
			systemTabProtections.push({
				title: tab.name,
				label: tab.protectionLabel ?? tab.name,
			});
		}
	}

	const orderedVisible = rawPlacements.filter((t) => !t.hidden);
	const orderedHidden = rawPlacements.filter((t) => t.hidden);
	const tabPlacements: TabPlacementSpec[] = [
		...orderedVisible,
		...orderedHidden,
	].map((tab, idx) => ({
		...tab,
		index: idx,
	}));

	const contract: SpreadsheetContract = {
		contractId: input.contractId,
		systemProtectPrefix: input.systemProtectPrefix ?? "[System Layer]",
		legacyTabRenames: input.legacyTabRenames ?? [],
		tabPlacements,
		systemTabProtections,
		namedRangeBindings: input.namedRangeBindings,
		dataTabSpecs,
		conditionalBadgeRules,
		dataValidationRules,
		linkColumns,
		dashboardLinks: input.dashboardLinks ?? [],
		...(input.dashboardVisibleColRange
			? { dashboardVisibleColRange: input.dashboardVisibleColRange }
			: {}),
		derivedEnums,
	};

	validateSpreadsheetContract(contract);
	return contract;
}

/**
 * Validates structural invariants of a `SpreadsheetContract` fail-closed.
 */
export function validateSpreadsheetContract(
	contract: SpreadsheetContract,
): void {
	if (contract.tabPlacements.length === 0) {
		throw new Error("SpreadsheetContract must define at least one tab");
	}
	const seenTabNames = new Set<string>();
	let visibleTabCount = 0;
	for (let i = 0; i < contract.tabPlacements.length; i += 1) {
		const placement = contract.tabPlacements[i];
		if (!placement) continue;
		if (seenTabNames.has(placement.name)) {
			throw new Error(`Duplicate tab name '${placement.name}' in contract`);
		}
		seenTabNames.add(placement.name);
		if (placement.index !== i) {
			throw new Error(
				`Tab '${placement.name}' index expected ${i}, got ${placement.index}`,
			);
		}
		if (!placement.hidden) visibleTabCount += 1;
	}
	if (visibleTabCount === 0) {
		throw new Error("SpreadsheetContract must expose at least one visible tab");
	}

	const specByName = new Map<string, DataTabSpec>();
	for (const spec of contract.dataTabSpecs) {
		if (!seenTabNames.has(spec.name)) {
			throw new Error(
				`DataTabSpec '${spec.name}' is missing from tabPlacements`,
			);
		}
		specByName.set(spec.name, spec);
		const width = spec.colWidths.length;
		if (spec.collapseCols) {
			if (
				spec.collapseCols.startIndex < 0 ||
				spec.collapseCols.endIndex > width ||
				spec.collapseCols.startIndex >= spec.collapseCols.endIndex
			) {
				throw new Error(
					`Invalid collapseCols range [${spec.collapseCols.startIndex}..${spec.collapseCols.endIndex}) for tab '${spec.name}' (width=${width})`,
				);
			}
		}
		for (const col of spec.monoCols) {
			if (col < 0 || col >= width) {
				throw new Error(
					`monoCols index ${col} out of bounds on tab '${spec.name}' (width=${width})`,
				);
			}
		}
		for (const col of spec.centerCols) {
			if (col < 0 || col >= width) {
				throw new Error(
					`centerCols index ${col} out of bounds on tab '${spec.name}' (width=${width})`,
				);
			}
		}
	}

	for (const rule of contract.conditionalBadgeRules) {
		const spec = specByName.get(rule.sheetName);
		if (!spec) {
			throw new Error(
				`ConditionalBadgeRule references unknown tab '${rule.sheetName}'`,
			);
		}
		if (rule.colIndex < 0 || rule.colIndex >= spec.colWidths.length) {
			throw new Error(
				`ConditionalBadgeRule colIndex ${rule.colIndex} out of bounds on '${rule.sheetName}'`,
			);
		}
	}

	for (const rule of contract.dataValidationRules) {
		const spec = specByName.get(rule.sheetName);
		if (!spec) {
			throw new Error(
				`DataValidationRule references unknown tab '${rule.sheetName}'`,
			);
		}
		if (rule.colIndex < 0 || rule.colIndex >= spec.colWidths.length) {
			throw new Error(
				`DataValidationRule colIndex ${rule.colIndex} out of bounds on '${rule.sheetName}'`,
			);
		}
		if (rule.values.length === 0) {
			throw new Error(
				`DataValidationRule on '${rule.sheetName}' col ${rule.colIndex} must have at least one value`,
			);
		}
	}

	for (const linkCol of contract.linkColumns) {
		const spec = specByName.get(linkCol.sheetName);
		if (!spec) {
			throw new Error(
				`LinkColumnSpec references unknown tab '${linkCol.sheetName}'`,
			);
		}
		if (linkCol.colIndex < 0 || linkCol.colIndex >= spec.colWidths.length) {
			throw new Error(
				`LinkColumnSpec colIndex ${linkCol.colIndex} out of bounds on '${linkCol.sheetName}'`,
			);
		}
		if (spec.collapseCols && linkCol.colIndex >= spec.collapseCols.startIndex) {
			throw new Error(
				`LinkColumnSpec '${linkCol.sheetName}!${colIndexToA1(linkCol.colIndex)}' (${linkCol.header}) cannot reside inside collapsed system columns [${spec.collapseCols.startIndex}..${spec.collapseCols.endIndex})`,
			);
		}
	}
}

export function colIndexToA1(colIndex: number): string {
	if (!Number.isInteger(colIndex) || colIndex < 0) {
		throw new RangeError(
			`Column index must be a non-negative integer, got ${colIndex}`,
		);
	}
	let current = colIndex;
	let out = "";
	while (current >= 0) {
		out = String.fromCharCode(65 + (current % 26)) + out;
		current = Math.floor(current / 26) - 1;
	}
	return out;
}

export function assertNotPkMappingKey(
	registry: {
		sheets: Array<{ sheetKey: string; pkField?: string }>;
		fields: Array<{ mappingKey: string; sheetKey: string; field: string }>;
	},
	sheetKey: string,
	mappingKey: string,
): void {
	const sheetDef = registry.sheets.find((s) => s.sheetKey === sheetKey);
	if (!sheetDef) {
		throw new Error(`Sheet '${sheetKey}' not found in mapping registry`);
	}
	const entry = registry.fields.find(
		(f) => f.sheetKey === sheetKey && f.mappingKey === mappingKey,
	);
	if (!entry) {
		throw new Error(
			`Mapping key '${mappingKey}' not found for sheet '${sheetKey}'`,
		);
	}
	if (sheetDef.pkField && entry.field === sheetDef.pkField) {
		throw new Error(
			`Refusing targeted mutation on primary key mapping '${mappingKey}' (pkField '${sheetDef.pkField}')`,
		);
	}
}
