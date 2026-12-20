import { readFileSync } from "node:fs";
import type {
	DataTabSpec,
	SpreadsheetContract,
} from "./SpreadsheetContract.js";

export interface RgbColor {
	red: number;
	green: number;
	blue: number;
	alpha?: number;
}

export interface SheetBorder {
	style:
		| "DOTTED"
		| "DASHED"
		| "SOLID"
		| "SOLID_MEDIUM"
		| "SOLID_THICK"
		| "DOUBLE"
		| "NONE";
	color?: RgbColor;
}

export interface SpreadsheetSheetMeta {
	sheetId?: number;
	title?: string;
	rowCount?: number;
	columnCount?: number;
}

export interface GridCellSnapshot {
	formattedValue?: string;
	hyperlink?: string;
}

export interface ColumnVisibilitySnapshotEntry {
	pixelSize?: number;
	hiddenByUser?: boolean;
	hiddenByFilter?: boolean;
}

export interface GridSheetSnapshot {
	columnMetadata?: ColumnVisibilitySnapshotEntry[];
	rowData?: Array<{
		values?: GridCellSnapshot[];
	}>;
}

export interface RawSheetsGetResponse {
	data: {
		sheets?: Array<{
			properties?: {
				sheetId?: number;
				title?: string;
				index?: number;
				hidden?: boolean;
				gridProperties?: {
					rowCount?: number;
					columnCount?: number;
				};
			};
			columnGroups?: Array<{
				range?: {
					dimension?: string;
					startIndex?: number;
					endIndex?: number;
				};
				collapsed?: boolean;
				depth?: number;
			}>;
			charts?: Array<{
				chartId?: number;
			}>;
			conditionalFormats?: Array<Record<string, unknown>>;
			data?: GridSheetSnapshot[];
		}>;
	};
}

export interface UnifiedTableCell {
	value: string | number | boolean | null;
	formula?: string;
	style?: Record<string, unknown>;
	note?: string;
	isHeader?: boolean;
	colspan?: number;
	rowspan?: number;
}

export interface UnifiedTableRow {
	cells: UnifiedTableCell[];
	style?: Record<string, unknown>;
}

export interface UnifiedTable {
	rows: UnifiedTableRow[];
	merges?: Array<{
		start: { row: number; col: number };
		end: { row: number; col: number };
	}>;
	sheetName?: string;
}

export interface UnifiedWorkbook {
	sheets: Record<string, UnifiedTable>;
	activeSheet?: string;
}

export interface SheetMappingRegistry {
	schemaVersion: string;
	registryId: string;
	sheets: Array<{
		sheetKey: string;
		sheetName: string;
		headerRowIndex?: number;
		dataStartRowIndex?: number;
		pkField?: string;
	}>;
	fields: Array<{
		mappingKey: string;
		sheetKey: string;
		field: string;
		header: string;
		headerAliases?: string[];
		fallbackColumnIndex?: number;
	}>;
}

export interface SheetRowOverlayPatch {
	rowIndex: number;
	cells?: Array<{
		colIndex: number;
		value?: string | number | boolean | null;
		formula?: string;
		style?: Record<string, unknown>;
		note?: string;
	}>;
}

export interface TargetedEditPlan {
	ok: boolean;
	targetCount: number;
	patchCount: number;
	targets: Array<{
		a1: string;
		rowIndex: number;
		colIndex: number;
		mappingKey?: string;
		currentValue: string | number | boolean | null;
	}>;
	patches: SheetRowOverlayPatch[];
	issues: Array<{ code: string; message: string }>;
}

