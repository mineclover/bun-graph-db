/**
 * Portable anchor extraction for the agent hub (M5): Markdown headings and
 * TypeScript/JavaScript declarations with rename-stable content fingerprints.
 * No Node built-ins and no TypeScript runtime dependency are used.
 */

import { sha256Hex } from "@/shared/utils/portableHash.js";

export type AnchorKind = "heading" | "symbol";

export interface ExtractedAnchor {
	kind: AnchorKind;
	/** `md:<slug>` for headings, `ts:<Symbol>` or `ts:<Class>.<method>` for symbols. */
	name: string;
	/** Original heading text or trimmed declaration source. */
	raw: string;
	/**
	 * SHA-256 of the normalized whitespace-collapsed body. Empty Markdown bodies
	 * and symbol declarations without a body have `""` so they are never paired
	 * by rename matching.
	 */
	contentHash: string;
}

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);
const SCRIPT_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
]);

function extensionOf(relPath: string): string {
	if (typeof relPath !== "string") return "";
	const normalized = relPath.replace(/\\/g, "/");
	const slash = normalized.lastIndexOf("/");
	const base = slash < 0 ? normalized : normalized.slice(slash + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return "";
	return base.slice(dot).toLowerCase();
}

/** Whether a path has an extension supported by {@link extractAnchorsFromContent}. */
export function isAnchorExtractableFile(relPath: string): boolean {
	const extension = extensionOf(relPath);
	return MARKDOWN_EXTENSIONS.has(extension) || SCRIPT_EXTENSIONS.has(extension);
}

/**
 * Trims a caller-supplied anchor name while keeping `md:`, `ts:` and `*`
 * prefixes and Unicode characters intact.
 */
export function normalizeAnchorName(raw: string): string {
	if (typeof raw !== "string") return "";
	return raw.trim();
}

function collapseWhitespace(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function hashNormalizedText(value: string): string {
	const normalized = collapseWhitespace(value);
	if (normalized.length === 0) return "";
	return sha256Hex(normalized);
}

interface HeadingCandidate {
	level: number;
	text: string;
	lineIndex: number;
}

function slugifyHeading(text: string): string {
	const slug = text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\p{M}]+/gu, "-")
		.replace(/^-+|-+$/g, "");
	return slug;
}

function extractMarkdownAnchors(content: string): ExtractedAnchor[] {
	const lines = content.split(/\r?\n/);
	const candidates: HeadingCandidate[] = [];
	let fence: { char: string; length: number } | null = null;

	for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
		const line = lines[lineIndex] ?? "";
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence !== null) {
			if (fenceMatch) {
				const marker = fenceMatch[1] ?? "";
				const rest = (fenceMatch[2] ?? "").trim();
				if (
					marker[0] === fence.char &&
					marker.length >= fence.length &&
					rest.length === 0
				) {
					fence = null;
				}
			}
			continue;
		}
		if (fenceMatch) {
			const marker = fenceMatch[1] ?? "";
			fence = { char: marker[0] ?? "`", length: marker.length };
			continue;
		}
		const headingMatch = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
		if (!headingMatch) continue;
		const level = (headingMatch[1] ?? "").length;
		let text = (headingMatch[2] ?? "").trim();
		text = text.replace(/[ \t]+#+[ \t]*$/, "").trim();
		if (text.length === 0) continue;
		candidates.push({ level, text, lineIndex });
	}

	const usedNames = new Set<string>();
	const anchors: ExtractedAnchor[] = [];
	for (let index = 0; index < candidates.length; index += 1) {
		const candidate = candidates[index];
		if (!candidate) continue;
		let nextIndex = candidates.length;
		for (let scan = index + 1; scan < candidates.length; scan += 1) {
			const next = candidates[scan];
			if (next && next.level <= candidate.level) {
				nextIndex = scan;
				break;
			}
		}
		const endLine = nextIndex < candidates.length
			? (candidates[nextIndex]?.lineIndex ?? lines.length)
			: lines.length;
		const body = lines.slice(candidate.lineIndex + 1, endLine).join("\n");
		const contentHash = hashNormalizedText(body);
		const baseSlug = slugifyHeading(candidate.text) || "section";
		let name = `md:${baseSlug}`;
		if (usedNames.has(name)) {
			let suffix = 2;
			while (usedNames.has(`md:${baseSlug}-${suffix}`)) suffix += 1;
			name = `md:${baseSlug}-${suffix}`;
		}
		usedNames.add(name);
		anchors.push({
			kind: "heading",
			name,
			raw: candidate.text,
			contentHash,
		});
	}
	return anchors;
}

