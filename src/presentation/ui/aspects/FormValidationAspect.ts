import {
	KO_DEFAULT_FEEDBACK_CATALOG,
	normalizeErrorFeedback,
	resolveRemediationLabel,
	type FeedbackErrorMapper,
	type FeedbackFieldRule,
	type FeedbackMessageCatalog,
	type FeedbackRemediation,
	type FeedbackReport,
	type FeedbackResourceMode,
} from "@/core/feedback/index.js";
import {
	applyFieldValidationState,
	focusFirstInvalidControl,
	localizeDomainErrorMessage,
} from "@/presentation/ui/clients/sharedHelpers.js";

export interface FormFieldValidationOutcome {
	valid: boolean;
	message?: string;
	suggestion?: string;
	remediation?: FeedbackRemediation;
	validHint?: string;
}

export interface FormFieldRegistration {
	name: string;
	label?: string;
	control: HTMLElement;
	wrapper?: HTMLElement | null;
	card?: HTMLElement | null;
	errorEl?: HTMLElement | null;
	suggestRow?: HTMLElement | null;
	validBadge?: HTMLElement | null;
	validate: (showEmptyError: boolean) => FormFieldValidationOutcome;
	applySuggestion?: (suggestedValue: string) => void;
	suggestionButtonLabel?: string;
	liveEvent?: "input" | "change";
	validateOnBlur?: boolean;
	isPresent?: () => boolean;
}

export interface FormValidationAspectOptions {
	form: HTMLFormElement | HTMLElement;
	errorBanner?: HTMLElement | null;
	catalog?: FeedbackMessageCatalog;
	mode?: FeedbackResourceMode;
	resourceLabel?: string;
	fieldLabels?: Record<string, string>;
	errorMappers?: readonly FeedbackErrorMapper[];
}

export interface ServerErrorFieldRule {
	match: RegExp;
	fieldName?: string;
	revalidateFields?: readonly string[];
}

export interface FormSubmitAroundOptions {
	submitBtn?: HTMLButtonElement | null;
	validationFailedBanner?: string;
	serverErrorRules?: readonly ServerErrorFieldRule[];
	onError?: (localizedMessage: string, rawError: unknown) => void;
	run: () => Promise<void> | void;
}

export interface FormValidationAspect {
	registerField(reg: FormFieldRegistration): () => void;
	unregisterField(name: string): void;
	clearFields(): void;
	validateField(name: string, showEmptyError?: boolean): boolean;
	validateAll(showEmptyError?: boolean): {
		valid: boolean;
		invalidFields: string[];
	};
	setFieldError(name: string, message: string): void;
	clearFieldError(name: string): void;
	clearAllErrors(): void;
	setBanner(message: string): void;
	applyServerError(error: unknown): FeedbackReport;
	setCatalog(nextCatalog: FeedbackMessageCatalog): void;
	bindSubmit(options: FormSubmitAroundOptions): void;
}

interface InternalFieldEntry extends FormFieldRegistration {
	boundLiveEvent: "input" | "change";
	onLive: () => void;
	onBlur: () => void;
}

/**
 * UI-layer Around-Advice AOP for form field validation, live error highlighting
 * (`aria-invalid` + `.is-invalid`), 1-click auto-fix suggestions, submit locking,
 * and server domain-error-to-field mapping.
 *
 * Strictly zero external dependencies and safe under lightweight DOM test mocks.
 */