export interface TfgBridgeModule {
	readXlsxWorkbook(buffer: Uint8Array): UnifiedWorkbook;
	parseMappingRegistryFromTable(table: UnifiedTable): {
		ok: boolean;
		registry?: SheetMappingRegistry;
		issues: Array<{ code: string; message: string }>;
	};
	auditMappingRegistryAgainstTable(
		table: UnifiedTable,
		registry: SheetMappingRegistry,
		options?: { sheetKey?: string; headerRowIndex?: number },
	): {
		ok: boolean;
		sheetKey: string;
		alignedCount: number;
		driftedCount: number;
		missingCount: number;
		issues: Array<{ code: string; message: string }>;
	};
	resolveMappedHeaderColumn(
		headers: readonly string[],
		entry: SheetMappingRegistry["fields"][number],
	): { colIndex: number; resolvedHeader: string; status: string } | null;
	planTargetedCellEdits(
		table: UnifiedTable,
		edits: Array<{
			target: {
				kind: "by-mapping";
				mappingKey: string;
				pkValue: string;
				cardinality: "exactly-one";
				mergeSafety: "fail-on-merged-member";
				formulaGuard: "fail-on-formula";
			};
			value: string | number | boolean | null;
		}>,
		options: { registry: SheetMappingRegistry; sheetKey: string },
	): TargetedEditPlan;
	inspectFormulaInventory(
		source: UnifiedTable,
		options?: { sheetName?: string },
	): {
		formulaCellCount: number;
		errorCellCount: number;
		errors: Array<{ a1: string; formula: string; errorCode?: string }>;
	};
}

export interface NamedRangeRecord {
	namedRangeId: string;
	name: string;
	range?: {
		sheetId?: number;
		startRowIndex?: number;
		endRowIndex?: number;
		startColumnIndex?: number;
		endColumnIndex?: number;
	};
}

export interface ProtectedRangeRecord {
	protectedRangeId: number;
	sheetId: number;
	sheetTitle: string;
	description?: string;
	warningOnly: boolean;
}

export interface SheetsServiceLike {
	sheets?: {
		spreadsheets: {
			get(args: {
				spreadsheetId: string;
				fields: string;
				includeGridData?: boolean;
				ranges?: string[];
			}): Promise<RawSheetsGetResponse>;
		};
	};
	invalidateMetaCache(spreadsheetId?: string): void;
	getSpreadsheetInfo(spreadsheetId: string): Promise<{
		id: string;
		title?: string;
		sheets: SpreadsheetSheetMeta[];
	}>;
	addSheet(
		spreadsheetId: string,
		title: string,
		options?: { rowCount?: number; columnCount?: number; index?: number },
	): Promise<{ sheetId?: number }>;
	renameSheet(
		spreadsheetId: string,
		sheetName: string,
		newTitle: string,
	): Promise<unknown>;
	setTabColor(
		spreadsheetId: string,
		sheetName: string,
		colorHex?: string,
	): Promise<unknown>;
	readRange(
		spreadsheetId: string,
		range: string,
	): Promise<{ values: unknown[][] }>;
	writeRange(
		spreadsheetId: string,
		range: string,
		values: Array<Array<string | number | boolean | null>>,
		options?: { valueInputOption?: "USER_ENTERED" | "RAW" },
	): Promise<{ updatedCells?: number }>;
	clearRange(spreadsheetId: string, range: string): Promise<unknown>;
	unmergeCells(spreadsheetId: string, range: string): Promise<unknown>;
	freeze(
		spreadsheetId: string,
		sheetName: string,
		opts: { rows?: number; columns?: number },
	): Promise<unknown>;
	clearDimensionGroups(
		spreadsheetId: string,
		sheetName: string,
		options?: { dimension?: "ROWS" | "COLUMNS"; minDepth?: number },
	): Promise<number>;
	setDimensionGroup(
		spreadsheetId: string,
		sheetName: string,
		range: {
			sheetId?: number;
			dimension: "ROWS" | "COLUMNS";
			startIndex: number;
			endIndex: number;
		},
		options?: { collapsed?: boolean; depth?: number },
	): Promise<void>;
	listNamedRanges(spreadsheetId: string): Promise<NamedRangeRecord[]>;
	listProtectedRanges(spreadsheetId: string): Promise<ProtectedRangeRecord[]>;
	setBasicFilter(spreadsheetId: string, range: string): Promise<unknown>;
	clearBasicFilter(spreadsheetId: string, sheetName: string): Promise<unknown>;
	executeBatchRequests(
		spreadsheetId: string,
		requests: Array<Record<string, unknown>>,
	): Promise<unknown>;
}

export interface UnifiedTableBridgeModule {
	readSheetAsUnifiedTable(
		sheetsService: SheetsServiceLike,
		spreadsheetId: string,
		rangeOrSheetName: string,
	): Promise<{ table: UnifiedTable; sheetId: number; spreadsheetId: string }>;
	applyUnifiedTableOverlayToSheet(
		sheetsService: SheetsServiceLike,
		spreadsheetId: string,
		sheetName: string,
		patchesOrTable: UnifiedTable | readonly SheetRowOverlayPatch[],
		options?: {
			writeValues?: boolean;
			writeStyles?: boolean;
			writeNotes?: boolean;
			writeMerges?: boolean;
		},
	): Promise<{
		spreadsheetId: string;
		sheetName: string;
		sheetId: number;
		appliedRequests: number;
	}>;
}

