export type FeedbackResourceMode =
	| "form"
	| "single"
	| "inline-text"
	| "wizard-step";

export type FeedbackSeverity = "error" | "warning" | "info";

export type FeedbackIssueCode =
	| "required"
	| "required_select"
	| "unchanged"
	| "min_length"
	| "max_length"
	| "pattern"
	| "format"
	| "type"
	| "enum"
	| "range"
	| "duplicate"
	| "conflict"
	| "key_governance"
	| "server"
	| "custom"
	| (string & {});

export type FeedbackRemediationKind =
	| "edit_text"
	| "replace_text"
	| "select_option"
	| "apply_default"
	| "allocate_key"
	| "retry"
	| "custom";

export interface FeedbackRemediation {
	kind: FeedbackRemediationKind;
	label?: string;
	suggestedValue?: unknown;
	meta?: Record<string, unknown>;
}

export interface FeedbackIssueDraft {
	field: string;
	attribute?: string;
	label?: string;
	code: FeedbackIssueCode;
	severity?: FeedbackSeverity;
	message?: string;
	rawMessage?: string;
	expected?: unknown;
	received?: unknown;
	params?: Record<string, unknown>;
	remediation?: FeedbackRemediation;
}

export interface FeedbackIssue {
	field: string;
	attribute?: string;
	label: string;
	code: FeedbackIssueCode;
	severity: FeedbackSeverity;
	message: string;
	rawMessage?: string;
	expected?: unknown;
	received?: unknown;
	params?: Record<string, unknown>;
	remediation?: FeedbackRemediation;
}

export type FeedbackFieldKind =
	| "text"
	| "textarea"
	| "select"
	| "reference"
	| "number"
	| "integer"
	| "email"
	| "url"
	| "boolean"
	| "key"
	| "custom";

export interface FeedbackRuleContext {
	field: string;
	values: Record<string, unknown>;
	initialValues?: Record<string, unknown>;
	isNew: boolean;
	mode: FeedbackResourceMode;
}

export interface FeedbackCustomRuleResult {
	valid?: boolean;
	code?: FeedbackIssueCode;
	severity?: FeedbackSeverity;
	message?: string;
	params?: Record<string, unknown>;
	remediation?: FeedbackRemediation;
}

export interface FeedbackFieldRule {
	field: string;
	attribute?: string;
	label?: string;
	description?: string | null;
	kind?: FeedbackFieldKind;
	required?: boolean;
	requireChange?: boolean;
	defaultValue?: unknown;
	trim?: boolean;
	minLength?: number;
	maxLength?: number;
	min?: number;
	max?: number;
	pattern?: RegExp | string;
	enumValues?: readonly string[];
	when?: (
		values: Record<string, unknown>,
		context: FeedbackRuleContext,
	) => boolean;
	validate?: (
		value: unknown,
		context: FeedbackRuleContext,
	) =>
		| FeedbackCustomRuleResult
		| FeedbackIssueDraft[]
		| boolean
		| string
		| null
		| undefined;
	messages?: Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>;
	remediation?: FeedbackRemediation;
}

export interface FeedbackMessageContext {
	field: string;
	attribute?: string;
	label: string;
	code: FeedbackIssueCode;
	severity: FeedbackSeverity;
	mode: FeedbackResourceMode;
	resourceLabel?: string;
	rawMessage?: string;
	expected?: unknown;
	received?: unknown;
	value?: unknown;
	min?: number;
	max?: number;
	params?: Record<string, unknown>;
	issues?: readonly FeedbackIssue[];
}

export type FeedbackMessageTemplate =
	| string
	| ((context: FeedbackMessageContext) => string);

export interface FeedbackSummaryContext {
	mode: FeedbackResourceMode;
	resourceLabel?: string;
	issues: readonly FeedbackIssue[];
	errors: readonly FeedbackIssue[];
	warnings: readonly FeedbackIssue[];
}

export type FeedbackSummaryFormatter =
	| string
	| ((context: FeedbackSummaryContext) => string);