interface ScriptToken {
	type: "ident" | "punct" | "number";
	value: string;
	start: number;
	end: number;
	line: number;
}

const IDENT_START = /[\p{L}\p{Nl}_$]/u;
const IDENT_PART = /[\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}$]/u;
const REGEX_PREFIX_CHARS = new Set([
	"",
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"=",
	"!",
	"&",
	"|",
	"?",
	"+",
	"-",
	"*",
	"%",
	"~",
	"^",
	"<",
	">",
]);
const REGEX_PREFIX_KEYWORDS = new Set([
	"return",
	"typeof",
	"case",
	"in",
	"of",
	"delete",
	"void",
	"new",
	"throw",
	"yield",
	"await",
	"else",
	"do",
	"instanceof",
]);
const CLASS_MODIFIERS = new Set([
	"public",
	"private",
	"protected",
	"static",
	"readonly",
	"abstract",
	"declare",
	"override",
	"async",
	"get",
	"set",
	"accessor",
]);

function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

function isRegexStart(masked: readonly string[], index: number): boolean {
	let cursor = index - 1;
	while (cursor >= 0 && isWhitespaceChar(masked[cursor] ?? "")) cursor -= 1;
	if (cursor < 0) return true;
	const previous = masked[cursor] ?? "";
	if (REGEX_PREFIX_CHARS.has(previous)) return true;
	if (IDENT_PART.test(previous)) {
		let start = cursor;
		while (start >= 0 && IDENT_PART.test(masked[start] ?? "")) start -= 1;
		const word = masked.slice(start + 1, cursor + 1).join("");
		return REGEX_PREFIX_KEYWORDS.has(word);
	}
	return false;
}

function maskQuotedLiteral(
	source: string,
	out: string[],
	start: number,
): number {
	const quote = source[start] ?? "'";
	let cursor = start + 1;
	while (cursor < source.length) {
		const char = source[cursor] ?? "";
		if (char === "\\") {
			out[cursor] = " ";
			const escaped = source[cursor + 1];
			if (escaped !== undefined) {
				if (escaped !== "\n" && escaped !== "\r") out[cursor + 1] = " ";
				cursor += 2;
			} else {
				cursor += 1;
			}
			continue;
		}
		if (char === quote) {
			cursor += 1;
			break;
		}
		if (char === "\n" || char === "\r") {
			cursor += 1;
			break;
		}
		out[cursor] = " ";
		cursor += 1;
	}
	return cursor;
}

function maskLineComment(source: string, out: string[], start: number): number {
	let cursor = start;
	while (cursor < source.length && source[cursor] !== "\n") {
		out[cursor] = " ";
		cursor += 1;
	}
	return cursor;
}

function maskBlockComment(source: string, out: string[], start: number): number {
	out[start] = " ";
	out[start + 1] = " ";
	let cursor = start + 2;
	while (cursor < source.length) {
		const char = source[cursor] ?? "";
		const next = source[cursor + 1] ?? "";
		if (char === "*" && next === "/") {
			out[cursor] = " ";
			out[cursor + 1] = " ";
			return cursor + 2;
		}
		if (char !== "\n" && char !== "\r") out[cursor] = " ";
		cursor += 1;
	}
	return cursor;
}

function maskTemplateLiteral(
	source: string,
	out: string[],
	start: number,
): number {
	let cursor = start + 1;
	while (cursor < source.length) {
		const char = source[cursor] ?? "";
		if (char === "\\") {
			out[cursor] = " ";
			const escaped = source[cursor + 1];
			if (escaped !== undefined) {
				if (escaped !== "\n" && escaped !== "\r") out[cursor + 1] = " ";
				cursor += 2;
			} else {
				cursor += 1;
			}
			continue;
		}
		if (char === "`") {
			return cursor + 1;
		}
		if (char === "$" && source[cursor + 1] === "{") {
			out[cursor] = " ";
			out[cursor + 1] = " ";
			cursor += 2;
			let braceDepth = 1;
			while (cursor < source.length && braceDepth > 0) {
				const inner = source[cursor] ?? "";
				if (inner === "`") {
					cursor = maskTemplateLiteral(source, out, cursor);
					continue;
				}
				if (inner === '"' || inner === "'") {
					cursor = maskQuotedLiteral(source, out, cursor);
					continue;
				}
				if (inner === "/" && source[cursor + 1] === "/") {
					cursor = maskLineComment(source, out, cursor);
					continue;
				}
				if (inner === "/" && source[cursor + 1] === "*") {
					cursor = maskBlockComment(source, out, cursor);
					continue;
				}
				if (inner === "{") {
					out[cursor] = " ";
					braceDepth += 1;
					cursor += 1;
					continue;
				}
				if (inner === "}") {
					out[cursor] = " ";
					braceDepth -= 1;
					cursor += 1;
					continue;
				}
				if (inner !== "\n" && inner !== "\r") out[cursor] = " ";
				cursor += 1;
			}
			continue;
		}
		if (char !== "\n" && char !== "\r") out[cursor] = " ";
		cursor += 1;
	}
	return cursor;
}

