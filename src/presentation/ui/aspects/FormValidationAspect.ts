import {
	applyFieldValidationState,
	focusFirstInvalidControl,
	localizeDomainErrorMessage,
} from "@/presentation/ui/clients/sharedHelpers.js";

export interface FormFieldValidationOutcome {
	valid: boolean;
	message?: string;
	suggestion?: string;
	validHint?: string;
}

export interface FormFieldRegistration {
	name: string;
	control: HTMLElement;
	wrapper?: HTMLElement | null;
	card?: HTMLElement | null;
	errorEl?: HTMLElement | null;
	suggestRow?: HTMLElement | null;
	validBadge?: HTMLElement | null;
	validate: (showEmptyError: boolean) => FormFieldValidationOutcome;
	applySuggestion?: (suggestedValue: string) => void;
	liveEvent?: "input" | "change";
	validateOnBlur?: boolean;
	isPresent?: () => boolean;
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
export function createFormValidationAspect(options: {
	form: HTMLFormElement | HTMLElement;
	errorBanner?: HTMLElement | null;
}): FormValidationAspect {
	const { form, errorBanner } = options;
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
			if (!outcome.valid && outcome.suggestion && entry.applySuggestion) {
				entry.suggestRow.hidden = false;
				const fixBtn = document.createElement("button");
				fixBtn.type = "button";
				fixBtn.className = "field-suggestion-btn";
				fixBtn.textContent = `자동 정리 적용: ${outcome.suggestion}`;
				fixBtn.addEventListener("click", () => {
					const fixed = outcome.suggestion ?? "";
					entry.applySuggestion?.(fixed);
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

	const bindSubmit = (submitOptions: FormSubmitAroundOptions): void => {
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			setBanner("");

			const check = validateAll(true);
			if (!check.valid) {
				setBanner(
					submitOptions.validationFailedBanner ??
						"붉게 표시된 입력값을 확인한 뒤 다시 시도해 주세요.",
				);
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
				const localized = localizeDomainErrorMessage(rawMsg);
				setBanner(localized);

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
				submitOptions.onError?.(localized, error);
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
		bindSubmit,
	};
}
