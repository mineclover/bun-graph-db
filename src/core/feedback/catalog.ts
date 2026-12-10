import type {
	FeedbackFieldRule,
	FeedbackIssue,
	FeedbackIssueCode,
	FeedbackMessageCatalog,
	FeedbackMessageCatalogOverride,
	FeedbackMessageContext,
	FeedbackMessageTemplate,
	FeedbackRemediationKind,
	FeedbackResourceMode,
	FeedbackSummaryContext,
	FeedbackSummaryFormatter,
} from "./types.js";

function joinIssueLabels(issues: readonly FeedbackIssue[]): string {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const issue of issues) {
		const item =
			issue.attribute && issue.attribute !== issue.label
				? `${issue.label}(${issue.attribute})`
				: issue.label;
		if (!seen.has(item)) {
			seen.add(item);
			out.push(item);
		}
	}
	return out.join(", ");
}

function formatSummary(
	formatter: FeedbackSummaryFormatter | undefined,
	ctx: FeedbackSummaryContext,
): string | undefined {
	if (!formatter) return undefined;
	if (typeof formatter === "function") return formatter(ctx);
	const labels = joinIssueLabels(ctx.errors.length > 0 ? ctx.errors : ctx.issues);
	return formatter
		.replace(/\{labels\}/g, labels)
		.replace(/\{count\}/g, String(ctx.issues.length))
		.replace(/\{resourceLabel\}/g, ctx.resourceLabel ?? "")
		.replace(/\{firstMessage\}/g, ctx.issues[0]?.message ?? "");
}

export function formatFeedbackTemplate(
	template: FeedbackMessageTemplate,
	context: FeedbackMessageContext,
): string {
	if (typeof template === "function") {
		return template(context);
	}
	const expectedText = Array.isArray(context.expected)
		? context.expected.join(" | ")
		: context.expected !== undefined && context.expected !== null
			? String(context.expected)
			: "";
	const receivedText =
		context.received !== undefined && context.received !== null
			? String(context.received)
			: "";
	const valueText =
		context.value !== undefined && context.value !== null
			? String(context.value)
			: "";
	const nameWithAttr =
		context.attribute && context.attribute !== context.label
			? `${context.label} (${context.attribute})`
			: context.label;

	return template
		.replace(/\{nameWithAttr\}/g, nameWithAttr)
		.replace(/\{label\}/g, context.label)
		.replace(/\{field\}/g, context.field)
		.replace(/\{attribute\}/g, context.attribute ?? context.field)
		.replace(/\{code\}/g, String(context.code))
		.replace(/\{expected\}/g, expectedText)
		.replace(/\{received\}/g, receivedText)
		.replace(/\{value\}/g, valueText)
		.replace(/\{min\}/g, context.min !== undefined ? String(context.min) : "")
		.replace(/\{max\}/g, context.max !== undefined ? String(context.max) : "")
		.replace(/\{resourceLabel\}/g, context.resourceLabel ?? "")
		.replace(/\{rawMessage\}/g, context.rawMessage ?? "");
}

export function resolveFieldLabel(
	field: string,
	options?: {
		attribute?: string;
		explicitLabel?: string;
		rule?: FeedbackFieldRule;
		catalog?: FeedbackMessageCatalog;
	},
): string {
	const attr = options?.attribute ?? options?.rule?.attribute;
	const catalogLabels = options?.catalog?.fieldLabels;
	if (catalogLabels?.[field]) return catalogLabels[field];
	if (attr && catalogLabels?.[attr]) return catalogLabels[attr];
	if (options?.explicitLabel?.trim()) return options.explicitLabel.trim();
	const rule = options?.rule;
	if (rule?.label?.trim()) {
		if (rule.label.trim() === attr && rule.description?.trim()) {
			return rule.description.trim();
		}
		return rule.label.trim();
	}
	if (rule?.description?.trim()) return rule.description.trim();
	return attr || field;
}

