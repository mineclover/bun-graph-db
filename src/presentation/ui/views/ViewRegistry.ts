import type { FieldEditorRegistry } from "@/presentation/ui/authoring/FieldEditorRegistry.js";
import type {
	IGraphPlatformClient,
	IVisualizationPlugin,
} from "@/presentation/ui/contracts.js";
import { createAuditViewPlugin } from "@/presentation/ui/views/AuditViewPlugin.js";
import { createBoardViewPlugin } from "@/presentation/ui/views/BoardViewPlugin.js";
import { createDocsViewPlugin } from "@/presentation/ui/views/DocsViewPlugin.js";
import { createGraphViewPlugin } from "@/presentation/ui/views/GraphViewPlugin.js";
import { createOutlineViewPlugin } from "@/presentation/ui/views/OutlineViewPlugin.js";
import { createQueryComposerViewPlugin } from "@/presentation/ui/views/QueryComposerViewPlugin.js";
import { createTableViewPlugin } from "@/presentation/ui/views/TableViewPlugin.js";
import { createTimelineViewPlugin } from "@/presentation/ui/views/TimelineViewPlugin.js";

export function createDefaultViewRegistry(
	editors: FieldEditorRegistry,
	client?: IGraphPlatformClient,
): IVisualizationPlugin[] {
	return [
		createTableViewPlugin(editors),
		createDocsViewPlugin(),
		createOutlineViewPlugin(),
		createBoardViewPlugin(),
		createGraphViewPlugin(),
		createTimelineViewPlugin(),
		createQueryComposerViewPlugin({ client, editors }),
		createAuditViewPlugin(),
	];
}
