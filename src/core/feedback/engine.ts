import {
	createFeedbackCatalog,
	KO_DEFAULT_FEEDBACK_CATALOG,
	resolveBannerAndToast,
	resolveFieldLabel,
	resolveIssueMessage,
	resolveRemediationLabel,
} from "./catalog.js";
import type {
	AuthoringColumnLike,
	FeedbackFieldKind,
	FeedbackFieldRule,
	FeedbackFieldState,
	FeedbackIssue,
	FeedbackIssueCode,
	FeedbackIssueDraft,
	FeedbackMessageCatalog,
	FeedbackMessageContext,
	FeedbackQuickAction,
	FeedbackRemediation,
	FeedbackReport,
	FeedbackResourceMode,
	FeedbackRuleContext,
	FromAuthoringColumnsOptions,
	NormalizeErrorContext,
	NormalizeErrorFeedbackOptions,
	SingleResourceValidateOptions,
	ValidateFeedbackOptions,
} from "./types.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isBlankFeedbackValue(value: unknown): boolean {
	if (value === undefined || value === null) return true;
	if (typeof value === "string") return value.trim().length === 0;
	if (Array.isArray(value)) return value.length === 0;
	return false;
}

function readFieldValue(
	values: Record<string, unknown>,
	field: string,
	attribute?: string,
): unknown {
	if (Object.hasOwn(values, field)) {
		return values[field];
	}
	if (field.includes(".")) {
		const parts = field.split(".");
		let cur: unknown = values;
		for (const part of parts) {
			if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
				cur = undefined;
				break;
			}
			cur = (cur as Record<string, unknown>)[part];
		}
		if (cur !== undefined) return cur;
	}
	if (attribute && Object.hasOwn(values, attribute)) {
		return values[attribute];
	}
	return undefined;
}

function writeFieldValue(
	target: Record<string, unknown>,
	field: string,
	value: unknown,
): void {
	if (!field.includes(".")) {
		target[field] = value;
		return;
	}
	const parts = field.split(".");
	let cur: Record<string, unknown> = target;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i];
		if (!part) continue;
		const existing = cur[part];
		if (
			existing === null ||
			typeof existing !== "object" ||
			Array.isArray(existing)
		) {
			const next: Record<string, unknown> = {};
			cur[part] = next;
			cur = next;
		} else {
			const next = { ...(existing as Record<string, unknown>) };
			cur[part] = next;
			cur = next;
		}
	}
	const leaf = parts[parts.length - 1];
	if (leaf) cur[leaf] = value;
}

function cloneTopValues(
	values: Record<string, unknown>,
): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(values)) {
		if (v !== null && typeof v === "object" && !Array.isArray(v)) {
			copy[k] = { ...(v as Record<string, unknown>) };
		} else {
			copy[k] = v;
		}
	}
	return copy;
}

export function applyFieldDefaults(
	fields: readonly FeedbackFieldRule[],
	values: Record<string, unknown>,
	options?: { isNew?: boolean },
): Record<string, unknown> {
	const isNew = options?.isNew ?? true;
	const result = cloneTopValues(values);
	if (!isNew) return result;

	for (const rule of fields) {
		if (rule.defaultValue === undefined) continue;
		const current = readFieldValue(result, rule.field, rule.attribute);
		if (isBlankFeedbackValue(current)) {
			writeFieldValue(result, rule.field, rule.defaultValue);
		}
	}
	return result;
}

function valuesEqual(a: unknown, b: unknown, trim: boolean): boolean {
	if (a === b) return true;
	if (trim && typeof a === "string" && typeof b === "string") {
		return a.trim() === b.trim();
	}
	if (
		(a === undefined || a === null || a === "") &&
		(b === undefined || b === null || b === "")
	) {
		return true;
	}
	return false;
}

