// Static shell HTML constraints and index.html assembly for the build layer.
//
// The shell is the only HTML a plugin may contribute and it must stay fully
// static: no script execution, no inline event handlers, no javascript: URLs,
// no absolute/external resources, and every relative reference must resolve to
// a file that exists inside the plugin directory. The composed index.html is
// the shell verbatim (plus exactly one injected module script per client
// artifact, inserted before the last </body>).
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { ContractError } from '../contracts/index.js';
import type { AppServiceRef } from '../contracts/index.js';

/** Identifies the shell export being validated/assembled, for error messages. */
export interface ShellSourceContext {
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  /** Absolute path of the shell source file. */
  sourcePath: string;
}

export interface ShellValidationContext extends ShellSourceContext {
  /** Absolute path of the directory containing plugin.json. */
  pluginDir: string;
}

/** Public view manifest injected into index.html when `app.views` is declared. */
export interface PublicViewManifestItem {
  id: string;
  label: string;
  url: string;
}

export interface PublicViewManifest {
  default: string;
  items: PublicViewManifestItem[];
}

/** One violation of the shell constraints, located in the source text. */
interface Violation {
  index: number;
  length: number;
  message: string;
}

interface AttrInfo {
  name: string;
  /** True when the attribute has an `=`-assigned value. */
  assigned: boolean;
  /** Raw assigned value ("" when unassigned). */
  value: string;
  /** Span of the whole attribute (`name="value"`), for reports. */
  index: number;
  length: number;
}

// Well-formed opening tags only; comments and malformed markup are covered by
// the whole-document scans (script tags, raw inline-event regex) below.
const TAG_RE = /<[a-zA-Z][^>]*>/g;
const TAG_NAME_RE = /^<([a-zA-Z][^\s/>]*)/;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(\s*=\s*(?:"([^"]*)"|'([^']*)'|[^\s"'>]+))?/g;
const SCRIPT_LIKE_RE = /<\/?script/gi;
const INLINE_EVENT_RAW_RE = /\son([a-z]+)\s*=/gi;
const INLINE_EVENT_NAME_RE = /^on[a-z]+$/i;
const JS_URL_RE = /^javascript:/i;
const EXTERNAL_PREFIXES = ['http://', 'https://', '//'] as const;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CLIENT_HEX_RE = /^[0-9a-f]{64}$/;
const SNIPPET_MAX = 80;

/**
 * Validate the shell HTML against the build-time static constraints.
 * Collects every violation and throws a single ContractError listing them all
 * with 1-based line/column positions and the offending text.
 */