function maskRegexLiteral(source: string, out: string[], start: number): number {
	let cursor = start + 1;
	let inCharacterClass = false;
	let closed = false;
	while (cursor < source.length) {
		const char = source[cursor] ?? "";
		if (char === "\\") {
			out[cursor] = " ";
			if (cursor + 1 < source.length) {
				const escaped = source[cursor + 1] ?? "";
				if (escaped !== "\n" && escaped !== "\r") out[cursor + 1] = " ";
				cursor += 2;
			} else {
				cursor += 1;
			}
			continue;
		}
		if (char === "\n" || char === "\r") break;
		if (char === "[") inCharacterClass = true;
		else if (char === "]") inCharacterClass = false;
		else if (char === "/" && !inCharacterClass) {
			cursor += 1;
			closed = true;
			break;
		}
		out[cursor] = " ";
		cursor += 1;
	}
	if (closed) {
		while (cursor < source.length) {
			const char = source[cursor] ?? "";
			if (!/[A-Za-z]/.test(char)) break;
			cursor += 1;
		}
	}
	return cursor;
}

function maskScriptSource(source: string): string {
	const out = source.split("");
	let cursor = 0;
	while (cursor < source.length) {
		const char = source[cursor] ?? "";
		const next = source[cursor + 1] ?? "";
		if (char === "/" && next === "/") {
			cursor = maskLineComment(source, out, cursor);
			continue;
		}
		if (char === "/" && next === "*") {
			cursor = maskBlockComment(source, out, cursor);
			continue;
		}
		if (char === '"' || char === "'") {
			cursor = maskQuotedLiteral(source, out, cursor);
			continue;
		}
		if (char === "`") {
			cursor = maskTemplateLiteral(source, out, cursor);
			continue;
		}
		if (char === "/" && isRegexStart(out, cursor)) {
			cursor = maskRegexLiteral(source, out, cursor);
			continue;
		}
		cursor += 1;
	}
	return out.join("");
}

function tokenizeScript(source: string): ScriptToken[] {
	const tokens: ScriptToken[] = [];
	let cursor = 0;
	let line = 1;
	while (cursor < source.length) {
		const codePoint = source.codePointAt(cursor);
		if (codePoint === undefined) break;
		const char = String.fromCodePoint(codePoint);
		const charWidth = char.length;
		if (isWhitespaceChar(char)) {
			if (char === "\n") line += 1;
			cursor += charWidth;
			continue;
		}
		const start = cursor;
		const startLine = line;
		if (IDENT_START.test(char)) {
			cursor += charWidth;
			while (cursor < source.length) {
				const nextCodePoint = source.codePointAt(cursor);
				if (nextCodePoint === undefined) break;
				const nextChar = String.fromCodePoint(nextCodePoint);
				if (!IDENT_PART.test(nextChar)) break;
				cursor += nextChar.length;
			}
			tokens.push({
				type: "ident",
				value: source.slice(start, cursor),
				start,
				end: cursor,
				line: startLine,
			});
			continue;
		}
		if (/[0-9]/.test(char)) {
			cursor += charWidth;
			while (cursor < source.length) {
				const nextChar = source[cursor] ?? "";
				if (!/[0-9A-Za-z._]/.test(nextChar)) break;
				cursor += 1;
			}
			tokens.push({
				type: "number",
				value: source.slice(start, cursor),
				start,
				end: cursor,
				line: startLine,
			});
			continue;
		}
		cursor += charWidth;
		tokens.push({
			type: "punct",
			value: char,
			start,
			end: cursor,
			line: startLine,
		});
	}
	return tokens;
}