function buildReportFromIssues(options: {
	mode: FeedbackResourceMode;
	issues: FeedbackIssue[];
	catalog: FeedbackMessageCatalog;
	resourceLabel?: string;
	normalizedValues?: Record<string, unknown>;
}): FeedbackReport {
	const { mode, issues, catalog, resourceLabel, normalizedValues } = options;
	const errors = issues.filter((i) => i.severity === "error");
	const warnings = issues.filter((i) => i.severity === "warning");

	const byField: Record<string, FeedbackFieldState> = {};
	const actions: FeedbackQuickAction[] = [];

	for (const issue of issues) {
		let state = byField[issue.field];
		if (!state) {
			state = {
				invalid: false,
				severity: null,
				messages: [],
				primaryMessage: "",
				issues: [],
			};
			byField[issue.field] = state;
		}
		state.issues.push(issue);
		state.messages.push(issue.message);
		if (!state.primaryMessage) {
			state.primaryMessage = issue.message;
		}
		if (issue.severity === "error") {
			state.invalid = true;
			state.severity = "error";
		} else if (state.severity === null) {
			state.severity = issue.severity;
		}
		if (issue.remediation && !state.remediation) {
			state.remediation = issue.remediation;
			actions.push({
				field: issue.field,
				label:
					issue.remediation.label ??
					resolveRemediationLabel(
						issue.remediation.kind,
						catalog,
						"수정 적용",
					),
				remediation: issue.remediation,
			});
		}
	}

	const firstInvalidField =
		errors[0]?.field ?? issues[0]?.field ?? null;

	const { banner, toast } = resolveBannerAndToast({
		mode,
		resourceLabel,
		issues,
		errors,
		warnings,
		catalog,
	});

	return {
		valid: errors.length === 0,
		mode,
		issues,
		errors,
		warnings,
		byField,
		firstInvalidField,
		banner,
		toast,
		actions,
		...(normalizedValues ? { normalizedValues } : {}),
	};
}

function materializeIssue(options: {
	draft: FeedbackIssueDraft;
	rule?: FeedbackFieldRule;
	mode: FeedbackResourceMode;
	catalog: FeedbackMessageCatalog;
	resourceLabel?: string;
}): FeedbackIssue {
	const { draft, rule, mode, catalog, resourceLabel } = options;
	const attribute = draft.attribute ?? rule?.attribute;
	const label = resolveFieldLabel(draft.field, {
		attribute,
		explicitLabel: draft.label,
		rule,
		catalog,
	});
	const severity = draft.severity ?? "error";
	const msgCtx: FeedbackMessageContext = {
		field: draft.field,
		attribute,
		label,
		code: draft.code,
		severity,
		mode,
		resourceLabel,
		rawMessage: draft.rawMessage ?? draft.message,
		expected: draft.expected,
		received: draft.received,
		value: draft.params?.value,
		min: typeof draft.params?.min === "number" ? draft.params.min : rule?.minLength ?? rule?.min,
		max: typeof draft.params?.max === "number" ? draft.params.max : rule?.maxLength ?? rule?.max,
		params: draft.params,
	};
	const message = resolveIssueMessage({
		code: draft.code,
		mode,
		context: msgCtx,
		explicitMessage: draft.message,
		rule,
		catalog,
	});
	return {
		field: draft.field,
		...(attribute ? { attribute } : {}),
		label,
		code: draft.code,
		severity,
		message,
		...(draft.rawMessage ? { rawMessage: draft.rawMessage } : {}),
		...(draft.expected !== undefined ? { expected: draft.expected } : {}),
		...(draft.received !== undefined ? { received: draft.received } : {}),
		...(draft.params ? { params: draft.params } : {}),
		...(draft.remediation ? { remediation: draft.remediation } : {}),
	};
}