export async function validateShellHtml(html: string, ctx: ShellValidationContext): Promise<void> {
  const violations: Violation[] = [];

  // 1. No <script / </script anywhere in the document (case-insensitive),
  //    including inside comments and attribute values.
  for (const m of html.matchAll(SCRIPT_LIKE_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: 'shell must not contain a <script> tag (scripts are injected by the kernel only)',
    });
  }

  // 2.+3.+4.+5. Attribute-level checks on well-formed tags.
  const attrs = collectAttributes(html);
  for (const attr of attrs) {
    if (INLINE_EVENT_NAME_RE.test(attr.name)) {
      if (attr.assigned) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `inline event handler attribute "${attr.name}" is not allowed`,
        });
      }
      continue;
    }
    // javascript: URL in any attribute value (tab/CR/LF stripped first: the
    // HTML parser drops those characters inside URLs, so "jav\tascript:"
    // would otherwise smuggle through).
    const normalized = attr.value.replace(/[\t\r\n]/g, '').trim();
    if (JS_URL_RE.test(normalized)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" uses a "javascript:" URL`,
      });
    }
    const lowerName = attr.name.toLowerCase();
    if (lowerName !== 'src' && lowerName !== 'href') {
      continue;
    }
    const value = attr.value.trim();
    const external = EXTERNAL_PREFIXES.find((prefix) => value.toLowerCase().startsWith(prefix));
    if (external !== undefined) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" references an absolute/external resource via "${external}" (shells may only reference files inside the plugin directory)`,
      });
      continue;
    }
    // Relative reference: must resolve to an existing file inside the plugin
    // directory. Pure fragments, query-only values and non-http schemes
    // (mailto:, data:, tel:, ...) do not name a local file.
    const cleaned = stripFragmentAndQuery(value);
    if (cleaned.length === 0 || SCHEME_RE.test(cleaned)) {
      continue;
    }
    const resolved = path.resolve(ctx.pluginDir, safeDecode(cleaned));
    const rel = path.relative(ctx.pluginDir, resolved);
    if (rel.length === 0 || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" value "${value}" escapes the plugin directory (resolves to ${resolved})`,
      });
      continue;
    }
    const st = await stat(resolved).catch(() => undefined);
    if (st === undefined || !st.isFile()) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" value "${value}" does not resolve to an existing file inside the plugin directory (resolved: ${resolved})`,
      });
    }
  }

  // 6. Raw inline-event regex: also catches malformed/unterminated tags that
  //    the attribute walk cannot see. Overlapping duplicates are dropped.
  for (const m of html.matchAll(INLINE_EVENT_RAW_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: `inline event handler attribute "on${m[1] ?? ''}" is not allowed`,
    });
  }

  const unique = dedupeOverlaps(violations);
  if (unique.length > 0) {
    const where = `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}" (${ctx.sourcePath})`;
    const details = unique.map((v, i) => {
      const { line, col } = lineColOf(html, v.index);
      return `  [${i + 1}] line ${line}, column ${col}: ${v.message} (text: ${JSON.stringify(snippetOf(html, v))})`;
    });
    throw new ContractError(
      `shell static constraints violated for ${where}: ${unique.length} violation(s)\n${details.join('\n')}`,
    );
  }
}

/**
 * Inject the public views manifest `<script id="aiapp-views" type="application/json">...</script>`
 * before the last `</body>` (must be called before `injectClientScript` so it appears
 * before the `<script type="module">` client entry).
 */
export function injectViewsManifest(
  html: string,
  manifest: PublicViewManifest,
  ctx: ShellSourceContext,
): string {
  return injectJsonManifestScript(html, 'aiapp-views', manifest, 'views manifest', ctx);
}

/**
 * Inject the public service refs manifest `<script id="aiapp-services" type="application/json">[...]</script>`
 * before the last `</body>` (must be called before `injectClientScript` so it appears
 * before the `<script type="module">` client entry).
 */
export function injectServicesManifest(
  html: string,
  services: AppServiceRef[],
  ctx: ShellSourceContext,
): string {
  const publicItems = services.map((s) => ({
    alias: s.alias,
    providerAppId: s.providerAppId,
    exportName: s.exportName,
    interfaceVersion: s.interfaceVersion,
  }));
  return injectJsonManifestScript(html, 'aiapp-services', publicItems, 'services manifest', ctx);
}