export function resolveIssueMessage(options: {
	code: FeedbackIssueCode;
	mode: FeedbackResourceMode;
	context: FeedbackMessageContext;
	explicitMessage?: string;
	rule?: FeedbackFieldRule;
	catalog: FeedbackMessageCatalog;
}): string {
	if (options.explicitMessage?.trim()) {
		return formatFeedbackTemplate(options.explicitMessage, options.context);
	}
	const { field, attribute } = options.context;
	const fieldMsg =
		options.catalog.fieldMessages?.[field]?.[options.code] ??
		(attribute
			? options.catalog.fieldMessages?.[attribute]?.[options.code]
			: undefined);
	if (fieldMsg) {
		return formatFeedbackTemplate(fieldMsg, options.context);
	}
	const ruleMsg = options.rule?.messages?.[options.code];
	if (ruleMsg) {
		return formatFeedbackTemplate(ruleMsg, options.context);
	}
	if (options.mode === "single" || options.mode === "inline-text") {
		const singleTmpl = options.catalog.singleTemplates?.[options.code];
		if (singleTmpl) {
			return formatFeedbackTemplate(singleTmpl, options.context);
		}
	}
	const tmpl =
		options.catalog.templates[options.code] ??
		options.catalog.templates.fallback;
	if (tmpl) {
		return formatFeedbackTemplate(tmpl, options.context);
	}
	if (options.context.rawMessage?.trim()) {
		return options.context.rawMessage.trim();
	}
	return `${options.context.label}: ${String(options.code)}`;
}

export function resolveBannerAndToast(options: {
	mode: FeedbackResourceMode;
	resourceLabel?: string;
	issues: readonly FeedbackIssue[];
	errors: readonly FeedbackIssue[];
	warnings: readonly FeedbackIssue[];
	catalog: FeedbackMessageCatalog;
}): { banner: string; toast: string } {
	if (options.issues.length === 0) {
		return { banner: "", toast: "" };
	}
	const ctx: FeedbackSummaryContext = {
		mode: options.mode,
		resourceLabel: options.resourceLabel,
		issues: options.issues,
		errors: options.errors,
		warnings: options.warnings,
	};

	let banner: string | undefined;
	if (options.errors.length === 0 && options.warnings.length > 0) {
		banner = formatSummary(options.catalog.summary?.warningOnly, ctx);
	} else {
		banner = formatSummary(options.catalog.summary?.[options.mode], ctx);
		if (!banner) {
			banner = formatSummary(options.catalog.summary?.form, ctx);
		}
	}
	const resolvedBanner =
		banner ||
		(options.mode === "single" || options.mode === "inline-text"
			? options.issues[0]?.message ?? ""
			: options.issues.map((i) => i.message).join(" · "));

	const toastTemplate =
		options.errors.length === 0 && options.warnings.length > 0
			? options.catalog.toast?.warning
			: options.catalog.toast?.error;
	const resolvedToast =
		formatSummary(toastTemplate, ctx) || resolvedBanner;

	return {
		banner: resolvedBanner,
		toast: resolvedToast,
	};
}

export function resolveRemediationLabel(
	kind: FeedbackRemediationKind,
	catalog: FeedbackMessageCatalog,
	fallback: string,
): string {
	return catalog.remediationLabels?.[kind] ?? fallback;
}