export function createFormValidationAspect(
	options: FormValidationAspectOptions,
): FormValidationAspect {
	const { form, errorBanner } = options;
	let catalog: FeedbackMessageCatalog =
		options.catalog ?? KO_DEFAULT_FEEDBACK_CATALOG;
	const mode: FeedbackResourceMode = options.mode ?? "form";
	const fields = new Map<string, InternalFieldEntry>();

	if ("noValidate" in form) {
		(form as HTMLFormElement).noValidate = true;
	}

	const setBanner = (message: string): void => {
		if (errorBanner) {
			errorBanner.textContent = message;
		}
	};

	const renderFieldOutcome = (
		entry: InternalFieldEntry,
		outcome: FormFieldValidationOutcome,
	): void => {
		applyFieldValidationState(entry.control, !outcome.valid, entry.wrapper);
		if (entry.card) {
			applyFieldValidationState(null, !outcome.valid, entry.card);
		}
		if (entry.errorEl) {
			entry.errorEl.textContent = outcome.valid ? "" : (outcome.message ?? "");
		}
		if (entry.validBadge) {
			entry.validBadge.textContent = outcome.valid ? (outcome.validHint ?? "") : "";
		}
		if (entry.suggestRow) {
			entry.suggestRow.replaceChildren();
			const remediationValue =
				outcome.remediation?.suggestedValue !== undefined
					? String(outcome.remediation.suggestedValue)
					: undefined;
			const effectiveSuggestion = outcome.suggestion ?? remediationValue;
			const canApply =
				Boolean(entry.applySuggestion) || remediationValue !== undefined;

			if (!outcome.valid && effectiveSuggestion && canApply) {
				entry.suggestRow.hidden = false;
				const fixBtn = document.createElement("button");
				fixBtn.type = "button";
				fixBtn.className = "field-suggestion-btn";
				if (entry.suggestionButtonLabel) {
					fixBtn.textContent = entry.suggestionButtonLabel;
				} else if (outcome.remediation?.label) {
					fixBtn.textContent = `${outcome.remediation.label}: ${effectiveSuggestion}`;
				} else if (catalog.locale === "ko" && catalog.tone === "friendly") {
					fixBtn.textContent = `자동 정리 적용: ${effectiveSuggestion}`;
				} else {
					const prefix = resolveRemediationLabel(
						"replace_text",
						catalog,
						"Apply suggestion",
					);
					fixBtn.textContent = `${prefix}: ${effectiveSuggestion}`;
				}
				fixBtn.addEventListener("click", () => {
					const fixed = effectiveSuggestion;
					if (entry.applySuggestion) {
						entry.applySuggestion(fixed);
					} else if ("value" in entry.control) {
						(entry.control as { value: string }).value = fixed;
					}
					validateField(entry.name, true);
					setBanner("");
				});
				entry.suggestRow.append(fixBtn);
			} else {
				entry.suggestRow.hidden = true;
			}
		}
	};

	const validateField = (name: string, showEmptyError = true): boolean => {
		const entry = fields.get(name);
		if (!entry) return true;
		if (entry.isPresent && !entry.isPresent()) {
			clearFieldError(name);
			return true;
		}
		const outcome = entry.validate(showEmptyError);
		renderFieldOutcome(entry, outcome);
		return outcome.valid;
	};

	const clearFieldError = (name: string): void => {
		const entry = fields.get(name);
		if (!entry) return;
		renderFieldOutcome(entry, { valid: true });
	};

	const clearAllErrors = (): void => {
		setBanner("");
		for (const name of fields.keys()) {
			clearFieldError(name);
		}
	};

	const unregisterField = (name: string): void => {
		const existing = fields.get(name);
		if (!existing) return;
		if (typeof existing.control.removeEventListener === "function") {
			existing.control.removeEventListener(existing.boundLiveEvent, existing.onLive);
			if (existing.validateOnBlur !== false) {
				existing.control.removeEventListener("blur", existing.onBlur);
			}
		}
		fields.delete(name);
	};

	const registerField = (reg: FormFieldRegistration): (() => void) => {
		unregisterField(reg.name);
		const boundLiveEvent = reg.liveEvent ?? "input";

		const entry: InternalFieldEntry = {
			...reg,
			boundLiveEvent,
			onLive: () => {
				validateField(reg.name, false);
			},
			onBlur: () => {
				const ctrlVal = (reg.control as { value?: string }).value;
				if (typeof ctrlVal !== "string" || ctrlVal.trim().length > 0) {
					validateField(reg.name, true);
				}
			},
		};

		fields.set(reg.name, entry);
		reg.control.addEventListener(boundLiveEvent, entry.onLive);
		if (reg.validateOnBlur !== false) {
			reg.control.addEventListener("blur", entry.onBlur);
		}

		return () => unregisterField(reg.name);
	};

	const clearFields = (): void => {
		for (const name of Array.from(fields.keys())) {
			unregisterField(name);
		}
	};

	const validateAll = (
		showEmptyError = true,
	): { valid: boolean; invalidFields: string[] } => {
		const invalidFields: string[] = [];
		for (const name of fields.keys()) {
			if (!validateField(name, showEmptyError)) {
				invalidFields.push(name);
			}
		}
		return {
			valid: invalidFields.length === 0,
			invalidFields,
		};
	};

	const setFieldError = (name: string, message: string): void => {
		const entry = fields.get(name);
		if (!entry) return;
		renderFieldOutcome(entry, {
			valid: false,
			message: localizeDomainErrorMessage(message),
		});
	};

	const findRegisteredFieldEntry = (
		fieldName: string,
		attribute?: string,
	): InternalFieldEntry | undefined => {
		if (fields.has(fieldName)) return fields.get(fieldName);
		if (attribute && fields.has(attribute)) return fields.get(attribute);
		if (fieldName.startsWith("attributes.")) {
			const stripped = fieldName.slice("attributes.".length);
			if (fields.has(stripped)) return fields.get(stripped);
		}
		return undefined;
	};

	const applyServerError = (error: unknown): FeedbackReport => {
		const fieldRules: FeedbackFieldRule[] = Array.from(fields.values()).map(
			(entry) => ({
				field: entry.name,
				attribute: entry.name,
				label: entry.label ?? entry.name,
			}),
		);
		const report = normalizeErrorFeedback(error, {
			fields: fieldRules,
			mode,
			catalog,
			fieldLabels: options.fieldLabels,
			resourceLabel: options.resourceLabel,
			errorMappers: options.errorMappers,
		});
		for (const issue of report.issues) {
			const targetEntry = findRegisteredFieldEntry(
				issue.field,
				issue.attribute,
			);
			if (targetEntry) {
				renderFieldOutcome(targetEntry, {
					valid: false,
					message: issue.message,
					remediation: issue.remediation,
				});
			}
		}
		const rawMsg =
			error instanceof Error
				? error.message
				: error !== null &&
					  typeof error === "object" &&
					  "message" in error &&
					  typeof (error as { message?: unknown }).message === "string"
					? (error as { message: string }).message
					: String(error);
		const isStructuredError =
			error !== null &&
			typeof error === "object" &&
			("details" in error ||
				"context" in error ||
				"validationErrors" in error ||
				"errors" in error ||
				"issues" in error ||
				"status" in error ||
				"statusCode" in error);
		const legacyLocalized = localizeDomainErrorMessage(rawMsg);
		const hasTypedIssue = report.issues.some((i) => i.code !== "server");
		const bannerText =
			catalog !== KO_DEFAULT_FEEDBACK_CATALOG ||
			isStructuredError ||
			(hasTypedIssue && legacyLocalized === rawMsg)
				? report.banner
				: legacyLocalized;
		setBanner(bannerText);
		return report;
	};

	const setCatalog = (nextCatalog: FeedbackMessageCatalog): void => {
		catalog = nextCatalog;
	};

	const bindSubmit = (submitOptions: FormSubmitAroundOptions): void => {
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			setBanner("");

			const check = validateAll(true);
			if (!check.valid) {
				let failedBanner = submitOptions.validationFailedBanner;
				if (!failedBanner) {
					if (mode === "single" || mode === "inline-text") {
						const firstField = check.invalidFields[0];
						const firstEntry = firstField ? fields.get(firstField) : undefined;
						failedBanner =
							firstEntry?.errorEl?.textContent ||
							(catalog.locale === "en"
								? "Please update the text and try again."
								: "입력 내용을 수정한 뒤 다시 시도해 주세요.");
					} else if (catalog === KO_DEFAULT_FEEDBACK_CATALOG) {
						failedBanner = "붉게 표시된 입력값을 확인한 뒤 다시 시도해 주세요.";
					} else if (catalog.locale === "en") {
						failedBanner = "Please check the highlighted fields and try again.";
					} else {
						failedBanner = "표시된 입력값을 확인한 뒤 다시 시도해 주세요.";
					}
				}
				setBanner(failedBanner);
				focusFirstInvalidControl(form);
				return;
			}

			const submitBtn = submitOptions.submitBtn ?? null;
			try {
				if (submitBtn) {
					submitBtn.disabled = true;
					submitBtn.setAttribute("aria-busy", "true");
				}
				await submitOptions.run();
			} catch (error) {
				const rawMsg = error instanceof Error ? error.message : String(error);
				const report = applyServerError(error);
				const localized = localizeDomainErrorMessage(rawMsg);

				for (const rule of submitOptions.serverErrorRules ?? []) {
					if (!rule.match.test(rawMsg)) continue;
					if (rule.fieldName) {
						setFieldError(rule.fieldName, localized);
					}
					for (const targetName of rule.revalidateFields ?? []) {
						validateField(targetName, true);
					}
				}

				focusFirstInvalidControl(form);
				const reportedMessage =
					errorBanner?.textContent || report.banner || localized;
				submitOptions.onError?.(reportedMessage, error);
			} finally {
				if (submitBtn) {
					submitBtn.disabled = false;
					if (typeof submitBtn.removeAttribute === "function") {
						submitBtn.removeAttribute("aria-busy");
					} else {
						submitBtn.setAttribute("aria-busy", "false");
					}
				}
			}
		});
	};

	return {
		registerField,
		unregisterField,
		clearFields,
		validateField,
		validateAll,
		setFieldError,
		clearFieldError,
		clearAllErrors,
		setBanner,
		applyServerError,
		setCatalog,
		bindSubmit,
	};
}
