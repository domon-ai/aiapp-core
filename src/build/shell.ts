// Static shell HTML constraints, static local CSS inlining, and index.html
// assembly for the build layer.
//
// The shell is the only HTML a plugin may contribute and it must stay fully
// static: no script execution, no inline event handlers, no javascript: URLs,
// no external resources, and no undeliverable local file references.
//
// Explicit, statically lockable local stylesheets (`<link rel="stylesheet" href="*.css">`)
// pointing to UTF-8 `.css` files inside the plugin directory (restricted to the
// static CSS subset — no `@import`, `url(...)`, `image-set(...)`, `src(...)`,
// dynamic CSS expressions, or HTML breakout tokens) are statically inlined into
// the assembled `index-html` artifact as `<style>` blocks at build time. Because
// the CSS bytes become part of `index-html`, any stylesheet edit changes the
// `index-html` digest and `releaseId`, works with JS disabled, and requires no
// extra network route or host dispatch. Any other local resource reference
// (images, fonts, icons, preloads, other local files) is rejected at build time
// so builds never succeed with broken runtime links.
import { readFile, realpath, stat } from 'node:fs/promises';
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

export interface ShellValidationOptions {
  /**
   * When true, valid local `<link rel="stylesheet" href="*.css">` references are
   * accepted (and inlined by `assembleShellStylesheets`). When false (default,
   * used for verbatim exports like `public-detail`), stylesheet links are
   * rejected because no rewriting occurs and they would otherwise 404 at runtime.
   */
  allowLocalStylesheets?: boolean;
}

/** Portable summary of a local stylesheet statically inlined during shell assembly. */
export interface InlinedStylesheet {
  /** Raw `href` value from the `<link>` tag. */
  href: string;
  /** POSIX path relative to `pluginDir` (never a machine-local absolute path). */
  relPath: string;
  /** Exact byte size of the inlined UTF-8 CSS file. */
  byteSize: number;
}

export interface AssembledShellStyles {
  html: string;
  inlinedStylesheets: InlinedStylesheet[];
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
  lowerName: string;
  /** True when the attribute has an `=`-assigned value. */
  assigned: boolean;
  /** Raw assigned value ("" when unassigned). */
  value: string;
  /** Span of the whole attribute (`name="value"`), for reports. */
  index: number;
  length: number;
}

interface TagInfo {
  name: string;
  start: number;
  end: number;
  wellFormed: boolean;
  attrs: AttrInfo[];
}

interface InlineStyleBlock {
  content: string;
  contentStart: number;
}

interface StylesheetReplacement {
  start: number;
  end: number;
  replacement: string;
  meta: InlinedStylesheet;
}

const SCRIPT_LIKE_RE = /<\/?script/gi;
const INLINE_EVENT_RAW_RE = /\son([a-z]+)\s*=/gi;
const INLINE_EVENT_NAME_RE = /^on[a-z]+$/i;
const JS_OR_VBS_URL_RE = /^(?:javascript|vbscript):/i;
const EXTERNAL_PREFIXES = ['http://', 'https://', '//'] as const;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SAFE_NAV_SCHEME_RE = /^(?:mailto|tel):/i;
const CLIENT_HEX_RE = /^[0-9a-f]{64}$/;
const SNIPPET_MAX = 80;

const ALLOWED_STYLESHEET_LINK_ATTRS = new Set(['rel', 'href', 'type', 'media']);
const FORBIDDEN_RESOURCE_ATTRS = new Set(['srcset', 'poster', 'ping']);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * Validate static HTML against the build-time constraints.
 * Collects every violation and throws a single ContractError listing them all
 * with 1-based line/column positions and the offending text.
 */
export async function validateShellHtml(
  html: string,
  ctx: ShellValidationContext,
  options?: ShellValidationOptions,
): Promise<void> {
  await inspectShellHtml(html, ctx, options?.allowLocalStylesheets ?? false);
}