function injectJsonManifestScript(
  html: string,
  id: string,
  payload: unknown,
  label: string,
  ctx: ShellSourceContext,
): string {
  const closes = [...html.matchAll(/<\/body\s*>/gi)];
  const last = closes[closes.length - 1];
  if (last === undefined || last.index === undefined) {
    throw new ContractError(
      `cannot assemble index.html for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" (${ctx.sourcePath}): the shell has no </body> tag to inject the ${label} before`,
    );
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  const tag = `<script id="${id}" type="application/json">${json}</script>`;
  return `${html.slice(0, last.index)}${tag}${html.slice(last.index)}`;
}

/**
 * Assemble the index.html artifact: the shell HTML with exactly one
 * `<script type="module" src="/assets/<clientHex>.js"></script>` injected
 * before the last `</body>` (case-insensitive, whitespace tolerated).
 */
export function injectClientScript(html: string, clientHex: string, ctx: ShellSourceContext): string {
  if (!CLIENT_HEX_RE.test(clientHex)) {
    throw new ContractError(
      `internal error: client artifact digest hex "${clientHex}" is not 64 lowercase hex characters`,
    );
  }
  const closes = [...html.matchAll(/<\/body\s*>/gi)];
  const last = closes[closes.length - 1];
  if (last === undefined || last.index === undefined) {
    throw new ContractError(
      `cannot assemble index.html for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" (${ctx.sourcePath}): the shell has no </body> tag to inject the client module script before`,
    );
  }
  const tag = `<script type="module" src="/assets/${clientHex}.js"></script>`;
  // Insert before the closing tag, keeping the tag itself intact.
  return `${html.slice(0, last.index)}${tag}${html.slice(last.index)}`;
}

/**
 * Insert the deterministic assembled-marker comment into the shell HTML:
 * `<!-- aiapp-core assembled from shell sha256:<hex> (kernel <version>) -->`
 * on its own line directly after `<!doctype ...>` (prepended when the shell
 * has no doctype). The marker names the shell-source digest, so the assembled
 * index.html can never be byte-identical to the shell source: a shell that
 * contained its own digest line would change its own digest (a fixed point
 * does not exist). It deliberately carries no releaseId, which would make the
 * lock digest circular.
 */
export function insertAssembledMarker(html: string, marker: string): string {
  const doctype = /<!doctype[^>]*>/i.exec(html);
  if (doctype === null || doctype.index === undefined) {
    return `${marker}\n${html}`;
  }
  const at = doctype.index + doctype[0].length;
  return `${html.slice(0, at)}\n${marker}${html.slice(at)}`;
}

/** Walk well-formed tags and return their attributes with spans. */
function collectAttributes(html: string): AttrInfo[] {
  const attrs: AttrInfo[] = [];
  for (const tagMatch of html.matchAll(TAG_RE)) {
    const tag = tagMatch[0] ?? '';
    const tagIndex = tagMatch.index ?? 0;
    const nameMatch = TAG_NAME_RE.exec(tag);
    if (nameMatch === null) {
      continue;
    }
    const regionOffset = nameMatch[0].length;
    const region = tag.slice(regionOffset);
    const base = tagIndex + regionOffset;
    ATTR_RE.lastIndex = 0;
    for (let m = ATTR_RE.exec(region); m !== null; m = ATTR_RE.exec(region)) {
      const assigned = m[2] !== undefined;
      attrs.push({
        name: m[1] ?? '',
        assigned,
        value: assigned ? (m[3] ?? m[4] ?? m[5] ?? '') : '',
        index: base + (m.index ?? 0),
        length: m[0].length,
      });
    }
  }
  return attrs;
}

/** Sort by position and drop violations that overlap an already-reported span. */
function dedupeOverlaps(violations: Violation[]): Violation[] {
  const sorted = [...violations].sort((a, b) => a.index - b.index || b.length - a.length);
  const kept: Violation[] = [];
  for (const v of sorted) {
    const end = v.index + v.length;
    const overlaps = kept.some((k) => {
      const kEnd = k.index + k.length;
      return v.index < kEnd && k.index < end;
    });
    if (!overlaps) {
      kept.push(v);
    }
  }
  return kept;
}

function stripFragmentAndQuery(value: string): string {
  let cleaned = value;
  const hash = cleaned.indexOf('#');
  if (hash !== -1) {
    cleaned = cleaned.slice(0, hash);
  }
  const q = cleaned.indexOf('?');
  if (q !== -1) {
    cleaned = cleaned.slice(0, q);
  }
  return cleaned;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function lineColOf(text: string, index: number): { line: number; col: number } {
  const upto = text.slice(0, index);
  let line = 1;
  let pos = upto.indexOf('\n');
  while (pos !== -1) {
    line += 1;
    pos = upto.indexOf('\n', pos + 1);
  }
  const lastNl = upto.lastIndexOf('\n');
  return { line, col: index - lastNl };
}

function snippetOf(text: string, v: Violation): string {
  return text
    .slice(v.index, v.index + v.length)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNIPPET_MAX);
}
