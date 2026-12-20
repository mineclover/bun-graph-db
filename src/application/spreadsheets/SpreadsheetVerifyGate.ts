import type {
	GridSheetSnapshot,
	SheetsServiceLike,
	TfgBridgeModule,
	UnifiedTableBridgeModule,
} from "./GoogleSheetsPolishEngine.js";
import { colIndexToA1, type SpreadsheetContract } from "./SpreadsheetContract.js";

export interface KpiReconcilerContext {
	sheetsService: SheetsServiceLike;
	spreadsheetId: string;
	failures: string[];
}

export interface KpiReconcilerResult {
	reconciledKpis?: Record<string, unknown>;
}

export type KpiReconcilerFn = (
	ctx: KpiReconcilerContext,
) => Promise<KpiReconcilerResult | undefined>;

export interface SpreadsheetVerifyReport {
	ok: boolean;
	mode: "verify";
	contractId: string;
	spreadsheetId: string;
	tabsVerified: number;
	protectedSystemTabs: number;
	collapsedColumnGroups: number;
	columnVisibilityVerified: boolean;
	conditionalFormatRulesVerified: number;
	namedRangesVerified: number;
	verifiedLinks: Record<string, boolean | number>;
	mappingAudits: Array<{
		sheetKey: string;
		alignedCount: number;
		driftedCount: number;
		missingCount: number;
	}>;
	formulaInventory: {
		formulaCellCount: number;
		errorCellCount: number;
	};
	reconciledKpis?: Record<string, unknown>;
	failures: string[];
}

function asCellText(value: unknown): string {
	if (value === null || value === undefined) return "";
	return String(value).trim();
}

/**
 * Pure offline-testable auditor for human/system column visibility (`hiddenByUser` / `hiddenByFilter`)
 * and live external hyperlink integrity declared by `SpreadsheetContract`.
 */
export function auditColumnVisibilityAndLinks(
	contract: SpreadsheetContract,
	gridByTitle: Map<string, GridSheetSnapshot>,
): {
	columnVisibilityOk: boolean;
	dashboardLinksOk: Record<string, boolean>;
	linkCountsBySheet: Record<string, number>;
	failures: string[];
} {
	const failures: string[] = [];
	let columnVisibilityOk = true;

	if (contract.dashboardVisibleColRange) {
		const dashRange = contract.dashboardVisibleColRange;
		const dashColMeta =
			gridByTitle.get(dashRange.sheetName)?.columnMetadata ?? [];
		for (
			let colIdx = dashRange.startCol;
			colIdx < dashRange.endCol;
			colIdx += 1
		) {
			const meta = dashColMeta[colIdx];
			if (meta?.hiddenByUser || meta?.hiddenByFilter) {
				columnVisibilityOk = false;
				failures.push(
					`Visible dashboard column '${colIndexToA1(colIdx)}' on '${dashRange.sheetName}' is hidden (hiddenByUser=${String(Boolean(meta.hiddenByUser))}, hiddenByFilter=${String(Boolean(meta.hiddenByFilter))})`,
				);
			}
		}
	}

	for (const spec of contract.dataTabSpecs) {
		if (!spec.collapseCols) continue;
		const tabGrid = gridByTitle.get(spec.name);
		if (!tabGrid) {
			columnVisibilityOk = false;
			failures.push(
				`Missing grid metadata while verifying column visibility on '${spec.name}'`,
			);
			continue;
		}
		const colMeta = tabGrid.columnMetadata ?? [];
		for (let colIdx = 0; colIdx < spec.collapseCols.startIndex; colIdx += 1) {
			const meta = colMeta[colIdx];
			if (!meta || meta.hiddenByUser || meta.hiddenByFilter) {
				columnVisibilityOk = false;
				failures.push(
					`Human column '${spec.name}!${colIndexToA1(colIdx)}' is hidden (hiddenByUser=${String(Boolean(meta?.hiddenByUser))}, hiddenByFilter=${String(Boolean(meta?.hiddenByFilter))})`,
				);
			}
		}
		for (
			let colIdx = spec.collapseCols.startIndex;
			colIdx < spec.collapseCols.endIndex;
			colIdx += 1
		) {
			const meta = colMeta[colIdx];
			if (meta?.hiddenByUser !== true) {
				columnVisibilityOk = false;
				failures.push(
					`Collapsed system column '${spec.name}!${colIndexToA1(colIdx)}' expected hiddenByUser=true, got ${String(meta?.hiddenByUser)}`,
				);
			}
		}
	}

	const dashboardLinksOk: Record<string, boolean> = {};
	for (const dLink of contract.dashboardLinks) {
		const prefix = dLink.requiredPrefix ?? "https://";
		const cell =
			gridByTitle.get(dLink.sheetName)?.rowData?.[dLink.rowIndex]?.values?.[
				dLink.colIndex
			];
		const hyperlink = cell?.hyperlink ?? "";
		const valid = hyperlink.startsWith(prefix);
		dashboardLinksOk[dLink.label] = valid;
		if (!valid) {
			failures.push(
				`Dashboard link '${dLink.label}' at '${dLink.sheetName}!${colIndexToA1(dLink.colIndex)}${dLink.rowIndex + 1}' is missing or invalid: '${hyperlink}'`,
			);
		}
	}

	const linkCountsBySheet: Record<string, number> = {};
	for (const linkCol of contract.linkColumns) {
		const prefix = linkCol.requiredPrefix ?? "https://";
		const rows = gridByTitle.get(linkCol.sheetName)?.rowData ?? [];
		const headerCell = asCellText(
			rows[0]?.values?.[linkCol.colIndex]?.formattedValue,
		);
		if (headerCell !== linkCol.header) {
			failures.push(
				`Header '${linkCol.sheetName}!${colIndexToA1(linkCol.colIndex)}1' expected '${linkCol.header}', got '${headerCell}'`,
			);
		}
		let count = 0;
		for (let rowIdx = 1; rowIdx < rows.length; rowIdx += 1) {
			const rowVals = rows[rowIdx]?.values ?? [];
			const pkVal = asCellText(rowVals[linkCol.pkColIndex]?.formattedValue);
			if (!pkVal) continue;
			const linkCell = rowVals[linkCol.colIndex];
			const linkText = asCellText(linkCell?.formattedValue);
			if (linkText === linkCol.placeholder) continue;
			const hyperlink = linkCell?.hyperlink ?? "";
			if (!hyperlink.startsWith(prefix)) {
				failures.push(
					`Missing live hyperlink at '${linkCol.sheetName}!${colIndexToA1(linkCol.colIndex)}${rowIdx + 1}' for ${pkVal} (text='${linkText}', hyperlink='${hyperlink}')`,
				);
			} else {
				count += 1;
			}
		}
		linkCountsBySheet[linkCol.sheetName] = count;
	}

	return {
		columnVisibilityOk,
		dashboardLinksOk,
		linkCountsBySheet,
		failures,
	};
}