/**
 * Validate shell HTML against the build-time static constraints and inline all
 * validated local `<link rel="stylesheet" href="*.css">` stylesheets into
 * `<style>` elements in exact source order.
 *
 * When the shell contains no local stylesheet links, the returned `html` string
 * is bit-for-bit identical to the input.
 */
export async function assembleShellStylesheets(
  html: string,
  ctx: ShellValidationContext,
): Promise<AssembledShellStyles> {
  const replacements = await inspectShellHtml(html, ctx, true);
  if (replacements.length === 0) {
    return { html, inlinedStylesheets: [] };
  }

  let cursor = 0;
  let out = '';
  const inlinedStylesheets: InlinedStylesheet[] = [];
  for (const r of replacements) {
    out += html.slice(cursor, r.start);
    out += r.replacement;
    cursor = r.end;
    inlinedStylesheets.push(r.meta);
  }
  out += html.slice(cursor);
  return { html: out, inlinedStylesheets };
}

async function inspectShellHtml(
  html: string,
  ctx: ShellValidationContext,
  allowLocalStylesheets: boolean,
): Promise<StylesheetReplacement[]> {
  const violations: Violation[] = [];
  const replacements: StylesheetReplacement[] = [];

  // 1. No <script / </script anywhere in the document (case-insensitive),
  //    including inside comments and attribute values.
  for (const m of html.matchAll(SCRIPT_LIKE_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: 'shell must not contain a <script> tag (scripts are injected by the kernel only)',
    });
  }

  const pluginDirAbs = path.resolve(ctx.pluginDir);
  const pluginDirReal = await realpath(pluginDirAbs).catch(() => pluginDirAbs);
  const sourceDirAbs = path.dirname(path.resolve(ctx.sourcePath));
  const baseDir = isInsideOrEqual(pluginDirAbs, sourceDirAbs) ? sourceDirAbs : pluginDirAbs;

  // 2. Scan opening tags (skipping HTML comments and raw text inside <style>/<title>/<textarea>)
  //    plus collect inline <style> blocks.
  const { tags, styleBlocks } = scanHtml(html);

  for (const tag of tags) {
    // 2a. Universal attribute checks (inline events, javascript:/vbscript: URLs, inline style=).
    for (const attr of tag.attrs) {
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
      const normalizedUrl = attr.value.replace(/[\t\r\n]/g, '').trim();
      if (JS_OR_VBS_URL_RE.test(normalizedUrl)) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `attribute "${attr.name}" uses a forbidden script URL scheme`,
        });
      }
      if (attr.lowerName === 'style' && attr.assigned) {
        const cssErr = validateStaticCss(attr.value);
        if (cssErr !== null) {
          violations.push({
            index: attr.index,
            length: attr.length,
            message: `inline style attribute rejected: ${cssErr}`,
          });
        }
      }
    }

    // 2b. <link ...> handling: only explicit static local `<link rel="stylesheet" href="*.css">`
    //     is accepted (and only when `allowLocalStylesheets` is true); every other link resource
    //     is explicitly rejected so builds never emit broken runtime links.
    if (tag.name === 'link') {
      const replacement = await inspectLinkTag(
        tag,
        allowLocalStylesheets,
        pluginDirAbs,
        pluginDirReal,
        baseDir,
        violations,
      );
      if (replacement !== null) {
        replacements.push(replacement);
      }
      continue;
    }

    // 2c. <base href="..."> changes relative resolution and is disallowed.
    if (tag.name === 'base') {
      const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href' && a.assigned);
      if (hrefAttr !== undefined) {
        violations.push({
          index: hrefAttr.index,
          length: hrefAttr.length,
          message: '<base href="..."> is not allowed in static shell HTML',
        });
      }
      continue;
    }

    // 2d. Resource-referencing attributes on all other tags.
    for (const attr of tag.attrs) {
      if (!attr.assigned) {
        continue;
      }
      if (FORBIDDEN_RESOURCE_ATTRS.has(attr.lowerName)) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `attribute "${attr.name}" on <${tag.name}> references a resource that cannot be delivered by static shell assembly`,
        });
        continue;
      }
      if (tag.name === 'object' && attr.lowerName === 'data') {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `<object data="${attr.value}"> cannot be delivered by static shell assembly`,
        });
        continue;
      }
      if (attr.lowerName === 'src') {
        inspectUnsupportedSrcAttr(tag.name, attr, pluginDirAbs, baseDir, violations);
        continue;
      }
      if (attr.lowerName === 'href' || attr.lowerName === 'xlink:href') {
        inspectNonLinkHrefAttr(tag.name, attr, pluginDirAbs, baseDir, violations);
      }
    }
  }

  // 3. Inline <style>...</style> blocks must obey the same static CSS subset.
  for (const block of styleBlocks) {
    const cssErr = validateStaticCss(block.content);
    if (cssErr !== null) {
      violations.push({
        index: block.contentStart,
        length: Math.min(block.content.length, SNIPPET_MAX),
        message: `inline <style> rejected: ${cssErr}`,
      });
    }
  }

  // 4. Raw inline-event regex: also catches malformed/unterminated tags that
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

  return replacements;
}