export function hexToRgb(colorHex: string): RgbColor {
	const clean = colorHex.replace(/^#/, "").trim();
	const expanded =
		clean.length === 3
			? clean
					.split("")
					.map((ch) => `${ch}${ch}`)
					.join("")
			: clean;
	return {
		red: Number.parseInt(expanded.slice(0, 2), 16) / 255,
		green: Number.parseInt(expanded.slice(2, 4), 16) / 255,
		blue: Number.parseInt(expanded.slice(4, 6), 16) / 255,
	};
}

export function gridRange(
	sheetId: number,
	startRowIndex: number,
	endRowIndex: number,
	startColumnIndex: number,
	endColumnIndex: number,
): Record<string, number> {
	return {
		sheetId,
		startRowIndex,
		endRowIndex,
		startColumnIndex,
		endColumnIndex,
	};
}

export function mergeAllReq(
	sheetId: number,
	startRow: number,
	endRow: number,
	startCol: number,
	endCol: number,
): Record<string, unknown> {
	return {
		mergeCells: {
			range: gridRange(sheetId, startRow, endRow, startCol, endCol),
			mergeType: "MERGE_ALL",
		},
	};
}

export function repeatCellReq(
	sheetId: number,
	startRow: number,
	endRow: number,
	startCol: number,
	endCol: number,
	userEnteredFormat: Record<string, unknown>,
	fields: string,
): Record<string, unknown> {
	return {
		repeatCell: {
			range: gridRange(sheetId, startRow, endRow, startCol, endCol),
			cell: { userEnteredFormat },
			fields,
		},
	};
}

export function updateBordersReq(
	sheetId: number,
	startRow: number,
	endRow: number,
	startCol: number,
	endCol: number,
	borders: {
		top?: SheetBorder;
		bottom?: SheetBorder;
		left?: SheetBorder;
		right?: SheetBorder;
		innerHorizontal?: SheetBorder;
		innerVertical?: SheetBorder;
	},
): Record<string, unknown> {
	return {
		updateBorders: {
			range: gridRange(sheetId, startRow, endRow, startCol, endCol),
			...borders,
		},
	};
}

export function unhideColumnsReq(
	sheetId: number,
	startIndex: number,
	endIndex: number,
): Record<string, unknown> {
	return {
		updateDimensionProperties: {
			range: {
				sheetId,
				dimension: "COLUMNS",
				startIndex,
				endIndex,
			},
			properties: { hiddenByUser: false },
			fields: "hiddenByUser",
		},
	};
}

export function colWidthReqs(
	sheetId: number,
	widthsPx: readonly number[],
): Array<Record<string, unknown>> {
	return widthsPx.map((pixelSize, col) => ({
		updateDimensionProperties: {
			range: {
				sheetId,
				dimension: "COLUMNS",
				startIndex: col,
				endIndex: col + 1,
			},
			properties: { pixelSize },
			fields: "pixelSize",
		},
	}));
}

export function rowHeightReq(
	sheetId: number,
	startRow: number,
	endRow: number,
	pixelSize: number,
): Record<string, unknown> {
	return {
		updateDimensionProperties: {
			range: {
				sheetId,
				dimension: "ROWS",
				startIndex: startRow,
				endIndex: endRow,
			},
			properties: { pixelSize },
			fields: "pixelSize",
		},
	};
}

function colIndexToA1Local(colIndex: number): string {
	let current = colIndex;
	let out = "";
	while (current >= 0) {
		out = String.fromCharCode(65 + (current % 26)) + out;
		current = Math.floor(current / 26) - 1;
	}
	return out;
}

/**
 * Migrates legacy tab titles, ensures every tab in the contract exists,
 * orders tabs with visible human sheets first, and configures visibility & tab colors.
 */
export async function migrateAndOrderTabs(
	sheetsService: SheetsServiceLike,
	spreadsheetId: string,
	contract: SpreadsheetContract,
): Promise<{
	sheetIdByTitle: Map<string, number>;
	sheetMetaByTitle: Map<string, SpreadsheetSheetMeta>;
}> {
	let info = await sheetsService.getSpreadsheetInfo(spreadsheetId);
	const existingTitles = new Set(
		info.sheets.map((s) => s.title).filter((t): t is string => Boolean(t)),
	);

	for (const [oldTitle, newTitle] of contract.legacyTabRenames) {
		if (existingTitles.has(oldTitle) && !existingTitles.has(newTitle)) {
			await sheetsService.renameSheet(spreadsheetId, oldTitle, newTitle);
			existingTitles.delete(oldTitle);
			existingTitles.add(newTitle);
		}
	}

	for (const placement of contract.tabPlacements) {
		if (!existingTitles.has(placement.name)) {
			await sheetsService.addSheet(spreadsheetId, placement.name, {
				rowCount: 40,
				columnCount: 8,
			});
			existingTitles.add(placement.name);
		}
	}

	sheetsService.invalidateMetaCache(spreadsheetId);
	info = await sheetsService.getSpreadsheetInfo(spreadsheetId);

	const sheetIdByTitle = new Map<string, number>();
	const sheetMetaByTitle = new Map<string, SpreadsheetSheetMeta>();
	for (const s of info.sheets) {
		if (s.title && s.sheetId !== undefined) {
			sheetIdByTitle.set(s.title, s.sheetId);
			sheetMetaByTitle.set(s.title, s);
		}
	}

	// Process visible tabs before hidden tabs so Google Sheets never rejects hiding the last visible sheet
	const visibleFirst = [...contract.tabPlacements].sort(
		(a, b) => Number(a.hidden) - Number(b.hidden),
	);
	const propReqs: Array<Record<string, unknown>> = [];
	for (const spec of visibleFirst) {
		const sid = sheetIdByTitle.get(spec.name);
		if (sid === undefined) continue;
		propReqs.push({
			updateSheetProperties: {
				properties: {
					sheetId: sid,
					index: spec.index,
					hidden: spec.hidden,
					tabColorStyle: { rgbColor: hexToRgb(spec.tabColor) },
				},
				fields: "index,hidden,tabColorStyle",
			},
		});
	}
	if (propReqs.length > 0) {
		await sheetsService.executeBatchRequests(spreadsheetId, propReqs);
	}

	return { sheetIdByTitle, sheetMetaByTitle };
}

/**
 * Pushes values, inline styles, notes, and merges from a local `.xlsx` file to every `DataTabSpec`.
 */
export async function syncTabsFromXlsx(
	sheetsService: SheetsServiceLike,
	bridge: UnifiedTableBridgeModule,
	tfg: TfgBridgeModule,
	spreadsheetId: string,
	xlsxPath: string,
	sheetMetaByTitle: Map<string, SpreadsheetSheetMeta>,
	contract: SpreadsheetContract,
): Promise<Array<{ sheet: string; appliedRequests: number }>> {
	const bytes = new Uint8Array(readFileSync(xlsxPath));
	const workbook = tfg.readXlsxWorkbook(bytes);
	const results: Array<{ sheet: string; appliedRequests: number }> = [];

	for (const spec of contract.dataTabSpecs) {
		const table = workbook.sheets[spec.name];
		const meta = sheetMetaByTitle.get(spec.name);
		const sheetId = meta?.sheetId;
		if (!table || sheetId === undefined) continue;

		if (spec.applyBasicFilter) {
			try {
				await sheetsService.clearBasicFilter(spreadsheetId, spec.name);
			} catch {
				// Ignore if no filter is active
			}
		}

		const tableMaxCols = table.rows.reduce(
			(max, row) => Math.max(max, row.cells.length),
			0,
		);
		const targetRowCount = Math.max(table.rows.length + 20, spec.trimRowCount);
		const targetColCount = Math.max(spec.colWidths.length, tableMaxCols);
		const existingRowCount = Math.max(meta?.rowCount ?? 0, targetRowCount);
		const existingColCount = Math.max(meta?.columnCount ?? 0, targetColCount);

		await sheetsService.executeBatchRequests(spreadsheetId, [
			{
				updateSheetProperties: {
					properties: {
						sheetId,
						gridProperties: {
							rowCount: existingRowCount,
							columnCount: existingColCount,
						},
					},
					fields: "gridProperties.rowCount,gridProperties.columnCount",
				},
			},
			{
				unmergeCells: {
					range: gridRange(sheetId, 0, existingRowCount, 0, existingColCount),
				},
			},
			repeatCellReq(
				sheetId,
				0,
				existingRowCount,
				0,
				existingColCount,
				{},
				"userEnteredValue,userEnteredFormat,note,dataValidation",
			),
		]);

		const overlayRes = await bridge.applyUnifiedTableOverlayToSheet(
			sheetsService,
			spreadsheetId,
			spec.name,
			table,
			{
				writeValues: true,
				writeStyles: true,
				writeNotes: true,
				writeMerges: true,
			},
		);
		results.push({
			sheet: spec.name,
			appliedRequests: overlayRes.appliedRequests,
		});
	}

	return results;
}

/**
 * Audits live tabs against `_SheetMappings` and idempotently rebinds open-ended Named Ranges.
 */
export async function resolveAndSyncNamedRanges(
	sheetsService: SheetsServiceLike,
	bridge: UnifiedTableBridgeModule,
	tfg: TfgBridgeModule,
	spreadsheetId: string,
	sheetIdByTitle: Map<string, number>,
	contract: SpreadsheetContract,
): Promise<{
	registryId: string;
	audits: Array<{
		sheetKey: string;
		ok: boolean;
		alignedCount: number;
		driftedCount: number;
		missingCount: number;
	}>;
	namedRangesSynced: Array<{
		name: string;
		sheetName: string;
		colIndex: number;
		startRowIndex: number;
	}>;
}> {
	const mappingRes = await bridge.readSheetAsUnifiedTable(
		sheetsService,
		spreadsheetId,
		"_SheetMappings",
	);
	const parsed = tfg.parseMappingRegistryFromTable(mappingRes.table);
	if (!parsed.ok || !parsed.registry) {
		throw new Error(
			`Failed parsing live _SheetMappings registry: ${JSON.stringify(parsed.issues)}`,
		);
	}
	const registry = parsed.registry;

	const headerCache = new Map<string, string[]>();
	const sheetDefByKey = new Map(
		registry.sheets.map((s) => [s.sheetKey, s] as const),
	);
	const audits: Array<{
		sheetKey: string;
		ok: boolean;
		alignedCount: number;
		driftedCount: number;
		missingCount: number;
	}> = [];

	for (const sheetDef of registry.sheets) {
		const live = await bridge.readSheetAsUnifiedTable(
			sheetsService,
			spreadsheetId,
			sheetDef.sheetName,
		);
		const headerIdx = sheetDef.headerRowIndex ?? 0;
		const audit = tfg.auditMappingRegistryAgainstTable(live.table, registry, {
			sheetKey: sheetDef.sheetKey,
			headerRowIndex: headerIdx,
		});
		audits.push({
			sheetKey: sheetDef.sheetKey,
			ok: audit.ok,
			alignedCount: audit.alignedCount,
			driftedCount: audit.driftedCount,
			missingCount: audit.missingCount,
		});
		if (!audit.ok || audit.missingCount > 0 || audit.driftedCount > 0) {
			throw new Error(
				`Mapping audit failed for '${sheetDef.sheetKey}': ${JSON.stringify(audit)}`,
			);
		}
		const headers = (live.table.rows[headerIdx]?.cells ?? []).map((cell) =>
			cell.value === null || cell.value === undefined ? "" : String(cell.value),
		);
		headerCache.set(sheetDef.sheetKey, headers);
	}

	const resolvedTargets: Array<{
		name: string;
		sheetId: number;
		sheetName: string;
		startRowIndex: number;
		colIndex: number;
	}> = [];

	for (const binding of contract.namedRangeBindings) {
		const sheetDef = sheetDefByKey.get(binding.sheetKey);
		const entry = registry.fields.find(
			(f) => f.mappingKey === binding.mappingKey,
		);
		const headers = headerCache.get(binding.sheetKey);
		const sheetId = sheetDef
			? sheetIdByTitle.get(sheetDef.sheetName)
			: undefined;
		if (!sheetDef || !entry || !headers || sheetId === undefined) {
			throw new Error(
				`Cannot resolve binding '${binding.name}' (${binding.mappingKey})`,
			);
		}
		const resolvedCol = tfg.resolveMappedHeaderColumn(headers, entry);
		if (!resolvedCol) {
			throw new Error(
				`Header resolution failed for '${binding.mappingKey}' in sheet '${sheetDef.sheetName}'`,
			);
		}
		resolvedTargets.push({
			name: binding.name,
			sheetId,
			sheetName: sheetDef.sheetName,
			startRowIndex: sheetDef.dataStartRowIndex ?? 1,
			colIndex: resolvedCol.colIndex,
		});
	}

	const targetNames = new Set(resolvedTargets.map((t) => t.name));
	const existingNamed = await sheetsService.listNamedRanges(spreadsheetId);
	const deleteReqs = existingNamed
		.filter((nr) => targetNames.has(nr.name))
		.map((nr) => ({
			deleteNamedRange: { namedRangeId: nr.namedRangeId },
		}));

	const addReqs = resolvedTargets.map((target) => ({
		addNamedRange: {
			namedRange: {
				name: target.name,
				range: {
					sheetId: target.sheetId,
					startRowIndex: target.startRowIndex,
					startColumnIndex: target.colIndex,
					endColumnIndex: target.colIndex + 1,
				},
			},
		},
	}));

	if (deleteReqs.length > 0 || addReqs.length > 0) {
		await sheetsService.executeBatchRequests(spreadsheetId, [
			...deleteReqs,
			...addReqs,
		]);
	}

	return {
		registryId: registry.registryId,
		audits,
		namedRangesSynced: resolvedTargets.map((t) => ({
			name: t.name,
			sheetName: t.sheetName,
			colIndex: t.colIndex,
			startRowIndex: t.startRowIndex,
		})),
	};
}

/**
 * Applies `warningOnly: true` protection ranges to hidden system tabs idempotently.
 */
export async function applySystemTabProtections(
	sheetsService: SheetsServiceLike,
	spreadsheetId: string,
	sheetIdByTitle: Map<string, number>,
	contract: SpreadsheetContract,
): Promise<string[]> {
	const existing = await sheetsService.listProtectedRanges(spreadsheetId);
	const deleteReqs = existing
		.filter((pr) => pr.description?.startsWith(contract.systemProtectPrefix))
		.map((pr) => ({
			deleteProtectedRange: { protectedRangeId: pr.protectedRangeId },
		}));

	const addReqs: Array<Record<string, unknown>> = [];
	const protectedTabs: string[] = [];
	for (const tab of contract.systemTabProtections) {
		const sid = sheetIdByTitle.get(tab.title);
		if (sid === undefined) continue;
		protectedTabs.push(tab.title);
		addReqs.push({
			addProtectedRange: {
				protectedRange: {
					range: { sheetId: sid },
					description: `${contract.systemProtectPrefix} ${tab.label} (자동화 전용)`,
					warningOnly: true,
				},
			},
		});
	}

	if (deleteReqs.length > 0 || addReqs.length > 0) {
		await sheetsService.executeBatchRequests(spreadsheetId, [
			...deleteReqs,
			...addReqs,
		]);
	}
	return protectedTabs;
}

/**
 * Polishes a single human or system data tab: resets `hiddenByUser: false` on ALL columns
 * before re-creating collapsed system column groups, applies 2-tone header contrast,
 * pre-formats trailing buffer rows, and installs native conditional formatting & dropdowns.
 */
export async function polishDataTab(
	sheetsService: SheetsServiceLike,
	spreadsheetId: string,
	sheetId: number,
	spec: DataTabSpec,
	contract: SpreadsheetContract,
	existingConditionalFormatCount: number,
): Promise<{
	rowCount: number;
	colCount: number;
	conditionalFormatsApplied: number;
	dataValidationsApplied: number;
	collapsedGroup?: { startIndex: number; endIndex: number };
}> {
	const readRes = await sheetsService.readRange(
		spreadsheetId,
		`'${spec.name}'!A:Z`,
	);
	const actualRows = readRes.values.length;
	const colCount = Math.max(
		spec.colWidths.length,
		readRes.values.reduce((max, row) => Math.max(max, row.length), 0),
	);
	const targetRowCount = Math.max(actualRows + 20, spec.trimRowCount);

	if (spec.applyBasicFilter) {
		try {
			await sheetsService.clearBasicFilter(spreadsheetId, spec.name);
		} catch {
			// Ignore if not set
		}
	}

	await sheetsService.clearDimensionGroups(spreadsheetId, spec.name, {
		dimension: "COLUMNS",
	});

	const matchingConditionalRules = contract.conditionalBadgeRules.filter(
		(rule) => rule.sheetName === spec.name && rule.colIndex < colCount,
	);
	const matchingValidationRules = contract.dataValidationRules.filter(
		(rule) => rule.sheetName === spec.name && rule.colIndex < colCount,
	);

	const deleteCondReqs: Array<Record<string, unknown>> = [];
	for (let i = existingConditionalFormatCount - 1; i >= 0; i -= 1) {
		deleteCondReqs.push({
			deleteConditionalFormatRule: {
				sheetId,
				index: i,
			},
		});
	}

	const addCondReqs: Array<Record<string, unknown>> =
		matchingConditionalRules.map((rule, idx) => ({
			addConditionalFormatRule: {
				rule: {
					ranges: [
						{
							sheetId,
							startRowIndex: 1,
							startColumnIndex: rule.colIndex,
							endColumnIndex: rule.colIndex + 1,
						},
					],
					booleanRule: {
						condition: {
							type: rule.conditionType,
							values: [{ userEnteredValue: rule.matchValue }],
						},
						format: {
							backgroundColor: hexToRgb(rule.backgroundColor),
							textFormat: {
								foregroundColor: hexToRgb(rule.foregroundColor),
								...(rule.bold ? { bold: true } : {}),
							},
						},
					},
				},
				index: idx,
			},
		}));

	const validationReqs: Array<Record<string, unknown>> =
		matchingValidationRules.map((rule) => ({
			setDataValidation: {
				range: {
					sheetId,
					startRowIndex: 1,
					startColumnIndex: rule.colIndex,
					endColumnIndex: rule.colIndex + 1,
				},
				rule: {
					condition: {
						type: "ONE_OF_LIST",
						values: rule.values.map((v) => ({ userEnteredValue: v })),
					},
					strict: rule.strict,
					showCustomUi: rule.showCustomUi,
				},
			},
		}));

	const reqs: Array<Record<string, unknown>> = [
		{
			updateSheetProperties: {
				properties: {
					sheetId,
					gridProperties: {
						rowCount: targetRowCount,
						columnCount: colCount,
						hideGridlines: true,
					},
				},
				fields:
					"gridProperties.rowCount,gridProperties.columnCount,gridProperties.hideGridlines",
			},
		},
		// Always reset hiddenByUser across all columns before re-applying collapsed groups
		unhideColumnsReq(sheetId, 0, colCount),
		...colWidthReqs(sheetId, spec.colWidths),
		rowHeightReq(sheetId, 0, 1, 42),
		...(targetRowCount > 1
			? [rowHeightReq(sheetId, 1, targetRowCount, spec.rowHeightPx)]
			: []),
		...(actualRows > 1
			? [
					repeatCellReq(
						sheetId,
						1,
						actualRows,
						0,
						colCount,
						{
							textFormat: {
								fontFamily: "Noto Sans KR",
								fontSize: 10,
							},
							wrapStrategy: "WRAP",
							verticalAlignment: "MIDDLE",
							padding: { top: 6, bottom: 6, left: 10, right: 10 },
						},
						"userEnteredFormat(textFormat.fontFamily,textFormat.fontSize,wrapStrategy,verticalAlignment,padding)",
					),
					...spec.monoCols.map((colIdx) =>
						repeatCellReq(
							sheetId,
							1,
							actualRows,
							colIdx,
							colIdx + 1,
							{
								textFormat: {
									fontFamily: "Roboto Mono",
									fontSize: 9,
								},
							},
							"userEnteredFormat(textFormat.fontFamily,textFormat.fontSize)",
						),
					),
				]
			: []),
		...(targetRowCount > actualRows
			? [
					repeatCellReq(
						sheetId,
						Math.max(1, actualRows),
						targetRowCount,
						0,
						colCount,
						{
							textFormat: {
								fontFamily: "Noto Sans KR",
								fontSize: 10,
								foregroundColor: hexToRgb("#0F172A"),
							},
							horizontalAlignment: "LEFT",
							wrapStrategy: "WRAP",
							verticalAlignment: "MIDDLE",
							padding: { top: 6, bottom: 6, left: 10, right: 10 },
						},
						"userEnteredFormat(textFormat,horizontalAlignment,wrapStrategy,verticalAlignment,padding)",
					),
					...spec.monoCols.map((colIdx) =>
						repeatCellReq(
							sheetId,
							Math.max(1, actualRows),
							targetRowCount,
							colIdx,
							colIdx + 1,
							{
								textFormat: {
									fontFamily: "Roboto Mono",
									fontSize: 9,
								},
							},
							"userEnteredFormat(textFormat.fontFamily,textFormat.fontSize)",
						),
					),
					...spec.centerCols
						.filter((colIdx) => colIdx < colCount)
						.map((colIdx) =>
							repeatCellReq(
								sheetId,
								Math.max(1, actualRows),
								targetRowCount,
								colIdx,
								colIdx + 1,
								{
									horizontalAlignment: "CENTER",
								},
								"userEnteredFormat.horizontalAlignment",
							),
						),
					updateBordersReq(
						sheetId,
						Math.max(1, actualRows),
						targetRowCount,
						0,
						colCount,
						{
							bottom: { style: "SOLID", color: hexToRgb("#CBD5E1") },
							left: { style: "SOLID", color: hexToRgb("#CBD5E1") },
							right: { style: "SOLID", color: hexToRgb("#CBD5E1") },
							innerHorizontal: { style: "SOLID", color: hexToRgb("#E2E8F0") },
							innerVertical: { style: "SOLID", color: hexToRgb("#F1F5F9") },
						},
					),
				]
			: []),
		repeatCellReq(
			sheetId,
			0,
			1,
			0,
			colCount,
			{
				backgroundColor: hexToRgb("#0F172A"),
				textFormat: {
					fontFamily: "Noto Sans KR",
					fontSize: 10,
					bold: true,
					foregroundColor: hexToRgb("#FFFFFF"),
				},
				verticalAlignment: "MIDDLE",
				wrapStrategy: "WRAP",
				padding: { top: 8, bottom: 8, left: 12, right: 12 },
			},
			"userEnteredFormat(backgroundColor,textFormat,verticalAlignment,wrapStrategy,padding)",
		),
		...(spec.collapseCols
			? [
					repeatCellReq(
						sheetId,
						0,
						1,
						spec.collapseCols.startIndex,
						spec.collapseCols.endIndex,
						{
							backgroundColor: hexToRgb("#334155"),
						},
						"userEnteredFormat.backgroundColor",
					),
				]
			: []),
		updateBordersReq(sheetId, 0, actualRows, 0, colCount, {
			top: { style: "SOLID", color: hexToRgb("#0F172A") },
			bottom: { style: "SOLID", color: hexToRgb("#CBD5E1") },
			left: { style: "SOLID", color: hexToRgb("#CBD5E1") },
			right: { style: "SOLID", color: hexToRgb("#CBD5E1") },
			innerHorizontal: { style: "SOLID", color: hexToRgb("#E2E8F0") },
			innerVertical: { style: "SOLID", color: hexToRgb("#F1F5F9") },
		}),
		updateBordersReq(sheetId, 0, 1, 0, colCount, {
			bottom: { style: "SOLID_MEDIUM", color: hexToRgb(spec.accentColor) },
		}),
		...deleteCondReqs,
		...addCondReqs,
		...validationReqs,
	];

	await sheetsService.executeBatchRequests(spreadsheetId, reqs);
	await sheetsService.freeze(spreadsheetId, spec.name, { rows: 1 });

	if (spec.collapseCols) {
		await sheetsService.setDimensionGroup(
			spreadsheetId,
			spec.name,
			{
				sheetId,
				dimension: "COLUMNS",
				startIndex: spec.collapseCols.startIndex,
				endIndex: spec.collapseCols.endIndex,
			},
			{ collapsed: true, depth: 1 },
		);
	}

	if (spec.applyBasicFilter && actualRows > 1) {
		const lastColLetter = colIndexToA1Local(colCount - 1);
		await sheetsService.setBasicFilter(
			spreadsheetId,
			`'${spec.name}'!A1:${lastColLetter}${actualRows}`,
		);
	}

	return {
		rowCount: actualRows,
		colCount,
		conditionalFormatsApplied: matchingConditionalRules.length,
		dataValidationsApplied: matchingValidationRules.length,
		...(spec.collapseCols ? { collapsedGroup: spec.collapseCols } : {}),
	};
}