export interface FeedbackMessageCatalog {
	locale?: string;
	tone?: string;
	templates: Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>> & {
		fallback?: FeedbackMessageTemplate;
	};
	singleTemplates?: Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>;
	summary?: {
		form?: FeedbackSummaryFormatter;
		single?: FeedbackSummaryFormatter;
		"inline-text"?: FeedbackSummaryFormatter;
		"wizard-step"?: FeedbackSummaryFormatter;
		warningOnly?: FeedbackSummaryFormatter;
	};
	toast?: {
		error?: FeedbackSummaryFormatter;
		warning?: FeedbackSummaryFormatter;
	};
	fieldLabels?: Record<string, string>;
	fieldMessages?: Record<
		string,
		Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>
	>;
	remediationLabels?: Partial<Record<FeedbackRemediationKind, string>>;
}

export interface FeedbackMessageCatalogOverride {
	locale?: string;
	tone?: string;
	templates?: Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>> & {
		fallback?: FeedbackMessageTemplate;
	};
	singleTemplates?: Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>;
	summary?: Partial<NonNullable<FeedbackMessageCatalog["summary"]>>;
	toast?: Partial<NonNullable<FeedbackMessageCatalog["toast"]>>;
	fieldLabels?: Record<string, string>;
	fieldMessages?: Record<
		string,
		Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>
	>;
	remediationLabels?: Partial<Record<FeedbackRemediationKind, string>>;
}

export interface FeedbackFieldState {
	invalid: boolean;
	severity: FeedbackSeverity | null;
	messages: string[];
	primaryMessage: string;
	issues: FeedbackIssue[];
	remediation?: FeedbackRemediation;
}

export interface FeedbackQuickAction {
	field: string;
	label: string;
	remediation: FeedbackRemediation;
}

export interface FeedbackReport {
	valid: boolean;
	mode: FeedbackResourceMode;
	issues: FeedbackIssue[];
	errors: FeedbackIssue[];
	warnings: FeedbackIssue[];
	byField: Record<string, FeedbackFieldState>;
	firstInvalidField: string | null;
	banner: string;
	toast: string;
	actions: FeedbackQuickAction[];
	normalizedValues?: Record<string, unknown>;
}

export interface NormalizeErrorContext {
	mode: FeedbackResourceMode;
	fields: readonly FeedbackFieldRule[];
	catalog: FeedbackMessageCatalog;
	resourceLabel?: string;
	defaultField?: string;
}

export type FeedbackErrorMapper = (
	error: unknown,
	context: NormalizeErrorContext,
) => FeedbackIssueDraft[] | null | undefined;

export interface ValidateFeedbackOptions {
	fields: readonly FeedbackFieldRule[];
	values: Record<string, unknown>;
	initialValues?: Record<string, unknown>;
	mode?: FeedbackResourceMode;
	isNew?: boolean;
	applyDefaults?: boolean;
	catalog?: FeedbackMessageCatalog;
	messages?: FeedbackMessageCatalogOverride;
	fieldLabels?: Record<string, string>;
	fieldMessages?: Record<
		string,
		Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>
	>;
	resourceLabel?: string;
}

export interface SingleResourceValidateOptions {
	mode?: "single" | "inline-text";
	initialValue?: unknown;
	isNew?: boolean;
	applyDefaults?: boolean;
	catalog?: FeedbackMessageCatalog;
	messages?: FeedbackMessageCatalogOverride;
	fieldLabels?: Record<string, string>;
	resourceLabel?: string;
}

export interface NormalizeErrorFeedbackOptions {
	fields?: readonly FeedbackFieldRule[];
	mode?: FeedbackResourceMode;
	defaultField?: string;
	resourceLabel?: string;
	catalog?: FeedbackMessageCatalog;
	messages?: FeedbackMessageCatalogOverride;
	fieldLabels?: Record<string, string>;
	fieldMessages?: Record<
		string,
		Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>
	>;
	errorMappers?: readonly FeedbackErrorMapper[];
}

export interface AuthoringColumnLike {
	identifier: string;
	name?: string;
	description?: string | null;
	role?: string;
	isRequired?: boolean;
	defaultValue?: unknown;
	enumValues?: readonly string[];
	referenceTarget?: string;
	referenceOptions?: readonly unknown[];
	isKeyField?: boolean;
	config?: {
		role?: string;
		defaultValue?: unknown;
		enumValues?: readonly string[];
		reference?: { targetTable?: string };
	};
}

export interface FromAuthoringColumnsOptions {
	prefix?: string;
	includeKeyField?: boolean;
	labelResolver?: (col: AuthoringColumnLike) => string;
}
