export interface RovingFocusHandle {
	sync(): void;
}

let workspaceInstanceCounter = 0;

export function nextWorkspaceInstancePrefix(): string {
	workspaceInstanceCounter += 1;
	return `bgdb-ws-${workspaceInstanceCounter}-`;
}

export function resolveInitialTheme(): "light" | "dark" {
	try {
		if (typeof localStorage !== "undefined") {
			const stored = localStorage.getItem("bun_graph_db_theme");
			if (stored === "dark" || stored === "light") {
				return stored;
			}
		}
	} catch {
		// ignore sandbox storage restrictions
	}
	try {
		if (
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-color-scheme: dark)").matches
		) {
			return "dark";
		}
	} catch {
		// ignore unsupported matchMedia
	}
	return "light";
}

export function readQuickstartVisible(): boolean {
	try {
		if (typeof localStorage !== "undefined") {
			const stored = localStorage.getItem("bun_graph_db_show_quickstart");
			if (stored === "false") return false;
			if (stored === "true") return true;
		}
	} catch {
		// ignore sandbox storage restrictions
	}
	return false;
}

export function writeQuickstartVisible(visible: boolean): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(
				"bun_graph_db_show_quickstart",
				visible ? "true" : "false",
			);
		}
	} catch {
		// ignore sandbox storage restrictions
	}
}

export function confirmDestructiveAction(message: string): boolean {
	try {
		if (
			typeof window !== "undefined" &&
			typeof window.confirm === "function"
		) {
			return window.confirm(message);
		}
	} catch {
		// ignore restricted environments
	}
	return true;
}

export function installRovingFocusFallback(
	container: HTMLElement,
	selector: string,
	orientation: "horizontal" | "vertical" = "horizontal",
): RovingFocusHandle {
	if (
		typeof HTMLElement !== "undefined" &&
		"focusGroup" in HTMLElement.prototype
	) {
		return { sync: () => {} };
	}
	const getItems = (): HTMLElement[] =>
		Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
			(el) => !el.hidden,
		);
	const sync = (): void => {
		const items = getItems();
		const active =
			items.find((el) => el.getAttribute("aria-selected") === "true") ??
			items[0];
		for (const item of items) {
			item.tabIndex = item === active ? 0 : -1;
		}
	};
	sync();
	container.addEventListener("focusin", (event) => {
		const target = event.target as HTMLElement | null;
		const items = getItems();
		if (target && items.includes(target)) {
			for (const item of items) item.tabIndex = item === target ? 0 : -1;
		}
	});
	container.addEventListener("keydown", (event) => {
		const items = getItems();
		if (items.length === 0) return;
		const currentIdx = items.indexOf(document.activeElement as HTMLElement);
		if (currentIdx < 0) return;
		const nextKey = orientation === "horizontal" ? "ArrowRight" : "ArrowDown";
		const prevKey = orientation === "horizontal" ? "ArrowLeft" : "ArrowUp";
		let targetIdx = -1;
		if (event.key === nextKey) targetIdx = (currentIdx + 1) % items.length;
		else if (event.key === prevKey)
			targetIdx = (currentIdx - 1 + items.length) % items.length;
		else if (event.key === "Home") targetIdx = 0;
		else if (event.key === "End") targetIdx = items.length - 1;
		if (targetIdx >= 0) {
			event.preventDefault();
			const target = items[targetIdx];
			if (target) {
				target.tabIndex = 0;
				target.focus();
			}
		}
	});
	return { sync };
}

export function buildFilterQueryFromFacets(
	facets: Record<string, string>,
): string | undefined {
	const entries = Object.entries(facets).filter(([, v]) => v.length > 0);
	if (entries.length === 0) return undefined;
	return entries
		.map(
			([k, v]) =>
				`${k}:"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
		)
		.join(" AND ");
}

export function downloadTextFile(
	filename: string,
	content: string,
	mimeType: string,
): boolean {
	if (typeof document === "undefined" || typeof URL === "undefined") {
		return false;
	}
	if (typeof URL.createObjectURL !== "function") {
		return false;
	}
	const blob = new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	anchor.style.display = "none";
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	return true;
}