async function inspectLinkTag(
  tag: TagInfo,
  allowLocalStylesheets: boolean,
  pluginDirAbs: string,
  pluginDirReal: string,
  baseDir: string,
  violations: Violation[],
): Promise<StylesheetReplacement | null> {
  const seen = new Set<string>();
  let hasDuplicate = false;
  for (const attr of tag.attrs) {
    if (seen.has(attr.lowerName)) {
      hasDuplicate = true;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `<link> has duplicate attribute "${attr.name}"`,
      });
    }
    seen.add(attr.lowerName);
  }

  const relAttr = tag.attrs.find((a) => a.lowerName === 'rel');
  const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href');
  const relTokens =
    relAttr !== undefined && relAttr.assigned
      ? relAttr.value
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length > 0)
      : [];
  const isStrictStylesheet = relTokens.length === 1 && relTokens[0] === 'stylesheet';

  if (!isStrictStylesheet) {
    // Reject any non-stylesheet <link> (icon, preload, alternate stylesheet, manifest, etc.)
    // when it references a resource or external URL.
    if (hrefAttr !== undefined && hrefAttr.assigned) {
      const value = hrefAttr.value.trim();
      const external = findExternalPrefix(value);
      if (external !== undefined) {
        violations.push({
          index: hrefAttr.index,
          length: hrefAttr.length,
          message: `attribute "href" on <link> references an absolute/external resource via "${external}" (shells may only inline local static .css stylesheets inside the plugin directory)`,
        });
      } else {
        violations.push({
          index: tag.start,
          length: tag.end - tag.start,
          message: `<link rel="${relAttr?.value ?? ''}" href="${value}"> cannot be delivered by static shell assembly (only <link rel="stylesheet" href="*.css"> is supported)`,
        });
      }
    } else if (tag.attrs.some((a) => a.lowerName === 'imagesrcset')) {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: `<link> with "imagesrcset" cannot be delivered by static shell assembly`,
      });
    }
    return null;
  }

  // Strict `<link rel="stylesheet" ...>`:
  if (!tag.wellFormed) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: 'malformed/unterminated <link rel="stylesheet"> tag cannot be statically inlined',
    });
    return null;
  }

  if (!allowLocalStylesheets) {
    const rawHref = hrefAttr?.value.trim() ?? '';
    const external = findExternalPrefix(rawHref);
    if (external !== undefined && hrefAttr !== undefined) {
      violations.push({
        index: hrefAttr.index,
        length: hrefAttr.length,
        message: `attribute "href" references an absolute/external resource via "${external}"`,
      });
    } else {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: `<link rel="stylesheet" href="${rawHref}"> cannot be delivered in this verbatim static HTML export (inline styles directly in <style> or use a shell export)`,
      });
    }
    return null;
  }

  let linkValid = !hasDuplicate;
  for (const attr of tag.attrs) {
    if (!ALLOWED_STYLESHEET_LINK_ATTRS.has(attr.lowerName)) {
      linkValid = false;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `unsupported attribute "${attr.name}" on static <link rel="stylesheet"> (only rel, href, optional type="text/css", and optional media are supported)`,
      });
    }
  }

  const typeAttr = tag.attrs.find((a) => a.lowerName === 'type');
  if (typeAttr !== undefined) {
    const typeVal = typeAttr.value.trim().toLowerCase();
    if (!typeAttr.assigned || (typeVal !== '' && typeVal !== 'text/css')) {
      linkValid = false;
      violations.push({
        index: typeAttr.index,
        length: typeAttr.length,
        message: `unsupported stylesheet type "${typeAttr.value}" on <link rel="stylesheet"> (only "text/css" is supported)`,
      });
    }
  }

  let mediaValue: string | undefined;
  const mediaAttr = tag.attrs.find((a) => a.lowerName === 'media');
  if (mediaAttr !== undefined) {
    const trimmed = mediaAttr.value.trim();
    if (!mediaAttr.assigned || trimmed.length === 0 || /[<>]/.test(trimmed)) {
      linkValid = false;
      violations.push({
        index: mediaAttr.index,
        length: mediaAttr.length,
        message: `invalid "media" attribute "${mediaAttr.value}" on <link rel="stylesheet">`,
      });
    } else {
      mediaValue = trimmed;
    }
  }

  if (hrefAttr === undefined || !hrefAttr.assigned || hrefAttr.value.trim().length === 0) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: '<link rel="stylesheet"> must specify a non-empty local "href" attribute',
    });
    return null;
  }

  const rawHref = hrefAttr.value.trim();
  const external = findExternalPrefix(rawHref);
  if (external !== undefined) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" references an absolute/external resource via "${external}" (shells may only inline local static .css files inside the plugin directory)`,
    });
    return null;
  }

  if (SCHEME_RE.test(rawHref)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" uses a non-local URI scheme (static <link rel="stylesheet"> only supports local .css files inside the plugin directory)`,
    });
    return null;
  }

  if (rawHref.includes('?') || rawHref.includes('#')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" must not contain a query string or fragment (only plain static .css file paths are supported)`,
    });
    return null;
  }

  if (rawHref.includes('\0') || /%00/i.test(rawHref) || rawHref.includes('\\')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" contains forbidden path characters`,
    });
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawHref);
  } catch {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" contains malformed percent-encoding`,
    });
    return null;
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" contains forbidden path characters`,
    });
    return null;
  }

  if (decoded.startsWith('/') || path.isAbsolute(decoded)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" must be a relative path inside the plugin directory (root-relative or absolute paths are not supported)`,
    });
    return null;
  }

  if (!decoded.toLowerCase().endsWith('.css')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" is not a ".css" file (only static local .css stylesheets are supported)`,
    });
    return null;
  }

  const resolved = path.resolve(baseDir, decoded);
  const relLex = path.relative(pluginDirAbs, resolved);
  if (!isStrictlyInside(relLex)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" escapes the plugin directory (resolves to ${resolved})`,
    });
    return null;
  }

  const st = await stat(resolved).catch(() => undefined);
  if (st === undefined || !st.isFile()) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" does not resolve to an existing file inside the plugin directory (resolved: ${resolved})`,
    });
    return null;
  }

  const realResolved = await realpath(resolved).catch(() => undefined);
  if (realResolved === undefined) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" could not be resolved on disk`,
    });
    return null;
  }
  const relReal = path.relative(pluginDirReal, realResolved);
  if (!isStrictlyInside(relReal)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" escapes the plugin directory via symlink`,
    });
    return null;
  }

  const cssBytes = await readFile(realResolved);
  let cssText: string;
  try {
    cssText = UTF8_FATAL_DECODER.decode(cssBytes);
  } catch {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `local stylesheet "${rawHref}" is not valid UTF-8 text (binary files are not supported)`,
    });
    return null;
  }

  const cssErr = validateStaticCss(cssText);
  if (cssErr !== null) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `local stylesheet "${rawHref}" violates static CSS subset: ${cssErr}`,
    });
    return null;
  }

  if (!linkValid) {
    return null;
  }

  const openTag =
    mediaValue !== undefined ? `<style media="${escapeHtmlAttr(mediaValue)}">` : '<style>';
  return {
    start: tag.start,
    end: tag.end,
    replacement: `${openTag}${cssText}</style>`,
    meta: {
      href: rawHref,
      relPath: relReal.split(path.sep).join('/'),
      byteSize: cssBytes.byteLength,
    },
  };
}