export const KO_DEFAULT_FEEDBACK_CATALOG: FeedbackMessageCatalog = {
	locale: "ko",
	tone: "friendly",
	templates: {
		required: "{nameWithAttr} 항목을 입력해주세요.",
		required_select: "{nameWithAttr} 항목을 선택해주세요.",
		unchanged: "변경된 내용이 없습니다. 텍스트를 수정한 뒤 다시 시도해주세요.",
		min_length: "{label} 항목은 최소 {min}자 이상 입력해주세요.",
		max_length: "{label} 항목은 최대 {max}자까지 입력할 수 있습니다.",
		pattern: "{label} 형식이 올바르지 않습니다.",
		format: "{label} 형식이 올바르지 않습니다. ({expected})",
		type: (ctx) => {
			const nameWithAttr =
				ctx.attribute && ctx.attribute !== ctx.label
					? `${ctx.label} (${ctx.attribute})`
					: ctx.label;
			const expectedText = Array.isArray(ctx.expected)
				? ctx.expected.join(" | ")
				: ctx.expected !== undefined && ctx.expected !== null
					? String(ctx.expected)
					: "";
			return expectedText
				? `${nameWithAttr} 형식 오류 (기대 타입: ${expectedText})`
				: `${nameWithAttr} 값의 타입이 올바르지 않습니다.`;
		},
		enum: "{label} 값은 허용된 항목({expected}) 중에서 선택해주세요.",
		range: (ctx) => {
			if (ctx.min !== undefined && ctx.max !== undefined) {
				return `${ctx.label} 값은 ${ctx.min} ~ ${ctx.max} 사이여야 합니다.`;
			}
			if (ctx.min !== undefined) {
				return `${ctx.label} 값은 ${ctx.min} 이상이어야 합니다.`;
			}
			if (ctx.max !== undefined) {
				return `${ctx.label} 값은 ${ctx.max} 이하여야 합니다.`;
			}
			return `${ctx.label} 값의 범위를 확인해주세요.`;
		},
		duplicate: "이미 사용 중인 값입니다. 다른 값으로 수정해주세요.",
		conflict: "다른 항목과 충돌합니다. 내용을 수정한 뒤 다시 시도해주세요.",
		key_governance: (ctx) =>
			ctx.rawMessage
				? `${ctx.label} 키 규칙 위반: ${ctx.rawMessage}`
				: `${ctx.label} 식별 번호 규칙에 맞지 않습니다. 자동 채번 또는 형식 확인이 필요합니다.`,
		server: "{rawMessage}",
		custom: "{rawMessage}",
		fallback: "{label} 입력값을 확인해주세요.",
	},
	singleTemplates: {
		required: "{label} 텍스트를 입력해주세요.",
		required_select: "{label} 값을 선택해주세요.",
		unchanged: "변경된 내용이 없습니다. 텍스트를 수정한 뒤 저장해주세요.",
		duplicate: "이미 존재하는 텍스트입니다. 다른 내용으로 수정해주세요.",
		conflict: "기존 리소스와 중복됩니다. 텍스트를 변경해주세요.",
	},
	summary: {
		form: (ctx) => {
			const onlyRequired =
				ctx.errors.length > 0 &&
				ctx.errors.every(
					(i) => i.code === "required" || i.code === "required_select",
				);
			if (onlyRequired) {
				return `필수 입력 항목이 비어 있습니다: ${joinIssueLabels(ctx.errors)}`;
			}
			return ctx.errors.map((e) => e.message).join("; ");
		},
		"wizard-step": (ctx) =>
			`이 단계에서 확인이 필요합니다: ${joinIssueLabels(ctx.errors)}`,
		single: (ctx) => ctx.errors[0]?.message ?? ctx.issues[0]?.message ?? "",
		"inline-text": (ctx) =>
			ctx.errors[0]?.message ?? ctx.issues[0]?.message ?? "",
		warningOnly: (ctx) =>
			ctx.warnings[0]?.message ?? "주의가 필요한 항목이 있습니다.",
	},
	toast: {
		error: "{firstMessage}",
		warning: "{firstMessage}",
	},
	remediationLabels: {
		edit_text: "텍스트 수정",
		replace_text: "추천 값 적용",
		select_option: "항목 선택",
		apply_default: "기본값 적용",
		allocate_key: "자동 채번 실행",
		retry: "다시 시도",
		custom: "적용",
	},
};

