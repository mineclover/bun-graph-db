import type { HeadlessGraphDb } from "@/core/HeadlessGraphDb.js";
import {
	createLocalHeadlessClient,
	type LocalHeadlessClientOptions,
} from "@/presentation/ui/clients/LocalHeadlessClient.js";
import { createRemoteHttpClient } from "@/presentation/ui/clients/RemoteHttpClient.js";
import type {
	IGraphPlatformClient,
	PlatformMode,
	UiAudienceMode,
	UiDensityMode,
	ViewPluginId,
} from "@/presentation/ui/contracts.js";
import {
	type GraphPlatformWorkspaceHandle,
	mountGraphPlatformWorkspace,
} from "@/presentation/ui/GraphPlatformWorkspace.js";

function getBaseHTMLElement(): typeof HTMLElement {
	return typeof HTMLElement !== "undefined"
		? HTMLElement
		: (class {} as typeof HTMLElement);
}

export class GraphMemoryWorkspaceElement extends getBaseHTMLElement() {
	static get observedAttributes(): string[] {
		return [
			"mode",
			"endpoint-base",
			"title",
			"version",
			"table",
			"view",
			"audience",
			"density",
		];
	}

	private client: IGraphPlatformClient | null = null;
	private handle: GraphPlatformWorkspaceHandle | null = null;

	connectedCallback(): void {
		this.initRemoteClientIfNeeded();
		this.mountWorkspace();
	}

	attributeChangedCallback(
		name: string,
		oldValue: string | null,
		newValue: string | null,
	): void {
		if (oldValue === newValue || !this.isConnected) return;
		if (name === "table") {
			if (newValue) {
				void this.handle?.selectTable(newValue);
			}
			return;
		}
		if (name === "view") {
			if (newValue) {
				this.handle?.selectView(newValue as ViewPluginId);
			}
			return;
		}
		if (name === "audience") {
			if (newValue === "user" || newValue === "developer") {
				this.handle?.setAudience(newValue as UiAudienceMode);
			}
			return;
		}
		if (name === "density") {
			if (newValue === "comfortable" || newValue === "compact") {
				this.handle?.setDensity(newValue as UiDensityMode);
			}
			return;
		}
		if (name === "mode" || name === "endpoint-base") {
			const mode =
				(this.getAttribute("mode") as PlatformMode | null) ?? "remote-http";
			if (mode !== "local-headless") {
				this.client = null;
				this.initRemoteClientIfNeeded();
			}
			this.mountWorkspace();
			return;
		}
		if (name === "title" || name === "version") {
			this.mountWorkspace();
		}
	}

	private initRemoteClientIfNeeded(): void {
		if (this.client) return;
		const mode =
			(this.getAttribute("mode") as PlatformMode | null) ?? "remote-http";
		if (mode === "local-headless") return;
		let savedToken = "";
		try {
			if (typeof sessionStorage !== "undefined") {
				savedToken = sessionStorage.getItem("bun_graph_db_token") ?? "";
			}
		} catch {
			savedToken = "";
		}
		this.client = createRemoteHttpClient({
			baseUrl: this.getAttribute("endpoint-base") ?? "",
			token: savedToken,
			mode: mode === "cloudflare-do" ? "cloudflare-do" : "remote-http",
		});
	}

	disconnectedCallback(): void {
		this.handle?.destroy();
		this.handle = null;
	}

	connectClient(client: IGraphPlatformClient): void {
		this.client = client;
		this.mountWorkspace();
	}

	connectHeadlessDb(
		db: HeadlessGraphDb,
		options?: LocalHeadlessClientOptions,
	): IGraphPlatformClient {
		const client = createLocalHeadlessClient(db, options);
		this.connectClient(client);
		return client;
	}

	async refresh(): Promise<void> {
		await this.handle?.refresh();
	}

	private mountWorkspace(): void {
		if (!this.isConnected || !this.client) return;
		this.handle?.destroy();
		const audienceAttr = this.getAttribute("audience");
		const densityAttr = this.getAttribute("density");
		this.handle = mountGraphPlatformWorkspace(this, this.client, {
			title: this.getAttribute("title") ?? undefined,
			version: this.getAttribute("version") ?? undefined,
			initialTable: this.getAttribute("table") ?? undefined,
			initialView:
				(this.getAttribute("view") as ViewPluginId | null) ?? undefined,
			initialAudience:
				audienceAttr === "user" || audienceAttr === "developer"
					? audienceAttr
					: undefined,
			initialDensity:
				densityAttr === "comfortable" || densityAttr === "compact"
					? densityAttr
					: undefined,
		});
	}
}

export function registerGraphMemoryWorkspace(
	tagName = "graph-memory-workspace",
): typeof GraphMemoryWorkspaceElement {
	if (typeof customElements !== "undefined" && !customElements.get(tagName)) {
		customElements.define(tagName, GraphMemoryWorkspaceElement);
	}
	return GraphMemoryWorkspaceElement;
}
