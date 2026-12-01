export interface DraftSnapshot {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  wasFocused: boolean;
  readOnly?: boolean;
}

export interface PreviewViewMountOptions {
  initialDraft?: DraftSnapshot;
  onReturnToEditor?: () => void;
}

export interface MountedPreviewView {
  unmount: () => void;
  getDraftText: () => string;
  readonly viewId: string;
  readonly readOnlyDraft: boolean;
}

type DisplayMode = 'summary' | 'lines';

interface LineStat {
  index: number;
  text: string;
  utf8Bytes: number;
  codePoints: number;
  cjkCount: number;
}

interface DraftStats {
  utf8Bytes: number;
  codePoints: number;
  cjkCount: number;
  lineCount: number;
  nonEmptyLineCount: number;
  lines: LineStat[];
}

const VIEW_ID = 'foreign-draft-inspector';
const PROVIDER_APP_ID = 'draft-inspector-provider';
const PROVIDER_PACKAGE = 'draft-inspector-view@1.0.0#previewView';
const CJK_REGEX = /[\u4E00-\u9FFF]/g;

const MODE_LABELS: Record<DisplayMode, string> = {
  summary: '原文分栏预览',
  lines: '逐行字节统计',
};

function countCjk(text: string): number {
  const matches = text.match(CJK_REGEX);
  return matches === null ? 0 : matches.length;
}

function computeDraftStats(text: string): DraftStats {
  const encoder = new TextEncoder();
  const utf8Bytes = encoder.encode(text).length;
  const codePoints = Array.from(text).length;
  const cjkCount = countCjk(text);

  const rawLines = text.length === 0 ? [] : text.split(/\r?\n/);
  const lineCount = rawLines.length;
  const nonEmptyLineCount = rawLines.filter((line) => line.trim().length > 0).length;

  const lines: LineStat[] = rawLines.map((line, idx) => ({
    index: idx + 1,
    text: line,
    utf8Bytes: encoder.encode(line).length,
    codePoints: Array.from(line).length,
    cjkCount: countCjk(line),
  }));

  return {
    utf8Bytes,
    codePoints,
    cjkCount,
    lineCount,
    nonEmptyLineCount,
    lines,
  };
}

function createStatItem(label: string, value: string | number, attrName: string): HTMLElement {
  const item = document.createElement('div');
  item.setAttribute(attrName, String(value));
  item.style.padding = '0.45rem 0.65rem';
  item.style.border = '1px solid #cbd5e1';
  item.style.borderRadius = '6px';
  item.style.background = '#f8fafc';
  item.style.color = '#0f172a';

  const dt = document.createElement('span');
  dt.textContent = `${label}: `;
  dt.style.fontWeight = '600';

  const dd = document.createElement('span');
  dd.textContent = String(value);

  item.append(dt, dd);
  return item;
}

function renderPreviewContent(
  previewEl: HTMLElement,
  mode: DisplayMode,
  draftText: string,
  stats: DraftStats,
): void {
  previewEl.replaceChildren();

  if (mode === 'summary') {
    const pre = document.createElement('pre');
    pre.style.margin = '0';
    pre.style.padding = '0.75rem';
    pre.style.border = '1px solid #cbd5e1';
    pre.style.borderRadius = '8px';
    pre.style.background = '#f8fafc';
    pre.style.color = '#0f172a';
    pre.style.whiteSpace = 'pre-wrap';
    pre.style.wordBreak = 'break-word';
    pre.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    pre.textContent = draftText.length > 0 ? draftText : '(空草稿)';
    previewEl.appendChild(pre);
    return;
  }

  const list = document.createElement('ol');
  list.style.margin = '0';
  list.style.paddingLeft = '1.25rem';
  list.style.display = 'grid';
  list.style.gap = '0.4rem';

  if (stats.lines.length === 0) {
    const empty = document.createElement('p');
    empty.style.margin = '0';
    empty.textContent = '(无内容行)';
    previewEl.appendChild(empty);
    return;
  }

  for (const line of stats.lines) {
    const li = document.createElement('li');
    li.setAttribute('data-line-index', String(line.index));
    li.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    li.style.fontSize = '0.9rem';
    li.textContent =
      `#${line.index} | ${line.utf8Bytes} B | ${line.codePoints} chars | CJK ${line.cjkCount} | ` +
      (line.text.length > 0 ? line.text : '(空行)');
    list.appendChild(li);
  }

  previewEl.appendChild(list);
}