export const KO_FORMAL_FEEDBACK_CATALOG: FeedbackMessageCatalog = {
	locale: "ko",
	tone: "formal",
	templates: {
		required: "{nameWithAttr} 항목을 입력해 주십시오.",
		required_select: "{nameWithAttr} 항목을 선택해 주십시오.",
		unchanged: "변경된 사항이 없습니다. 내용을 수정한 후 다시 제출해 주십시오.",
		min_length: "{label} 항목은 최소 {min}자 이상 입력해야 합니다.",
		max_length: "{label} 항목은 최대 {max}자 이하로 입력해야 합니다.",
		pattern: "{label} 입력 형식이 규격에 맞지 않습니다.",
		format: "{label} 데이터 형식을 확인해 주십시오. ({expected})",
		type: "{label} 데이터 유형이 올바르지 않습니다. ({expected})",
		enum: "{label} 값은 지정된 목록({expected})에서 선택해야 합니다.",
		range: "{label} 수치 범위를 확인해 주십시오.",
		duplicate: "동일한 값이 이미 등록되어 있습니다. 다른 값으로 변경해 주십시오.",
		conflict: "리소스 충돌이 발생했습니다. 값을 수정한 후 다시 시도해 주십시오.",
		key_governance: "{label} 식별자 정책에 부합하지 않습니다.",
		server: "{rawMessage}",
		custom: "{rawMessage}",
		fallback: "{label} 항목을 다시 확인해 주십시오.",
	},
	singleTemplates: {
		required: "{label} 내용을 입력해 주십시오.",
		unchanged: "수정된 내용이 없습니다. 텍스트를 변경한 뒤 저장해 주십시오.",
		duplicate: "이미 사용 중인 텍스트입니다. 다른 내용으로 수정해 주십시오.",
	},
	summary: {
		form: (ctx) =>
			`입력값을 확인해 주십시오: ${ctx.errors.map((e) => e.message).join("; ")}`,
		single: (ctx) => ctx.errors[0]?.message ?? ctx.issues[0]?.message ?? "",
		"inline-text": (ctx) =>
			ctx.errors[0]?.message ?? ctx.issues[0]?.message ?? "",
	},
	toast: KO_DEFAULT_FEEDBACK_CATALOG.toast,
	remediationLabels: {
		edit_text: "수정하기",
		replace_text: "제안값 적용",
		select_option: "목록에서 선택",
		apply_default: "기본값 복원",
		allocate_key: "자동 채번",
		retry: "재시도",
		custom: "실행",
	},
};

export const KO_CONCISE_FEEDBACK_CATALOG: FeedbackMessageCatalog = {
	locale: "ko",
	tone: "concise",
	templates: {
		required: "{label} 필수 입력",
		required_select: "{label} 선택 필요",
		unchanged: "수정 필요",
		min_length: "최소 {min}자",
		max_length: "최대 {max}자",
		pattern: "형식 오류",
		format: "형식 오류",
		type: "타입 오류 ({expected})",
		enum: "허용값 아님",
		range: "범위 초과",
		duplicate: "중복 값",
		conflict: "충돌 — 수정 필요",
		key_governance: "번호 규칙 위반",
		server: "{rawMessage}",
		custom: "{rawMessage}",
		fallback: "확인 필요",
	},
	singleTemplates: {
		required: "입력 필요",
		unchanged: "텍스트 수정 필요",
		duplicate: "중복 — 다른 텍스트 입력",
	},
	summary: {
		form: (ctx) => `확인 필요 ({count}건): ${joinIssueLabels(ctx.errors)}`,
		single: "{firstMessage}",
		"inline-text": "{firstMessage}",
	},
	toast: {
		error: "{firstMessage}",
	},
	remediationLabels: KO_DEFAULT_FEEDBACK_CATALOG.remediationLabels,
};