function parseNumeric(value: unknown): number | null {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const n = Number(value.trim());
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

export function validateFeedback(
	options: ValidateFeedbackOptions,
): FeedbackReport {
	const mode: FeedbackResourceMode = options.mode ?? "form";
	const isNew = options.isNew ?? options.initialValues === undefined;
	const baseCatalog = options.catalog ?? KO_DEFAULT_FEEDBACK_CATALOG;
	const catalog =
		options.messages || options.fieldLabels || options.fieldMessages
			? createFeedbackCatalog(baseCatalog, options.messages, {
					...(options.fieldLabels ? { fieldLabels: options.fieldLabels } : {}),
					...(options.fieldMessages
						? { fieldMessages: options.fieldMessages }
						: {}),
				})
			: baseCatalog;

	const workingValues =
		options.applyDefaults !== false
			? applyFieldDefaults(options.fields, options.values, { isNew })
			: cloneTopValues(options.values);

	const issues: FeedbackIssue[] = [];

	for (const rule of options.fields) {
		const ruleCtx: FeedbackRuleContext = {
			field: rule.field,
			values: workingValues,
			initialValues: options.initialValues,
			isNew,
			mode,
		};
		if (rule.when && !rule.when(workingValues, ruleCtx)) {
			continue;
		}

		let value = readFieldValue(workingValues, rule.field, rule.attribute);
		const shouldTrim = rule.trim !== false;
		if (shouldTrim && typeof value === "string") {
			const trimmed = value.trim();
			if (trimmed !== value) {
				value = trimmed;
				writeFieldValue(workingValues, rule.field, trimmed);
			}
		}

		const pushDraft = (draft: FeedbackIssueDraft): void => {
			issues.push(
				materializeIssue({
					draft,
					rule,
					mode,
					catalog,
					resourceLabel: options.resourceLabel,
				}),
			);
		};

		if (rule.required && isBlankFeedbackValue(value)) {
			const isSelect =
				rule.kind === "select" ||
				rule.kind === "reference" ||
				Boolean(rule.enumValues && rule.enumValues.length > 0);
			pushDraft({
				field: rule.field,
				attribute: rule.attribute,
				code: isSelect ? "required_select" : "required",
				remediation:
					rule.remediation ??
					(rule.defaultValue !== undefined
						? {
								kind: "apply_default",
								suggestedValue: rule.defaultValue,
								label: resolveRemediationLabel(
									"apply_default",
									catalog,
									"기본값 적용",
								),
							}
						: isSelect
							? {
									kind: "select_option",
									label: resolveRemediationLabel(
										"select_option",
										catalog,
										"항목 선택",
									),
								}
							: {
									kind: "edit_text",
									label: resolveRemediationLabel(
										"edit_text",
										catalog,
										"텍스트 입력",
									),
								}),
			});
			continue;
		}

		if (rule.requireChange && options.initialValues !== undefined) {
			const prev = readFieldValue(
				options.initialValues,
				rule.field,
				rule.attribute,
			);
			if (valuesEqual(value, prev, shouldTrim)) {
				pushDraft({
					field: rule.field,
					attribute: rule.attribute,
					code: "unchanged",
					params: { value, previousValue: prev },
					remediation: rule.remediation ?? {
						kind: "edit_text",
						label: resolveRemediationLabel(
							"edit_text",
							catalog,
							"텍스트 수정",
						),
					},
				});
				continue;
			}
		}

		if (isBlankFeedbackValue(value)) {
			// Still allow custom validator on optional empty fields if provided
			if (!rule.validate) continue;
		} else {
			if (
				rule.enumValues &&
				rule.enumValues.length > 0 &&
				!rule.enumValues.includes(String(value))
			) {
				pushDraft({
					field: rule.field,
					attribute: rule.attribute,
					code: "enum",
					expected: rule.enumValues,
					received: String(value),
					params: { value },
				});
			}

			if (rule.kind === "integer") {
				const num = parseNumeric(value);
				if (num === null || !Number.isInteger(num)) {
					pushDraft({
						field: rule.field,
						attribute: rule.attribute,
						code: "type",
						expected: "integer",
						received: value,
						params: { value },
					});
				} else {
					if (rule.min !== undefined && num < rule.min) {
						pushDraft({
							field: rule.field,
							attribute: rule.attribute,
							code: "range",
							params: { value: num, min: rule.min, max: rule.max },
						});
					}
					if (rule.max !== undefined && num > rule.max) {
						pushDraft({
							field: rule.field,
							attribute: rule.attribute,
							code: "range",
							params: { value: num, min: rule.min, max: rule.max },
						});
					}
				}
			} else if (rule.kind === "number") {
				const num = parseNumeric(value);
				if (num === null) {
					pushDraft({
						field: rule.field,
						attribute: rule.attribute,
						code: "type",
						expected: "number",
						received: value,
						params: { value },
					});
				} else {
					if (rule.min !== undefined && num < rule.min) {
						pushDraft({
							field: rule.field,
							attribute: rule.attribute,
							code: "range",
							params: { value: num, min: rule.min, max: rule.max },
						});
					}
					if (rule.max !== undefined && num > rule.max) {
						pushDraft({
							field: rule.field,
							attribute: rule.attribute,
							code: "range",
							params: { value: num, min: rule.min, max: rule.max },
						});
					}
				}
			}

			if (rule.kind === "email" && typeof value === "string") {
				if (!EMAIL_REGEX.test(value)) {
					pushDraft({
						field: rule.field,
						attribute: rule.attribute,
						code: "format",
						expected: "email",
						received: value,
						params: { value },
					});
				}
			}

			if (rule.kind === "url" && typeof value === "string") {
				try {
					new URL(value);
				} catch {
					pushDraft({
						field: rule.field,
						attribute: rule.attribute,
						code: "format",
						expected: "url",
						received: value,
						params: { value },
					});
				}
			}

			if (typeof value === "string") {
				if (rule.minLength !== undefined && value.length < rule.minLength) {
					pushDraft({
						field: rule.field,
						attribute: rule.attribute,
						code: "min_length",
						params: { value, min: rule.minLength },
					});
				}
				if (rule.maxLength !== undefined && value.length > rule.maxLength) {
					pushDraft({
						field: rule.field,
						attribute: rule.attribute,
						code: "max_length",
						params: { value, max: rule.maxLength },
					});
				}
				if (rule.pattern) {
					const rx =
						typeof rule.pattern === "string"
							? new RegExp(rule.pattern)
							: rule.pattern;
					if (!rx.test(value)) {
						pushDraft({
							field: rule.field,
							attribute: rule.attribute,
							code: "pattern",
							received: value,
							params: { value },
						});
					}
				}
			}
		}

		if (rule.validate) {
			const customOut = rule.validate(value, ruleCtx);
			if (customOut === false) {
				pushDraft({
					field: rule.field,
					attribute: rule.attribute,
					code: "custom",
					params: { value },
				});
			} else if (typeof customOut === "string") {
				pushDraft({
					field: rule.field,
					attribute: rule.attribute,
					code: "custom",
					message: customOut,
					rawMessage: customOut,
					params: { value },
				});
			} else if (Array.isArray(customOut)) {
				for (const item of customOut) {
					pushDraft({
						...item,
						field: item.field || rule.field,
					});
				}
			} else if (
				customOut &&
				typeof customOut === "object" &&
				customOut.valid === false
			) {
				pushDraft({
					field: rule.field,
					attribute: rule.attribute,
					code: customOut.code ?? "custom",
					severity: customOut.severity,
					message: customOut.message,
					rawMessage: customOut.message,
					params: { ...(customOut.params ?? {}), value },
					remediation: customOut.remediation ?? rule.remediation,
				});
			}
		}
	}

	return buildReportFromIssues({
		mode,
		issues,
		catalog,
		resourceLabel: options.resourceLabel,
		normalizedValues: workingValues,
	});
}

export function validateSingleResourceFeedback(
	rule: Omit<FeedbackFieldRule, "field"> & { field?: string },
	value: unknown,
	options?: SingleResourceValidateOptions,
): FeedbackReport {
	const field = rule.field ?? "value";
	const normalizedRule: FeedbackFieldRule = {
		...rule,
		field,
	};
	return validateFeedback({
		fields: [normalizedRule],
		values: { [field]: value },
		...(options?.initialValue !== undefined
			? { initialValues: { [field]: options.initialValue } }
			: {}),
		mode: options?.mode ?? "single",
		isNew: options?.isNew,
		applyDefaults: options?.applyDefaults,
		catalog: options?.catalog,
		messages: options?.messages,
		fieldLabels: options?.fieldLabels,
		resourceLabel: options?.resourceLabel ?? rule.label,
	});
}

function normalizeServerIssueCode(rawCode: unknown, rawMessage: string): FeedbackIssueCode {
	if (typeof rawCode === "string") {
		const lower = rawCode.toLowerCase();
		if (
			lower.includes("positional_key_pollution") ||
			lower.includes("key_pattern") ||
			lower.includes("check_digit") ||
			lower.includes("key_governance")
		) {
			return "key_governance";
		}
		if (lower === "required" || lower === "missing_required") return "required";
		if (lower === "required_select") return "required_select";
		if (lower === "type" || lower === "type_mismatch") return "type";
		if (lower === "format") return "format";
		if (lower === "enum") return "enum";
		if (lower === "pattern") return "pattern";
		if (lower === "minimum" || lower === "maximum" || lower === "range") return "range";
		if (lower === "minlength" || lower === "min_length") return "min_length";
		if (lower === "maxlength" || lower === "max_length") return "max_length";
		if (lower === "duplicate" || lower === "unique") return "duplicate";
		if (lower === "conflict") return "conflict";
		if (lower === "unchanged") return "unchanged";
	}
	if (/already exists|unique constraint|중복/i.test(rawMessage)) {
		return "duplicate";
	}
	if (/unchanged|변경된 내용이 없/i.test(rawMessage)) {
		return "unchanged";
	}
	if (/conflict|충돌/i.test(rawMessage)) {
		return "conflict";
	}
	if (/cannot be empty|is required|필수/i.test(rawMessage)) {
		return "required";
	}
	return "server";
}

function fieldFromPointerOrPath(
	entry: Record<string, unknown>,
	fields: readonly FeedbackFieldRule[],
	defaultField: string,
): { field: string; attribute?: string } {
	const rawField =
		typeof entry.field === "string"
			? entry.field.trim()
			: typeof entry.path === "string"
				? entry.path
						.replace(/^#\/?/, "")
						.split("/")
						.filter(Boolean)
						.map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))
						.join(".")
				: "";

	if (!rawField) {
		return { field: defaultField };
	}

	const attr =
		typeof entry.attribute === "string"
			? entry.attribute
			: rawField.startsWith("attributes.")
				? rawField.slice("attributes.".length)
				: undefined;

	const matched = fields.find(
		(f) => f.field === rawField || f.attribute === rawField || (attr && f.attribute === attr),
	);
	if (matched) {
		return {
			field: matched.field,
			attribute: matched.attribute ?? attr,
		};
	}
	return {
		field: rawField,
		...(attr ? { attribute: attr } : {}),
	};
}

