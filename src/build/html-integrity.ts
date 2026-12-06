import { createHash } from 'node:crypto';

import { ContractError } from '../contracts/errors.js';

/**
 * The pinned SRI-exempt surfaces: HTML resource references that carry no
 * subresource-integrity attribute by design because they reference no
 * fetchable subresource. Everything else that references an external script
 * or stylesheet must declare an integrity attribute whose digest matches the
 * actual referenced bytes.
 */
export const SRI_EXEMPT_SURFACES: readonly string[] = Object.freeze([
  'inline <script type="application/json"> data blocks',
  'inline <style> blocks',
  'data: URL references',
  'same-document navigation links',
]);

const SCRIPT_TAG_RE = /<script\b([^>]*)>/gi;
const LINK_TAG_RE = /<link\b([^>]*)>/gi;
const ATTR_RE = /([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const ASSET_URL_RE = /^\/assets\/([0-9a-f]{64})\.js$/;
const SELF_ROOT_RE = /^\//;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/** Comment content is inert for both gates: commented-out tags are not resources. */
function stripHtmlComments(html: string): string {
  return html.replace(HTML_COMMENT_RE, '');
}

/** `sha256-<base64>` subresource-integrity value over the exact bytes. */
export function integrityForBytes(bytes: Uint8Array): string {
  const b64 = createHash('sha256').update(bytes).digest('base64');
  return `sha256-${b64}`;
}

interface ParsedTag {
  readonly attrs: Readonly<Record<string, string>>;
}

function parseAttrs(raw: string): ParsedTag {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(ATTR_RE)) {
    const name = match[1]!.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (!Object.hasOwn(attrs, name)) attrs[name] = value;
  }
  return { attrs };
}

function parseTags(tagRe: RegExp, html: string): ParsedTag[] {
  const tags: ParsedTag[] = [];
  for (const match of html.matchAll(tagRe)) {
    tags.push(parseAttrs(match[1] ?? ''));
  }
  return tags;
}

function isExemptDataUrl(url: string): boolean {
  return url.toLowerCase().startsWith('data:');
}

export interface HtmlResourceRef {
  readonly tag: 'script' | 'link';
  readonly url: string;
  readonly integrity: string | null;
}

export interface VerifiedHtmlResourceRef {
  readonly tag: 'script' | 'link';
  readonly url: string;
  readonly integrity: string;
}

export interface VerifyAssembledHtmlIntegrityArgs {
  readonly html: string;
  /** Resolve an external reference URL to its actual bytes, or undefined when unresolvable. */
  readonly resolveRef: (url: string) => { readonly bytes: Uint8Array } | undefined;
  readonly where: string;
}

export interface HtmlIntegrityReport {
  readonly verifiedRefs: readonly VerifiedHtmlResourceRef[];
}

/**
 * Fail-closed subresource-integrity verification of an assembled HTML artifact:
 * every external `<script src>` and `<link rel~="stylesheet" href>` reference
 * must declare `integrity="sha256-<b64>"` whose digest recomputes from the
 * actual referenced bytes (tamper => refuse). Integrity-less references and
 * unresolvable references are refused; the pinned `SRI_EXEMPT_SURFACES`
 * (inline JSON data blocks, inline styles, data: URLs, navigation links)
 * carry no subresource by design and are skipped.
 */
export function verifyAssembledHtmlIntegrity(args: VerifyAssembledHtmlIntegrityArgs): HtmlIntegrityReport {
  const verifiedRefs: VerifiedHtmlResourceRef[] = [];
  const html = stripHtmlComments(args.html);

  for (const tag of parseTags(SCRIPT_TAG_RE, html)) {
    const type = tag.attrs['type'];
    const src = tag.attrs['src'];
    if (src === undefined) continue;
    if (type === 'application/json') continue;
    if (isExemptDataUrl(src)) continue;
    const declared = tag.attrs['integrity'];
    if (declared === undefined || declared.length === 0) {
      throw new ContractError(
        `${args.where}: external script reference ${JSON.stringify(src)} is missing integrity ` +
          `(assembled HTML must bind every external script to its exact bytes; exempt surfaces: ${SRI_EXEMPT_SURFACES.join('; ')})`,
      );
    }
    const resolved = args.resolveRef(src);
    if (resolved === undefined) {
      throw new ContractError(
        `${args.where}: script reference ${JSON.stringify(src)} is unresolvable against the assembled artifacts`,
      );
    }
    const actual = integrityForBytes(resolved.bytes);
    if (actual !== declared) {
      throw new ContractError(
        `${args.where}: script reference ${JSON.stringify(src)} integrity mismatch ` +
          `(declared ${declared}, actual ${actual}) — the referenced bytes diverge from the assembled artifact`,
      );
    }
    verifiedRefs.push({ tag: 'script', url: src, integrity: actual });
  }

  for (const tag of parseTags(LINK_TAG_RE, html)) {
    const rel = (tag.attrs['rel'] ?? '').toLowerCase();
    const href = tag.attrs['href'];
    if (href === undefined) continue;
    if (!rel.split(/\s+/).includes('stylesheet')) continue;
    if (isExemptDataUrl(href)) continue;
    const declared = tag.attrs['integrity'];
    if (declared === undefined || declared.length === 0) {
      throw new ContractError(
        `${args.where}: external stylesheet reference ${JSON.stringify(href)} is missing integrity ` +
          `(exempt surfaces: ${SRI_EXEMPT_SURFACES.join('; ')})`,
      );
    }
    const resolved = args.resolveRef(href);
    if (resolved === undefined) {
      throw new ContractError(
        `${args.where}: stylesheet reference ${JSON.stringify(href)} is unresolvable against the assembled artifacts`,
      );
    }
    const actual = integrityForBytes(resolved.bytes);
    if (actual !== declared) {
      throw new ContractError(
        `${args.where}: stylesheet reference ${JSON.stringify(href)} integrity mismatch ` +
          `(declared ${declared}, actual ${actual})`,
      );
    }
    verifiedRefs.push({ tag: 'link', url: href, integrity: actual });
  }

  return { verifiedRefs };
}

/**
 * The served HTML artifact roles the SRI/CSP-surface gates govern: the final
 * delivered pages. The `shell-source` artifact is the author input kept
 * verbatim in the lock (its raw stylesheet links are inlined during assembly)
 * and is never served, so it is outside the governed surface.
 */
export function isServedHtmlArtifactRole(role: string): boolean {
  return (
    role === 'index-html' ||
    role === 'public-detail' ||
    role.startsWith('public-page:')
  );
}

export interface AssertHtmlWithinCspSurfaceArgs {
  readonly html: string;
  readonly where: string;
}

/**
 * Fail-closed CSP/resource-surface consistency gate: the served HTML CSP pins
 * `script-src 'self'`, so an assembled HTML artifact may reference scripts
 * only as root-relative self URLs (`/assets/...`), may carry no executable
 * inline script (inline `<script type="application/json">` data blocks are
 * not executable and stay exempt), and may reference no external stylesheet
 * (styles are inlined or data: URLs). Any reference outside this surface
 * exceeds what the served header governs and refuses the artifact instead of
 * leaking a widened CSP.
 */
export function assertHtmlWithinCspSurface(args: AssertHtmlWithinCspSurfaceArgs): void {
  const html = stripHtmlComments(args.html);
  for (const tag of parseTags(SCRIPT_TAG_RE, html)) {
    const type = tag.attrs['type'];
    const src = tag.attrs['src'];
    if (src !== undefined) {
      if (!SELF_ROOT_RE.test(src) || !ASSET_URL_RE.test(src)) {
        throw new ContractError(
          `${args.where}: script reference ${JSON.stringify(src)} exceeds the served CSP surface ` +
              `(script-src 'self' governs root-relative /assets/<digest>.js references only)`,
        );
      }
      continue;
    }
    if (type === 'application/json') continue;
    throw new ContractError(
      `${args.where}: executable inline script exceeds the served CSP surface ` +
          `(script-src 'self' forbids inline executable scripts; only type="application/json" data blocks are exempt)`,
    );
  }

  for (const tag of parseTags(LINK_TAG_RE, html)) {
    const rel = (tag.attrs['rel'] ?? '').toLowerCase();
    const href = tag.attrs['href'];
    if (!rel.split(/\s+/).includes('stylesheet')) continue;
    if (href === undefined || isExemptDataUrl(href)) continue;
    throw new ContractError(
      `${args.where}: external stylesheet reference ${JSON.stringify(href)} exceeds the served artifact surface ` +
          `(stylesheets must be inlined or delivered as data: URLs)`,
    );
  }
}