export const EN_DEFAULT_FEEDBACK_CATALOG: FeedbackMessageCatalog = {
	locale: "en",
	tone: "default",
	templates: {
		required: "Please enter {label}.",
		required_select: "Please select {label}.",
		unchanged: "No changes detected. Please edit the text before saving.",
		min_length: "{label} must be at least {min} characters.",
		max_length: "{label} must be at most {max} characters.",
		pattern: "{label} format is invalid.",
		format: "{label} format is invalid ({expected}).",
		type: "{label} must be a valid {expected}.",
		enum: "{label} must be one of: {expected}.",
		range: "{label} is out of allowed range.",
		duplicate: "This value is already in use. Please enter a different text.",
		conflict: "Resource conflict. Please modify the text and try again.",
		key_governance: "{label} violates key governance policy.",
		server: "{rawMessage}",
		custom: "{rawMessage}",
		fallback: "Please check {label}.",
	},
	singleTemplates: {
		required: "Please enter {label} text.",
		unchanged: "No edits made. Modify the text and save again.",
		duplicate: "Already exists. Please change the text.",
	},
	summary: {
		form: (ctx) => {
			const onlyRequired =
				ctx.errors.length > 0 &&
				ctx.errors.every(
					(i) => i.code === "required" || i.code === "required_select",
				);
			if (onlyRequired) {
				return `Required fields missing: ${joinIssueLabels(ctx.errors)}`;
			}
			return ctx.errors.map((e) => e.message).join("; ");
		},
		single: "{firstMessage}",
		"inline-text": "{firstMessage}",
		warningOnly: "{firstMessage}",
	},
	toast: {
		error: "{firstMessage}",
		warning: "{firstMessage}",
	},
	remediationLabels: {
		edit_text: "Edit text",
		replace_text: "Apply suggestion",
		select_option: "Choose option",
		apply_default: "Use default",
		allocate_key: "Auto-allocate key",
		retry: "Retry",
		custom: "Apply",
	},
};

export function createFeedbackCatalog(
	base: FeedbackMessageCatalog = KO_DEFAULT_FEEDBACK_CATALOG,
	...overrides: Array<FeedbackMessageCatalogOverride | undefined>
): FeedbackMessageCatalog {
	let result: FeedbackMessageCatalog = {
		locale: base.locale,
		tone: base.tone,
		templates: { ...base.templates },
		...(base.singleTemplates
			? { singleTemplates: { ...base.singleTemplates } }
			: {}),
		...(base.summary ? { summary: { ...base.summary } } : {}),
		...(base.toast ? { toast: { ...base.toast } } : {}),
		...(base.fieldLabels ? { fieldLabels: { ...base.fieldLabels } } : {}),
		...(base.fieldMessages
			? {
					fieldMessages: Object.fromEntries(
						Object.entries(base.fieldMessages).map(([k, v]) => [k, { ...v }]),
					),
				}
			: {}),
		...(base.remediationLabels
			? { remediationLabels: { ...base.remediationLabels } }
			: {}),
	};

	for (const override of overrides) {
		if (!override) continue;
		const mergedFieldMessages: Record<
			string,
			Partial<Record<FeedbackIssueCode, FeedbackMessageTemplate>>
		> = {};
		for (const [k, v] of Object.entries(result.fieldMessages ?? {})) {
			mergedFieldMessages[k] = { ...v };
		}
		for (const [k, v] of Object.entries(override.fieldMessages ?? {})) {
			mergedFieldMessages[k] = { ...(mergedFieldMessages[k] ?? {}), ...v };
		}

		result = {
			...result,
			...(override.locale !== undefined ? { locale: override.locale } : {}),
			...(override.tone !== undefined ? { tone: override.tone } : {}),
			templates: {
				...result.templates,
				...(override.templates ?? {}),
			},
			singleTemplates: {
				...(result.singleTemplates ?? {}),
				...(override.singleTemplates ?? {}),
			},
			summary: {
				...(result.summary ?? {}),
				...(override.summary ?? {}),
			},
			toast: {
				...(result.toast ?? {}),
				...(override.toast ?? {}),
			},
			fieldLabels: {
				...(result.fieldLabels ?? {}),
				...(override.fieldLabels ?? {}),
			},
			fieldMessages: mergedFieldMessages,
			remediationLabels: {
				...(result.remediationLabels ?? {}),
				...(override.remediationLabels ?? {}),
			},
		};
	}

	return result;
}
