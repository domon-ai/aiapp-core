import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { parseSafeJson } from './safe-json.mjs';

export const TAURI_BRAND_PROFILE_KIND = 'aiapp-tauri-brand-profile/1';
export const TAURI_DOWNLOAD_MANIFEST_KIND = 'aiapp-tauri-download-manifest/1';

export const TAURI_PLATFORM_SPECS = Object.freeze({
  'darwin-aarch64': Object.freeze({
    platform: 'darwin-aarch64',
    os: 'macos',
    arch: 'aarch64',
    format: 'dmg',
    allowedFormats: Object.freeze(['dmg', 'app.tar.gz']),
    label: 'macOS (Apple Silicon)',
    archToken: 'aarch64',
  }),
  'darwin-x86_64': Object.freeze({
    platform: 'darwin-x86_64',
    os: 'macos',
    arch: 'x86_64',
    format: 'dmg',
    allowedFormats: Object.freeze(['dmg', 'app.tar.gz']),
    label: 'macOS (Intel)',
    archToken: 'x64',
  }),
  'windows-x86_64': Object.freeze({
    platform: 'windows-x86_64',
    os: 'windows',
    arch: 'x86_64',
    format: 'exe',
    allowedFormats: Object.freeze(['exe', 'msi']),
    label: 'Windows (x64)',
    archToken: 'x64',
  }),
  'windows-aarch64': Object.freeze({
    platform: 'windows-aarch64',
    os: 'windows',
    arch: 'aarch64',
    format: 'exe',
    allowedFormats: Object.freeze(['exe', 'msi']),
    label: 'Windows (ARM64)',
    archToken: 'arm64',
  }),
  'linux-x86_64-appimage': Object.freeze({
    platform: 'linux-x86_64-appimage',
    os: 'linux',
    arch: 'x86_64',
    format: 'AppImage',
    allowedFormats: Object.freeze(['AppImage']),
    label: 'Linux (x64 AppImage)',
    archToken: 'amd64',
  }),
  'linux-x86_64-deb': Object.freeze({
    platform: 'linux-x86_64-deb',
    os: 'linux',
    arch: 'x86_64',
    format: 'deb',
    allowedFormats: Object.freeze(['deb']),
    label: 'Linux (x64 Debian/Ubuntu)',
    archToken: 'amd64',
  }),
});

export const TAURI_PLATFORM_IDS = Object.freeze(Object.keys(TAURI_PLATFORM_SPECS));

const PROFILE_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const IDENTIFIER_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const PRODUCT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/;
const DISPLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,95}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const HEX_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;
const FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,191}$/;
const RELEASE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const HTTPS_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FRONTEND_MODES = new Set(['local-dist', 'remote-url']);

const PROFILE_FIELDS = Object.freeze([
  'kind',
  'id',
  'productName',
  'displayName',
  'identifier',
  'frontendMode',
  'window',
  'urls',
  'theme',
  'bundle',
  'icons',
  'release',
]);
const WINDOW_FIELDS = Object.freeze(['title', 'width', 'height', 'minWidth', 'minHeight']);
const URLS_FIELDS = Object.freeze(['prod', 'dev']);
const THEME_FIELDS = Object.freeze(['primary', 'backgroundLight', 'backgroundDark', 'accent', 'link']);
const BUNDLE_FIELDS = Object.freeze([
  'active',
  'targets',
  'category',
  'shortDescription',
  'longDescription',
  'copyright',
]);
const ICONS_FIELDS = Object.freeze(['dir', 'files', 'svg']);
const RELEASE_FIELDS = Object.freeze(['githubRepo', 'downloadBaseUrl', 'manifestFilename']);

const MANIFEST_FIELDS = Object.freeze([
  'kind',
  'brandId',
  'productName',
  'displayName',
  'identifier',
  'version',
  'releaseTag',
  'releasedAt',
  'appUrl',
  'checksumsUrl',
  'platforms',
]);
const ARTIFACT_FIELDS = Object.freeze([
  'platform',
  'os',
  'arch',
  'format',
  'label',
  'filename',
  'url',
  'sha256',
  'size',
]);

export class TauriBrandContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TauriBrandContractError';
  }
}

function fail(message) {
  throw new TauriBrandContractError(message);
}

