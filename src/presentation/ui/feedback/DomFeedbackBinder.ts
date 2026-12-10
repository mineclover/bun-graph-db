import type {
	FeedbackController,
	FeedbackControllerSnapshot,
	FeedbackFieldState,
	FeedbackQuickAction,
	FeedbackReport,
} from "@/core/feedback/index.js";

export interface DomFeedbackFieldBinding {
	control: HTMLElement;
	wrapper?: HTMLElement | null;
	errorEl?: HTMLElement | null;
	actionContainer?: HTMLElement | null;
}

export interface DomFeedbackBinderOptions {
	controller: FeedbackController;
	bannerEl?: HTMLElement | null;
	toastEl?: HTMLElement | null;
	fields: Record<string, DomFeedbackFieldBinding>;
	invalidClass?: string;
	hiddenClass?: string;
	actionButtonClass?: string;
	autoFocusInvalid?: boolean;
	onAction?: (action: FeedbackQuickAction) => void;
	onRender?: (snapshot: FeedbackControllerSnapshot) => void;
}

export interface DomFeedbackBindingHandle {
	render(report?: FeedbackReport): void;
	destroy(): void;
}

function setClassPresence(
	el: HTMLElement | null | undefined,
	className: string,
	present: boolean,
): void {
	if (!el?.classList) return;
	if (present) el.classList.add(className);
	else el.classList.remove(className);
}

function setAriaInvalid(
	control: HTMLElement | null | undefined,
	invalid: boolean,
): void {
	if (!control) return;
	if (invalid) {
		control.setAttribute("aria-invalid", "true");
	} else if (
		typeof (control as { removeAttribute?: unknown }).removeAttribute === "function"
	) {
		control.removeAttribute("aria-invalid");
	} else {
		control.setAttribute("aria-invalid", "false");
	}
}

function clearElementChildren(el: HTMLElement): void {
	if (typeof (el as { replaceChildren?: unknown }).replaceChildren === "function") {
		el.replaceChildren();
	} else {
		el.textContent = "";
	}
}

export function renderFeedbackReportToDom(
	report: FeedbackReport,
	options: {
		bannerEl?: HTMLElement | null;
		toastEl?: HTMLElement | null;
		fields: Record<string, DomFeedbackFieldBinding>;
		invalidClass?: string;
		hiddenClass?: string;
		actionButtonClass?: string;
		autoFocusInvalid?: boolean;
		onAction?: (action: FeedbackQuickAction) => void;
	},
): void {
	const invalidClass = options.invalidClass ?? "is-invalid";
	const hiddenClass = options.hiddenClass ?? "hidden";
	const actionBtnClass = options.actionButtonClass ?? "feedback-action-btn";

	if (options.bannerEl) {
		const bannerText = report.banner ?? "";
		options.bannerEl.textContent = bannerText;
		setClassPresence(options.bannerEl, hiddenClass, bannerText.length === 0);
	}

	if (options.toastEl) {
		const toastText = report.toast ?? "";
		options.toastEl.textContent = toastText;
		setClassPresence(options.toastEl, hiddenClass, toastText.length === 0);
	}

	for (const [fieldKey, binding] of Object.entries(options.fields)) {
		const state: FeedbackFieldState | undefined = report.byField[fieldKey];
		const isInvalid = Boolean(state?.invalid);

		setAriaInvalid(binding.control, isInvalid);
		setClassPresence(binding.control, invalidClass, isInvalid);
		setClassPresence(binding.wrapper, invalidClass, isInvalid);

		if (binding.errorEl) {
			const msg = state?.primaryMessage ?? "";
			binding.errorEl.textContent = msg;
			setClassPresence(binding.errorEl, hiddenClass, msg.length === 0);
		}

		if (binding.actionContainer) {
			clearElementChildren(binding.actionContainer);
			const remediation = state?.remediation;
			const action = report.actions.find((a) => a.field === fieldKey);
			if (
				remediation &&
				remediation.suggestedValue !== undefined &&
				typeof document !== "undefined"
			) {
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = actionBtnClass;
				btn.textContent = action?.label ?? remediation.label ?? "추천 값 적용";
				btn.addEventListener("click", () => {
					options.onAction?.({
						field: fieldKey,
						label: btn.textContent ?? "추천 값 적용",
						remediation,
					});
				});
				binding.actionContainer.appendChild(btn);
				setClassPresence(binding.actionContainer, hiddenClass, false);
			} else {
				setClassPresence(binding.actionContainer, hiddenClass, true);
			}
		}
	}

	if (options.autoFocusInvalid !== false && report.firstInvalidField) {
		const firstBinding = options.fields[report.firstInvalidField];
		const ctrl = firstBinding?.control;
		if (ctrl && typeof (ctrl as { focus?: unknown }).focus === "function") {
			ctrl.focus();
		}
	}
}

/**
 * Attaches a framework-agnostic {@link FeedbackController} to plain DOM elements.
 */
export function bindFeedbackToDom(
	options: DomFeedbackBinderOptions,
): DomFeedbackBindingHandle {
	const render = (report?: FeedbackReport): void => {
		const snap = options.controller.getSnapshot();
		const targetReport = report ?? snap.report;
		renderFeedbackReportToDom(targetReport, {
			bannerEl: options.bannerEl,
			toastEl: options.toastEl,
			fields: options.fields,
			invalidClass: options.invalidClass,
			hiddenClass: options.hiddenClass,
			actionButtonClass: options.actionButtonClass,
			autoFocusInvalid: options.autoFocusInvalid,
			onAction:
				options.onAction ??
				((action) => {
					options.controller.applyRemediation(action.field);
				}),
		});
		options.onRender?.(snap);
	};

	const unsubscribe = options.controller.subscribe(() => {
		render();
	});

	render();

	return {
		render,
		destroy: unsubscribe,
	};
}