function findMatchingToken(
	tokens: readonly ScriptToken[],
	openIndex: number,
	openValue: string,
	closeValue: string,
): number {
	let depth = 0;
	for (let index = openIndex; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token?.type !== "punct") continue;
		if (token.value === openValue) depth += 1;
		else if (token.value === closeValue) {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return tokens.length - 1;
}

function findStatementEnd(
	tokens: readonly ScriptToken[],
	startIndex: number,
	options: { stopAtNextDeclarationLine?: boolean } = {},
): number {
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	const startToken = tokens[startIndex];
	const startLine = startToken?.line ?? 0;
	const declarationStarters = new Set([
		"export",
		"function",
		"class",
		"interface",
		"type",
		"enum",
		"const",
		"let",
		"var",
		"declare",
		"abstract",
	]);
	for (let index = startIndex; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!token) break;
		if (
			options.stopAtNextDeclarationLine === true &&
			index > startIndex &&
			paren === 0 &&
			bracket === 0 &&
			brace === 0 &&
			token.line > startLine &&
			token.type === "ident" &&
			declarationStarters.has(token.value)
		) {
			return index - 1;
		}
		if (token.type !== "punct") continue;
		switch (token.value) {
			case "(":
				paren += 1;
				break;
			case ")":
				paren = Math.max(0, paren - 1);
				break;
			case "[":
				bracket += 1;
				break;
			case "]":
				bracket = Math.max(0, bracket - 1);
				break;
			case "{":
				brace += 1;
				break;
			case "}":
				brace = Math.max(0, brace - 1);
				break;
			case ";":
				if (paren === 0 && bracket === 0 && brace === 0) {
					return index;
				}
				break;
			default:
				break;
		}
	}
	return tokens.length - 1;
}

function hashDeclarationSlice(
	source: string,
	startOffset: number,
	endOffset: number,
	nameStart?: number,
	nameEnd?: number,
): string {
	let slice: string;
	if (
		nameStart !== undefined &&
		nameEnd !== undefined &&
		nameStart >= startOffset &&
		nameEnd <= endOffset
	) {
		slice =
			source.slice(startOffset, nameStart) + source.slice(nameEnd, endOffset);
	} else {
		slice = source.slice(startOffset, endOffset);
	}
	return hashNormalizedText(slice);
}

function declarationAnchor(
	source: string,
	name: string,
	startOffset: number,
	endOffset: number,
	nameStart: number,
	nameEnd: number,
): ExtractedAnchor {
	return {
		kind: "symbol",
		name: `ts:${name}`,
		raw: source.slice(startOffset, endOffset).trim(),
		contentHash: hashDeclarationSlice(
			source,
			startOffset,
			endOffset,
			nameStart,
			nameEnd,
		),
	};
}

function skipClassMember(
	tokens: readonly ScriptToken[],
	startIndex: number,
	classCloseIndex: number,
): number {
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	for (let index = startIndex; index < classCloseIndex; index += 1) {
		const token = tokens[index];
		if (!token) break;
		if (token.type !== "punct") continue;
		switch (token.value) {
			case "(":
				paren += 1;
				break;
			case ")":
				paren = Math.max(0, paren - 1);
				break;
			case "[":
				bracket += 1;
				break;
			case "]":
				bracket = Math.max(0, bracket - 1);
				break;
			case "{":
				brace += 1;
				break;
			case "}":
				if (brace === 0 && paren === 0 && bracket === 0) return index;
				brace = Math.max(0, brace - 1);
				break;
			case ";":
				if (paren === 0 && bracket === 0 && brace === 0) return index + 1;
				break;
			default:
				break;
		}
	}
	return classCloseIndex;
}