/**
 * Standardized 9-Gate Fail-Closed Verify Gate for `SpreadsheetContract`.
 */
export async function verifySpreadsheetContract(
	sheetsService: SheetsServiceLike,
	bridge: UnifiedTableBridgeModule,
	tfg: TfgBridgeModule,
	spreadsheetId: string,
	contract: SpreadsheetContract,
	options?: {
		kpiReconciler?: KpiReconcilerFn;
		formulaSheetName?: string;
	},
): Promise<SpreadsheetVerifyReport> {
	const failures: string[] = [];

	if (!sheetsService.sheets) {
		throw new Error("SheetsService underlying sheets v4 client is unavailable");
	}
	const rawMeta = await sheetsService.sheets.spreadsheets.get({
		spreadsheetId,
		fields:
			"sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount)),columnGroups,conditionalFormats,charts)",
	});
	const rawSheets = rawMeta.data.sheets ?? [];
	const sheetByTitle = new Map(
		rawSheets
			.filter((s) => Boolean(s.properties?.title))
			.map((s) => [s.properties?.title as string, s] as const),
	);

	// Gate 1: Tab existence, order, and visibility
	for (const placement of contract.tabPlacements) {
		const found = sheetByTitle.get(placement.name);
		if (!found?.properties) {
			failures.push(`Missing tab '${placement.name}'`);
			continue;
		}
		if (found.properties.index !== placement.index) {
			failures.push(
				`Tab '${placement.name}' index expected ${placement.index}, got ${String(found.properties.index)}`,
			);
		}
		if (Boolean(found.properties.hidden) !== placement.hidden) {
			failures.push(
				`Tab '${placement.name}' hidden expected ${String(placement.hidden)}, got ${String(found.properties.hidden)}`,
			);
		}
	}

	// Gate 2: Hidden system tab warningOnly protection
	const protections = await sheetsService.listProtectedRanges(spreadsheetId);
	const hiddenTabs = contract.tabPlacements.filter((t) => t.hidden);
	let protectedSystemTabCount = 0;
	for (const tab of hiddenTabs) {
		const hasProt = protections.some(
			(pr) =>
				pr.sheetTitle === tab.name &&
				pr.warningOnly === true &&
				Boolean(pr.description?.startsWith(contract.systemProtectPrefix)),
		);
		if (!hasProt) {
			failures.push(
				`Missing warningOnly '${contract.systemProtectPrefix}' protection on '${tab.name}'`,
			);
		} else {
			protectedSystemTabCount += 1;
		}
	}

	// Gate 3: Collapsed column dimension groups on human data tabs
	let collapsedGroupCount = 0;
	for (const spec of contract.dataTabSpecs) {
		if (!spec.collapseCols) continue;
		const sheetRaw = sheetByTitle.get(spec.name);
		const groups = sheetRaw?.columnGroups ?? [];
		const matched = groups.some(
			(g) =>
				g.range?.startIndex === spec.collapseCols?.startIndex &&
				g.range?.endIndex === spec.collapseCols?.endIndex &&
				g.collapsed === true,
		);
		if (!matched) {
			failures.push(
				`Missing collapsed column group [${spec.collapseCols.startIndex}..${spec.collapseCols.endIndex}) on '${spec.name}'`,
			);
		} else {
			collapsedGroupCount += 1;
		}
	}

	// Gate 4: Native conditional formatting rule counts
	let verifiedConditionalRules = 0;
	for (const spec of contract.dataTabSpecs) {
		const expectedCount = contract.conditionalBadgeRules.filter(
			(r) => r.sheetName === spec.name,
		).length;
		const actualCount =
			sheetByTitle.get(spec.name)?.conditionalFormats?.length ?? 0;
		if (actualCount !== expectedCount) {
			failures.push(
				`Conditional format rule count mismatch on '${spec.name}': expected ${expectedCount}, got ${actualCount}`,
			);
		} else {
			verifiedConditionalRules += actualCount;
		}
	}

	// Gate 5: _SheetMappings zero-drift audit
	const mappingRead = await bridge.readSheetAsUnifiedTable(
		sheetsService,
		spreadsheetId,
		"_SheetMappings",
	);
	const parsed = tfg.parseMappingRegistryFromTable(mappingRead.table);
	if (!parsed.ok || !parsed.registry) {
		throw new Error(
			`Failed parsing live _SheetMappings: ${JSON.stringify(parsed.issues)}`,
		);
	}
	const registry = parsed.registry;
	const headerCache = new Map<string, string[]>();
	const auditSummaries: Array<{
		sheetKey: string;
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
		auditSummaries.push({
			sheetKey: sheetDef.sheetKey,
			alignedCount: audit.alignedCount,
			driftedCount: audit.driftedCount,
			missingCount: audit.missingCount,
		});
		if (!audit.ok || audit.driftedCount > 0 || audit.missingCount > 0) {
			failures.push(
				`Mapping audit failed for '${sheetDef.sheetKey}': drifted=${audit.driftedCount}, missing=${audit.missingCount}`,
			);
		}
		headerCache.set(
			sheetDef.sheetKey,
			(live.table.rows[headerIdx]?.cells ?? []).map((cell) =>
				asCellText(cell.value),
			),
		);
	}

	// Gate 6: Open-ended Named Ranges aligned to mapped columns
	const liveNamed = await sheetsService.listNamedRanges(spreadsheetId);
	const namedByName = new Map(liveNamed.map((nr) => [nr.name, nr] as const));
	let verifiedNamedRanges = 0;
	for (const binding of contract.namedRangeBindings) {
		const nr = namedByName.get(binding.name);
		const sheetDef = registry.sheets.find(
			(s) => s.sheetKey === binding.sheetKey,
		);
		const entry = registry.fields.find(
			(f) => f.mappingKey === binding.mappingKey,
		);
		const headers = headerCache.get(binding.sheetKey);
		const sheetRaw = sheetDef
			? sheetByTitle.get(sheetDef.sheetName)
			: undefined;
		const sheetId = sheetRaw?.properties?.sheetId;
		if (!nr || !sheetDef || !entry || !headers || sheetId === undefined) {
			failures.push(`NamedRange verification failed for '${binding.name}'`);
			continue;
		}
		const resolved = tfg.resolveMappedHeaderColumn(headers, entry);
		if (!resolved) {
			failures.push(
				`Header lookup failed for '${binding.mappingKey}' on '${sheetDef.sheetName}'`,
			);
			continue;
		}
		const r = nr.range;
		const sheetRowCount = sheetRaw?.properties?.gridProperties?.rowCount;
		const coversToBottom =
			r?.endRowIndex === undefined ||
			(sheetRowCount !== undefined && r.endRowIndex >= sheetRowCount);
		if (
			r?.sheetId !== sheetId ||
			r?.startRowIndex !== (sheetDef.dataStartRowIndex ?? 1) ||
			!coversToBottom ||
			r?.startColumnIndex !== resolved.colIndex ||
			r?.endColumnIndex !== resolved.colIndex + 1
		) {
			failures.push(
				`NamedRange '${binding.name}' drifted: ${JSON.stringify(r)} expected sheetId=${sheetId}, col=${resolved.colIndex}, coversToBottom(rowCount=${String(sheetRowCount)})`,
			);
		} else {
			verifiedNamedRanges += 1;
		}
	}

	// Gate 7: Formula error inventory === 0 on summary/dashboard sheet
	const formulaSheetName =
		options?.formulaSheetName ??
		contract.dashboardVisibleColRange?.sheetName ??
		contract.tabPlacements.find((t) => !t.hidden)?.name ??
		"대시보드";
	const dashUnified = await bridge.readSheetAsUnifiedTable(
		sheetsService,
		spreadsheetId,
		formulaSheetName,
	);
	const formulaInv = tfg.inspectFormulaInventory(dashUnified.table, {
		sheetName: formulaSheetName,
	});
	if (formulaInv.errorCellCount > 0) {
		failures.push(
			`Dashboard '${formulaSheetName}' contains ${formulaInv.errorCellCount} formula errors: ${JSON.stringify(formulaInv.errors)}`,
		);
	}

	// Gate 8: Optional domain KPI reconciliation
	const kpiResult = options?.kpiReconciler
		? await options.kpiReconciler({
				sheetsService,
				spreadsheetId,
				failures,
			})
		: undefined;

	// Gate 9: Column visibility & live hyperlink integrity
	const gridRanges: string[] = [];
	if (contract.dashboardVisibleColRange) {
		const d = contract.dashboardVisibleColRange;
		const maxRow = Math.max(
			2,
			...contract.dashboardLinks
				.filter((l) => l.sheetName === d.sheetName)
				.map((l) => l.rowIndex + 1),
		);
		const endColLetter = colIndexToA1(Math.max(0, d.endCol - 1));
		gridRanges.push(`'${d.sheetName}'!A1:${endColLetter}${maxRow}`);
	}
	for (const spec of contract.dataTabSpecs) {
		if (!spec.collapseCols && !contract.linkColumns.some((l) => l.sheetName === spec.name)) {
			continue;
		}
		const rowCount = Math.min(
			Math.max(
				spec.trimRowCount,
				sheetByTitle.get(spec.name)?.properties?.gridProperties?.rowCount ??
					spec.trimRowCount,
			),
			200,
		);
		const endColLetter = colIndexToA1(Math.max(0, spec.colWidths.length - 1));
		gridRanges.push(`'${spec.name}'!A1:${endColLetter}${rowCount}`);
	}

	const gridByTitle = new Map<string, GridSheetSnapshot>();
	if (gridRanges.length > 0) {
		const gridRes = await sheetsService.sheets.spreadsheets.get({
			spreadsheetId,
			includeGridData: true,
			ranges: gridRanges,
			fields:
				"sheets(properties(sheetId,title),data(columnMetadata(pixelSize,hiddenByUser,hiddenByFilter),rowData(values(formattedValue,hyperlink))))",
		});
		for (const sheet of gridRes.data.sheets ?? []) {
			const title = sheet.properties?.title;
			const snapshot = sheet.data?.[0];
			if (title && snapshot) {
				gridByTitle.set(title, snapshot);
			}
		}
	}

	const visAudit = auditColumnVisibilityAndLinks(contract, gridByTitle);
	failures.push(...visAudit.failures);

	const verifiedLinks: Record<string, boolean | number> = {
		...visAudit.dashboardLinksOk,
		...visAudit.linkCountsBySheet,
	};

	return {
		ok: failures.length === 0,
		mode: "verify",
		contractId: contract.contractId,
		spreadsheetId,
		tabsVerified: contract.tabPlacements.length,
		protectedSystemTabs: protectedSystemTabCount,
		collapsedColumnGroups: collapsedGroupCount,
		columnVisibilityVerified: visAudit.columnVisibilityOk,
		conditionalFormatRulesVerified: verifiedConditionalRules,
		namedRangesVerified: verifiedNamedRanges,
		verifiedLinks,
		mappingAudits: auditSummaries,
		formulaInventory: {
			formulaCellCount: formulaInv.formulaCellCount,
			errorCellCount: formulaInv.errorCellCount,
		},
		...(kpiResult?.reconciledKpis
			? { reconciledKpis: kpiResult.reconciledKpis }
			: {}),
		failures,
	};
}