function expectObject(value, where) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${where}: expected a plain object`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      fail(`${where}: forbidden object key ${JSON.stringify(key)}`);
    }
  }
  return value;
}

function expectExactFields(obj, where, allowedFields, optionalFields = []) {
  const allowedSet = new Set(allowedFields);
  const optionalSet = new Set(optionalFields);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      fail(`${where}: unknown field ${JSON.stringify(key)} (allowed: ${allowedFields.join(', ')})`);
    }
  }
  const missing = allowedFields.filter((field) => !optionalSet.has(field) && !Object.hasOwn(obj, field));
  if (missing.length > 0) {
    fail(`${where}: missing required field(s): ${missing.join(', ')}`);
  }
}

function expectPattern(value, where, pattern, description) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    fail(`${where}: expected ${description}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function expectBoolean(value, where) {
  if (typeof value !== 'boolean') {
    fail(`${where}: expected boolean, got ${typeof value}`);
  }
  return value;
}

function expectPositiveSafeInt(value, where) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${where}: expected positive safe integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

function expectNonEmptyPrintable(value, where, maxLength = 256) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    fail(`${where}: expected printable non-empty string (<= ${maxLength} chars)`);
  }
  return value;
}

const TAURI_VIRTUAL_ROOT = '/hosts/tauri';
const ICON_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const SVG_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.svg$/;

function expectRelativeIconPath(value, where, basePosixDir) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    value.startsWith('/') ||
    value.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    fail(`${where}: expected clean relative POSIX path, got ${JSON.stringify(value)}`);
  }
  const segments = value.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.')) {
    fail(`${where}: path must not contain empty or "." segments, got ${JSON.stringify(value)}`);
  }
  const resolved = path.posix.resolve(basePosixDir, value);
  if (!resolved.startsWith(`${TAURI_VIRTUAL_ROOT}/`)) {
    fail(`${where}: path escapes ${TAURI_VIRTUAL_ROOT}/ (got ${JSON.stringify(value)})`);
  }
  return value;
}

function expectSafeIconFilename(value, where, pattern, description) {
  const valid = expectPattern(value, where, pattern, description);
  if (valid === '.' || valid === '..' || valid.includes('..') || valid.includes('/') || valid.includes('\\')) {
    fail(`${where}: icon filename must not contain traversal segments, got ${JSON.stringify(value)}`);
  }
  return valid;
}

