export interface AuthoringWorkbenchHtmlOptions {
	title?: string;
	version?: string;
	defaultEndpointBase?: string;
	lang?: string;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Renders the standalone HTML shell for `/studio/author`.
 * Uses external CSS/JS assets so strict CSP (`script-src 'self'`) passes without inline scripts.
 */
export function renderAuthoringWorkbenchHtml(
	options: AuthoringWorkbenchHtmlOptions = {},
): string {
	const title = options.title ?? "문서 · 노트 작성 워크벤치";
	const version = options.version ?? "1.0.0";
	const baseUrl = (options.defaultEndpointBase ?? "").replace(/\/+$/, "");
	const lang = options.lang ?? "ko";

	return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="${escapeHtml(baseUrl)}/studio/author.css" />
</head>
<body data-version="${escapeHtml(version)}" data-base-url="${escapeHtml(baseUrl)}">
  <div id="author-app" class="aw-shell">
    <header class="aw-topbar">
      <div class="aw-brand">
        <span class="aw-logo">✍️</span>
        <div>
          <div class="aw-title">${escapeHtml(title)}</div>
          <div class="aw-subtitle">TypeSpec 스키마 기반 작성 · 자동 채번 · .md / .xlsx / Google Sheets 양방향 동기화</div>
        </div>
      </div>
      <div class="aw-top-actions">
        <a class="aw-nav-pill" href="${escapeHtml(baseUrl)}/studio/user">📊 User Studio</a>
        <a class="aw-nav-pill" href="${escapeHtml(baseUrl)}/studio/dev">🛠️ Dev Studio</a>
        <span id="aw-sync-cap-badge" class="aw-pill aw-pill-muted">확인 중...</span>
      </div>
    </header>

    <main class="aw-main">
      <aside class="aw-sidebar">
        <div class="aw-side-controls">
          <label class="aw-field-label" for="aw-table-select">대상 테이블</label>
          <select id="aw-table-select" class="aw-select"></select>
          <input id="aw-search-input" class="aw-input" type="search" placeholder="번호·제목·내용 검색..." />
          <div class="aw-side-btns">
            <button id="aw-new-btn" type="button" class="aw-btn aw-btn-primary">+ 새 작성</button>
            <button id="aw-refresh-btn" type="button" class="aw-btn aw-btn-ghost">새로고침</button>
          </div>
        </div>
        <div id="aw-item-list" class="aw-item-list" role="list"></div>
      </aside>

      <section class="aw-workspace">
        <div class="aw-editor-header">
          <div class="aw-code-row">
            <div class="aw-code-group">
              <label class="aw-field-label" for="aw-code-input">식별 번호 (자동 채번 또는 AUTO)</label>
              <div class="aw-inline-group">
                <input id="aw-code-input" class="aw-input aw-mono" type="text" placeholder="AUTO 또는 직접 입력" />
                <button id="aw-alloc-btn" type="button" class="aw-btn aw-btn-accent">⚡ 자동 채번</button>
              </div>
            </div>
            <div id="aw-key-health" class="aw-key-health aw-pill aw-pill-muted">규칙 대기</div>
          </div>

          <div class="aw-title-summary-grid">
            <div>
              <label class="aw-field-label" for="aw-title-input">제목<span class="aw-req-star">*</span></label>
              <input id="aw-title-input" class="aw-input aw-input-lg" type="text" placeholder="문서 또는 노트 제목을 입력하세요" />
              <div id="aw-err-title" class="aw-field-error hidden" data-err-for="title"></div>
            </div>
            <div>
              <label class="aw-field-label" for="aw-summary-input">한줄 요약 (시트 '핵심 내용' 연동)</label>
              <input id="aw-summary-input" class="aw-input" type="text" placeholder="요약을 비우면 제목이 사용됩니다" />
            </div>
          </div>

          <div id="aw-meta-fields" class="aw-meta-grid"></div>
          <div id="aw-validation-banner" class="aw-error-banner hidden" role="alert"></div>
          <div id="aw-links-strip" class="aw-links-strip"></div>
        </div>

        <div class="aw-toolbar">
          <div class="aw-fmt-group">
            <button type="button" class="aw-tool-btn" data-snippet="h2">H2</button>
            <button type="button" class="aw-tool-btn" data-snippet="bold">Bold</button>
            <button type="button" class="aw-tool-btn" data-snippet="code">Code</button>
            <button type="button" class="aw-tool-btn" data-snippet="check">Check</button>
            <button type="button" class="aw-tool-btn" data-snippet="table">Table</button>
          </div>
          <div class="aw-view-tabs" role="tablist">
            <button type="button" class="aw-view-btn active" data-view="split">분할</button>
            <button type="button" class="aw-view-btn" data-view="edit">편집</button>
            <button type="button" class="aw-view-btn" data-view="preview">미리보기</button>
          </div>
          <div class="aw-save-group">
            <label class="aw-checkbox-label">
              <input id="aw-write-md-check" type="checkbox" checked />
              <span>.md 파일 동시 저장</span>
            </label>
            <button id="aw-save-btn" type="button" class="aw-btn aw-btn-primary">💾 저장 (⌘S)</button>
          </div>
        </div>

        <div id="aw-split-pane" class="aw-split-pane view-split">
          <textarea id="aw-md-editor" class="aw-md-editor" placeholder="여기에 Markdown 본문을 작성하세요..."></textarea>
          <article id="aw-md-preview" class="aw-md-preview"></article>
        </div>

        <footer class="aw-sync-bar">
          <div class="aw-sync-inputs">
            <label class="aw-field-label" for="aw-sheet-id-input">Google Spreadsheet ID</label>
            <input id="aw-sheet-id-input" class="aw-input aw-mono" type="text" placeholder="라이브 시트 ID (선택)" />
          </div>
          <div class="aw-sync-actions">
            <button id="aw-export-xlsx-btn" type="button" class="aw-btn aw-btn-secondary">📥 .xlsx 내보내기</button>
            <button id="aw-sync-sheet-btn" type="button" class="aw-btn aw-btn-secondary">🔄 시트·Docs 게이트웨이 동기화</button>
            <button id="aw-verify-sheet-btn" type="button" class="aw-btn aw-btn-secondary">✅ 9단계 Verify</button>
          </div>
        </footer>

        <div id="aw-status-toast" class="aw-status-toast hidden"></div>
        <pre id="aw-sync-output" class="aw-sync-output hidden"></pre>
      </section>
    </main>
  </div>
  <script type="module" src="${escapeHtml(baseUrl)}/studio/author.js"></script>
</body>
</html>`;
}

/**
 * Returns the stylesheet served at `/studio/author.css`.
 */
export function renderAuthoringWorkbenchCss(): string {
	return `:root {
  --bg: #f8fafc;
  --panel: #ffffff;
  --border: #cbd5e1;
  --border-soft: #e2e8f0;
  --text: #0f172a;
  --muted: #64748b;
  --accent: #2563eb;
  --accent-soft: #eff6ff;
  --ok-bg: #dcfce7;
  --ok-fg: #166534;
  --warn-bg: #fef3c7;
  --warn-fg: #92400e;
  --err-bg: #fee2e2;
  --err-fg: #991b1b;
  --mono: "Roboto Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --sans: "Noto Sans KR", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; font-family: var(--sans); background: var(--bg); color: var(--text); }
.aw-shell { display: flex; flex-direction: column; height: 100vh; }
.aw-topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 10px 18px; background: #0f172a; color: #ffffff; border-bottom: 2px solid #2563eb;
}
.aw-brand { display: flex; align-items: center; gap: 10px; }
.aw-logo { font-size: 20px; }
.aw-title { font-size: 15px; font-weight: 700; }
.aw-subtitle { font-size: 11px; color: #cbd5e1; }
.aw-top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.aw-nav-pill {
  color: #e2e8f0; background: #1e293b; border: 1px solid #334155;
  border-radius: 6px; padding: 4px 10px; font-size: 12px; text-decoration: none;
}
.aw-nav-pill:hover { background: #334155; color: #fff; }
.aw-main { display: grid; grid-template-columns: 290px 1fr; flex: 1; min-height: 0; }
.aw-sidebar {
  display: flex; flex-direction: column; background: var(--panel);
  border-right: 1px solid var(--border); min-height: 0;
}
.aw-side-controls { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-bottom: 1px solid var(--border-soft); }
.aw-side-btns { display: flex; gap: 6px; }
.aw-item-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.aw-item-card {
  text-align: left; width: 100%; border: 1px solid var(--border-soft); background: #fff;
  border-radius: 8px; padding: 9px 10px; cursor: pointer; display: flex; flex-direction: column; gap: 4px;
}
.aw-item-card:hover { border-color: #93c5fd; background: #f8fafc; }
.aw-item-card.active { border-color: var(--accent); background: var(--accent-soft); }
.aw-item-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.aw-item-code { font-family: var(--mono); font-size: 11px; font-weight: 700; color: #1d4ed8; }
.aw-item-title { font-size: 13px; font-weight: 600; color: var(--text); line-height: 1.3; }
.aw-item-summary { font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aw-workspace { display: flex; flex-direction: column; min-height: 0; padding: 14px 18px; gap: 10px; overflow: hidden; }
.aw-editor-header { display: flex; flex-direction: column; gap: 10px; background: var(--panel); border: 1px solid var(--border-soft); border-radius: 10px; padding: 12px 14px; }
.aw-code-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.aw-code-group { flex: 1; min-width: 260px; }
.aw-inline-group { display: flex; gap: 8px; }
.aw-title-summary-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.aw-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; }
.aw-field-label { display: block; font-size: 11px; font-weight: 600; color: var(--muted); margin-bottom: 4px; }
.aw-req-star { color: #dc2626; margin-left: 2px; }
.aw-input, .aw-select {
  width: 100%; border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px;
  font-size: 13px; font-family: var(--sans); background: #fff; color: var(--text);
}
.aw-input-invalid { border-color: #dc2626 !important; background: #fef2f2 !important; box-shadow: 0 0 0 2px rgba(220, 38, 38, 0.14); }
.aw-field-error { font-size: 11px; color: var(--err-fg); margin-top: 3px; font-weight: 600; }
.aw-error-banner { background: var(--err-bg); color: var(--err-fg); border: 1px solid #fca5a5; border-radius: 8px; padding: 8px 12px; font-size: 12px; font-weight: 600; line-height: 1.45; }
.aw-input-lg { font-weight: 600; font-size: 14px; }
.aw-mono { font-family: var(--mono); }
.aw-btn {
  border: 1px solid transparent; border-radius: 6px; padding: 7px 12px; font-size: 12px;
  font-weight: 600; cursor: pointer; white-space: nowrap; font-family: var(--sans);
}
.aw-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.aw-btn-primary { background: var(--accent); color: #fff; }
.aw-btn-primary:hover { background: #1d4ed8; }
.aw-btn-accent { background: #0f172a; color: #fff; }
.aw-btn-secondary { background: #fff; color: var(--text); border-color: var(--border); }
.aw-btn-secondary:hover { background: #f1f5f9; }
.aw-btn-ghost { background: #f1f5f9; color: var(--text); }
.aw-pill { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; }
.aw-pill-ok { background: var(--ok-bg); color: var(--ok-fg); }
.aw-pill-warn { background: var(--warn-bg); color: var(--warn-fg); }
.aw-pill-err { background: var(--err-bg); color: var(--err-fg); }
.aw-pill-muted { background: #e2e8f0; color: #334155; }
.aw-links-strip { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; }
.aw-link-chip {
  display: inline-flex; align-items: center; gap: 4px; padding: 3px 9px; border-radius: 6px;
  background: var(--accent-soft); color: #1d4ed8; border: 1px solid #bfdbfe; text-decoration: none; font-size: 11px; font-weight: 600;
}
.aw-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  background: var(--panel); border: 1px solid var(--border-soft); border-radius: 8px; padding: 6px 10px;
}
.aw-fmt-group, .aw-view-tabs, .aw-save-group { display: flex; align-items: center; gap: 6px; }
.aw-tool-btn, .aw-view-btn {
  border: 1px solid var(--border-soft); background: #f8fafc; color: var(--text);
  border-radius: 5px; padding: 4px 8px; font-size: 11px; font-weight: 600; cursor: pointer;
}
.aw-view-btn.active { background: #0f172a; color: #fff; border-color: #0f172a; }
.aw-checkbox-label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted); cursor: pointer; }
.aw-split-pane { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; flex: 1; min-height: 220px; }
.aw-split-pane.view-edit { grid-template-columns: 1fr; }
.aw-split-pane.view-edit .aw-md-preview { display: none; }
.aw-split-pane.view-preview { grid-template-columns: 1fr; }
.aw-split-pane.view-preview .aw-md-editor { display: none; }
.aw-md-editor, .aw-md-preview {
  width: 100%; height: 100%; min-height: 220px; border: 1px solid var(--border); border-radius: 10px;
  padding: 14px; background: var(--panel); overflow-y: auto;
}
.aw-md-editor { font-family: var(--mono); font-size: 13px; line-height: 1.55; resize: none; }
.aw-md-preview { font-size: 13.5px; line-height: 1.65; }
.aw-md-preview h1, .aw-md-preview h2, .aw-md-preview h3 { margin-top: 0.7em; margin-bottom: 0.4em; }
.aw-md-preview pre { background: #0f172a; color: #f8fafc; padding: 10px; border-radius: 6px; overflow-x: auto; font-family: var(--mono); font-size: 12px; }
.aw-md-preview code { font-family: var(--mono); background: #f1f5f9; padding: 1px 4px; border-radius: 4px; font-size: 12px; }
.aw-md-preview pre code { background: transparent; padding: 0; }
.aw-sync-bar {
  display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  background: var(--panel); border: 1px solid var(--border-soft); border-radius: 10px; padding: 10px 14px;
}
.aw-sync-inputs { min-width: 280px; flex: 1; }
.aw-sync-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.aw-status-toast { padding: 8px 12px; border-radius: 8px; font-size: 12px; font-weight: 600; }
.aw-sync-output {
  max-height: 160px; overflow: auto; margin: 0; padding: 10px 12px; border-radius: 8px;
  background: #0f172a; color: #e2e8f0; font-family: var(--mono); font-size: 11px;
}
.hidden { display: none; }
@media (max-width: 960px) {
  .aw-main { grid-template-columns: 1fr; }
  .aw-sidebar { max-height: 240px; }
  .aw-title-summary-grid, .aw-split-pane { grid-template-columns: 1fr; }
}
`;
}

export interface AuthoringWorkbenchJsOptions {
	feedbackMessages?: {
		requiredBannerPrefix?: string;
		requiredFieldSuffix?: string;
		requiredTitleMessage?: string;
		selectRequiredOption?: string;
	};
}

/**
 * Returns the standalone browser ESM bundle served at `/studio/author.js`.
 */
export function renderAuthoringWorkbenchJs(
	options: AuthoringWorkbenchJsOptions = {},
): string {
	const fbConfig = JSON.stringify({
		requiredBannerPrefix:
			options.feedbackMessages?.requiredBannerPrefix ??
			"필수 입력 항목을 채워주세요: ",
		requiredFieldSuffix:
			options.feedbackMessages?.requiredFieldSuffix ?? " 항목을 입력해주세요.",
		requiredTitleMessage:
			options.feedbackMessages?.requiredTitleMessage ?? "제목을 입력해주세요.",
		selectRequiredOption:
			options.feedbackMessages?.selectRequiredOption ?? "(필수 선택)",
	});
	return `const FEEDBACK_COPY = ${fbConfig};
const baseUrl = (document.body.dataset.baseUrl || "").replace(/\\/+$/, "");
const apiUrl = (path) => baseUrl + path;

const state = {
  tables: [],
  items: [],
  capabilities: null,
  selectedTableIdent: "",
  selectedItemId: null,
  viewMode: "split",
  verifyTimer: null,
};

const el = (id) => document.getElementById(id);
const tableSelect = el("aw-table-select");
const searchInput = el("aw-search-input");
const itemList = el("aw-item-list");
const codeInput = el("aw-code-input");
const keyHealth = el("aw-key-health");
const titleInput = el("aw-title-input");
const summaryInput = el("aw-summary-input");
const metaFields = el("aw-meta-fields");
const validationBanner = el("aw-validation-banner");
const linksStrip = el("aw-links-strip");
const mdEditor = el("aw-md-editor");
const mdPreview = el("aw-md-preview");
const splitPane = el("aw-split-pane");
const writeMdCheck = el("aw-write-md-check");
const sheetIdInput = el("aw-sheet-id-input");
const capBadge = el("aw-sync-cap-badge");
const toastEl = el("aw-status-toast");
const syncOutput = el("aw-sync-output");

function showToast(msg, kind = "ok") {
  toastEl.textContent = msg;
  toastEl.className = "aw-status-toast " + (kind === "err" ? "aw-pill-err" : kind === "warn" ? "aw-pill-warn" : "aw-pill-ok");
}

function escapeHtmlClient(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHref(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (/^(https?:\\/\\/|\\/|#)/i.test(trimmed)) return trimmed;
  return "#";
}

function renderMarkdownSafe(src) {
  const lines = String(src || "").replace(/\\r\\n/g, "\\n").split("\\n");
  const out = [];
  let inCode = false;
  let codeLines = [];
  let inList = false;

  const closeList = () => {
    if (inList) { out.push("</ul>"); inList = false; }
  };

  const formatInline = (line) => {
    let s = escapeHtmlClient(line);
    s = s.replace(/\`([^\`]+)\`/g, "<code>$1</code>");
    s = s.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
    s = s.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_m, label, url) =>
      '<a href="' + escapeHtmlClient(sanitizeHref(url)) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>"
    );
    return s;
  };

  for (const line of lines) {
    if (line.trim().startsWith("\`\`\`")) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push("<pre><code>" + escapeHtmlClient(codeLines.join("\\n")) + "</code></pre>");
        inCode = false;
      }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    const trimmed = line.trim();
    if (!trimmed) { closeList(); continue; }
    if (trimmed.startsWith("### ")) { closeList(); out.push("<h3>" + formatInline(trimmed.slice(4)) + "</h3>"); continue; }
    if (trimmed.startsWith("## ")) { closeList(); out.push("<h2>" + formatInline(trimmed.slice(3)) + "</h2>"); continue; }
    if (trimmed.startsWith("# ")) { closeList(); out.push("<h1>" + formatInline(trimmed.slice(2)) + "</h1>"); continue; }
    if (/^[-*] \\[ \\] /.test(trimmed)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push("<li>☐ " + formatInline(trimmed.slice(6)) + "</li>");
      continue;
    }
    if (/^[-*] \\[[xX]\\] /.test(trimmed)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push("<li>☑ " + formatInline(trimmed.slice(6)) + "</li>");
      continue;
    }
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push("<li>" + formatInline(trimmed.slice(2)) + "</li>");
      continue;
    }
    closeList();
    out.push("<p>" + formatInline(trimmed) + "</p>");
  }
  closeList();
  if (inCode) out.push("<pre><code>" + escapeHtmlClient(codeLines.join("\\n")) + "</code></pre>");
  return out.join("\\n");
}

function updatePreview() {
  mdPreview.innerHTML = renderMarkdownSafe(mdEditor.value);
}

async function fetchJson(path, options) {
  const res = await fetch(apiUrl(path), {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    let msg = json.error || ("HTTP " + res.status);
    const verrs = json.details && Array.isArray(json.details.validationErrors) ? json.details.validationErrors : null;
    if (verrs && verrs.length > 0 && msg.indexOf("table projection validation") >= 0) {
      msg = verrs.map((v) => v.message || v.field).join(", ");
    }
    const err = new Error(msg);
    err.details = json.details;
    throw err;
  }
  return json.data;
}

function getCurrentTableSpec() {
  return state.tables.find((t) => t.identifier === state.selectedTableIdent) || state.tables[0];
}

function findFieldControl(fieldKey) {
  if (fieldKey === "title") return titleInput;
  for (const node of metaFields.querySelectorAll("[data-attr-key]")) {
    if (node.dataset.attrKey === fieldKey) return node;
  }
  return null;
}

function findFieldErrorEl(fieldKey) {
  if (fieldKey === "title") return el("aw-err-title");
  for (const node of metaFields.querySelectorAll("[data-err-for]")) {
    if (node.dataset.errFor === fieldKey) return node;
  }
  return null;
}

function clearFieldError(fieldKey) {
  const ctrl = findFieldControl(fieldKey);
  if (ctrl) ctrl.classList.remove("aw-input-invalid");
  const errEl = findFieldErrorEl(fieldKey);
  if (errEl) {
    errEl.textContent = "";
    errEl.classList.add("hidden");
  }
  const hasAny = titleInput.classList.contains("aw-input-invalid") || Boolean(metaFields.querySelector(".aw-input-invalid"));
  if (!hasAny && validationBanner) {
    validationBanner.textContent = "";
    validationBanner.classList.add("hidden");
  }
}

function clearValidationErrors() {
  titleInput.classList.remove("aw-input-invalid");
  const titleErr = el("aw-err-title");
  if (titleErr) {
    titleErr.textContent = "";
    titleErr.classList.add("hidden");
  }
  for (const node of metaFields.querySelectorAll(".aw-input-invalid")) {
    node.classList.remove("aw-input-invalid");
  }
  for (const node of metaFields.querySelectorAll(".aw-field-error")) {
    node.textContent = "";
    node.classList.add("hidden");
  }
  if (validationBanner) {
    validationBanner.textContent = "";
    validationBanner.classList.add("hidden");
  }
}

function showValidationErrors(errors, summaryMsg) {
  const summary = summaryMsg || errors.map((e) => e.message || e.label || e.field).join(" · ");
  if (validationBanner) {
    validationBanner.textContent = summary;
    validationBanner.classList.remove("hidden");
  }
  let firstCtrl = null;
  for (const entry of errors) {
    const rawField = typeof entry.field === "string" ? entry.field : "";
    const fieldKey = rawField === "title"
      ? "title"
      : (entry.attribute || (rawField.startsWith("attributes.") ? rawField.slice("attributes.".length) : ""));
    if (!fieldKey) continue;
    const ctrl = findFieldControl(fieldKey);
    if (ctrl) {
      ctrl.classList.add("aw-input-invalid");
      if (!firstCtrl) firstCtrl = ctrl;
    }
    const errEl = findFieldErrorEl(fieldKey);
    if (errEl) {
      errEl.textContent = entry.message || ((entry.label || fieldKey) + " 필수 입력 항목입니다.");
      errEl.classList.remove("hidden");
    }
  }
  if (firstCtrl) firstCtrl.focus();
  showToast(summary, "err");
}

function resolveAuthoringColLabel(col) {
  const rawName = (col.name || "").trim();
  if (rawName && rawName !== col.identifier) return rawName;
  if (col.description && String(col.description).trim()) return String(col.description).trim();
  return col.identifier;
}

function validateFormBeforeSave() {
  const errs = [];
  if (!titleInput.value.trim()) {
    errs.push({ field: "title", label: "제목", message: FEEDBACK_COPY.requiredTitleMessage });
  }
  const spec = getCurrentTableSpec();
  if (spec) {
    for (const col of spec.columns) {
      if (col.isKeyField || !col.isRequired) continue;
      const ctrl = findFieldControl(col.identifier);
      const raw = ctrl ? String(ctrl.value ?? "").trim() : "";
      if (!raw) {
        const disp = resolveAuthoringColLabel(col);
        const nameWithId = disp !== col.identifier ? disp + " (" + col.identifier + ")" : disp;
        errs.push({
          field: "attributes." + col.identifier,
          attribute: col.identifier,
          label: disp,
          message: nameWithId + FEEDBACK_COPY.requiredFieldSuffix,
        });
      }
    }
  }
  return errs;
}

function renderMetadataFields(attrs = {}, isNew = false) {
  metaFields.innerHTML = "";
  const spec = getCurrentTableSpec();
  if (!spec) return;
  for (const col of spec.columns) {
    if (col.isKeyField) continue;
    const dispLabel = resolveAuthoringColLabel(col);
    const wrap = document.createElement("div");
    const lbl = document.createElement("label");
    lbl.className = "aw-field-label";
    lbl.textContent = dispLabel;
    if (col.isRequired) {
      const star = document.createElement("span");
      star.className = "aw-req-star";
      star.textContent = "*";
      lbl.appendChild(star);
    }
    wrap.appendChild(lbl);

    const rawVal = attrs[col.identifier];
    const val = (rawVal !== undefined && rawVal !== null && rawVal !== "")
      ? rawVal
      : (isNew && col.defaultValue !== undefined && col.defaultValue !== null ? col.defaultValue : "");

    let controlEl;
    if (col.enumValues && col.enumValues.length > 0) {
      const sel = document.createElement("select");
      sel.className = "aw-select";
      sel.dataset.attrKey = col.identifier;
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = col.isRequired ? FEEDBACK_COPY.selectRequiredOption : "(선택)";
      sel.appendChild(emptyOpt);
      for (const ev of col.enumValues) {
        const opt = document.createElement("option");
        opt.value = ev;
        opt.textContent = ev;
        if (String(val) === String(ev)) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener("change", () => clearFieldError(col.identifier));
      controlEl = sel;
    } else if (col.referenceOptions && col.referenceOptions.length > 0) {
      const sel = document.createElement("select");
      sel.className = "aw-select";
      sel.dataset.attrKey = col.identifier;
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = col.isRequired ? FEEDBACK_COPY.selectRequiredOption : "(선택)";
      sel.appendChild(emptyOpt);
      for (const ro of col.referenceOptions) {
        const opt = document.createElement("option");
        opt.value = ro.id;
        opt.textContent = ro.label;
        if (String(val) === String(ro.id)) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener("change", () => clearFieldError(col.identifier));
      controlEl = sel;
    } else {
      const inp = document.createElement("input");
      inp.className = "aw-input";
      inp.type = "text";
      inp.value = String(val);
      inp.placeholder = col.description || (col.isRequired ? col.name + " 입력 (필수)" : "");
      inp.dataset.attrKey = col.identifier;
      inp.addEventListener("input", () => clearFieldError(col.identifier));
      controlEl = inp;
    }
    wrap.appendChild(controlEl);

    const errDiv = document.createElement("div");
    errDiv.className = "aw-field-error hidden";
    errDiv.dataset.errFor = col.identifier;
    wrap.appendChild(errDiv);

    metaFields.appendChild(wrap);
  }
}

function collectMetadataValues() {
  const attrs = {};
  for (const elNode of metaFields.querySelectorAll("[data-attr-key]")) {
    const key = elNode.dataset.attrKey;
    if (key) attrs[key] = elNode.value;
  }
  return attrs;
}

function renderLinks(links = {}) {
  linksStrip.innerHTML = "";
  if (links.googleDocUrl) {
    const a = document.createElement("a");
    a.className = "aw-link-chip";
    a.href = sanitizeHref(links.googleDocUrl);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "📄 Google Docs 열기 ↗";
    linksStrip.appendChild(a);
  }
  if (links.spreadsheetUrl) {
    const a = document.createElement("a");
    a.className = "aw-link-chip";
    a.href = sanitizeHref(links.spreadsheetUrl);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "📊 Google Sheet 열기 ↗";
    linksStrip.appendChild(a);
  }
  if (links.localPath) {
    const span = document.createElement("span");
    span.className = "aw-pill aw-pill-muted aw-mono";
    span.textContent = "📁 " + links.localPath;
    linksStrip.appendChild(span);
  }
}

function renderItemList() {
  const q = (searchInput.value || "").trim().toLowerCase();
  const filtered = state.items.filter((item) => {
    if (item.tableIdentifier !== state.selectedTableIdent) return false;
    if (!q) return true;
    return (
      (item.code || "").toLowerCase().includes(q) ||
      (item.title || "").toLowerCase().includes(q) ||
      (item.summary || "").toLowerCase().includes(q)
    );
  });

  itemList.innerHTML = "";
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "aw-item-summary";
    empty.style.padding = "12px";
    empty.textContent = "항목이 없습니다. '+ 새 작성'을 눌러 추가하세요.";
    itemList.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "aw-item-card" + (item.id === state.selectedItemId ? " active" : "");
    btn.addEventListener("click", () => selectItem(item.id));

    const top = document.createElement("div");
    top.className = "aw-item-top";
    const codeSpan = document.createElement("span");
    codeSpan.className = "aw-item-code";
    codeSpan.textContent = item.code || "(미채번)";
    top.appendChild(codeSpan);

    const badgeVal = item.attributes.status || item.attributes.kind || "";
    if (badgeVal) {
      const badge = document.createElement("span");
      badge.className = "aw-pill " + (badgeVal === "확정" ? "aw-pill-ok" : badgeVal === "검토중" ? "aw-pill-warn" : "aw-pill-muted");
      badge.textContent = String(badgeVal);
      top.appendChild(badge);
    }
    btn.appendChild(top);

    const tDiv = document.createElement("div");
    tDiv.className = "aw-item-title";
    tDiv.textContent = item.title;
    btn.appendChild(tDiv);

    const sDiv = document.createElement("div");
    sDiv.className = "aw-item-summary";
    sDiv.textContent = item.summary;
    btn.appendChild(sDiv);

    itemList.appendChild(btn);
  }
}

async function runKeyVerify(code) {
  const trimmed = (code || "").trim();
  const spec = getCurrentTableSpec();
  if (!spec?.keyRule) {
    keyHealth.textContent = "자유 입력";
    keyHealth.className = "aw-key-health aw-pill aw-pill-muted";
    return;
  }
  if (!trimmed || ["AUTO", "NEW", "자동", "신규"].includes(trimmed.toUpperCase())) {
    keyHealth.textContent = "저장 시 자동 채번 (" + spec.keyRule.prefix + "-...)";
    keyHealth.className = "aw-key-health aw-pill aw-pill-warn";
    return;
  }
  try {
    const res = await fetchJson("/api/author/keys/verify", {
      method: "POST",
      body: JSON.stringify({ tableIdentifier: spec.identifier, key: trimmed }),
    });
    if (res.valid) {
      keyHealth.textContent = "✓ 유효 (" + (res.ruleCode || spec.keyRule.ruleCode) + ")";
      keyHealth.className = "aw-key-health aw-pill aw-pill-ok";
    } else {
      const codes = (res.issues || []).map((i) => i.code).join(", ");
      keyHealth.textContent = "✗ 차단됨: " + (codes || "INVALID_KEY");
      keyHealth.className = "aw-key-health aw-pill aw-pill-err";
    }
  } catch (err) {
    keyHealth.textContent = "검증 오류";
    keyHealth.className = "aw-key-health aw-pill aw-pill-err";
  }
}

async function selectItem(nodeId) {
  try {
    const detail = await fetchJson("/api/author/items/" + encodeURIComponent(nodeId));
    clearValidationErrors();
    state.selectedItemId = detail.id;
    state.selectedTableIdent = detail.tableIdentifier;
    tableSelect.value = detail.tableIdentifier;
    codeInput.value = detail.code || "";
    titleInput.value = detail.title || "";
    summaryInput.value = detail.summary || "";
    mdEditor.value = detail.markdownBody || "";
    renderMetadataFields(detail.attributes || {}, false);
    renderLinks(detail.links || {});
    updatePreview();
    renderItemList();
    await runKeyVerify(detail.code);
  } catch (err) {
    showToast("문서 불러오기 실패: " + err.message, "err");
  }
}

function startNewDocument() {
  clearValidationErrors();
  state.selectedItemId = null;
  codeInput.value = "AUTO";
  titleInput.value = "";
  summaryInput.value = "";
  mdEditor.value = "## 개요\\n\\n- \\n";
  renderMetadataFields({}, true);
  renderLinks({});
  updatePreview();
  renderItemList();
  runKeyVerify("AUTO");
  titleInput.focus();
}

async function loadCatalog(keepSelection = false) {
  const data = await fetchJson("/api/author/catalog");
  state.tables = data.tables || [];
  state.items = data.items || [];
  state.capabilities = data.syncCapabilities || {};

  if (!state.selectedTableIdent && state.tables.length > 0) {
    state.selectedTableIdent = state.tables[0].identifier;
  }

  tableSelect.innerHTML = "";
  for (const t of state.tables) {
    const opt = document.createElement("option");
    opt.value = t.identifier;
    opt.textContent = t.identifier + " (" + t.itemCount + ")" + (t.keyRule ? " · " + t.keyRule.prefix : "");
    if (t.identifier === state.selectedTableIdent) opt.selected = true;
    tableSelect.appendChild(opt);
  }

  if (state.capabilities.defaultSpreadsheetId && !sheetIdInput.value) {
    sheetIdInput.value = state.capabilities.defaultSpreadsheetId;
  }
  capBadge.textContent = state.capabilities.canSyncGoogleSheets
    ? "시트 · 파일 동기화 활성"
    : state.capabilities.canWriteMarkdownFiles
      ? "로컬 .md · .xlsx 활성"
      : "DB 단독 모드";
  capBadge.className = "aw-pill " + (state.capabilities.canWriteMarkdownFiles ? "aw-pill-ok" : "aw-pill-muted");

  renderItemList();
  if (!keepSelection) {
    const first = state.items.find((i) => i.tableIdentifier === state.selectedTableIdent);
    if (first) await selectItem(first.id);
    else startNewDocument();
  }
}

async function handleSave() {
  const spec = getCurrentTableSpec();
  if (!spec) return;
  clearValidationErrors();
  const clientErrors = validateFormBeforeSave();
  if (clientErrors.length > 0) {
    showValidationErrors(
      clientErrors,
      FEEDBACK_COPY.requiredBannerPrefix + clientErrors.map((e) => e.label).join(", "),
    );
    return;
  }
  try {
    const payload = {
      ...(state.selectedItemId ? { id: state.selectedItemId } : {}),
      tableIdentifier: spec.identifier,
      code: codeInput.value.trim(),
      title: titleInput.value.trim(),
      summary: summaryInput.value.trim(),
      markdownBody: mdEditor.value,
      attributes: collectMetadataValues(),
      writeMarkdown: writeMdCheck.checked,
    };
    const res = await fetchJson("/api/author/items", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    clearValidationErrors();
    state.selectedItemId = res.item.id;
    await loadCatalog(true);
    await selectItem(res.item.id);
    showToast(
      (res.autoAllocated ? "자동 채번 완료 (" + res.item.code + ") · " : "저장 완료 (" + res.item.code + ") · ") +
      (res.localPath ? res.localPath : "DB 반영됨")
    );
  } catch (err) {
    if (err.details && Array.isArray(err.details.validationErrors) && err.details.validationErrors.length > 0) {
      showValidationErrors(err.details.validationErrors, "저장 실패: " + err.message);
    } else {
      if (validationBanner) {
        validationBanner.textContent = "저장 실패: " + err.message;
        validationBanner.classList.remove("hidden");
      }
      showToast("저장 실패: " + err.message, "err");
    }
  }
}

async function runSyncAction(path, body, label) {
  syncOutput.classList.remove("hidden");
  syncOutput.textContent = label + " 실행 중...";
  try {
    const data = await fetchJson(path, {
      method: "POST",
      body: JSON.stringify(body),
    });
    syncOutput.textContent = JSON.stringify(data, null, 2);
    showToast(label + " 완료");
    await loadCatalog(true);
    if (state.selectedItemId) await selectItem(state.selectedItemId);
  } catch (err) {
    syncOutput.textContent = "ERROR: " + err.message;
    showToast(label + " 실패: " + err.message, "err");
  }
}

tableSelect.addEventListener("change", () => {
  state.selectedTableIdent = tableSelect.value;
  state.selectedItemId = null;
  renderItemList();
  const first = state.items.find((i) => i.tableIdentifier === state.selectedTableIdent);
  if (first) selectItem(first.id);
  else startNewDocument();
});

titleInput.addEventListener("input", () => clearFieldError("title"));
searchInput.addEventListener("input", renderItemList);
el("aw-new-btn").addEventListener("click", startNewDocument);
el("aw-refresh-btn").addEventListener("click", () => loadCatalog(Boolean(state.selectedItemId)));
el("aw-save-btn").addEventListener("click", handleSave);

el("aw-alloc-btn").addEventListener("click", async () => {
  const spec = getCurrentTableSpec();
  if (!spec) return;
  try {
    const res = await fetchJson("/api/author/keys/allocate", {
      method: "POST",
      body: JSON.stringify({ tableIdentifier: spec.identifier }),
    });
    codeInput.value = res.key;
    await runKeyVerify(res.key);
    showToast("번호 발급 완료: " + res.key);
  } catch (err) {
    showToast("채번 실패: " + err.message, "err");
  }
});

codeInput.addEventListener("input", () => {
  clearTimeout(state.verifyTimer);
  state.verifyTimer = setTimeout(() => runKeyVerify(codeInput.value), 180);
});

mdEditor.addEventListener("input", updatePreview);
document.addEventListener("keydown", (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
    ev.preventDefault();
    handleSave();
  }
});

for (const btn of document.querySelectorAll(".aw-tool-btn")) {
  btn.addEventListener("click", () => {
    const kind = btn.dataset.snippet;
    const snippets = {
      h2: "\\n## 섹션 제목\\n",
      bold: "**강조 내용**",
      code: "\\n\`\`\`bash\\npnpm run demo:docs-notes:verify\\n\`\`\`\\n",
      check: "\\n- [ ] 확인 항목\\n",
      table: "\\n| 항목 | 설명 |\\n| --- | --- |\\n| 예시 | 내용 |\\n",
    };
    const text = snippets[kind] || "";
    const pos = mdEditor.selectionStart ?? mdEditor.value.length;
    mdEditor.value = mdEditor.value.slice(0, pos) + text + mdEditor.value.slice(pos);
    updatePreview();
    mdEditor.focus();
  });
}

for (const btn of document.querySelectorAll(".aw-view-btn")) {
  btn.addEventListener("click", () => {
    for (const b of document.querySelectorAll(".aw-view-btn")) b.classList.remove("active");
    btn.classList.add("active");
    splitPane.className = "aw-split-pane view-" + btn.dataset.view;
  });
}

el("aw-export-xlsx-btn").addEventListener("click", () =>
  runSyncAction("/api/author/sync/xlsx", { linkMode: "auto" }, ".xlsx 내보내기")
);
el("aw-sync-sheet-btn").addEventListener("click", () => {
  const sid = sheetIdInput.value.trim();
  runSyncAction(
    "/api/author/sync/gateway",
    sid ? { mode: "google-sheets", spreadsheetId: sid, linkMode: "drive" } : { mode: "xlsx", linkMode: "local" },
    sid ? "Google Sheets 양방향 동기화" : ".xlsx 양방향 동기화"
  );
});
el("aw-verify-sheet-btn").addEventListener("click", () => {
  const sid = sheetIdInput.value.trim();
  runSyncAction("/api/author/sync/verify", { spreadsheetId: sid }, "9단계 시트 Verify");
});

loadCatalog(false).catch((err) => showToast("초기화 오류: " + err.message, "err"));
`;
}
