import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
	type AuthoringLinkInfo,
	type AuthoringMarkdownWriteInput,
	type AuthoringSyncCapabilities,
	type DocLinksManifest,
	type IDocumentAuthoringSyncPort,
	renderAuthoringMarkdown,
} from "../../application/spreadsheets/index.js";

const execFileAsync = promisify(execFile);

export interface NodeDocumentAuthoringSyncAdapterOptions {
	repoRoot: string;
	databasePath?: string;
	docsDir: string;
	notesDir: string;
	docLinksPath?: string;
	defaultSpreadsheetId?: string;
	defaultXlsxPath?: string;
	account?: string;
}

function slugifyTitle(title: string): string {
	const clean = title
		.toLowerCase()
		.replace(/[^a-z0-9가-힣\s-]/g, " ")
		.trim()
		.replace(/\s+/g, "-")
		.slice(0, 48);
	return clean || "document";
}

function assertContainedPath(baseDir: string, candidatePath: string): string {
	const resolvedBase = resolve(baseDir);
	const resolvedTarget = resolve(candidatePath);
	if (
		resolvedTarget !== resolvedBase &&
		!resolvedTarget.startsWith(`${resolvedBase}${sep}`)
	) {
		throw new Error(
			`Refusing path escape outside '${resolvedBase}': '${candidatePath}'`,
		);
	}
	return resolvedTarget;
}

function parseJsonFromStdout(stdout: string): Record<string, unknown> {
	const start = stdout.indexOf("{");
	const end = stdout.lastIndexOf("}");
	if (start >= 0 && end >= start) {
		try {
			return JSON.parse(stdout.slice(start, end + 1)) as Record<
				string,
				unknown
			>;
		} catch {
			// Fall back to raw output wrapper
		}
	}
	return { rawOutput: stdout.trim() };
}

/**
 * Node-only adapter implementing file artifact persistence (`.md`), `.xlsx` workbook export,
 * bidirectional spreadsheet gateway sync, and live Google Sheet 9-gate verification.
 */