function extractClassMethodAnchors(
	source: string,
	tokens: readonly ScriptToken[],
	className: string,
	openBraceIndex: number,
	closeBraceIndex: number,
): ExtractedAnchor[] {
	const anchors: ExtractedAnchor[] = [];
	let cursor = openBraceIndex + 1;
	while (cursor < closeBraceIndex) {
		const token = tokens[cursor];
		if (!token) break;
		if (token.type === "punct" && token.value === ";") {
			cursor += 1;
			continue;
		}
		const memberStartIndex = cursor;
		// Skip decorators preceding a class member.
		while (
			tokens[cursor]?.type === "punct" &&
			tokens[cursor]?.value === "@"
		) {
			cursor += 1;
			if (tokens[cursor]?.type === "ident") cursor += 1;
			if (
				tokens[cursor]?.type === "punct" &&
				tokens[cursor]?.value === "("
			) {
				cursor = findMatchingToken(tokens, cursor, "(", ")") + 1;
			}
		}
		if (cursor >= closeBraceIndex) break;
		const firstToken = tokens[cursor];
		if (!firstToken) break;
		if (firstToken.type === "punct" && firstToken.value === "{") {
			const end = findMatchingToken(tokens, cursor, "{", "}");
			cursor = Math.min(end, closeBraceIndex) + 1;
			continue;
		}
		if (firstToken.type === "punct" && firstToken.value === "[") {
			const end = findMatchingToken(tokens, cursor, "[", "]");
			cursor = skipClassMember(tokens, end + 1, closeBraceIndex);
			continue;
		}
		if (
			firstToken.type === "ident" &&
			firstToken.value === "static" &&
			tokens[cursor + 1]?.type === "punct" &&
			tokens[cursor + 1]?.value === "{"
		) {
			const end = findMatchingToken(tokens, cursor + 1, "{", "}");
			cursor = Math.min(end, closeBraceIndex) + 1;
			continue;
		}

		let nameIndex = cursor;
		while (nameIndex < closeBraceIndex) {
			const candidate = tokens[nameIndex];
			if (!candidate) break;
			if (
				candidate.type === "ident" &&
				CLASS_MODIFIERS.has(candidate.value)
			) {
				const following = tokens[nameIndex + 1];
				if (
					following &&
					(following.type === "ident" ||
						(following.type === "punct" &&
							(following.value === "*" || following.value === "[")))
				) {
					nameIndex += 1;
					continue;
				}
			}
			break;
		}
		if (
			tokens[nameIndex]?.type === "punct" &&
			tokens[nameIndex]?.value === "*"
		) {
			nameIndex += 1;
		}
		const nameToken = tokens[nameIndex];
		if (nameToken?.type !== "ident") {
			cursor = skipClassMember(tokens, memberStartIndex, closeBraceIndex);
			if (cursor <= memberStartIndex) cursor = memberStartIndex + 1;
			continue;
		}
		const afterName = tokens[nameIndex + 1];
		if (
			afterName?.type !== "punct" ||
			(afterName.value !== "(" &&
				afterName.value !== "<" &&
				afterName.value !== "?" &&
				afterName.value !== "!")
		) {
			// Class property or field; skip until the next member boundary.
			cursor = skipClassMember(tokens, memberStartIndex, closeBraceIndex);
			if (cursor <= memberStartIndex) cursor = memberStartIndex + 1;
			continue;
		}
		// Optional `?` or `!` before a method signature.
		let scan = nameIndex + 1;
		while (
			tokens[scan]?.type === "punct" &&
			(tokens[scan]?.value === "?" || tokens[scan]?.value === "!")
		) {
			scan += 1;
		}
		// Generic method type parameters: skip `<...>` by tracking angle depth.
		if (tokens[scan]?.type === "punct" && tokens[scan]?.value === "<") {
			let angleDepth = 0;
			while (scan < closeBraceIndex) {
				const genericToken = tokens[scan];
				if (!genericToken) break;
				if (genericToken.type === "punct") {
					if (genericToken.value === "<") angleDepth += 1;
					else if (genericToken.value === ">") {
						angleDepth -= 1;
						if (angleDepth === 0) {
							scan += 1;
							break;
						}
					} else if (genericToken.value === ";" && angleDepth === 0) {
						break;
					}
				}
				scan += 1;
			}
		}
		if (
			tokens[scan]?.type !== "punct" ||
			tokens[scan]?.value !== "("
		) {
			cursor = skipClassMember(tokens, memberStartIndex, closeBraceIndex);
			if (cursor <= memberStartIndex) cursor = memberStartIndex + 1;
			continue;
		}
		const closeParen = findMatchingToken(tokens, scan, "(", ")");
		let bodyScan = closeParen + 1;
		let balanceParen = 0;
		let balanceBracket = 0;
		let balanceBrace = 0;
		let openBrace = -1;
		let semicolon = -1;
		while (bodyScan < closeBraceIndex) {
			const bodyToken = tokens[bodyScan];
			if (!bodyToken) break;
			if (bodyToken.type === "punct") {
				if (bodyToken.value === "(") balanceParen += 1;
				else if (bodyToken.value === ")") balanceParen = Math.max(0, balanceParen - 1);
				else if (bodyToken.value === "[") balanceBracket += 1;
				else if (bodyToken.value === "]") balanceBracket = Math.max(0, balanceBracket - 1);
				else if (bodyToken.value === "{") {
					if (balanceParen === 0 && balanceBracket === 0 && balanceBrace === 0) {
						openBrace = bodyScan;
						break;
					}
					balanceBrace += 1;
				} else if (bodyToken.value === "}") {
					if (balanceBrace === 0 && balanceParen === 0 && balanceBracket === 0) {
						break;
					}
					balanceBrace = Math.max(0, balanceBrace - 1);
				} else if (
					bodyToken.value === ";" &&
					balanceParen === 0 &&
					balanceBracket === 0 &&
					balanceBrace === 0
				) {
					semicolon = bodyScan;
					break;
				}
			}
			bodyScan += 1;
		}
		let endIndex: number;
		if (openBrace >= 0) {
			endIndex = findMatchingToken(tokens, openBrace, "{", "}");
		} else if (semicolon >= 0) {
			endIndex = semicolon;
		} else {
			cursor = skipClassMember(tokens, memberStartIndex, closeBraceIndex);
			if (cursor <= memberStartIndex) cursor = memberStartIndex + 1;
			continue;
		}
		const endToken = tokens[Math.min(endIndex, tokens.length - 1)];
		if (!endToken) break;
		const startToken = tokens[memberStartIndex] ?? nameToken;
		anchors.push(
			declarationAnchor(
				source,
				`${className}.${nameToken.value}`,
				startToken.start,
				endToken.end,
				nameToken.start,
				nameToken.end,
			),
		);
		cursor = endIndex + 1;
	}
	return anchors;
}