function extractRawErrorObject(error: unknown): {
	message: string;
	status?: number;
	code?: string;
	details?: Record<string, unknown>;
	validationErrors?: Array<Record<string, unknown>>;
} {
	if (typeof error === "string") {
		return { message: error };
	}
	if (error === null || typeof error !== "object") {
		return { message: String(error) };
	}
	const rec = error as Record<string, unknown>;
	const context =
		rec.context !== null && typeof rec.context === "object"
			? (rec.context as Record<string, unknown>)
			: undefined;
	const details =
		rec.details !== null && typeof rec.details === "object"
			? (rec.details as Record<string, unknown>)
			: context;

	const rawValidationErrors =
		(Array.isArray(details?.validationErrors) ? details?.validationErrors : null) ??
		(Array.isArray(rec.validationErrors) ? rec.validationErrors : null) ??
		(Array.isArray(rec.errors) ? rec.errors : null) ??
		(Array.isArray(rec.issues) ? rec.issues : null);

	const message =
		typeof rec.message === "string"
			? rec.message
			: typeof rec.error === "string"
				? rec.error
				: String(error);

	const status =
		typeof rec.statusCode === "number"
			? rec.statusCode
			: typeof rec.status === "number"
				? rec.status
				: undefined;

	const code = typeof rec.code === "string" ? rec.code : undefined;

	return {
		message,
		status,
		code,
		details: details ?? undefined,
		validationErrors: rawValidationErrors
			? rawValidationErrors.filter(
					(e): e is Record<string, unknown> =>
						e !== null && typeof e === "object",
				)
			: undefined,
	};
}

