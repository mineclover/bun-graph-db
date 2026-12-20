/**
 * Portable `.gitignore`-style matcher used by the hub mirror. Rules are added
 * with their base directory so nested `.gitignore` files apply relative to
 * their own directory, and `.git` is always ignored. No Node built-ins are
 * used.
 */

import { normalizeRelativePath } from "./PathNormalization.js";

export interface IgnoreMatcherOptions {
	ignoreGlobs?: readonly string[];
}

interface IgnoreRule {
	baseDir: string;
	regex: RegExp;
	negated: boolean;
	dirOnly: boolean;
}

function trimUnescapedTrailingSpaces(line: string): string {
	let end = line.length;
	while (end > 0 && line[end - 1] === " ") {
		let backslashes = 0;
		let index = end - 2;
		while (index >= 0 && line[index] === "\\") {
			backslashes += 1;
			index -= 1;
		}
		if (backslashes % 2 === 1) break;
		end -= 1;
	}
	return line.slice(0, end);
}

function isEscapedAt(value: string, index: number): boolean {
	let backslashes = 0;
	let cursor = index - 1;
	while (cursor >= 0 && value[cursor] === "\\") {
		backslashes += 1;
		cursor -= 1;
	}
	return backslashes % 2 === 1;
}

function escapeRegexChar(char: string): string {
	return char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function escapeClassChar(char: string): string {
	return char === "\\" || char === "]" || char === "^"
		? `\\${char}`
		: char;
}

function globToRegex(pattern: string): string {
	let out = "";
	for (let i = 0; i < pattern.length; ) {
		const char = pattern[i];
		if (char === undefined) break;
		if (char === "\\") {
			const next = pattern[i + 1];
			if (next === undefined) {
				out += "\\\\";
				i += 1;
			} else {
				out += escapeRegexChar(next);
				i += 2;
			}
			continue;
		}
		if (char === "*") {
			const atSegmentStart = i === 0 || pattern[i - 1] === "/";
			if (pattern[i + 1] === "*" && atSegmentStart) {
				let end = i;
				while (pattern[end] === "*") end += 1;
				if (pattern[end] === "/") {
					out += "(?:.*/)?";
					i = end + 1;
					continue;
				}
				if (end === pattern.length) {
					out += ".*";
					i = end;
					continue;
				}
				out += ".*";
				i = end;
				continue;
			}
			out += "[^/]*";
			i += 1;
			continue;
		}
		if (char === "?") {
			out += "[^/]";
			i += 1;
			continue;
		}
		if (char === "[") {
			let cursor = i + 1;
			let negated = false;
			if (pattern[cursor] === "!" || pattern[cursor] === "^") {
				negated = true;
				cursor += 1;
			}
			let content = "";
			if (pattern[cursor] === "]") {
				content += "\\]";
				cursor += 1;
			}
			while (cursor < pattern.length && pattern[cursor] !== "]") {
				const current = pattern[cursor];
				if (current === undefined) break;
				if (current === "\\" && cursor + 1 < pattern.length) {
					const escaped = pattern[cursor + 1];
					content += escapeClassChar(escaped ?? "");
					cursor += 2;
					continue;
				}
				content += current === "\\" ? "\\\\" : current;
				cursor += 1;
			}
			if (cursor >= pattern.length || pattern[cursor] !== "]") {
				out += "\\[";
				i += 1;
				continue;
			}
			if (negated) {
				out += `[^${content}/]`;
			} else {
				out += `[${content}]`;
			}
			i = cursor + 1;
			continue;
		}
		out += escapeRegexChar(char);
		i += 1;
	}
	return out;
}

function parseRuleLine(rawLine: string): Omit<IgnoreRule, "baseDir"> | null {
	let line = trimUnescapedTrailingSpaces(rawLine.replace(/\r$/, ""));
	if (line.length === 0) return null;
	if (line.startsWith("#")) return null;
	let negated = false;
	if (line.startsWith("!")) {
		negated = true;
		line = line.slice(1);
	}
	if (line.length === 0) return null;
	let dirOnly = false;
	if (line.endsWith("/") && !isEscapedAt(line, line.length - 1)) {
		dirOnly = true;
		line = line.slice(0, -1);
	}
	if (line.length === 0) return null;
	let anchored = false;
	if (line.startsWith("/")) {
		anchored = true;
		line = line.slice(1);
	}
	if (line.length === 0) return null;
	if (!anchored) {
		for (let i = 0; i < line.length; i += 1) {
			if (line[i] === "/" && !isEscapedAt(line, i)) {
				anchored = true;
				break;
			}
		}
	}
	const body = globToRegex(line);
	const source = anchored ? `^${body}$` : `(?:^|/)${body}$`;
	return {
		regex: new RegExp(source),
		negated,
		dirOnly,
	};
}

/**
 * Matches workspace-relative paths against ordered gitignore-style rules.
 * Last matching rule wins; `.git` directories and their descendants are always
 * ignored.
 */
export class IgnoreMatcher {
	private readonly rules: IgnoreRule[] = [];

	constructor(options: IgnoreMatcherOptions | readonly string[] = {}) {
		const globs = Array.isArray(options)
			? options
			: ((options as IgnoreMatcherOptions).ignoreGlobs ?? []);
		this.addRules("", globs);
	}

	addRules(baseRelDir: string, lines: readonly string[]): void {
		const baseDir = normalizeRelativePath(baseRelDir);
		for (const rawLine of lines) {
			if (typeof rawLine !== "string") continue;
			const parsed = parseRuleLine(rawLine);
			if (!parsed) continue;
			this.rules.push({ baseDir, ...parsed });
		}
	}

	isIgnored(relPath: string, isDir: boolean): boolean {
		const normalized = normalizeRelativePath(relPath);
		if (normalized === "") return false;
		const segments = normalized.split("/");
		if (segments.includes(".git")) return true;
		for (let depth = 1; depth < segments.length; depth += 1) {
			if (this.matchesDirect(segments.slice(0, depth).join("/"), true)) {
				return true;
			}
		}
		return this.matchesDirect(normalized, isDir);
	}

	private matchesDirect(relPath: string, isDir: boolean): boolean {
		let ignored = false;
		for (const rule of this.rules) {
			let candidate: string;
			if (rule.baseDir === "") {
				candidate = relPath;
			} else {
				if (
					relPath.length <= rule.baseDir.length ||
					!relPath.startsWith(`${rule.baseDir}/`)
				) {
					continue;
				}
				candidate = relPath.slice(rule.baseDir.length + 1);
			}
			if (candidate.length === 0) continue;
			if (rule.dirOnly && !isDir) continue;
			if (!rule.regex.test(candidate)) continue;
			ignored = !rule.negated;
		}
		return ignored;
	}
}
