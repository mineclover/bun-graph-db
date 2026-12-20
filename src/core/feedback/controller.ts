import { KO_DEFAULT_FEEDBACK_CATALOG } from "./catalog.js";
import {
	applyFieldDefaults,
	isBlankFeedbackValue,
	normalizeErrorFeedback,
	validateFeedback,
} from "./engine.js";
import type {
	FeedbackErrorMapper,
	FeedbackFieldRule,
	FeedbackFieldState,
	FeedbackIssue,
	FeedbackMessageCatalog,
	FeedbackMessageCatalogOverride,
	FeedbackReport,
	FeedbackResourceMode,
} from "./types.js";

const EMPTY_REPORT = (mode: FeedbackResourceMode): FeedbackReport => ({
	valid: true,
	mode,
	issues: [],
	errors: [],
	warnings: [],
	byField: {},
	firstInvalidField: null,
	banner: "",
	toast: "",
	actions: [],
});

export interface FeedbackControllerSnapshot {
	values: Record<string, unknown>;
	initialValues?: Record<string, unknown>;
	mode: FeedbackResourceMode;
	isNew: boolean;
	dirty: boolean;
	dirtyFields: ReadonlySet<string>;
	touchedFields: ReadonlySet<string>;
	submitting: boolean;
	report: FeedbackReport;
}

export interface CreateFeedbackControllerOptions {
	fields: readonly FeedbackFieldRule[];
	values?: Record<string, unknown>;
	initialValues?: Record<string, unknown>;
	mode?: FeedbackResourceMode;
	isNew?: boolean;
	applyDefaults?: boolean;
	catalog?: FeedbackMessageCatalog;
	messages?: FeedbackMessageCatalogOverride;
	fieldLabels?: Record<string, string>;
	resourceLabel?: string;
	revalidateOnChange?: boolean;
	validateOnBlur?: boolean;
	errorMappers?: readonly FeedbackErrorMapper[];
}

export interface FeedbackRunSubmitOptions<T = unknown> {
	onInvalid?: (report: FeedbackReport) => void;
	onError?: (report: FeedbackReport, error: unknown) => void;
	onSuccess?: (result: T) => void;
}

export interface FeedbackController {
	getSnapshot(): FeedbackControllerSnapshot;
	subscribe(
		listener: (snapshot: FeedbackControllerSnapshot) => void,
	): () => void;
	setValue(field: string, value: unknown): void;
	setValues(
		nextValues: Record<string, unknown>,
		options?: { merge?: boolean; validate?: boolean },
	): void;
	touch(field: string): void;
	reset(options?: {
		values?: Record<string, unknown>;
		initialValues?: Record<string, unknown>;
		isNew?: boolean;
	}): void;
	validate(): FeedbackReport;
	applyServerError(error: unknown): FeedbackReport;
	applyRemediation(field: string): { applied: boolean; value?: unknown };
	clearField(field: string): void;
	clearAll(): void;
	getFieldState(field: string): FeedbackFieldState | undefined;
	runSubmit<T>(
		submitFn: (values: Record<string, unknown>) => Promise<T> | T,
		options?: FeedbackRunSubmitOptions<T>,
	): Promise<{ ok: true; data: T } | { ok: false; report: FeedbackReport; error?: unknown }>;
	setCatalog(catalog: FeedbackMessageCatalog): void;
	setFields(fields: readonly FeedbackFieldRule[]): void;
	setMode(mode: FeedbackResourceMode): void;
}

function readFlatOrNested(
	values: Record<string, unknown>,
	field: string,
): unknown {
	if (Object.hasOwn(values, field)) return values[field];
	if (!field.includes(".")) return undefined;
	let cur: unknown = values;
	for (const part of field.split(".")) {
		if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
			return undefined;
		}
		cur = (cur as Record<string, unknown>)[part];
	}
	return cur;
}

function setFlatOrNested(
	values: Record<string, unknown>,
	field: string,
	val: unknown,
): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...values };
	if (!field.includes(".")) {
		copy[field] = val;
		return copy;
	}
	const parts = field.split(".");
	let cur: Record<string, unknown> = copy;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i];
		if (!part) continue;
		const existing = cur[part];
		const next =
			existing !== null && typeof existing === "object" && !Array.isArray(existing)
				? { ...(existing as Record<string, unknown>) }
				: {};
		cur[part] = next;
		cur = next;
	}
	const leaf = parts[parts.length - 1];
	if (leaf) cur[leaf] = val;
	return copy;
}