function validateCanonicalUrl(value, where, { allowLoopbackHttp }) {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > 2048) {
    fail(`${where}: expected non-empty URL <= 2048 bytes`);
  }
  if (/[\s\x00-\x1f\x7f\\]/.test(value)) {
    fail(`${where}: URL must not contain whitespace, control characters, or backslashes`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`${where}: malformed URL ${JSON.stringify(value)}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    fail(`${where}: URL scheme must be https (or loopback http when allowed), got ${JSON.stringify(parsed.protocol)}`);
  }
  if (parsed.protocol === 'http:') {
    if (!allowLoopbackHttp) {
      fail(`${where}: https scheme is required, got ${JSON.stringify(value)}`);
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
      fail(`${where}: http URL is loopback-only (127.0.0.1 or localhost), got ${JSON.stringify(parsed.hostname)}`);
    }
  } else {
    if (!HTTPS_HOST_PATTERN.test(parsed.hostname)) {
      fail(`${where}: https hostname must be lowercase RFC 1123 with at least two labels, got ${JSON.stringify(parsed.hostname)}`);
    }
    const tld = parsed.hostname.split('.').pop() ?? '';
    if (!/[a-z]/.test(tld)) {
      fail(`${where}: https hostname must not be all-numeric, got ${JSON.stringify(parsed.hostname)}`);
    }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    fail(`${where}: URL must not contain credentials`);
  }
  if (parsed.port === '0') {
    fail(`${where}: URL port must not be 0`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    fail(`${where}: URL must not contain query string or fragment`);
  }
  const pathname = parsed.pathname;
  if (pathname !== '/') {
    if (pathname.endsWith('/')) {
      fail(`${where}: non-root URL path must not end with "/"`);
    }
    for (const seg of pathname.slice(1).split('/')) {
      if (seg.length === 0 || seg.includes('%')) {
        fail(`${where}: URL path contains invalid segment in ${JSON.stringify(pathname)}`);
      }
    }
  }
  const canonical = pathname === '/' ? parsed.origin : `${parsed.origin}${pathname}`;
  if (canonical !== value) {
    fail(`${where}: URL is not canonical (expected ${JSON.stringify(canonical)}, got ${JSON.stringify(value)})`);
  }
  return value;
}

export function validateProfileId(profileId, where = 'profileId') {
  if (typeof profileId !== 'string' || FORBIDDEN_KEYS.has(profileId) || !PROFILE_ID_PATTERN.test(profileId)) {
    fail(`${where}: invalid brand profile id ${JSON.stringify(profileId)} (expected /^[a-z][a-z0-9-]*$/)`);
  }
  return profileId;
}

export function parseTauriBrandProfile(input, where = 'tauriBrandProfile') {
  const obj = expectObject(input, where);
  expectExactFields(obj, where, PROFILE_FIELDS);

  if (obj.kind !== TAURI_BRAND_PROFILE_KIND) {
    fail(`${where}.kind: expected ${JSON.stringify(TAURI_BRAND_PROFILE_KIND)}, got ${JSON.stringify(obj.kind)}`);
  }
  const id = validateProfileId(obj.id, `${where}.id`);
  const productName = expectPattern(
    obj.productName,
    `${where}.productName`,
    PRODUCT_NAME_PATTERN,
    'a productName matching /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/',
  );
  const displayName = expectPattern(
    obj.displayName,
    `${where}.displayName`,
    DISPLAY_NAME_PATTERN,
    'a displayName matching /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,95}$/',
  );
  const identifier = expectPattern(
    obj.identifier,
    `${where}.identifier`,
    IDENTIFIER_PATTERN,
    'a lowercase reverse-DNS identifier like "ai.domon.desktop"',
  );
  if (typeof obj.frontendMode !== 'string' || !FRONTEND_MODES.has(obj.frontendMode)) {
    fail(`${where}.frontendMode: expected "local-dist" or "remote-url", got ${JSON.stringify(obj.frontendMode)}`);
  }

  const winObj = expectObject(obj.window, `${where}.window`);
  expectExactFields(winObj, `${where}.window`, WINDOW_FIELDS, ['minWidth', 'minHeight']);
  const windowCfg = {
    title: expectNonEmptyPrintable(winObj.title, `${where}.window.title`, 128),
    width: expectPositiveSafeInt(winObj.width, `${where}.window.width`),
    height: expectPositiveSafeInt(winObj.height, `${where}.window.height`),
  };
  if (Object.hasOwn(winObj, 'minWidth') && winObj.minWidth !== undefined) {
    windowCfg.minWidth = expectPositiveSafeInt(winObj.minWidth, `${where}.window.minWidth`);
  }
  if (Object.hasOwn(winObj, 'minHeight') && winObj.minHeight !== undefined) {
    windowCfg.minHeight = expectPositiveSafeInt(winObj.minHeight, `${where}.window.minHeight`);
  }

  const urlsObj = expectObject(obj.urls, `${where}.urls`);
  expectExactFields(urlsObj, `${where}.urls`, URLS_FIELDS);
  const urls = {
    prod: validateCanonicalUrl(urlsObj.prod, `${where}.urls.prod`, { allowLoopbackHttp: false }),
    dev: validateCanonicalUrl(urlsObj.dev, `${where}.urls.dev`, { allowLoopbackHttp: true }),
  };

  const themeObj = expectObject(obj.theme, `${where}.theme`);
  expectExactFields(themeObj, `${where}.theme`, THEME_FIELDS);
  const theme = {
    primary: expectPattern(themeObj.primary, `${where}.theme.primary`, HEX_COLOR_PATTERN, '6-digit hex color'),
    backgroundLight: expectPattern(
      themeObj.backgroundLight,
      `${where}.theme.backgroundLight`,
      HEX_COLOR_PATTERN,
      '6-digit hex color',
    ),
    backgroundDark: expectPattern(
      themeObj.backgroundDark,
      `${where}.theme.backgroundDark`,
      HEX_COLOR_PATTERN,
      '6-digit hex color',
    ),
    accent: expectPattern(themeObj.accent, `${where}.theme.accent`, HEX_COLOR_PATTERN, '6-digit hex color'),
    link: expectPattern(themeObj.link, `${where}.theme.link`, HEX_COLOR_PATTERN, '6-digit hex color'),
  };

  const bundleObj = expectObject(obj.bundle, `${where}.bundle`);
  expectExactFields(bundleObj, `${where}.bundle`, BUNDLE_FIELDS);
  let targets;
  if (bundleObj.targets === 'all') {
    targets = 'all';
  } else if (Array.isArray(bundleObj.targets) && bundleObj.targets.length > 0) {
    targets = bundleObj.targets.map((entry, idx) =>
      expectPattern(entry, `${where}.bundle.targets[${idx}]`, /^[a-z][a-z0-9-]{0,31}$/, 'a lowercase Tauri bundle target'),
    );
  } else {
    fail(`${where}.bundle.targets: expected "all" or a non-empty array of bundle target strings`);
  }
  const bundle = {
    active: expectBoolean(bundleObj.active, `${where}.bundle.active`),
    targets,
    category: expectNonEmptyPrintable(bundleObj.category, `${where}.bundle.category`, 64),
    shortDescription: expectNonEmptyPrintable(bundleObj.shortDescription, `${where}.bundle.shortDescription`, 160),
    longDescription: expectNonEmptyPrintable(bundleObj.longDescription, `${where}.bundle.longDescription`, 512),
    copyright: expectNonEmptyPrintable(bundleObj.copyright, `${where}.bundle.copyright`, 160),
  };

  const iconsObj = expectObject(obj.icons, `${where}.icons`);
  expectExactFields(iconsObj, `${where}.icons`, ICONS_FIELDS, ['svg']);
  const iconsDir = expectRelativeIconPath(
    iconsObj.dir,
    `${where}.icons.dir`,
    `${TAURI_VIRTUAL_ROOT}/brands/${id}`,
  );
  if (!Array.isArray(iconsObj.files) || iconsObj.files.length === 0) {
    fail(`${where}.icons.files: expected non-empty array of icon filenames`);
  }
  const iconFiles = iconsObj.files.map((name, idx) =>
    expectSafeIconFilename(name, `${where}.icons.files[${idx}]`, ICON_FILENAME_PATTERN, 'an icon filename'),
  );
  const icons = { dir: iconsDir, files: iconFiles };
  if (Object.hasOwn(iconsObj, 'svg') && iconsObj.svg !== undefined) {
    icons.svg = expectSafeIconFilename(iconsObj.svg, `${where}.icons.svg`, SVG_FILENAME_PATTERN, 'an SVG filename');
  }

  const releaseObj = expectObject(obj.release, `${where}.release`);
  expectExactFields(releaseObj, `${where}.release`, RELEASE_FIELDS);
  const release = {
    githubRepo: expectPattern(releaseObj.githubRepo, `${where}.release.githubRepo`, GITHUB_REPO_PATTERN, 'owner/repo'),
    downloadBaseUrl: validateCanonicalUrl(releaseObj.downloadBaseUrl, `${where}.release.downloadBaseUrl`, {
      allowLoopbackHttp: false,
    }),
    manifestFilename: expectPattern(
      releaseObj.manifestFilename,
      `${where}.release.manifestFilename`,
      /^[a-z0-9][a-z0-9._-]*\.json$/,
      'a lowercase JSON filename',
    ),
  };

  return {
    kind: TAURI_BRAND_PROFILE_KIND,
    id,
    productName,
    displayName,
    identifier,
    frontendMode: obj.frontendMode,
    window: windowCfg,
    urls,
    theme,
    bundle,
    icons,
    release,
  };
}

export function parseTauriBrandProfileJson(raw, where = 'tauriBrandProfile') {
  if (typeof raw !== 'string') {
    fail(`${where}: expected JSON string`);
  }
  let parsed;
  try {
    parsed = parseSafeJson(raw);
  } catch (err) {
    fail(`${where}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseTauriBrandProfile(parsed, where);
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function listTauriBrandProfiles(brandsDir) {
  const rootStat = safeLstat(brandsDir);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }
  return readdirSync(brandsDir, { withFileTypes: true })
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && PROFILE_ID_PATTERN.test(entry.name))
    .filter((entry) => {
      const profileStat = safeLstat(path.join(brandsDir, entry.name, 'profile.json'));
      return profileStat !== null && !profileStat.isSymbolicLink() && profileStat.isFile();
    })
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function loadTauriBrandProfile(brandsDir, profileId) {
  const validId = validateProfileId(profileId, 'profile');
  const resolvedRoot = path.resolve(brandsDir);
  const rootStat = safeLstat(resolvedRoot);
  if (rootStat === null) {
    fail(`brands directory does not exist: ${resolvedRoot}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    fail(`brands directory must be a real directory (symlinks are refused): ${resolvedRoot}`);
  }
  const profileDir = path.resolve(resolvedRoot, validId);
  const profilePath = path.resolve(profileDir, 'profile.json');
  const rel = path.relative(resolvedRoot, profilePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    fail(`profile ${JSON.stringify(profileId)}: path escapes brands directory`);
  }
  const dirStat = safeLstat(profileDir);
  if (dirStat === null) {
    const available = listTauriBrandProfiles(resolvedRoot);
    fail(`unknown brand profile ${JSON.stringify(validId)} (available: ${available.join(', ') || 'none'})`);
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    fail(`brand profile ${JSON.stringify(validId)}: brand directory must not be a symlink`);
  }
  const fileStat = safeLstat(profilePath);
  if (fileStat === null) {
    const available = listTauriBrandProfiles(resolvedRoot);
    fail(`unknown brand profile ${JSON.stringify(validId)} (available: ${available.join(', ') || 'none'})`);
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    fail(`brand profile ${JSON.stringify(validId)}: profile.json must be a regular file (symlinks are refused)`);
  }
  const raw = readFileSync(profilePath, 'utf8');
  const profile = parseTauriBrandProfileJson(raw, `brandProfile(${validId})`);
  if (profile.id !== validId) {
    fail(`brand profile id mismatch: directory is ${JSON.stringify(validId)} but profile.id is ${JSON.stringify(profile.id)}`);
  }
  return profile;
}

export function resolveBrandAppUrl(profile, options = {}) {
  const parsedProfile = parseTauriBrandProfile(profile, 'profile');
  const env = options.env ?? 'prod';
  if (env !== 'prod' && env !== 'dev') {
    fail(`env: expected "prod" or "dev", got ${JSON.stringify(env)}`);
  }
  if (options.urlOverride !== undefined) {
    return validateCanonicalUrl(options.urlOverride, 'urlOverride', { allowLoopbackHttp: env === 'dev' });
  }
  return parsedProfile.urls[env];
}

function toPosixRelative(fromDir, targetPath) {
  const rel = path.relative(fromDir, targetPath).split(path.sep).join('/');
  return rel;
}

export function mergeTauriBrandConfig(baseConfig, profile, options = {}) {
  const baseObj = expectObject(baseConfig, 'baseTauriConfig');
  const parsedProfile = parseTauriBrandProfile(profile, 'profile');

  const env = options.env ?? 'prod';
  if (env !== 'prod' && env !== 'dev') {
    fail(`mergeTauriBrandConfig.env: expected "prod" or "dev", got ${JSON.stringify(env)}`);
  }

  const version =
    options.version !== undefined
      ? expectPattern(options.version, 'version', SEMVER_PATTERN, 'a semver version like "0.1.0"')
      : expectPattern(baseObj.version, 'baseTauriConfig.version', SEMVER_PATTERN, 'a semver version like "0.1.0"');

  const productName =
    options.productNameOverride !== undefined
      ? expectPattern(
          options.productNameOverride,
          'productNameOverride',
          PRODUCT_NAME_PATTERN,
          'a valid productName',
        )
      : parsedProfile.productName;

  const identifier =
    options.identifierOverride !== undefined
      ? expectPattern(
          options.identifierOverride,
          'identifierOverride',
          IDENTIFIER_PATTERN,
          'a lowercase reverse-DNS identifier',
        )
      : parsedProfile.identifier;

  const resolvedUrl = resolveBrandAppUrl(parsedProfile, {
    env,
    urlOverride: options.urlOverride,
  });

  const baseBuild = expectObject(baseObj.build ?? {}, 'baseTauriConfig.build');
  const baseApp = expectObject(baseObj.app ?? {}, 'baseTauriConfig.app');
  const baseWindows = Array.isArray(baseApp.windows) ? baseApp.windows : [];
  const firstWindowBase = baseWindows.length > 0 ? expectObject(baseWindows[0], 'baseTauriConfig.app.windows[0]') : {};

  const mergedWindow = {
    ...firstWindowBase,
    title: parsedProfile.window.title,
    width: parsedProfile.window.width,
    height: parsedProfile.window.height,
  };
  if (parsedProfile.window.minWidth !== undefined) {
    mergedWindow.minWidth = parsedProfile.window.minWidth;
  }
  if (parsedProfile.window.minHeight !== undefined) {
    mergedWindow.minHeight = parsedProfile.window.minHeight;
  }
  if (parsedProfile.frontendMode === 'remote-url' || options.urlOverride !== undefined) {
    mergedWindow.url = resolvedUrl;
  } else {
    delete mergedWindow.url;
  }

  const iconPrefix =
    options.iconPathPrefix !== undefined
      ? expectRelativeIconPath(
          typeof options.iconPathPrefix === 'string'
            ? options.iconPathPrefix.replace(/\/+$/, '')
            : options.iconPathPrefix,
          'iconPathPrefix',
          `${TAURI_VIRTUAL_ROOT}/src-tauri`,
        )
      : toPosixRelative(
          `${TAURI_VIRTUAL_ROOT}/src-tauri`,
          path.posix.resolve(`${TAURI_VIRTUAL_ROOT}/brands/${parsedProfile.id}`, parsedProfile.icons.dir),
        );
  const iconPaths = parsedProfile.icons.files.map((file) => `${iconPrefix}/${file}`);

  const baseBundle = expectObject(baseObj.bundle ?? {}, 'baseTauriConfig.bundle');
  const bundleActive =
    options.bundleActive !== undefined
      ? expectBoolean(options.bundleActive, 'bundleActive')
      : parsedProfile.bundle.active;

  const mergedBundle = {
    ...baseBundle,
    active: bundleActive,
    targets: parsedProfile.bundle.targets,
    icon: iconPaths,
    category: parsedProfile.bundle.category,
    shortDescription: parsedProfile.bundle.shortDescription,
    longDescription: parsedProfile.bundle.longDescription,
    copyright: parsedProfile.bundle.copyright,
  };

  return {
    $schema: typeof baseObj.$schema === 'string' ? baseObj.$schema : 'https://schema.tauri.app/config/2',
    productName,
    version,
    identifier,
    build: {
      ...baseBuild,
      frontendDist: typeof baseBuild.frontendDist === 'string' ? baseBuild.frontendDist : '../dist',
      devUrl: parsedProfile.urls.dev,
    },
    app: {
      ...baseApp,
      withGlobalTauri: typeof baseApp.withGlobalTauri === 'boolean' ? baseApp.withGlobalTauri : true,
      windows: [mergedWindow, ...baseWindows.slice(1).map((w, i) => ({ ...expectObject(w, `baseTauriConfig.app.windows[${i + 1}]`) }))],
    },
    bundle: mergedBundle,
  };
}

export function buildDefaultArtifactFilename(profile, version, platformId, formatOverride) {
  const parsedProfile = parseTauriBrandProfile(profile, 'profile');
  const validVersion = expectPattern(version, 'version', SEMVER_PATTERN, 'a semver version');
  if (!Object.hasOwn(TAURI_PLATFORM_SPECS, platformId)) {
    fail(`platform: unsupported platform id ${JSON.stringify(platformId)} (supported: ${TAURI_PLATFORM_IDS.join(', ')})`);
  }
  const spec = TAURI_PLATFORM_SPECS[platformId];
  const format = formatOverride ?? spec.format;
  if (!spec.allowedFormats.includes(format)) {
    fail(`format: ${JSON.stringify(format)} is not allowed for platform ${JSON.stringify(platformId)} (allowed: ${spec.allowedFormats.join(', ')})`);
  }
  const safeBase = parsedProfile.productName.replace(/[^A-Za-z0-9._-]+/g, '-');
  if (format === 'exe') {
    return `${safeBase}_${validVersion}_${spec.archToken}-setup.exe`;
  }
  return `${safeBase}_${validVersion}_${spec.archToken}.${format}`;
}

function parseArtifactEntry(input, expectedPlatformKey, where) {
  const obj = expectObject(input, where);
  expectExactFields(obj, where, ARTIFACT_FIELDS);

  if (typeof obj.platform !== 'string' || !Object.hasOwn(TAURI_PLATFORM_SPECS, obj.platform)) {
    fail(`${where}.platform: unsupported platform ${JSON.stringify(obj.platform)}`);
  }
  if (obj.platform !== expectedPlatformKey) {
    fail(`${where}.platform: key ${JSON.stringify(expectedPlatformKey)} disagrees with entry.platform ${JSON.stringify(obj.platform)}`);
  }
  const spec = TAURI_PLATFORM_SPECS[obj.platform];
  if (obj.os !== spec.os) {
    fail(`${where}.os: expected ${JSON.stringify(spec.os)} for ${obj.platform}, got ${JSON.stringify(obj.os)}`);
  }
  if (obj.arch !== spec.arch) {
    fail(`${where}.arch: expected ${JSON.stringify(spec.arch)} for ${obj.platform}, got ${JSON.stringify(obj.arch)}`);
  }
  if (typeof obj.format !== 'string' || !spec.allowedFormats.includes(obj.format)) {
    fail(`${where}.format: expected one of [${spec.allowedFormats.join(', ')}] for ${obj.platform}, got ${JSON.stringify(obj.format)}`);
  }
  const label = expectNonEmptyPrintable(obj.label, `${where}.label`, 128);
  const filename = expectPattern(obj.filename, `${where}.filename`, FILENAME_PATTERN, 'a clean artifact filename');
  const url = validateCanonicalUrl(obj.url, `${where}.url`, { allowLoopbackHttp: false });
  const sha256 = expectPattern(obj.sha256, `${where}.sha256`, DIGEST_PATTERN, 'sha256:<64 lowercase hex>');
  const size = expectPositiveSafeInt(obj.size, `${where}.size`);

  return {
    platform: obj.platform,
    os: obj.os,
    arch: obj.arch,
    format: obj.format,
    label,
    filename,
    url,
    sha256,
    size,
  };
}

export function parseTauriDownloadManifest(input, where = 'tauriDownloadManifest') {
  const obj = expectObject(input, where);
  expectExactFields(obj, where, MANIFEST_FIELDS, ['checksumsUrl']);

  if (obj.kind !== TAURI_DOWNLOAD_MANIFEST_KIND) {
    fail(`${where}.kind: expected ${JSON.stringify(TAURI_DOWNLOAD_MANIFEST_KIND)}, got ${JSON.stringify(obj.kind)}`);
  }
  const brandId = validateProfileId(obj.brandId, `${where}.brandId`);
  const productName = expectPattern(obj.productName, `${where}.productName`, PRODUCT_NAME_PATTERN, 'a productName');
  const displayName = expectPattern(obj.displayName, `${where}.displayName`, DISPLAY_NAME_PATTERN, 'a displayName');
  const identifier = expectPattern(obj.identifier, `${where}.identifier`, IDENTIFIER_PATTERN, 'a reverse-DNS identifier');
  const version = expectPattern(obj.version, `${where}.version`, SEMVER_PATTERN, 'a semver version');
  const releaseTag = expectPattern(obj.releaseTag, `${where}.releaseTag`, RELEASE_TAG_PATTERN, 'a release tag');
  const releasedAt = expectPattern(obj.releasedAt, `${where}.releasedAt`, ISO_UTC_PATTERN, 'an ISO-8601 UTC timestamp');
  if (Number.isNaN(Date.parse(releasedAt))) {
    fail(`${where}.releasedAt: invalid calendar date ${JSON.stringify(releasedAt)}`);
  }
  const appUrl = validateCanonicalUrl(obj.appUrl, `${where}.appUrl`, { allowLoopbackHttp: false });

  const platformsRaw = expectObject(obj.platforms, `${where}.platforms`);
  const platformKeys = Object.keys(platformsRaw);
  if (platformKeys.length === 0) {
    fail(`${where}.platforms: must include at least one platform entry`);
  }
  const platforms = {};
  for (const key of platformKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!Object.hasOwn(TAURI_PLATFORM_SPECS, key)) {
      fail(`${where}.platforms: unsupported platform key ${JSON.stringify(key)}`);
    }
    platforms[key] = parseArtifactEntry(platformsRaw[key], key, `${where}.platforms.${key}`);
  }

  const manifest = {
    kind: TAURI_DOWNLOAD_MANIFEST_KIND,
    brandId,
    productName,
    displayName,
    identifier,
    version,
    releaseTag,
    releasedAt,
    appUrl,
    platforms,
  };
  if (Object.hasOwn(obj, 'checksumsUrl') && obj.checksumsUrl !== undefined) {
    manifest.checksumsUrl = validateCanonicalUrl(obj.checksumsUrl, `${where}.checksumsUrl`, {
      allowLoopbackHttp: false,
    });
  }
  return manifest;
}

export function parseTauriDownloadManifestJson(raw, where = 'tauriDownloadManifest') {
  if (typeof raw !== 'string') {
    fail(`${where}: expected JSON string`);
  }
  let parsed;
  try {
    parsed = parseSafeJson(raw);
  } catch (err) {
    fail(`${where}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseTauriDownloadManifest(parsed, where);
}

export function buildTauriDownloadManifest(args) {
  const argsObj = expectObject(args, 'buildTauriDownloadManifest');
  const profile = parseTauriBrandProfile(argsObj.profile, 'buildTauriDownloadManifest.profile');
  const version = expectPattern(argsObj.version, 'buildTauriDownloadManifest.version', SEMVER_PATTERN, 'a semver version');
  const releaseTag = expectPattern(
    argsObj.releaseTag ?? `${profile.id}-v${version}`,
    'buildTauriDownloadManifest.releaseTag',
    RELEASE_TAG_PATTERN,
    'a release tag',
  );
  const releasedAt = expectPattern(
    argsObj.releasedAt ?? new Date().toISOString(),
    'buildTauriDownloadManifest.releasedAt',
    ISO_UTC_PATTERN,
    'an ISO-8601 UTC timestamp',
  );
  const downloadBaseUrl = validateCanonicalUrl(
    argsObj.downloadBaseUrl ?? `${profile.release.downloadBaseUrl}/${releaseTag}`,
    'buildTauriDownloadManifest.downloadBaseUrl',
    { allowLoopbackHttp: false },
  );
  const appUrl = validateCanonicalUrl(argsObj.appUrl ?? profile.urls.prod, 'buildTauriDownloadManifest.appUrl', {
    allowLoopbackHttp: false,
  });

  if (!Array.isArray(argsObj.artifacts) || argsObj.artifacts.length === 0) {
    fail('buildTauriDownloadManifest.artifacts: expected non-empty array of platform artifacts');
  }

  const platforms = {};
  for (const [idx, rawArtifact] of argsObj.artifacts.entries()) {
    const item = expectObject(rawArtifact, `buildTauriDownloadManifest.artifacts[${idx}]`);
    const platformId = item.platform;
    if (typeof platformId !== 'string' || !Object.hasOwn(TAURI_PLATFORM_SPECS, platformId)) {
      fail(`buildTauriDownloadManifest.artifacts[${idx}].platform: unsupported platform ${JSON.stringify(platformId)}`);
    }
    if (Object.hasOwn(platforms, platformId)) {
      fail(`buildTauriDownloadManifest.artifacts: duplicate entry for platform ${JSON.stringify(platformId)}`);
    }
    const spec = TAURI_PLATFORM_SPECS[platformId];
    const format = item.format ?? spec.format;
    const filename =
      item.filename ?? buildDefaultArtifactFilename(profile, version, platformId, format);
    const url = item.url ?? `${downloadBaseUrl}/${filename}`;
    platforms[platformId] = {
      platform: platformId,
      os: spec.os,
      arch: spec.arch,
      format,
      label: item.label ?? spec.label,
      filename,
      url,
      sha256: item.sha256,
      size: item.size,
    };
  }

  const candidate = {
    kind: TAURI_DOWNLOAD_MANIFEST_KIND,
    brandId: profile.id,
    productName: profile.productName,
    displayName: profile.displayName,
    identifier: profile.identifier,
    version,
    releaseTag,
    releasedAt,
    appUrl,
    checksumsUrl: argsObj.checksumsUrl ?? `${downloadBaseUrl}/SHA256SUMS.txt`,
    platforms,
  };

  return parseTauriDownloadManifest(candidate, 'buildTauriDownloadManifest');
}

export function formatSha256Sums(manifest) {
  const valid = parseTauriDownloadManifest(manifest, 'formatSha256Sums');
  const lines = Object.values(valid.platforms)
    .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
    .map((entry) => `${entry.sha256.slice('sha256:'.length)}  ${entry.filename}`);
  return `${lines.join('\n')}\n`;
}

export function inferPlatformFromFilename(filename) {
  const lower = String(filename).toLowerCase();
  if (lower.endsWith('.dmg') || lower.endsWith('.app.tar.gz')) {
    if (lower.includes('aarch64') || lower.includes('arm64')) {
      return { platform: 'darwin-aarch64', format: lower.endsWith('.dmg') ? 'dmg' : 'app.tar.gz' };
    }
    if (lower.includes('x64') || lower.includes('x86_64') || lower.includes('intel')) {
      return { platform: 'darwin-x86_64', format: lower.endsWith('.dmg') ? 'dmg' : 'app.tar.gz' };
    }
  }
  if (lower.endsWith('.exe') || lower.endsWith('.msi')) {
    const format = lower.endsWith('.msi') ? 'msi' : 'exe';
    if (lower.includes('arm64') || lower.includes('aarch64')) {
      return { platform: 'windows-aarch64', format };
    }
    if (lower.includes('x64') || lower.includes('x86_64')) {
      return { platform: 'windows-x86_64', format };
    }
  }
  if (lower.endsWith('.appimage')) {
    return { platform: 'linux-x86_64-appimage', format: 'AppImage' };
  }
  if (lower.endsWith('.deb')) {
    return { platform: 'linux-x86_64-deb', format: 'deb' };
  }
  return null;
}