export class NodeDocumentAuthoringSyncAdapter
	implements IDocumentAuthoringSyncPort
{
	constructor(
		private readonly options: NodeDocumentAuthoringSyncAdapterOptions,
	) {}

	getCapabilities(): AuthoringSyncCapabilities {
		const isFileDb = Boolean(
			this.options.databasePath &&
				this.options.databasePath !== ":memory:" &&
				!this.options.databasePath.startsWith(":"),
		);
		return {
			canWriteMarkdownFiles: true,
			canExportXlsx: true,
			canSyncGoogleSheets: isFileDb,
			...(this.options.defaultSpreadsheetId
				? { defaultSpreadsheetId: this.options.defaultSpreadsheetId }
				: {}),
			docsDir: this.options.docsDir,
			notesDir: this.options.notesDir,
			...(this.options.defaultXlsxPath
				? { defaultXlsxPath: this.options.defaultXlsxPath }
				: {}),
		};
	}

	private readManifest(): DocLinksManifest | undefined {
		if (!this.options.docLinksPath || !existsSync(this.options.docLinksPath)) {
			return undefined;
		}
		try {
			return JSON.parse(
				readFileSync(this.options.docLinksPath, "utf8"),
			) as DocLinksManifest;
		} catch {
			return undefined;
		}
	}

	private resolveTargetDir(tableIdentifier: string): string {
		if (tableIdentifier === "atomic_notes" || tableIdentifier.includes("note")) {
			return this.options.notesDir;
		}
		return this.options.docsDir;
	}

	private findExistingArtifact(dirPath: string, code: string): string | null {
		if (!existsSync(dirPath)) return null;
		const cleanCode = code.trim();
		if (!cleanCode) return null;
		for (const entry of readdirSync(dirPath)) {
			if (!entry.endsWith(".md")) continue;
			if (entry === `${cleanCode}.md` || entry.startsWith(`${cleanCode}-`)) {
				return assertContainedPath(dirPath, join(dirPath, entry));
			}
		}
		return null;
	}

	resolveLinks(code: string): AuthoringLinkInfo {
		const cleanCode = code.trim();
		if (!cleanCode) return {};
		const manifest = this.readManifest();
		const manifestItem = manifest?.items[cleanCode];
		const diskPath =
			this.findExistingArtifact(this.options.docsDir, cleanCode) ??
			this.findExistingArtifact(this.options.notesDir, cleanCode);

		const localPath = diskPath
			? relative(this.options.repoRoot, diskPath).replace(/\\/g, "/")
			: manifestItem?.localPath;

		const spreadsheetUrl = this.options.defaultSpreadsheetId
			? `https://docs.google.com/spreadsheets/d/${this.options.defaultSpreadsheetId}/edit`
			: undefined;

		return {
			...(localPath ? { localPath } : {}),
			...(manifestItem?.url ? { googleDocUrl: manifestItem.url } : {}),
			...(manifestItem?.title ? { googleDocTitle: manifestItem.title } : {}),
			...(spreadsheetUrl ? { spreadsheetUrl } : {}),
		};
	}

	async readMarkdownArtifact(
		code: string,
		tableIdentifier: string,
	): Promise<string | null> {
		const dir = this.resolveTargetDir(tableIdentifier);
		const filePath = this.findExistingArtifact(dir, code);
		if (!filePath || !existsSync(filePath)) return null;
		return readFileSync(filePath, "utf8");
	}

	async writeMarkdownArtifact(
		doc: AuthoringMarkdownWriteInput,
	): Promise<{ localPath: string; markdown: string }> {
		if (
			!doc.code.trim() ||
			doc.code.includes("/") ||
			doc.code.includes("\\") ||
			doc.code.includes("..")
		) {
			throw new Error(
				`Invalid document code for file artifact: '${doc.code}'`,
			);
		}
		const dir = resolve(this.resolveTargetDir(doc.tableIdentifier));
		mkdirSync(dir, { recursive: true });
		const codeField =
			doc.tableIdentifier === "atomic_notes" ? "note_code" : "doc_code";
		const markdown = renderAuthoringMarkdown({
			codeField,
			code: doc.code,
			title: doc.title,
			summary: doc.summary,
			attributes: doc.attributes,
			markdownBody: doc.markdownBody,
		});

		const existing = this.findExistingArtifact(dir, doc.code);
		const targetFile = existing
			? existing
			: assertContainedPath(
					dir,
					join(dir, `${basename(doc.code)}-${slugifyTitle(doc.title)}.md`),
				);
		writeFileSync(targetFile, markdown, "utf8");

		return {
			localPath: relative(this.options.repoRoot, targetFile).replace(
				/\\/g,
				"/",
			),
			markdown,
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
		const scriptPath = resolve(
			this.options.repoRoot,
			"examples/company-docs-and-notes/export-sheets-workbook.ts",
		);
		const linkMode = options?.linkMode ?? "auto";
		const outPath = resolve(
			options?.outPath ??
				this.options.defaultXlsxPath ??
				resolve(this.options.repoRoot, "data/authoring-workbook.xlsx"),
		);
		const args = [
			"--import",
			"tsx",
			scriptPath,
			"--link-mode",
			linkMode,
			"--docs-dir",
			this.options.docsDir,
			"--notes-dir",
			this.options.notesDir,
			"--out",
			outPath,
		];
		if (
			this.options.databasePath &&
			this.options.databasePath !== ":memory:" &&
			!this.options.databasePath.startsWith(":")
		) {
			args.push("--database-path", this.options.databasePath);
		}
		if (this.options.docLinksPath && existsSync(this.options.docLinksPath)) {
			args.push("--doc-links", this.options.docLinksPath);
		}

		const { stdout } = await execFileAsync("node", args, {
			cwd: this.options.repoRoot,
			maxBuffer: 10 * 1024 * 1024,
		});
		const parsed = parseJsonFromStdout(stdout);
		return {
			ok: parsed.ok !== false,
			xlsxPath: outPath,
			linkMode,
			output: parsed,
		};
	}

	async syncGateway(options: {
		mode: "xlsx" | "google-sheets";
		spreadsheetId?: string;
		xlsxPath?: string;
		linkMode?: "auto" | "drive" | "local";
	}): Promise<{ ok: boolean; output: Record<string, unknown> }> {
		if (
			!this.options.databasePath ||
			this.options.databasePath === ":memory:" ||
			this.options.databasePath.startsWith(":")
		) {
			throw new Error(
				"Gateway sync requires a file-backed SQLite --database-path",
			);
		}
		const scriptPath = resolve(
			this.options.repoRoot,
			"examples/company-docs-and-notes/gateway-sync.ts",
		);
		const args = [
			"--import",
			"tsx",
			scriptPath,
			"--database-path",
			this.options.databasePath,
			"--docs-dir",
			this.options.docsDir,
			"--notes-dir",
			this.options.notesDir,
			"--link-mode",
			options.linkMode ?? "auto",
		];
		if (this.options.docLinksPath && existsSync(this.options.docLinksPath)) {
			args.push("--doc-links", this.options.docLinksPath);
		}
		if (options.mode === "google-sheets") {
			const sid = options.spreadsheetId ?? this.options.defaultSpreadsheetId;
			if (!sid) {
				throw new Error(
					"spreadsheetId is required for Google Sheets gateway sync",
				);
			}
			args.push("--spreadsheet-id", sid);
			if (this.options.account) {
				args.push("--account", this.options.account);
			}
		} else {
			const xlsx = resolve(
				options.xlsxPath ??
					this.options.defaultXlsxPath ??
					resolve(this.options.repoRoot, "data/authoring-workbook.xlsx"),
			);
			args.push("--xlsx", xlsx);
		}

		const { stdout } = await execFileAsync("node", args, {
			cwd: this.options.repoRoot,
			maxBuffer: 10 * 1024 * 1024,
		});
		const parsed = parseJsonFromStdout(stdout);
		return {
			ok: parsed.ok !== false,
			output: parsed,
		};
	}

	async verifyLiveSheet(
		spreadsheetId: string,
	): Promise<{ ok: boolean; report: Record<string, unknown> }> {
		const scriptPath = resolve(
			this.options.repoRoot,
			"examples/company-docs-and-notes/sync-sheet-state.ts",
		);
		const args = [
			"--import",
			"tsx",
			scriptPath,
			"--mode",
			"verify",
			"--spreadsheet-id",
			spreadsheetId,
		];
		if (this.options.account) {
			args.push("--account", this.options.account);
		}
		const { stdout } = await execFileAsync("node", args, {
			cwd: this.options.repoRoot,
			maxBuffer: 10 * 1024 * 1024,
		});
		const report = parseJsonFromStdout(stdout);
		return {
			ok: report.ok === true,
			report,
		};
	}
}
