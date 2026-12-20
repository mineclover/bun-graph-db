export {
	buildSchemaErdRelations,
	computeDiagramSubgraph,
	type DiagramDotExportResult,
	type DiagramMode,
	type ErdSchemaRelationInput,
	type ErdSchemaTableInput,
	exportGraphToDot,
	exportSchemaToErdDot,
	GRAPHIFORGE_ROUTING_MODES,
	GRAPHIFORGE_ROUTING_MODE_SET,
	GRAPHIFORGE_THEME_IDS,
	GRAPHIFORGE_THEME_PRESETS,
	type GraphiForgeRoutingMode,
	type GraphiForgeThemePresetId,
	type GraphiForgeThemePresetMeta,
} from "@/application/services/DiagramDotExporter.js";
export {
	exportSchemaToGraphology,
	exportSubgraphToGraphology,
	type GraphologyEdgeEntry,
	type GraphologyNodeEntry,
	type GraphologySchemaExportOptions,
	type GraphologySubgraphExportOptions,
	type SerializedGraphologyGraph,
} from "@/application/services/GraphologyExporter.js";
export { EMBEDDED_STUDIO_CSS as PLATFORM_UI_CSS } from "@/generated/embedded-assets.js";
export {
	createFormValidationAspect,
	type FormFieldRegistration,
	type FormFieldValidationOutcome,
	type FormSubmitAroundOptions,
	type FormValidationAspect,
	type FormValidationAspectOptions,
	type ServerErrorFieldRule,
} from "@/presentation/ui/aspects/FormValidationAspect.js";
export {
	classifyTablesForAudience,
	getWorkspaceAudiencePolicy,
	humanizeTableLabel,
	isSystemOrGovernanceTable,
	isViewAllowedInAudience,
	resolveInitialAudience,
	resolveInitialDensity,
	SYSTEM_LEDGER_TABLE_IDENTIFIERS,
	type WorkspaceAudiencePolicy,
	writeStoredAudience,
	writeStoredDensity,
} from "@/presentation/ui/aspects/WorkspaceAudienceAspect.js";
export {
	AuthoringCommandStack,
	type AuthoringHistoryState,
} from "@/presentation/ui/authoring/AuthoringController.js";
export {
	createDefaultFieldEditorRegistry,
	type FieldEditorRegistry,
} from "@/presentation/ui/authoring/FieldEditorRegistry.js";
export {
	createLocalHeadlessClient,
	type LocalHeadlessClientOptions,
} from "@/presentation/ui/clients/LocalHeadlessClient.js";
export {
	createRemoteHttpClient,
	type RemoteHttpClientOptions,
} from "@/presentation/ui/clients/RemoteHttpClient.js";
export {
	applyFieldValidationState,
	buildFallbackColumnProfile,
	buildTableHandbookMarkdown,
	computeGraphAnalytics,
	decodeHtmlEntities,
	decodeOptionalHtmlEntities,
	focusFirstInvalidControl,
	type IdentifierValidationResult,
	localizeDomainErrorMessage,
	suggestColumnIdentifier,
	suggestTableIdentifier,
	synthesizeSchemaTemplates,
	synthesizeTableDocDraft,
	UI_VIEWS_TABLE_IDENTIFIER,
	validateColumnIdentifier,
	validateRowDraft,
	validateTableIdentifier,
} from "@/presentation/ui/clients/sharedHelpers.js";
export {
	mountSchemaBuilderDialog,
	type SchemaBuilderController,
} from "@/presentation/ui/components/SchemaBuilderDialog.js";
export type {
	AuthoringCommand,
	AutoQueryTemplateSummary,
	ChangeScope,
	CreateRowCommand,
	CreateTableSchemaInput,
	DependencyGraphQuery,
	DiagramRendererCapabilities,
	DiagramRendererKind,
	DiagramRenderRequest,
	DiagramRenderResult,
	DiagramViewMode,
	DiagramViewState,
	FieldEditorContext,
	FieldEditorSpec,
	GraphQLRunResult,
	GraphSubgraph,
	GraphSubgraphEdge,
	GraphSubgraphNode,
	IGraphPlatformClient,
	IVisualizationPlugin,
	MoveHierarchyCommand,
	PlatformDocCategory,
	PlatformMode,
	PlatformRelation,
	PlatformRelationType,
	PlatformRow,
	PlatformSignalBreakdown,
	PlatformTableDoc,
	PlatformTableSummary,
	PlatformValidationIssue,
	PlatformValidationReport,
	RelationCommand,
	SavedViewConfig,
	SaveTableDocCommand,
	SchemaColumnDraft,
	UiAudienceMode,
	UiDensityMode,
	UpdateRowCommand,
	ViewDataSlice,
	ViewIntent,
	ViewPluginId,
} from "@/presentation/ui/contracts.js";
export { createQueryComposerViewPlugin } from "@/presentation/ui/views/QueryComposerViewPlugin.js";
export {
	GraphMemoryWorkspaceElement,
	registerGraphMemoryWorkspace,
} from "@/presentation/ui/GraphMemoryWorkspaceElement.js";
export {
	type GraphPlatformWorkspaceHandle,
	type MountGraphPlatformWorkspaceOptions,
	mountGraphPlatformWorkspace,
} from "@/presentation/ui/GraphPlatformWorkspace.js";
export { createAuditViewPlugin } from "@/presentation/ui/views/AuditViewPlugin.js";
export { createBoardViewPlugin } from "@/presentation/ui/views/BoardViewPlugin.js";
export { createDocsViewPlugin } from "@/presentation/ui/views/DocsViewPlugin.js";
export { createGraphViewPlugin } from "@/presentation/ui/views/GraphViewPlugin.js";
export { createOutlineViewPlugin } from "@/presentation/ui/views/OutlineViewPlugin.js";
export { createTableViewPlugin } from "@/presentation/ui/views/TableViewPlugin.js";
export { createTimelineViewPlugin } from "@/presentation/ui/views/TimelineViewPlugin.js";
export { createDefaultViewRegistry } from "@/presentation/ui/views/ViewRegistry.js";
export * from "@/core/feedback/index.js";
export {
	bindFeedbackToDom,
	type DomFeedbackBinderOptions,
	type DomFeedbackBindingHandle,
	type DomFeedbackFieldBinding,
	renderFeedbackReportToDom,
} from "@/presentation/ui/feedback/DomFeedbackBinder.js";