export function mount(
  rootEl: HTMLElement,
  options?: PreviewViewMountOptions,
): MountedPreviewView {
  const draftText = options?.initialDraft?.text ?? '';
  const stats = computeDraftStats(draftText);
  let displayMode: DisplayMode = 'summary';
  let unmounted = false;

  const container = document.createElement('section');
  container.setAttribute('data-composer-layer', 'foreign-published-view');
  container.setAttribute('data-swap-view-id', VIEW_ID);
  container.setAttribute('data-provider-app-id', PROVIDER_APP_ID);
  container.setAttribute('data-provider-package', PROVIDER_PACKAGE);
  container.setAttribute('data-draft-mode', 'readonly');
  container.style.display = 'grid';
  container.style.gap = '0.85rem';
  container.style.padding = '1rem';
  container.style.border = '1px solid #94a3b8';
  container.style.borderRadius = '10px';
  container.style.background = '#ffffff';
  container.style.color = '#0f172a';

  const header = document.createElement('header');
  header.style.display = 'flex';
  header.style.flexWrap = 'wrap';
  header.style.alignItems = 'center';
  header.style.justifyContent = 'space-between';
  header.style.gap = '0.5rem';

  const titleGroup = document.createElement('div');
  const title = document.createElement('h2');
  title.textContent = 'Draft Inspector (Published Foreign View)';
  title.style.margin = '0';
  title.style.fontSize = '1.1rem';

  const meta = document.createElement('div');
  meta.textContent = `${PROVIDER_APP_ID} · ${PROVIDER_PACKAGE} · 只读检查模式`;
  meta.style.fontSize = '0.85rem';
  meta.style.color = '#475569';
  titleGroup.append(title, meta);

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.flexWrap = 'wrap';
  actions.style.gap = '0.5rem';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('data-provider-toggle-mode', '');
  toggleBtn.textContent = '切换视图模式';
  toggleBtn.style.padding = '0.45rem 0.8rem';
  toggleBtn.style.border = '1px solid #cbd5e1';
  toggleBtn.style.borderRadius = '6px';
  toggleBtn.style.background = '#f1f5f9';
  toggleBtn.style.color = '#0f172a';
  toggleBtn.style.cursor = 'pointer';

  const returnBtn = document.createElement('button');
  returnBtn.type = 'button';
  returnBtn.setAttribute('data-provider-return-btn', '');
  returnBtn.textContent = '返回官版输入组件';
  returnBtn.style.padding = '0.45rem 0.85rem';
  returnBtn.style.border = '1px solid #1d4ed8';
  returnBtn.style.borderRadius = '6px';
  returnBtn.style.background = '#1d4ed8';
  returnBtn.style.color = '#ffffff';
  returnBtn.style.cursor = 'pointer';

  actions.append(toggleBtn, returnBtn);
  header.append(titleGroup, actions);

  const modeBadge = document.createElement('div');
  modeBadge.setAttribute('data-provider-display-mode', displayMode);
  modeBadge.textContent = MODE_LABELS[displayMode];
  modeBadge.style.fontSize = '0.9rem';
  modeBadge.style.fontWeight = '600';
  modeBadge.style.color = '#1e293b';

  const statsEl = document.createElement('div');
  statsEl.setAttribute('data-provider-stats', '');
  statsEl.style.display = 'flex';
  statsEl.style.flexWrap = 'wrap';
  statsEl.style.gap = '0.5rem';
  statsEl.append(
    createStatItem('UTF-8 字节', stats.utf8Bytes, 'data-stat-utf8-bytes'),
    createStatItem('Unicode 码点', stats.codePoints, 'data-stat-code-points'),
    createStatItem('CJK 汉字', stats.cjkCount, 'data-stat-cjk-count'),
    createStatItem('总行数', stats.lineCount, 'data-stat-line-count'),
    createStatItem('非空行', stats.nonEmptyLineCount, 'data-stat-non-empty-lines'),
  );

  const previewEl = document.createElement('div');
  previewEl.setAttribute('data-provider-preview', '');
  renderPreviewContent(previewEl, displayMode, draftText, stats);

  const handleToggleMode = (): void => {
    displayMode = displayMode === 'summary' ? 'lines' : 'summary';
    modeBadge.setAttribute('data-provider-display-mode', displayMode);
    modeBadge.textContent = MODE_LABELS[displayMode];
    renderPreviewContent(previewEl, displayMode, draftText, stats);
  };

  const handleReturnToEditor = (): void => {
    options?.onReturnToEditor?.();
  };

  toggleBtn.addEventListener('click', handleToggleMode);
  returnBtn.addEventListener('click', handleReturnToEditor);

  container.append(header, modeBadge, statsEl, previewEl);
  rootEl.replaceChildren(container);

  return {
    viewId: VIEW_ID,
    readOnlyDraft: true,
    getDraftText: () => draftText,
    unmount: () => {
      if (unmounted) {
        return;
      }
      unmounted = true;
      toggleBtn.removeEventListener('click', handleToggleMode);
      returnBtn.removeEventListener('click', handleReturnToEditor);
      rootEl.replaceChildren();
      const current = Number(document.documentElement.dataset.foreignViewUnmountCount ?? '0');
      const next = Number.isFinite(current) ? current + 1 : 1;
      document.documentElement.dataset.foreignViewUnmountCount = String(next);
    },
  };
}