function inspectUnsupportedSrcAttr(
  tagName: string,
  attr: AttrInfo,
  pluginDirAbs: string,
  baseDir: string,
  violations: Violation[],
): void {
  const value = attr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "src" on <${tagName}> references an absolute/external resource via "${external}" (shells may not load external resources)`,
    });
    return;
  }
  if (SCHEME_RE.test(value)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "src" on <${tagName}> uses unsupported scheme "${value}" (only static local <link rel="stylesheet" href="*.css"> stylesheets are supported)`,
    });
    return;
  }
  const cleaned = stripFragmentAndQuery(value);
  if (cleaned.length > 0) {
    const resolved = path.resolve(baseDir, safeDecode(cleaned));
    const rel = path.relative(pluginDirAbs, resolved);
    if (!isStrictlyInside(rel)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "src" value "${value}" escapes the plugin directory (resolves to ${resolved})`,
      });
      return;
    }
  }
  violations.push({
    index: attr.index,
    length: attr.length,
    message: `attribute "src" on <${tagName}> references local resource "${value}" which cannot be delivered by static shell assembly (only static local <link rel="stylesheet" href="*.css"> stylesheets are supported; images, fonts, media, and other local files are not delivered)`,
  });
}

function inspectNonLinkHrefAttr(
  tagName: string,
  attr: AttrInfo,
  pluginDirAbs: string,
  baseDir: string,
  violations: Violation[],
): void {
  const value = attr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> references an absolute/external resource via "${external}" (shells may not reference external resources)`,
    });
    return;
  }
  // Pure same-document fragments (e.g. `#overview`) and empty hrefs do not
  // request an external or local file.
  if (value.length === 0 || value.startsWith('#')) {
    return;
  }
  // Navigation schemes `mailto:` and `tel:` are allowed on standard `href`.
  if (attr.lowerName === 'href' && SAFE_NAV_SCHEME_RE.test(value)) {
    return;
  }
  if (SCHEME_RE.test(value)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> uses unsupported URI scheme "${value}"`,
    });
    return;
  }
  const cleaned = stripFragmentAndQuery(value);
  if (cleaned.length === 0) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> value "${value}" cannot be delivered by static shell assembly`,
    });
    return;
  }
  const resolved = path.resolve(baseDir, safeDecode(cleaned));
  const rel = path.relative(pluginDirAbs, resolved);
  if (!isStrictlyInside(rel)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" value "${value}" escapes the plugin directory (resolves to ${resolved})`,
    });
    return;
  }
  violations.push({
    index: attr.index,
    length: attr.length,
    message: `attribute "${attr.name}" on <${tagName}> references local resource "${value}" which cannot be delivered by static shell assembly (only static local <link rel="stylesheet" href="*.css"> stylesheets are supported)`,
  });
}