export function createFeedbackController(
	options: CreateFeedbackControllerOptions,
): FeedbackController {
	let fields = [...options.fields];
	let mode: FeedbackResourceMode = options.mode ?? "form";
	let isNew = options.isNew ?? options.initialValues === undefined;
	const applyDefaultsFlag = options.applyDefaults ?? true;
	let catalog: FeedbackMessageCatalog =
		options.catalog ?? KO_DEFAULT_FEEDBACK_CATALOG;
	const revalidateOnChange = options.revalidateOnChange ?? true;
	const validateOnBlur = options.validateOnBlur ?? true;

	let initialValues = options.initialValues
		? { ...options.initialValues }
		: undefined;
	const baseInitialValues = options.values ?? options.initialValues ?? {};
	let values = applyDefaultsFlag
		? applyFieldDefaults(fields, baseInitialValues, { isNew })
		: { ...baseInitialValues };
	let dirtyFields = new Set<string>();
	let touchedFields = new Set<string>();
	let submitting = false;
	let report: FeedbackReport = EMPTY_REPORT(mode);

	const listeners = new Set<(snapshot: FeedbackControllerSnapshot) => void>();

	let snapshot: FeedbackControllerSnapshot = {
		values,
		initialValues,
		mode,
		isNew,
		dirty: false,
		dirtyFields,
		touchedFields,
		submitting,
		report,
	};

	const emit = (): void => {
		snapshot = {
			values,
			initialValues,
			mode,
			isNew,
			dirty: dirtyFields.size > 0,
			dirtyFields: new Set(dirtyFields),
			touchedFields: new Set(touchedFields),
			submitting,
			report,
		};
		for (const listener of listeners) {
			listener(snapshot);
		}
	};

	const runValidation = (): FeedbackReport => {
		const nextReport = validateFeedback({
			fields,
			values,
			initialValues,
			mode,
			isNew,
			applyDefaults: applyDefaultsFlag,
			catalog,
			messages: options.messages,
			fieldLabels: options.fieldLabels,
			resourceLabel: options.resourceLabel,
		});
		if (nextReport.normalizedValues) {
			values = nextReport.normalizedValues;
		}
		report = nextReport;
		return nextReport;
	};

	const recomputeFromIssues = (issues: FeedbackIssue[]): FeedbackReport => {
		const errors = issues.filter((i) => i.severity === "error");
		const warnings = issues.filter((i) => i.severity === "warning");
		const byField: FeedbackReport["byField"] = {};
		const actions: FeedbackReport["actions"] = [];
		for (const issue of issues) {
			let fs = byField[issue.field];
			if (!fs) {
				fs = {
					invalid: false,
					severity: null,
					messages: [],
					primaryMessage: "",
					issues: [],
				};
				byField[issue.field] = fs;
			}
			fs.issues.push(issue);
			fs.messages.push(issue.message);
			if (!fs.primaryMessage) fs.primaryMessage = issue.message;
			if (issue.severity === "error") {
				fs.invalid = true;
				fs.severity = "error";
			} else if (!fs.severity) {
				fs.severity = issue.severity;
			}
			if (issue.remediation && !fs.remediation) {
				fs.remediation = issue.remediation;
				actions.push({
					field: issue.field,
					label: issue.remediation.label ?? "수정 적용",
					remediation: issue.remediation,
				});
			}
		}
		return {
			valid: errors.length === 0,
			mode,
			issues,
			errors,
			warnings,
			byField,
			firstInvalidField: errors[0]?.field ?? issues[0]?.field ?? null,
			banner:
				errors.length > 0
					? errors.map((e) => e.message).join("; ")
					: warnings.map((w) => w.message).join("; "),
			toast: errors[0]?.message ?? warnings[0]?.message ?? "",
			actions,
		};
	};

	const clearFieldInternal = (field: string): void => {
		if (!report.byField[field]) return;
		const remaining = report.issues.filter((i) => i.field !== field);
		report =
			remaining.length === 0 ? EMPTY_REPORT(mode) : recomputeFromIssues(remaining);
	};

	return {
		getSnapshot: () => snapshot,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		setValue: (field, val) => {
			values = setFlatOrNested(values, field, val);
			dirtyFields = new Set(dirtyFields);
			dirtyFields.add(field);

			const hadFieldError = Boolean(report.byField[field]?.invalid);
			if (revalidateOnChange && (hadFieldError || touchedFields.has(field))) {
				const rule = fields.find((f) => f.field === field);
				if (rule) {
					const single = validateFeedback({
						fields: [rule],
						values,
						initialValues,
						mode,
						isNew,
						applyDefaults: false,
						catalog,
						messages: options.messages,
						fieldLabels: options.fieldLabels,
						resourceLabel: options.resourceLabel,
					});
					const otherIssues = report.issues.filter((i) => i.field !== field);
					const combined = [...otherIssues, ...single.issues];
					report =
						combined.length === 0
							? EMPTY_REPORT(mode)
							: recomputeFromIssues(combined);
				} else {
					clearFieldInternal(field);
				}
			} else if (hadFieldError) {
				clearFieldInternal(field);
			}
			emit();
		},
		setValues: (nextValues, setOpts) => {
			values = setOpts?.merge
				? { ...values, ...nextValues }
				: applyDefaultsFlag
					? applyFieldDefaults(fields, nextValues, { isNew })
					: { ...nextValues };
			for (const k of Object.keys(nextValues)) {
				dirtyFields.add(k);
			}
			if (setOpts?.validate) {
				runValidation();
			}
			emit();
		},
		touch: (field) => {
			touchedFields = new Set(touchedFields);
			touchedFields.add(field);
			if (validateOnBlur) {
				const rule = fields.find((f) => f.field === field);
				if (rule) {
					const val = readFlatOrNested(values, field);
					if (!isBlankFeedbackValue(val) || report.byField[field]?.invalid) {
						const single = validateFeedback({
							fields: [rule],
							values,
							initialValues,
							mode,
							isNew,
							applyDefaults: false,
							catalog,
							messages: options.messages,
							fieldLabels: options.fieldLabels,
							resourceLabel: options.resourceLabel,
						});
						const combined = [
							...report.issues.filter((i) => i.field !== field),
							...single.issues,
						];
						report =
							combined.length === 0
								? EMPTY_REPORT(mode)
								: recomputeFromIssues(combined);
					}
				}
			}
			emit();
		},
		reset: (resetOpts) => {
			isNew =
				resetOpts?.isNew ??
				(resetOpts?.initialValues === undefined
					? options.initialValues === undefined
					: false);
			initialValues = resetOpts?.initialValues
				? { ...resetOpts.initialValues }
				: options.initialValues
					? { ...options.initialValues }
					: undefined;
			const baseVals = resetOpts?.values ?? initialValues ?? {};
			values = applyDefaultsFlag
				? applyFieldDefaults(fields, baseVals, { isNew })
				: { ...baseVals };
			dirtyFields = new Set();
			touchedFields = new Set();
			submitting = false;
			report = EMPTY_REPORT(mode);
			emit();
		},
		validate: () => {
			const res = runValidation();
			emit();
			return res;
		},
		applyServerError: (error) => {
			const next = normalizeErrorFeedback(error, {
				errorMappers: options.errorMappers,
				fields,
				mode,
				catalog,
				messages: options.messages,
				fieldLabels: options.fieldLabels,
				resourceLabel: options.resourceLabel,
			});
			report = next;
			emit();
			return next;
		},
		applyRemediation: (field) => {
			const fieldState = report.byField[field];
			const remediation = fieldState?.remediation;
			if (!remediation || remediation.suggestedValue === undefined) {
				return { applied: false };
			}
			const nextVal = remediation.suggestedValue;
			values = setFlatOrNested(values, field, nextVal);
			dirtyFields = new Set(dirtyFields);
			dirtyFields.add(field);
			clearFieldInternal(field);
			emit();
			return { applied: true, value: nextVal };
		},
		clearField: (field) => {
			clearFieldInternal(field);
			emit();
		},
		clearAll: () => {
			report = EMPTY_REPORT(mode);
			emit();
		},
		getFieldState: (field) => report.byField[field],
		runSubmit: async (submitFn, runOpts) => {
			const preflight = runValidation();
			emit();
			if (!preflight.valid) {
				runOpts?.onInvalid?.(preflight);
				return { ok: false, report: preflight };
			}
			submitting = true;
			emit();
			try {
				const data = await submitFn(values);
				report = EMPTY_REPORT(mode);
				dirtyFields = new Set();
				initialValues = { ...values };
				isNew = false;
				submitting = false;
				emit();
				runOpts?.onSuccess?.(data);
				return { ok: true, data };
			} catch (error) {
				submitting = false;
				const errReport = normalizeErrorFeedback(error, {
					errorMappers: options.errorMappers,
					fields,
					mode,
					catalog,
					messages: options.messages,
					fieldLabels: options.fieldLabels,
					resourceLabel: options.resourceLabel,
				});
				report = errReport;
				emit();
				runOpts?.onError?.(errReport, error);
				return { ok: false, report: errReport, error };
			}
		},
		setCatalog: (nextCatalog) => {
			catalog = nextCatalog;
			if (report.issues.length > 0) {
				runValidation();
				emit();
			}
		},
		setFields: (nextFields) => {
			fields = [...nextFields];
			emit();
		},
		setMode: (nextMode) => {
			mode = nextMode;
			if (report.issues.length > 0) {
				runValidation();
			} else {
				report = EMPTY_REPORT(mode);
			}
			emit();
		},
	};
}
