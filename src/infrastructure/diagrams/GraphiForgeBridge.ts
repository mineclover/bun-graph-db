import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	GRAPHIFORGE_ROUTING_MODE_SET,
	GRAPHIFORGE_ROUTING_MODES,
	GRAPHIFORGE_THEME_IDS,
	GRAPHIFORGE_THEME_PRESETS,
	type GraphiForgeRoutingMode,
	type GraphiForgeThemePresetId,
	type GraphiForgeThemePresetMeta,
} from "@/application/services/DiagramDotExporter.js";

const execFileAsync = promisify(execFile);
const MAX_DOT_BYTES = 512 * 1024;
const DEFAULT_RENDER_TIMEOUT_MS = 20_000;

export interface GraphiForgeInstallation {
	mode: "ts-source" | "cli-binary";
	rootDir?: string;
	exportModulePath?: string;
	loaderPath?: string;
	cliBinPath?: string;
}

export interface GraphiForgeCapabilities {
	available: boolean;
	dotAvailable: boolean;
	mode: "ts-source" | "cli-binary" | "unavailable";
	themes: readonly GraphiForgeThemePresetMeta[];
	routingModes: readonly GraphiForgeRoutingMode[];
	reason?: string;
}

export interface GraphiForgeRenderOptions {
	theme?: string;
	routing?: string;
	lineJump?: boolean;
	shadow?: boolean;
	padding?: number;
	timeoutMs?: number;
}

export interface GraphiForgeRenderOutput {
	svg: string;
	theme: GraphiForgeThemePresetId;
	routing: GraphiForgeRoutingMode;
	lineJump: boolean;
	elapsedMs: number;
}

function candidateGraphityRoots(): string[] {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		process.env.GRAPHIFORGE_HOME,
		resolve(process.cwd(), "../graphity"),
		resolve(process.cwd(), "../../graphity"),
		resolve(process.cwd(), "../../../graphity"),
		resolve(here, "../../../../../graphity"),
		resolve(here, "../../../../graphity"),
		resolve(here, "../../../graphity"),
	];
	return [...new Set(candidates.filter((v): v is string => Boolean(v?.trim())))];
}

export function resolveGraphiForgeInstallation():
	| GraphiForgeInstallation
	| undefined {
	const explicitCli = process.env.GRAPHIFORGE_CLI_PATH?.trim();
	if (explicitCli && existsSync(explicitCli)) {
		return { mode: "cli-binary", cliBinPath: resolve(explicitCli) };
	}

	for (const rootDir of candidateGraphityRoots()) {
		const exportModulePath = join(
			rootDir,
			"packages",
			"cli",
			"src",
			"commands",
			"export.ts",
		);
		const loaderPath = join(rootDir, "scripts", "ts-source-loader.mjs");
		const dotCoreBuiltPath = join(
			rootDir,
			"packages",
			"dot-core",
			"dist",
			"index.js",
		);
		if (
			existsSync(exportModulePath) &&
			existsSync(loaderPath) &&
			existsSync(dotCoreBuiltPath)
		) {
			return {
				mode: "ts-source",
				rootDir,
				exportModulePath,
				loaderPath,
			};
		}
	}

	return undefined;
}

export async function isGraphvizDotAvailable(
	dotBin = process.env.GRAPHVIZ_DOT_BIN || "dot",
): Promise<boolean> {
	try {
		await execFileAsync(dotBin, ["-V"], { timeout: 5_000 });
		return true;
	} catch {
		return false;
	}
}

export async function getGraphiForgeCapabilities(): Promise<GraphiForgeCapabilities> {
	const [install, dotAvailable] = await Promise.all([
		Promise.resolve(resolveGraphiForgeInstallation()),
		isGraphvizDotAvailable(),
	]);

	if (!install) {
		return {
			available: false,
			dotAvailable,
			mode: "unavailable",
			themes: GRAPHIFORGE_THEME_PRESETS,
			routingModes: GRAPHIFORGE_ROUTING_MODES,
			reason:
				"GraphiForge workspace not found (set GRAPHIFORGE_HOME or GRAPHIFORGE_CLI_PATH).",
		};
	}

	if (!dotAvailable) {
		return {
			available: false,
			dotAvailable: false,
			mode: install.mode,
			themes: GRAPHIFORGE_THEME_PRESETS,
			routingModes: GRAPHIFORGE_ROUTING_MODES,
			reason: "Graphviz `dot` binary not found in PATH.",
		};
	}

	return {
		available: true,
		dotAvailable: true,
		mode: install.mode,
		themes: GRAPHIFORGE_THEME_PRESETS,
		routingModes: GRAPHIFORGE_ROUTING_MODES,
	};
}

export function normalizeGraphiForgeTheme(
	theme?: string,
): GraphiForgeThemePresetId {
	const normalized = (theme ?? "cloud-light").trim().toLowerCase();
	if (!GRAPHIFORGE_THEME_IDS.has(normalized)) {
		throw new Error(
			`Unsupported GraphiForge theme '${theme}'. Allowed: ${[...GRAPHIFORGE_THEME_IDS].join(", ")}`,
		);
	}
	return normalized as GraphiForgeThemePresetId;
}