interface DeclarationPrefix {
	startIndex: number;
	keywordIndex: number;
	keyword: string;
}

function readDeclarationPrefix(
	tokens: readonly ScriptToken[],
	index: number,
): DeclarationPrefix | null {
	let cursor = index;
	if (tokens[cursor]?.value === "export") {
		cursor += 1;
		if (tokens[cursor]?.value === "default") cursor += 1;
	}
	if (tokens[cursor]?.value === "declare") cursor += 1;
	if (tokens[cursor]?.value === "abstract") cursor += 1;
	if (tokens[cursor]?.value === "async") {
		if (tokens[cursor + 1]?.value === "function") cursor += 1;
	}
	const keywordToken = tokens[cursor];
	if (
		keywordToken?.type !== "ident" ||
		!["function", "class", "interface", "type", "enum", "const", "let", "var"].includes(
			keywordToken.value,
		)
	) {
		return null;
	}
	return {
		startIndex: index,
		keywordIndex: cursor,
		keyword: keywordToken.value,
	};
}

function extractScriptAnchors(source: string): ExtractedAnchor[] {
	const masked = maskScriptSource(source);
	const tokens = tokenizeScript(masked);
	const anchors: ExtractedAnchor[] = [];
	let cursor = 0;
	let depth = 0;

	const advanceDepth = (token: ScriptToken | undefined): void => {
		if (token?.type !== "punct") return;
		if (token.value === "{" || token.value === "(" || token.value === "[") {
			depth += 1;
		} else if (
			token.value === "}" ||
			token.value === ")" ||
			token.value === "]"
		) {
			depth = Math.max(0, depth - 1);
		}
	};

	while (cursor < tokens.length) {
		const token = tokens[cursor];
		if (!token) break;
		if (depth !== 0) {
			advanceDepth(token);
			cursor += 1;
			continue;
		}
		const prefix = readDeclarationPrefix(tokens, cursor);
		if (!prefix) {
			advanceDepth(token);
			cursor += 1;
			continue;
		}
		const prefixStartToken = tokens[prefix.startIndex] ?? token;
		const keywordIndex = prefix.keywordIndex;
		const keywordToken = tokens[keywordIndex] ?? token;

		if (keywordToken.value === "function") {
			let nameScan = keywordIndex + 1;
			if (tokens[nameScan]?.value === "*") nameScan += 1;
			const nameToken = tokens[nameScan];
			if (nameToken?.type !== "ident") {
				// Anonymous function: consume its body if present.
				let scan = keywordIndex + 1;
				while (scan < tokens.length) {
					const candidate = tokens[scan];
					if (!candidate) break;
					if (candidate.type === "punct" && candidate.value === "{") {
						cursor = findMatchingToken(tokens, scan, "{", "}") + 1;
						break;
					}
					if (candidate.type === "punct" && candidate.value === ";") {
						cursor = scan + 1;
						break;
					}
					scan += 1;
				}
				if (cursor <= prefix.startIndex) cursor = prefix.startIndex + 1;
				continue;
			}
			let openBrace = -1;
			let signatureEnd = -1;
			for (let scan = nameScan + 1; scan < tokens.length; scan += 1) {
				const candidate = tokens[scan];
				if (!candidate) break;
				if (candidate.type !== "punct") continue;
				if (candidate.value === "{") {
					openBrace = scan;
					break;
				}
				if (candidate.value === ";") {
					signatureEnd = scan;
					break;
				}
			}
			let endIndex: number;
			if (openBrace >= 0) {
				endIndex = findMatchingToken(tokens, openBrace, "{", "}");
			} else if (signatureEnd >= 0) {
				endIndex = signatureEnd;
			} else {
				endIndex = tokens.length - 1;
			}
			const endToken = tokens[endIndex];
			if (endToken) {
				anchors.push(
					declarationAnchor(
						source,
						nameToken.value,
						prefixStartToken.start,
						endToken.end,
						nameToken.start,
						nameToken.end,
					),
				);
			}
			cursor = endIndex + 1;
			continue;
		}

		if (keywordToken.value === "class") {
			const nameToken = tokens[keywordIndex + 1];
			if (nameToken?.type !== "ident") {
				let scan = keywordIndex + 1;
				while (scan < tokens.length) {
					const candidate = tokens[scan];
					if (!candidate) break;
					if (candidate.type === "punct" && candidate.value === "{") {
						cursor = findMatchingToken(tokens, scan, "{", "}") + 1;
						break;
					}
					if (candidate.type === "punct" && candidate.value === ";") {
						cursor = scan + 1;
						break;
					}
					scan += 1;
				}
				if (cursor <= prefix.startIndex) cursor = prefix.startIndex + 1;
				continue;
			}
			let openBrace = -1;
			let parenDepth = 0;
			let bracketDepth = 0;
			for (let scan = keywordIndex + 2; scan < tokens.length; scan += 1) {
				const candidate = tokens[scan];
				if (!candidate) break;
				if (candidate.type !== "punct") continue;
				if (candidate.value === "(") parenDepth += 1;
				else if (candidate.value === ")") parenDepth = Math.max(0, parenDepth - 1);
				else if (candidate.value === "[") bracketDepth += 1;
				else if (candidate.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
				else if (
					candidate.value === "{" &&
					parenDepth === 0 &&
					bracketDepth === 0
				) {
					openBrace = scan;
					break;
				}
			}
			if (openBrace < 0) {
				cursor = keywordIndex + 2;
				continue;
			}
			const closeBrace = findMatchingToken(tokens, openBrace, "{", "}");
			const endToken = tokens[closeBrace] ?? tokens[openBrace];
			if (endToken) {
				anchors.push(
					declarationAnchor(
						source,
						nameToken.value,
						prefixStartToken.start,
						endToken.end,
						nameToken.start,
						nameToken.end,
					),
				);
			}
			anchors.push(
				...extractClassMethodAnchors(
					source,
					tokens,
					nameToken.value,
					openBrace,
					closeBrace,
				),
			);
			cursor = closeBrace + 1;
			continue;
		}

		if (keywordToken.value === "interface" || keywordToken.value === "enum") {
			const nameIndex = keywordIndex + 1;
			const openBraceScan = nameIndex + 1;
			const nameToken = tokens[nameIndex];
			if (nameToken?.type !== "ident") {
				cursor = keywordIndex + 1;
				continue;
			}
			let openBrace = -1;
			for (let scan = openBraceScan; scan < tokens.length; scan += 1) {
				const candidate = tokens[scan];
				if (!candidate) break;
				if (candidate.type === "punct" && candidate.value === "{") {
					openBrace = scan;
					break;
				}
				if (candidate.type === "punct" && candidate.value === ";") break;
			}
			if (openBrace < 0) {
				cursor = openBraceScan;
				continue;
			}
			const closeBrace = findMatchingToken(tokens, openBrace, "{", "}");
			const endToken = tokens[closeBrace] ?? tokens[openBrace];
			if (endToken) {
				anchors.push(
					declarationAnchor(
						source,
						nameToken.value,
						prefixStartToken.start,
						endToken.end,
						nameToken.start,
						nameToken.end,
					),
				);
			}
			cursor = closeBrace + 1;
			continue;
		}

		if (keywordToken.value === "type") {
			const nameToken = tokens[keywordIndex + 1];
			if (nameToken?.type !== "ident") {
				cursor = keywordIndex + 1;
				continue;
			}
			const endIndex = findStatementEnd(tokens, keywordIndex + 2, {
				stopAtNextDeclarationLine: true,
			});
			const endToken = tokens[Math.max(endIndex, keywordIndex + 2)];
			if (endToken) {
				anchors.push(
					declarationAnchor(
						source,
						nameToken.value,
						prefixStartToken.start,
						endToken.end,
						nameToken.start,
						nameToken.end,
					),
				);
			}
			cursor = endIndex + 1;
			continue;
		}

		if (keywordToken.value === "const" && tokens[keywordIndex + 1]?.value === "enum") {
			const nameToken = tokens[keywordIndex + 2];
			if (nameToken?.type === "ident") {
				let openBrace = -1;
				for (let scan = keywordIndex + 3; scan < tokens.length; scan += 1) {
					const candidate = tokens[scan];
					if (!candidate) break;
					if (candidate.type === "punct" && candidate.value === "{") {
						openBrace = scan;
						break;
					}
				}
				if (openBrace >= 0) {
					const closeBrace = findMatchingToken(tokens, openBrace, "{", "}");
					const endToken = tokens[closeBrace] ?? tokens[openBrace];
					if (endToken) {
						anchors.push(
							declarationAnchor(
								source,
								nameToken.value,
								prefixStartToken.start,
								endToken.end,
								nameToken.start,
								nameToken.end,
							),
						);
					}
					cursor = closeBrace + 1;
					continue;
				}
			}
		}

		// const / let / var variable declarations (single or multiple declarators).
		const statementEndIndex = findStatementEnd(tokens, keywordIndex + 1, {
			stopAtNextDeclarationLine: true,
		});
		const statementEndToken = tokens[statementEndIndex];
		const includesSemicolon =
			statementEndToken?.type === "punct" && statementEndToken.value === ";";
		const bodyLastIndex = includesSemicolon
			? statementEndIndex - 1
			: statementEndIndex;
		const declaratorSegments: Array<{ start: number; end: number }> = [];
		let segmentStart = keywordIndex + 1;
		let paren = 0;
		let bracket = 0;
		let brace = 0;
		let angleDepth = 0;
		let inTypeAnnotation = false;
		let topLevelEqualsSeen = false;
		for (let scan = keywordIndex + 1; scan <= bodyLastIndex; scan += 1) {
			const candidate = tokens[scan];
			if (!candidate) break;
			if (candidate.type === "punct") {
				if (candidate.value === "(") paren += 1;
				else if (candidate.value === ")") paren = Math.max(0, paren - 1);
				else if (candidate.value === "[") bracket += 1;
				else if (candidate.value === "]") bracket = Math.max(0, bracket - 1);
				else if (candidate.value === "{") brace += 1;
				else if (candidate.value === "}") brace = Math.max(0, brace - 1);
				else if (
					candidate.value === ":" &&
					paren === 0 &&
					bracket === 0 &&
					brace === 0 &&
					angleDepth === 0 &&
					!topLevelEqualsSeen
				) {
					inTypeAnnotation = true;
				} else if (
					candidate.value === "=" &&
					paren === 0 &&
					bracket === 0 &&
					brace === 0 &&
					angleDepth === 0
				) {
					topLevelEqualsSeen = true;
					inTypeAnnotation = false;
				} else if (candidate.value === "<" && inTypeAnnotation) {
					angleDepth += 1;
				} else if (candidate.value === ">" && angleDepth > 0) {
					angleDepth -= 1;
				} else if (
					candidate.value === "," &&
					paren === 0 &&
					bracket === 0 &&
					brace === 0 &&
					angleDepth === 0
				) {
					declaratorSegments.push({ start: segmentStart, end: scan - 1 });
					segmentStart = scan + 1;
					angleDepth = 0;
					inTypeAnnotation = false;
					topLevelEqualsSeen = false;
				}
			}
		}
		if (segmentStart <= bodyLastIndex) {
			declaratorSegments.push({
				start: segmentStart,
				end: bodyLastIndex,
			});
		}
		for (
			let segmentIndex = 0;
			segmentIndex < declaratorSegments.length;
			segmentIndex += 1
		) {
			const segment = declaratorSegments[segmentIndex];
			if (!segment) continue;
			const nameToken = tokens[segment.start];
			if (nameToken?.type !== "ident") continue;
			const endIndex =
				includesSemicolon && segment.end === bodyLastIndex
					? statementEndIndex
					: segment.end;
			const endToken = tokens[endIndex] ?? tokens[segment.end];
			if (!endToken) continue;
			const sliceStart =
				segmentIndex === 0
					? prefixStartToken.start
					: nameToken.start;
			anchors.push(
				declarationAnchor(
					source,
					nameToken.value,
					sliceStart,
					endToken.end,
					nameToken.start,
					nameToken.end,
				),
			);
		}
		cursor = statementEndIndex + 1;
	}
	return anchors;
}

/**
 * Extracts ordered anchors (`md:` headings or `ts:` symbols) from file content
 * based on the file extension.
 */
export function extractAnchorsFromContent(
	relPath: string,
	content: string,
): ExtractedAnchor[] {
	if (typeof content !== "string" || content.length === 0) return [];
	const extension = extensionOf(relPath);
	if (MARKDOWN_EXTENSIONS.has(extension)) {
		return extractMarkdownAnchors(content);
	}
	if (SCRIPT_EXTENSIONS.has(extension)) {
		return extractScriptAnchors(content);
	}
	return [];
}
