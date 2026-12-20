import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type SheetsServiceLike,
	type TfgBridgeModule,
	type UnifiedTableBridgeModule,
	verifySpreadsheetContract,
} from "../../src/application/spreadsheets/index.js";
import {
	assertNotPkMappingKey,
	COMPANY_DOCS_CONTRACT,
	DOC_STATUS_VALUES,
	NOTE_KIND_VALUES,
	NOTE_LINK_LABEL,
	UNLINKED_DOC_PLACEHOLDER,
	UNLINKED_HANDBOOK_PLACEHOLDER,
} from "./sheet-contract.js";

interface GoogleToolsClientLike {
	auth: {
		getAuthenticatedClient(
			mode: "oauth2",
			accountEmailOrId: string,
		): Promise<unknown>;
	};
	docs: {
		importMarkdown(
			title: string,
			parentId: string,
			markdown: string,
		): Promise<{
			documentId: string;
			title: string;
			webViewLink?: string;
		}>;
	};
	withAuthContext<T>(
		ctx: { authMode: "oauth2"; account: string },
		fn: () => Promise<T>,
	): Promise<T>;
}

interface GoogleToolsModule {
	GoogleToolsClient: new (options: {
		authMode: "oauth2";
		accountEmailOrId: string;
	}) => GoogleToolsClientLike;
}

interface SheetsServiceModule {
	SheetsService: new (auth: unknown) => SheetsServiceLike;
}

function readFlag(args: readonly string[], name: string): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (!current) continue;
		if (current === name) return args[i + 1];
		if (current.startsWith(`${name}=`)) return current.slice(name.length + 1);
	}
	return undefined;
}

function requireFlag(args: readonly string[], name: string): string {
	const value = readFlag(args, name);
	if (!value) {
		throw new Error(`Missing required flag: ${name} <value>`);
	}
	return value;
}

function loadEnvDefaults(envPath: string): void {
	try {
		const raw = readFileSync(envPath, "utf8");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eqIdx = trimmed.indexOf("=");
			if (eqIdx <= 0) continue;
			const key = trimmed.slice(0, eqIdx).trim();
			let val = trimmed.slice(eqIdx + 1).trim();
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1);
			}
			if (process.env[key] === undefined) {
				process.env[key] = val;
			}
		}
	} catch {
		// Allow environment variables already injected by caller shell
	}
}

function asCellText(value: unknown): string {
	if (value === null || value === undefined) return "";
	return String(value).trim();
}