export function normalizeErrorFeedback(
	error: unknown,
	options?: NormalizeErrorFeedbackOptions,
): FeedbackReport {
	const mode: FeedbackResourceMode = options?.mode ?? "form";
	const fields = options?.fields ?? [];
	const defaultField = options?.defaultField ?? fields[0]?.field ?? "_form";
	const baseCatalog = options?.catalog ?? KO_DEFAULT_FEEDBACK_CATALOG;
	const catalog =
		options?.messages || options?.fieldLabels || options?.fieldMessages
			? createFeedbackCatalog(baseCatalog, options.messages, {
					...(options.fieldLabels ? { fieldLabels: options.fieldLabels } : {}),
					...(options.fieldMessages
						? { fieldMessages: options.fieldMessages }
						: {}),
				})
			: baseCatalog;

	const ruleByField = new Map<string, FeedbackFieldRule>();
	const ruleByAttr = new Map<string, FeedbackFieldRule>();
	for (const r of fields) {
		ruleByField.set(r.field, r);
		if (r.attribute) ruleByAttr.set(r.attribute, r);
	}

	const normCtx: NormalizeErrorContext = {
		mode,
		fields,
		catalog,
		resourceLabel: options?.resourceLabel,
		defaultField,
	};

	let drafts: FeedbackIssueDraft[] | null = null;
	for (const mapper of options?.errorMappers ?? []) {
		const mapped = mapper(error, normCtx);
		if (mapped && mapped.length > 0) {
			drafts = mapped;
			break;
		}
	}

	if (!drafts) {
		const info = extractRawErrorObject(error);
		if (info.validationErrors && info.validationErrors.length > 0) {
			drafts = info.validationErrors.map((entry) => {
				const { field, attribute } = fieldFromPointerOrPath(
					entry,
					fields,
					defaultField,
				);
				const rawMsg =
					typeof entry.message === "string" ? entry.message : info.message;
				const code = normalizeServerIssueCode(entry.code, rawMsg);
				const suggestion =
					entry.suggestedValue ??
					(entry.remediation &&
					typeof entry.remediation === "object"
						? (entry.remediation as Record<string, unknown>).suggestedValue
						: undefined);
				const remediation: FeedbackRemediation | undefined =
					entry.remediation && typeof entry.remediation === "object"
						? (entry.remediation as FeedbackRemediation)
						: code === "key_governance"
							? { kind: "allocate_key" }
							: code === "duplicate" || code === "conflict"
								? suggestion !== undefined
									? { kind: "replace_text", suggestedValue: suggestion }
									: { kind: "edit_text" }
								: code === "unchanged"
									? { kind: "edit_text" }
									: undefined;

				return {
					field,
					...(attribute ? { attribute } : {}),
					...(typeof entry.label === "string" ? { label: entry.label } : {}),
					code,
					rawMessage: rawMsg,
					expected: entry.expected,
					received: entry.received,
					...(remediation ? { remediation } : {}),
				};
			});
		} else {
			const code = normalizeServerIssueCode(info.code, info.message);
			const keyRuleMatch = fields.find(
				(f) => f.kind === "key" || f.field.endsWith("code"),
			);
			const targetField =
				code === "key_governance" && keyRuleMatch
					? keyRuleMatch.field
					: defaultField;
			const suggestion =
				info.details && "suggestedValue" in info.details
					? info.details.suggestedValue
					: undefined;
			const remediation: FeedbackRemediation | undefined =
				code === "key_governance"
					? { kind: "allocate_key" }
					: code === "duplicate" || code === "conflict"
						? suggestion !== undefined
							? { kind: "replace_text", suggestedValue: suggestion }
							: { kind: "edit_text" }
						: code === "unchanged"
							? { kind: "edit_text" }
							: undefined;

			drafts = [
				{
					field: targetField,
					code: info.status === 409 && code === "server" ? "conflict" : code,
					rawMessage: info.message,
					...(remediation ? { remediation } : {}),
				},
			];
		}
	}

	const issues = drafts.map((draft) => {
		const rule =
			ruleByField.get(draft.field) ??
			(draft.attribute ? ruleByAttr.get(draft.attribute) : undefined);
		return materializeIssue({
			draft,
			rule,
			mode,
			catalog,
			resourceLabel: options?.resourceLabel,
		});
	});

	return buildReportFromIssues({
		mode,
		issues,
		catalog,
		resourceLabel: options?.resourceLabel,
	});
}