export function normalizeGraphiForgeRouting(
	routing?: string,
): GraphiForgeRoutingMode {
	const normalized = (routing ?? "ortho-rounded").trim().toLowerCase();
	if (!GRAPHIFORGE_ROUTING_MODE_SET.has(normalized)) {
		throw new Error(
			`Unsupported GraphiForge routing '${routing}'. Allowed: ${[...GRAPHIFORGE_ROUTING_MODE_SET].join(", ")}`,
		);
	}
	return normalized as GraphiForgeRoutingMode;
}

/**
 * Renders Graphviz DOT into publication-grade styled SVG using local GraphiForge
 * (`handleExportCommand` via TS source loader or compiled CLI binary).
 */
export async function renderStyledSvgWithGraphiForge(
	dotSource: string,
	options: GraphiForgeRenderOptions = {},
): Promise<GraphiForgeRenderOutput> {
	if (typeof dotSource !== "string" || dotSource.trim().length === 0) {
		throw new Error("DOT source must be a non-empty string.");
	}
	if (Buffer.byteLength(dotSource, "utf8") > MAX_DOT_BYTES) {
		throw new Error(`DOT source exceeds ${MAX_DOT_BYTES} byte limit.`);
	}

	const theme = normalizeGraphiForgeTheme(options.theme);
	const routing = normalizeGraphiForgeRouting(options.routing);
	const lineJump = options.lineJump ?? true;
	const shadow = options.shadow ?? true;
	const padding =
		typeof options.padding === "number" && Number.isFinite(options.padding)
			? Math.max(0, Math.min(64, Math.round(options.padding)))
			: 12;
	const timeoutMs =
		typeof options.timeoutMs === "number" && options.timeoutMs > 0
			? options.timeoutMs
			: DEFAULT_RENDER_TIMEOUT_MS;

	const install = resolveGraphiForgeInstallation();
	if (!install) {
		throw new Error(
			"GraphiForge installation not found. Set GRAPHIFORGE_HOME or GRAPHIFORGE_CLI_PATH.",
		);
	}
	if (!(await isGraphvizDotAvailable())) {
		throw new Error("Graphviz 'dot' binary is not available on PATH.");
	}

	const startedAt = Date.now();
	const workDir = await mkdtemp(join(tmpdir(), "bun-graph-db-diagram-"));
	const inDotPath = join(workDir, "input.dot");
	const outSvgPath = join(workDir, "output.svg");

	try {
		await writeFile(inDotPath, dotSource, "utf8");

		if (install.mode === "cli-binary" && install.cliBinPath) {
			await execFileAsync(
				process.execPath,
				[
					install.cliBinPath,
					"style",
					inDotPath,
					"-t",
					theme,
					"-r",
					routing,
					...(lineJump ? ["--line-jump"] : []),
					"--padding",
					String(padding),
					"-o",
					outSvgPath,
				],
				{ timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
			);
		} else if (install.exportModulePath && install.loaderPath && install.rootDir) {
			const loaderUrl = pathToFileURL(install.loaderPath).href;
			const rootUrl = pathToFileURL(`${install.rootDir}/`).href;
			const exportUrl = pathToFileURL(install.exportModulePath).href;
			const registerCode = `import { register } from "node:module"; register(${JSON.stringify(loaderUrl)}, ${JSON.stringify(rootUrl)});`;
			const importDataUrl = `data:text/javascript,${encodeURIComponent(registerCode)}`;

			const script = `
import { handleExportCommand } from ${JSON.stringify(exportUrl)};
const [inPath, outPath, themeId, routingMode, lineJumpRaw, shadowRaw, padRaw] = process.argv.slice(1);
const flags = {
  output: outPath,
  styled: true,
  theme: themeId,
  routing: routingMode,
  padding: padRaw,
  ...(lineJumpRaw === "true" ? { "line-jump": true } : {}),
  ...(shadowRaw === "true" ? { shadow: true } : {}),
};
const exitCode = await handleExportCommand({ command: "style", positionals: [inPath], flags, rawArgs: [] });
process.exit(Number(exitCode ?? 0));
`;
			await execFileAsync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-deprecation",
					"--import",
					importDataUrl,
					"--input-type=module",
					"-e",
					script,
					inDotPath,
					outSvgPath,
					theme,
					routing,
					String(lineJump),
					String(shadow),
					String(padding),
				],
				{
					cwd: install.rootDir,
					timeout: timeoutMs,
					maxBuffer: 8 * 1024 * 1024,
				},
			);
		} else {
			throw new Error("Incomplete GraphiForge bridge configuration.");
		}

		const svg = await readFile(outSvgPath, "utf8");
		if (!svg.includes("<svg")) {
			throw new Error("GraphiForge completed without producing an SVG element.");
		}

		return {
			svg,
			theme,
			routing,
			lineJump,
			elapsedMs: Math.max(0, Date.now() - startedAt),
		};
	} finally {
		await rm(workDir, { recursive: true, force: true }).catch(() => {});
	}
}