/**
 * Validate CSS text against the safe static subset:
 * - No NUL bytes, no `</style` breakout, no `<script`/`</script`
 * - Balanced comments and string literals
 * - No `@import`, `url(...)`, `image-set(...)`, `src(...)`, `expression(...)`,
 *   `behavior:`, or `-moz-binding:` (even when obfuscated via CSS backslash escapes)
 */
export function validateStaticCss(rawCss: string): string | null {
  if (rawCss.includes('\0')) {
    return 'CSS must not contain NUL bytes';
  }
  if (/<\/style/i.test(rawCss)) {
    return 'CSS must not contain "</style" (would break out of an inline <style> element)';
  }
  if (/<\/?script/i.test(rawCss)) {
    return 'CSS must not contain "<script" or "</script"';
  }

  let normalized = '';
  let i = 0;
  const len = rawCss.length;
  while (i < len) {
    const ch = rawCss[i]!;
    // Block comment /* ... */
    if (ch === '/' && rawCss[i + 1] === '*') {
      const end = rawCss.indexOf('*/', i + 2);
      if (end === -1) {
        return 'CSS contains an unclosed "/*" comment';
      }
      normalized += ' ';
      i = end + 2;
      continue;
    }
    // String literal "..." or '...'
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < len) {
        const sc = rawCss[i]!;
        if (sc === '\\') {
          if (rawCss[i + 1] === '\r' && rawCss[i + 2] === '\n') {
            i += 3;
          } else {
            i += 2;
          }
          continue;
        }
        if (sc === '\n' || sc === '\r') {
          break;
        }
        if (sc === quote) {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return 'CSS contains an unterminated string literal';
      }
      normalized += '""';
      continue;
    }
    // CSS escape sequence outside strings/comments (defeats `@\69 mport` / `\75rl(` obfuscation)
    if (ch === '\\') {
      if (i + 1 >= len || rawCss[i + 1] === '\n' || rawCss[i + 1] === '\r') {
        return 'CSS contains an invalid escape sequence';
      }
      const hexMatch = /^[0-9a-fA-F]{1,6}/.exec(rawCss.slice(i + 1, i + 7));
      if (hexMatch !== null) {
        const hex = hexMatch[0];
        const cp = Number.parseInt(hex, 16);
        i += 1 + hex.length;
        // Consume optional single whitespace after hex escape per CSS Syntax Level 3.
        if (rawCss[i] === '\r' && rawCss[i + 1] === '\n') {
          i += 2;
        } else if (
          rawCss[i] === ' ' ||
          rawCss[i] === '\t' ||
          rawCss[i] === '\n' ||
          rawCss[i] === '\r' ||
          rawCss[i] === '\f'
        ) {
          i += 1;
        }
        if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          normalized += '\uFFFD';
        } else {
          normalized += String.fromCodePoint(cp);
        }
      } else {
        normalized += rawCss[i + 1]!;
        i += 2;
      }
      continue;
    }
    normalized += ch;
    i += 1;
  }

  if (/@import(?![a-zA-Z0-9_-])/i.test(normalized)) {
    return 'CSS "@import" is not supported in static shell stylesheets (external or chained stylesheets are rejected)';
  }
  if (/(?<![a-zA-Z0-9_-])url\s*\(/i.test(normalized)) {
    return 'CSS "url(...)" is not supported in static shell stylesheets (images, fonts, data URIs, and external CSS resources are not delivered)';
  }
  if (/(?<![a-zA-Z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(normalized)) {
    return 'CSS "image-set(...)" is not supported in static shell stylesheets (image resources are not delivered)';
  }
  if (/(?<![a-zA-Z0-9_-])src\s*\(/i.test(normalized)) {
    return 'CSS "src(...)" is not supported in static shell stylesheets';
  }
  if (/(?<![a-zA-Z0-9_-])expression\s*\(/i.test(normalized)) {
    return 'dynamic CSS "expression(...)" is not allowed';
  }
  if (/(?<![a-zA-Z0-9_-])behavior\s*:/i.test(normalized)) {
    return 'dynamic CSS "behavior:" is not allowed';
  }
  if (/(?<![a-zA-Z0-9_-])-moz-binding\s*:/i.test(normalized)) {
    return 'dynamic CSS "-moz-binding:" is not allowed';
  }
  return null;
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

/**
 * Linear O(n) HTML scanner that skips comments (`<!-- ... -->`), declarations,
 * and closing tags, parses opening tags with quote-aware attribute scanning,
 * and extracts inline `<style>...</style>` raw text blocks.
 */
function scanHtml(html: string): { tags: TagInfo[]; styleBlocks: InlineStyleBlock[] } {
  const tags: TagInfo[] = [];
  const styleBlocks: InlineStyleBlock[] = [];
  const len = html.length;
  let pos = 0;

  while (pos < len) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      break;
    }
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      pos = endComment === -1 ? len : endComment + 3;
      continue;
    }
    const next = html[lt + 1];
    if (next === '!' || next === '?' || next === '/') {
      const gt = html.indexOf('>', lt + 2);
      pos = gt === -1 ? len : gt + 1;
      continue;
    }
    if (next === undefined || !isAsciiLetter(next)) {
      pos = lt + 1;
      continue;
    }

    // Scan tag name
    let i = lt + 1;
    while (i < len && !isWhitespace(html[i]!) && html[i] !== '>' && html[i] !== '/') {
      i += 1;
    }
    const tagName = html.slice(lt + 1, i).toLowerCase();
    const attrs: AttrInfo[] = [];
    let selfClosing = false;
    let wellFormed = false;

    while (i < len) {
      while (i < len && isWhitespace(html[i]!)) {
        i += 1;
      }
      if (i >= len) {
        break;
      }
      if (html[i] === '>') {
        wellFormed = true;
        i += 1;
        break;
      }
      if (html[i] === '/') {
        if (html[i + 1] === '>') {
          selfClosing = true;
          wellFormed = true;
          i += 2;
          break;
        }
        i += 1;
        continue;
      }

      const attrStart = i;
      while (
        i < len &&
        !isWhitespace(html[i]!) &&
        html[i] !== '=' &&
        html[i] !== '>' &&
        html[i] !== '/'
      ) {
        i += 1;
      }
      if (i === attrStart) {
        i += 1;
        continue;
      }
      const attrName = html.slice(attrStart, i);
      const nameEnd = i;
      while (i < len && isWhitespace(html[i]!)) {
        i += 1;
      }

      let assigned = false;
      let value = '';
      let attrEnd = nameEnd;

      if (html[i] === '=') {
        assigned = true;
        i += 1;
        while (i < len && isWhitespace(html[i]!)) {
          i += 1;
        }
        if (i < len && (html[i] === '"' || html[i] === "'")) {
          const quote = html[i]!;
          i += 1;
          const valStart = i;
          const closeIdx = html.indexOf(quote, i);
          if (closeIdx === -1) {
            value = html.slice(valStart);
            i = len;
            attrEnd = len;
          } else {
            value = html.slice(valStart, closeIdx);
            i = closeIdx + 1;
            attrEnd = i;
          }
        } else {
          const valStart = i;
          while (i < len && !isWhitespace(html[i]!) && html[i] !== '>') {
            i += 1;
          }
          value = html.slice(valStart, i);
          attrEnd = i;
        }
      }

      attrs.push({
        name: attrName,
        lowerName: attrName.toLowerCase(),
        assigned,
        value,
        index: attrStart,
        length: attrEnd - attrStart,
      });
    }

    const tag: TagInfo = {
      name: tagName,
      start: lt,
      end: i,
      wellFormed,
      attrs,
    };
    tags.push(tag);
    pos = i;

    if (wellFormed && !selfClosing && (tagName === 'style' || tagName === 'title' || tagName === 'textarea')) {
      const closeRe = new RegExp(`</${tagName}(?:\\s[^>]*)?>`, 'gi');
      closeRe.lastIndex = pos;
      const closeMatch = closeRe.exec(html);
      const contentEnd = closeMatch?.index ?? len;
      if (tagName === 'style') {
        styleBlocks.push({
          content: html.slice(pos, contentEnd),
          contentStart: pos,
        });
      }
      pos = closeMatch !== null ? closeMatch.index + closeMatch[0].length : len;
    }
  }

  return { tags, styleBlocks };
}

function findExternalPrefix(value: string): string | undefined {
  const lower = value.toLowerCase();
  return EXTERNAL_PREFIXES.find((prefix) => lower.startsWith(prefix));
}

function isStrictlyInside(rel: string): boolean {
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isInsideOrEqual(parentDir: string, candidateDir: string): boolean {
  const rel = path.relative(parentDir, candidateDir);
  return rel === '' || isStrictlyInside(rel);
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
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