function asCellNumber(value: unknown): number {
	const text = asCellText(value);
	const parsed = Number(text);
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

async function runVerify(
	sheetsService: SheetsServiceLike,
	bridge: UnifiedTableBridgeModule,
	tfg: TfgBridgeModule,
	spreadsheetId: string,
): Promise<Record<string, unknown>> {
	const rawReport = await verifySpreadsheetContract(
		sheetsService,
		bridge,
		tfg,
		spreadsheetId,
		COMPANY_DOCS_CONTRACT,
		{
			formulaSheetName: "대시보드",
			kpiReconciler: async ({ failures }) => {
				const [schemaRead, docsRead, notesRead, ledgerRead, dashValuesRead] =
					await Promise.all([
						sheetsService.readRange(spreadsheetId, "'_Sys_SchemaSpec'!A:G"),
						sheetsService.readRange(spreadsheetId, "'사내 문서 현황'!A:J"),
						sheetsService.readRange(spreadsheetId, "'팀·개인 노트'!A:I"),
						sheetsService.readRange(spreadsheetId, "'번호 발급 이력'!A:J"),
						sheetsService.readRange(spreadsheetId, "'대시보드'!A1:H16"),
					]);

				const expectedTables = schemaRead.values
					.slice(1)
					.filter((row) => asCellText(row[2]) !== "").length;
				const expectedLinkedHandbooks = docsRead.values
					.slice(1)
					.filter((row) => {
						const val = asCellText(row[5]);
						return val !== "" && val !== UNLINKED_HANDBOOK_PLACEHOLDER;
					}).length;
				const expectedTeamNotes = notesRead.values
					.slice(1)
					.filter((row) => asCellText(row[1]) !== "").length;

				const ledgerRows = ledgerRead.values
					.slice(1)
					.filter((row) => asCellText(row[2]) !== "");
				const committedRows = ledgerRows.filter(
					(row) => asCellText(row[7]) === "COMMITTED",
				);
				const blockedRows = ledgerRows.filter(
					(row) => asCellText(row[7]) === "BLOCKED",
				);

				const expectedCommitted = committedRows.length;
				const expectedBlocked = blockedRows.length;
				const expectedLinkedTotal = expectedLinkedHandbooks + expectedTeamNotes;

				const dashRows = dashValuesRead.values;
				const liveTables = asCellNumber(dashRows[5]?.[1]);
				const liveCommitted = asCellNumber(dashRows[5]?.[3]);
				const liveLinkedTotal = asCellNumber(dashRows[5]?.[6]);
				const liveBlocked = asCellNumber(dashRows[5]?.[7]);

				if (liveTables !== expectedTables) {
					failures.push(
						`KPI tables mismatch: live=${liveTables}, expected=${expectedTables}`,
					);
				}
				if (liveCommitted !== expectedCommitted) {
					failures.push(
						`KPI committed mismatch: live=${liveCommitted}, expected=${expectedCommitted}`,
					);
				}
				if (liveLinkedTotal !== expectedLinkedTotal) {
					failures.push(
						`KPI linked total mismatch: live=${liveLinkedTotal}, expected=${expectedLinkedTotal} (${expectedLinkedHandbooks} handbooks + ${expectedTeamNotes} notes)`,
					);
				}
				if (liveBlocked !== expectedBlocked) {
					failures.push(
						`KPI blocked mismatch: live=${liveBlocked}, expected=${expectedBlocked}`,
					);
				}

				const expectedArchetypes = [
					{ rowIdx: 10, code: "REFERENCE_MASTER" },
					{ rowIdx: 11, code: "ATOMIC" },
					{ rowIdx: 12, code: "DOWNSTREAM_ARRANGEMENT" },
					{ rowIdx: 13, code: "LEDGER" },
				];
				const archetypeReconciled: Record<string, number> = {};
				for (const arch of expectedArchetypes) {
					const expectedCount = committedRows.filter(
						(row) => asCellText(row[5]) === arch.code,
					).length;
					const liveCount = asCellNumber(dashRows[arch.rowIdx]?.[3]);
					archetypeReconciled[arch.code] = liveCount;
					if (liveCount !== expectedCount) {
						failures.push(
							`Archetype '${arch.code}' count mismatch: live=${liveCount}, expected=${expectedCount}`,
						);
					}
				}
				const liveArchetypeSum = asCellNumber(dashRows[14]?.[3]);
				if (liveArchetypeSum !== expectedCommitted) {
					failures.push(
						`Archetype total row mismatch: live=${liveArchetypeSum}, expected=${expectedCommitted}`,
					);
				}

				return {
					reconciledKpis: {
						tables: liveTables,
						committedKeys: liveCommitted,
						linkedItemsTotal: liveLinkedTotal,
						linkedHandbooks: expectedLinkedHandbooks,
						teamNotes: expectedTeamNotes,
						blockedKeys: liveBlocked,
						archetypes: archetypeReconciled,
					},
				};
			},
		},
	);

	const report: Record<string, unknown> = {
		ok: rawReport.ok,
		mode: rawReport.mode,
		contractId: rawReport.contractId,
		spreadsheetId: rawReport.spreadsheetId,
		tabsVerified: rawReport.tabsVerified,
		protectedSystemTabs: rawReport.protectedSystemTabs,
		collapsedColumnGroups: rawReport.collapsedColumnGroups,
		columnVisibilityVerified: rawReport.columnVisibilityVerified,
		conditionalFormatRulesVerified: rawReport.conditionalFormatRulesVerified,
		namedRangesVerified: rawReport.namedRangesVerified,
		verifiedLinks: {
			dashboardDrive: Boolean(rawReport.verifiedLinks.dashboardDrive),
			companyDocs: Number(rawReport.verifiedLinks["사내 문서 현황"] ?? 0),
			teamNotes: Number(rawReport.verifiedLinks["팀·개인 노트"] ?? 0),
		},
		mappingAudits: rawReport.mappingAudits,
		formulaInventory: rawReport.formulaInventory,
		reconciledKpis: rawReport.reconciledKpis,
		failures: rawReport.failures,
	};

	if (!rawReport.ok) {
		console.error(JSON.stringify(report, null, 2));
		process.exitCode = 1;
	}
	return report;
}

async function runSetStatus(
	sheetsService: SheetsServiceLike,
	bridge: UnifiedTableBridgeModule,
	tfg: TfgBridgeModule,
	spreadsheetId: string,
	args: readonly string[],
): Promise<Record<string, unknown>> {
	const docCode = requireFlag(args, "--doc");
	const status = requireFlag(args, "--status");
	if (!(DOC_STATUS_VALUES as readonly string[]).includes(status)) {
		throw new Error(
			`Invalid --status '${status}'. Allowed: ${DOC_STATUS_VALUES.join(", ")}`,
		);
	}

	const [mappingRead, docsRead] = await Promise.all([
		bridge.readSheetAsUnifiedTable(
			sheetsService,
			spreadsheetId,
			"_SheetMappings",
		),
		bridge.readSheetAsUnifiedTable(
			sheetsService,
			spreadsheetId,
			"사내 문서 현황",
		),
	]);
	const parsed = tfg.parseMappingRegistryFromTable(mappingRead.table);
	if (!parsed.ok || !parsed.registry) {
		throw new Error(
			`Failed parsing live _SheetMappings: ${JSON.stringify(parsed.issues)}`,
		);
	}

	assertNotPkMappingKey(parsed.registry, "company_docs", "company_docs.status");

	const plan = tfg.planTargetedCellEdits(
		docsRead.table,
		[
			{
				target: {
					kind: "by-mapping",
					mappingKey: "company_docs.status",
					pkValue: docCode,
					cardinality: "exactly-one",
					mergeSafety: "fail-on-merged-member",
					formulaGuard: "fail-on-formula",
				},
				value: status,
			},
		],
		{
			registry: parsed.registry,
			sheetKey: "company_docs",
		},
	);

	if (!plan.ok || plan.targetCount !== 1 || plan.patches.length !== 1) {
		throw new Error(
			`Targeted status update plan invalid for '${docCode}': ${JSON.stringify(plan, null, 2)}`,
		);
	}

	const target = plan.targets[0];
	const overlayRes = await bridge.applyUnifiedTableOverlayToSheet(
		sheetsService,
		spreadsheetId,
		"사내 문서 현황",
		plan.patches,
	);

	return {
		ok: true,
		mode: "set-status",
		spreadsheetId,
		docCode,
		targetA1: target?.a1,
		prevValue: target?.currentValue,
		newValue: status,
		appliedRequests: overlayRes.appliedRequests,
	};
}

function stripYamlFrontmatter(markdown: string): string {
	return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trimStart();
}

function formatSheetHyperlink(url: string, label: string): string {
	const escapedUrl = url.replace(/"/g, '""');
	const escapedLabel = label.replace(/"/g, '""');
	return `=HYPERLINK("${escapedUrl}","${escapedLabel}")`;
}

async function runAppendNote(
	client: GoogleToolsClientLike,
	sheetsService: SheetsServiceLike,
	account: string,
	spreadsheetId: string,
	args: readonly string[],
): Promise<Record<string, unknown>> {
	const code = requireFlag(args, "--code");
	const topic = requireFlag(args, "--topic");
	const topicCode = requireFlag(args, "--topic-code");
	const title = requireFlag(args, "--title");
	const kind = requireFlag(args, "--kind");
	const summary = requireFlag(args, "--summary");
	const digest = readFlag(args, "--digest") ?? "(미편성)";
	const tags = readFlag(args, "--tags") ?? "";
	const explicitDocUrl = readFlag(args, "--doc-url");
	const fromMdPath = readFlag(args, "--from-md");
	const parentFolderId = readFlag(args, "--parent-folder-id");

	if (!(NOTE_KIND_VALUES as readonly string[]).includes(kind)) {
		throw new Error(
			`Invalid --kind '${kind}'. Allowed: ${NOTE_KIND_VALUES.join(", ")}`,
		);
	}
	if (fromMdPath && !parentFolderId) {
		throw new Error(
			"Missing required flag --parent-folder-id when --from-md is provided (Zero Root Pollution guard)",
		);
	}

	const [notesRead, ledgerRead] = await Promise.all([
		sheetsService.readRange(spreadsheetId, "'팀·개인 노트'!A:I"),
		sheetsService.readRange(spreadsheetId, "'번호 발급 이력'!A:J"),
	]);

	const noteExists = notesRead.values
		.slice(1)
		.some((row) => asCellText(row[1]) === code);
	const ledgerExists = ledgerRead.values
		.slice(1)
		.some((row) => asCellText(row[2]) === code);
	if (noteExists || ledgerExists) {
		throw new Error(
			`Note code '${code}' already exists (team_notes=${String(noteExists)}, key_ledger=${String(ledgerExists)})`,
		);
	}

	let docId: string | undefined;
	let docUrl = explicitDocUrl;
	if (fromMdPath) {
		if (!parentFolderId) {
			throw new Error("--parent-folder-id is required with --from-md");
		}
		const rawMarkdown = readFileSync(resolve(fromMdPath), "utf8");
		const docMarkdown = stripYamlFrontmatter(rawMarkdown);
		const created = await client.withAuthContext(
			{ authMode: "oauth2", account },
			() =>
				client.docs.importMarkdown(
					`${code} · ${title}`,
					parentFolderId,
					docMarkdown,
				),
		);
		docId = created.documentId;
		docUrl =
			created.webViewLink ??
			`https://docs.google.com/document/d/${created.documentId}/edit`;
	}

	const noteLinkCellValue = docUrl
		? formatSheetHyperlink(docUrl, NOTE_LINK_LABEL)
		: UNLINKED_DOC_PLACEHOLDER;

	const nextNoteRow = notesRead.values.length + 1;
	const nextLedgerRow = ledgerRead.values.length + 1;
	const noteRange = `'팀·개인 노트'!A${nextNoteRow}:I${nextNoteRow}`;
	const ledgerRange = `'번호 발급 이력'!A${nextLedgerRow}:J${nextLedgerRow}`;

	const [noteWrite, ledgerWrite] = await Promise.all([
		sheetsService.writeRange(
			spreadsheetId,
			noteRange,
			[
				[
					topic,
					code,
					title,
					kind,
					summary,
					digest,
					noteLinkCellValue,
					topicCode,
					tags,
				],
			],
			{ valueInputOption: "USER_ENTERED" },
		),
		sheetsService.writeRange(
			spreadsheetId,
			ledgerRange,
			[
				[
					"팀/개인 노트",
					"개별 문서 · 메모",
					code,
					"발급 완료",
					"원자 메모 카드 자동 채번 (실시간 동기화)",
					"ATOMIC",
					"ATOMIC_NOTE",
					"COMMITTED",
					"규칙 통과 (NONE)",
					`live-sync-${code.toLowerCase()}`,
				],
			],
			{ valueInputOption: "USER_ENTERED" },
		),
	]);

	return {
		ok: true,
		mode: "append-note",
		spreadsheetId,
		noteCode: code,
		...(docId ? { docId } : {}),
		...(docUrl ? { docUrl } : {}),
		teamNotesRange: noteRange,
		teamNotesUpdatedCells: noteWrite.updatedCells,
		keyLedgerRange: ledgerRange,
		keyLedgerUpdatedCells: ledgerWrite.updatedCells,
	};
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const spreadsheetId = requireFlag(argv, "--spreadsheet-id");
	const mode = requireFlag(argv, "--mode");
	const account = readFlag(argv, "--account") ?? "astralclover@gmail.com";
	const googleToolsRoot = resolve(
		readFlag(argv, "--google-tools-root") ??
			"/Users/junwoobang/workflow/google-tools/packages/google-tools",
	);
	const tfgBridgePath = resolve(
		readFlag(argv, "--tfg-bridge") ??
			process.env.TFG_TABLE_BRIDGE_PATH ??
			"/Users/junwoobang/workflow/tfg-toolkit/packages/template-table-bridge/dist/index.js",
	);

	loadEnvDefaults(resolve(googleToolsRoot, ".env"));

	const clientMod = (await import(
		pathToFileURL(resolve(googleToolsRoot, "dist/client.js")).href
	)) as GoogleToolsModule;
	const sheetsMod = (await import(
		pathToFileURL(resolve(googleToolsRoot, "dist/services/sheets.service.js"))
			.href
	)) as SheetsServiceModule;
	const unifiedBridge = (await import(
		pathToFileURL(
			resolve(googleToolsRoot, "dist/services/sheets/unified-table-bridge.js"),
		).href
	)) as UnifiedTableBridgeModule;
	const tfg = (await import(
		pathToFileURL(tfgBridgePath).href
	)) as TfgBridgeModule;

	const client = new clientMod.GoogleToolsClient({
		authMode: "oauth2",
		accountEmailOrId: account,
	});
	const authClient = await client.auth.getAuthenticatedClient(
		"oauth2",
		account,
	);
	const sheetsService = new sheetsMod.SheetsService(authClient);

	let result: Record<string, unknown>;
	if (mode === "verify") {
		result = await runVerify(sheetsService, unifiedBridge, tfg, spreadsheetId);
	} else if (mode === "set-status") {
		result = await runSetStatus(
			sheetsService,
			unifiedBridge,
			tfg,
			spreadsheetId,
			argv,
		);
	} else if (mode === "append-note") {
		result = await runAppendNote(
			client,
			sheetsService,
			account,
			spreadsheetId,
			argv,
		);
	} else {
		throw new Error(
			`Unsupported --mode '${mode}'. Expected: verify | set-status | append-note`,
		);
	}

	console.log(JSON.stringify(result, null, 2));
}

await main();