function inferKindFromColumn(col: AuthoringColumnLike): FeedbackFieldKind {
	if (col.isKeyField || col.role === "slug" || col.config?.role === "slug") {
		return "key";
	}
	const enumVals = col.enumValues ?? col.config?.enumValues;
	const refTarget = col.referenceTarget ?? col.config?.reference?.targetTable;
	if (
		refTarget ||
		col.role === "reference" ||
		col.config?.role === "reference" ||
		(col.referenceOptions && col.referenceOptions.length > 0)
	) {
		return "reference";
	}
	if (enumVals && enumVals.length > 0) {
		return "select";
	}
	const role = col.role ?? col.config?.role;
	if (role === "metric" || role === "priority") return "integer";
	if (role === "body") return "textarea";
	return "text";
}

export function fromAuthoringColumns(
	columns: readonly AuthoringColumnLike[],
	options?: FromAuthoringColumnsOptions,
): FeedbackFieldRule[] {
	const prefix = options?.prefix ?? "";
	const includeKeyField = options?.includeKeyField ?? false;
	const rules: FeedbackFieldRule[] = [];

	for (const col of columns) {
		const isKey = Boolean(
			col.isKeyField || col.role === "slug" || col.config?.role === "slug",
		);
		if (isKey && !includeKeyField) continue;

		const enumVals = col.enumValues ?? col.config?.enumValues;
		const defaultVal =
			col.defaultValue !== undefined ? col.defaultValue : col.config?.defaultValue;
		const rawName = col.name?.trim();
		const label = options?.labelResolver
			? options.labelResolver(col)
			: rawName && rawName !== col.identifier
				? rawName
				: col.description?.trim() || col.identifier;

		rules.push({
			field: `${prefix}${col.identifier}`,
			attribute: col.identifier,
			label,
			...(col.description !== undefined ? { description: col.description } : {}),
			kind: inferKindFromColumn(col),
			required: Boolean(col.isRequired),
			...(defaultVal !== undefined ? { defaultValue: defaultVal } : {}),
			...(enumVals && enumVals.length > 0 ? { enumValues: enumVals } : {}),
		});
	}

	return rules;
}
