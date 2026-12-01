/**
 * User-perspective black-box browser acceptance suite for static shell local
 * PNG brand icon delivery (F9 / Z24).
 *
 * Exclusive scope: `tests/shell-png-browser-r8/**` (self-authored minimal
 * dual-tone PNGs and public manifests live under `./fixture/`).
 * Uses temporary directories, OS-assigned loopback ports, and headless
 * Chromium with JavaScript disabled.
 *
 * Acceptance items verified:
 * 1. Normal build / init / JS-disabled browser:
 *    - Minimal lock roles strictly `['shell-source', 'index-html']`.
 *    - Headless Chromium (`javaScriptEnabled: false`) decodes `<img>` to exact
 *      non-zero natural dimensions matching the PNG IHDR (`24x16`), preserves
 *      `alt` / `width` / `height`, renders the actual dual-tone pixels onto
 *      screen (verified by decoding element screenshot pixels; fixture has zero
 *      broken-image fallbacks), and exposes `<link rel="icon" type="image/png">`
 *      with a canonical `data:image/png;base64,...` href.
 *    - Zero extra `/mark.png` network requests during page load; direct
 *      `GET /mark.png` returns HTTP 404. Missing favicon network fetch in
 *      headless Chromium is never treated as failure.
 * 2. PNG-byte-only replacement & build determinism:
 *    - Stable inputs staged across distinct temp paths rebuild to identical
 *      `releaseId` and locked artifact digests.
 *    - Replacing ONLY `mark.png` bytes (v1 Cobalt/Amber -> v2 Emerald/Coral;
 *      HTML, manifests, version, and copy untouched) changes `releaseId`,
 *      `index-html` digest, in-page `data:image/png;base64,...` URLs, and
 *      rendered browser pixels while preserving `shell-source` digest.
 * 3. Closed-source chain:
 *    - Provider exports fixed shell via `buildPackageExport` + `publishExport`,
 *      then provider source directory is physically deleted.
 *    - Consumer assembles via `assembledExports` with `pluginDirs: {}` and
 *      delivers the decoded dual-tone PNG & icon link in JS-disabled Chromium.
 * 4. Revocation after warmup:
 *    - Both closed-source export revocation (`revokePublishedExport`) and
 *      normal entry revocation (`revokeEntry`) stop delivery of the warmed
 *      release with HTTP 410 (no HTML or embedded PNG bytes leaked).
 * 5. Zero host dispatch throughout:
 *    - Initial startup, every JS-disabled browser load, release switch, and
 *      post-revocation state all keep host dispatch counters strictly at 0.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  publishExport,
  readPublishedExport,
  revokeEntry,
  revokePublishedExport,
} from '../../src/control/index.js';
import { startDevServer, type DevServer, type RuntimeStats } from '../../src/runtime/entry.js';
import { pickPort } from '../helpers/pickPort.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixture', import.meta.url));
const APP_ID = 'shell-png-browser-r8';
const PLUGIN_ID = 'brand-mark-shell';
const EXPECTED_ALT = 'Northstar Brand Mark';
const EXPECTED_HEADING = 'Northstar Static Shell';
const DATA_PNG_PREFIX = 'data:image/png;base64,';

type Rgb = readonly [number, number, number];

// Self-authored minimal 24x16 dual-tone PNG fixtures living in `./fixture/`.
const MARK_V1_BYTES = readFileSync(join(FIXTURE_DIR, 'plugin', 'mark.png'));
const MARK_V2_BYTES = readFileSync(join(FIXTURE_DIR, 'mark-v2.png'));

const MARK_V1_LEFT_RGB: Rgb = [29, 78, 216]; // Cobalt
const MARK_V1_RIGHT_RGB: Rgb = [245, 158, 11]; // Amber
const MARK_V2_LEFT_RGB: Rgb = [5, 150, 105]; // Emerald
const MARK_V2_RIGHT_RGB: Rgb = [225, 29, 72]; // Coral

interface StagedNormalWorkspace {
  root: string;
  appJsonPath: string;
  pluginDir: string;
  markPngPath: string;
  workDir: string;
  dbPath: string;
}

interface DecodedPngImage {
  width: number;
  height: number;
  channels: 3 | 4;
  pixels: Uint8Array;
}

interface ObservedResponse {
  url: string;
  status: number;
}

interface BrowserPngObservation {
  imgDataUrl: string;
  iconDataUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  leftSampleRgb: Rgb;
  rightSampleRgb: Rgb;
}

function readPngIhdrDimensions(pngBytes: Buffer): { width: number; height: number } {
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngBytes.byteLength < 33 || !pngBytes.subarray(0, 8).equals(magic)) {
    throw new Error('Input buffer is not a valid PNG');
  }
  const chunkType = pngBytes.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new Error(`Expected IHDR chunk first, got ${chunkType}`);
  }
  return {
    width: pngBytes.readUInt32BE(16),
    height: pngBytes.readUInt32BE(20),
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode an 8-bit non-interlaced RGB/RGBA PNG (such as a Playwright screenshot) into raw pixels. */
function decodeScreenshotPng(pngBytes: Buffer): DecodedPngImage {
  const { width, height } = readPngIhdrDimensions(pngBytes);
  const bitDepth = pngBytes[24];
  const colorType = pngBytes[25];
  const interlace = pngBytes[28];
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(
      `Unsupported screenshot PNG format: bitDepth=${String(bitDepth)}, colorType=${String(colorType)}, interlace=${String(interlace)}`,
    );
  }
  const channels: 3 | 4 = colorType === 6 ? 4 : 3;

  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= pngBytes.byteLength) {
    const length = pngBytes.readUInt32BE(offset);
    const type = pngBytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === 'IDAT') {
      idatChunks.push(pngBytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const pixels = new Uint8Array(height * stride);
  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (1 + stride);
    const filter = inflated[rowOffset]!;
    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[rowOffset + 1 + i]!;
      const left = i >= channels ? currRow[i - channels]! : 0;
      const up = prevRow[i]!;
      const upLeft = i >= channels ? prevRow[i - channels]! : 0;
      let recon: number;
      if (filter === 0) {
        recon = raw;
      } else if (filter === 1) {
        recon = (raw + left) & 0xff;
      } else if (filter === 2) {
        recon = (raw + up) & 0xff;
      } else if (filter === 3) {
        recon = (raw + ((left + up) >> 1)) & 0xff;
      } else if (filter === 4) {
        recon = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      } else {
        throw new Error(`Unexpected PNG scanline filter ${filter}`);
      }
      currRow[i] = recon;
    }
    pixels.set(currRow, y * stride);
    prevRow.set(currRow);
  }

  return { width, height, channels, pixels };
}

function sampleRgb(img: DecodedPngImage, x: number, y: number): Rgb {
  const clampedX = Math.max(0, Math.min(img.width - 1, x));
  const clampedY = Math.max(0, Math.min(img.height - 1, y));
  const idx = (clampedY * img.width + clampedX) * img.channels;
  return [img.pixels[idx]!, img.pixels[idx + 1]!, img.pixels[idx + 2]!];
}

function expectRgbClose(actual: Rgb, expected: Rgb, label: string, tolerance = 2): void {
  for (let c = 0; c < 3; c += 1) {
    expect(
      Math.abs(actual[c]! - expected[c]!),
      `${label}: channel ${c} actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
    ).toBeLessThanOrEqual(tolerance);
  }
}

function assertCanonicalPngDataUrl(dataUrl: string, expectedBytes: Buffer, label: string): void {
  expect(
    dataUrl.startsWith(DATA_PNG_PREFIX),
    `${label}: URL must start with ${DATA_PNG_PREFIX}`,
  ).toBe(true);
  const b64 = dataUrl.slice(DATA_PNG_PREFIX.length);
  const decoded = Buffer.from(b64, 'base64');
  expect(decoded.toString('base64'), `${label}: base64 payload must be canonical`).toBe(b64);
  expect(decoded.equals(expectedBytes), `${label}: decoded PNG bytes must match source PNG`).toBe(
    true,
  );
}

function stageNormalWorkspace(origin: string, markBytes: Buffer): StagedNormalWorkspace {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-shell-png-browser-r8-'));
  const pluginDir = join(root, 'plugin');
  cpSync(join(FIXTURE_DIR, 'plugin'), pluginDir, { recursive: true });

  const markPngPath = join(pluginDir, 'mark.png');
  writeFileSync(markPngPath, markBytes);

  const template = readFileSync(join(FIXTURE_DIR, 'app.template.json'), 'utf8');
  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, template.replaceAll('__ORIGIN__', origin), 'utf8');

  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');

  return { root, appJsonPath, pluginDir, markPngPath, workDir, dbPath };
}

function assertZeroHostDispatch(stats: RuntimeStats, label: string): void {
  expect(stats.hostDispatches, `${label}: hostDispatches must be 0`).toBe(0);
  expect(stats.hostModuleLoads, `${label}: hostModuleLoads must be 0`).toBe(0);
  expect(stats.loaderGets, `${label}: loaderGets must be 0`).toBe(0);
  expect(stats.loaderBinds, `${label}: loaderBinds must be 0`).toBe(0);
  expect(stats.codeFetches, `${label}: codeFetches must be 0`).toBe(0);
  expect(stats.businessDispatches, `${label}: businessDispatches must be 0`).toBe(0);
  expect(stats.serviceDispatches, `${label}: serviceDispatches must be 0`).toBe(0);
  expect(stats.hostLastDispatch, `${label}: hostLastDispatch must be null`).toBeNull();
  expect(stats.lastServiceDispatch, `${label}: lastServiceDispatch must be null`).toBeNull();
}

async function assertZeroHostDispatchBoth(
  server: DevServer,
  request: APIRequestContext,
  origin: string,
  label: string,
): Promise<void> {
  assertZeroHostDispatch(server.stats(), `${label} (in-process stats)`);
  const res = await request.get(`${origin}/_aiapp/stats`);
  expect(res.status(), `${label}: GET /_aiapp/stats must return 200`).toBe(200);
  const httpStats = (await res.json()) as RuntimeStats;
  assertZeroHostDispatch(httpStats, `${label} (HTTP /_aiapp/stats)`);
}

function isFaviconRequestUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

async function inspectNoJsPngDelivery(opts: {
  browser: Browser;
  request: APIRequestContext;
  origin: string;
  expectedReleaseId: string;
  expectedPngBytes: Buffer;
  expectedLeftRgb: Rgb;
  expectedRightRgb: Rgb;
  label: string;
}): Promise<BrowserPngObservation> {
  const {
    browser,
    request,
    origin,
    expectedReleaseId,
    expectedPngBytes,
    expectedLeftRgb,
    expectedRightRgb,
    label,
  } = opts;
  const { width: expectedWidth, height: expectedHeight } = readPngIhdrDimensions(expectedPngBytes);

  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const allRequestUrls: string[] = [];
    const responses: ObservedResponse[] = [];
    const requestFailures: Array<{ url: string; errorText: string }> = [];
    const pageErrors: string[] = [];

    page.on('request', (req) => {
      allRequestUrls.push(req.url());
    });
    page.on('response', (res) => {
      responses.push({ url: res.url(), status: res.status() });
    });
    page.on('requestfailed', (req) => {
      if (!isFaviconRequestUrl(req.url())) {
        requestFailures.push({
          url: req.url(),
          errorText: req.failure()?.errorText ?? 'unknown',
        });
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const navRes = await page.goto(`${origin}/`, { waitUntil: 'load' });
    expect(navRes, `${label}: navigation response must exist`).not.toBeNull();
    expect(navRes!.status(), `${label}: GET / must return 200`).toBe(200);
    expect(
      navRes!.headers()['x-aiapp-release'],
      `${label}: GET / must advertise active releaseId`,
    ).toBe(expectedReleaseId);

    await expect(page.locator('[data-testid="brand-heading"]'), `${label}: heading`).toHaveText(
      EXPECTED_HEADING,
    );

    const imgLocator = page.locator('[data-testid="brand-mark"]');
    await expect(imgLocator, `${label}: brand mark <img> must be visible`).toBeVisible();

    const imgState = await imgLocator.evaluate((el) => {
      const img = el as unknown as {
        complete: boolean;
        naturalWidth: number;
        naturalHeight: number;
        alt: string;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { width: number; height: number };
      };
      const rect = img.getBoundingClientRect();
      return {
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        alt: img.alt,
        widthAttr: img.getAttribute('width'),
        heightAttr: img.getAttribute('height'),
        rawSrc: img.getAttribute('src') ?? '',
        rectWidth: rect.width,
        rectHeight: rect.height,
      };
    });

    expect(imgState.complete, `${label}: img.complete must be true`).toBe(true);
    expect(imgState.naturalWidth, `${label}: img.naturalWidth must be > 0`).toBeGreaterThan(0);
    expect(imgState.naturalHeight, `${label}: img.naturalHeight must be > 0`).toBeGreaterThan(0);
    expect(
      imgState.naturalWidth,
      `${label}: img.naturalWidth must match actual PNG width (${expectedWidth})`,
    ).toBe(expectedWidth);
    expect(
      imgState.naturalHeight,
      `${label}: img.naturalHeight must match actual PNG height (${expectedHeight})`,
    ).toBe(expectedHeight);
    expect(imgState.alt, `${label}: img.alt must be preserved`).toBe(EXPECTED_ALT);
    expect(imgState.widthAttr, `${label}: img width attribute must be preserved`).toBe(
      String(expectedWidth),
    );
    expect(imgState.heightAttr, `${label}: img height attribute must be preserved`).toBe(
      String(expectedHeight),
    );
    expect(imgState.rectWidth, `${label}: rendered img width must be > 0`).toBeGreaterThan(0);
    expect(imgState.rectHeight, `${label}: rendered img height must be > 0`).toBeGreaterThan(0);
    assertCanonicalPngDataUrl(imgState.rawSrc, expectedPngBytes, `${label}: <img src>`);

    // Verify Chromium actually rasterized the dual-tone PNG pixels onto the page.
    const shotBuf = await imgLocator.screenshot({ type: 'png' });
    const decodedShot = decodeScreenshotPng(shotBuf);
    expect(decodedShot.width, `${label}: screenshot width must be > 0`).toBeGreaterThan(0);
    expect(decodedShot.height, `${label}: screenshot height must be > 0`).toBeGreaterThan(0);
    const leftSampleRgb = sampleRgb(
      decodedShot,
      Math.floor(decodedShot.width / 4),
      Math.floor(decodedShot.height / 2),
    );
    const rightSampleRgb = sampleRgb(
      decodedShot,
      Math.floor((decodedShot.width * 3) / 4),
      Math.floor(decodedShot.height / 2),
    );
    expectRgbClose(leftSampleRgb, expectedLeftRgb, `${label}: left half rendered pixel`);
    expectRgbClose(rightSampleRgb, expectedRightRgb, `${label}: right half rendered pixel`);
    expect(
      leftSampleRgb,
      `${label}: dual-tone PNG must render distinct left and right halves`,
    ).not.toEqual(rightSampleRgb);

    // Verify <link rel="icon"> in <head> without requiring headless Chromium to fire a favicon network request.
    const iconLinks = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: {
          head: {
            querySelectorAll(selector: string): Iterable<{
              getAttribute(name: string): string | null;
            }>;
          };
        };
      };
      const found: Array<{ rel: string; type: string | null; sizes: string | null; href: string }> =
        [];
      for (const el of g.document.head.querySelectorAll('link[rel]')) {
        const rel = (el.getAttribute('rel') ?? '').trim().toLowerCase();
        if (rel !== 'icon') continue;
        found.push({
          rel,
          type: el.getAttribute('type'),
          sizes: el.getAttribute('sizes'),
          href: el.getAttribute('href') ?? '',
        });
      }
      return found;
    });

    expect(iconLinks.length, `${label}: exactly one <link rel="icon"> expected in <head>`).toBe(1);
    const iconLink = iconLinks[0]!;
    expect(iconLink.type, `${label}: icon link type must be image/png`).toBe('image/png');
    expect(iconLink.sizes, `${label}: icon link sizes must be preserved`).toBe(
      `${expectedWidth}x${expectedHeight}`,
    );
    assertCanonicalPngDataUrl(iconLink.href, expectedPngBytes, `${label}: <link rel="icon" href>`);

    // Assert zero extra /mark.png requests, zero /host/ requests, zero page errors,
    // and zero non-favicon failed responses (never penalizing headless favicon behavior).
    const markNetworkRequests = allRequestUrls.filter((raw) => {
      try {
        return new URL(raw).pathname.endsWith('/mark.png');
      } catch {
        return false;
      }
    });
    const hostNetworkRequests = allRequestUrls.filter((raw) => {
      try {
        return new URL(raw).pathname.startsWith('/host/');
      } catch {
        return false;
      }
    });
    const failedNonFaviconResponses = responses.filter(
      (r) => !isFaviconRequestUrl(r.url) && r.status >= 400,
    );

    expect(markNetworkRequests, `${label}: page must NOT make extra /mark.png requests`).toEqual(
      [],
    );
    expect(hostNetworkRequests, `${label}: zero /host/ requests allowed`).toEqual([]);
    expect(pageErrors, `${label}: zero page errors allowed`).toEqual([]);
    expect(requestFailures, `${label}: zero failed non-favicon requests allowed`).toEqual([]);
    expect(
      failedNonFaviconResponses,
      `${label}: zero 4xx/5xx non-favicon responses allowed`,
    ).toEqual([]);

    // Direct GET /mark.png must return 404 (plugin source directory is never exposed).
    const directMarkRes = await request.get(`${origin}/mark.png`);
    expect(directMarkRes.status(), `${label}: direct GET /mark.png must return 404`).toBe(404);

    return {
      imgDataUrl: imgState.rawSrc,
      iconDataUrl: iconLink.href,
      naturalWidth: imgState.naturalWidth,
      naturalHeight: imgState.naturalHeight,
      leftSampleRgb,
      rightSampleRgb,
    };
  } finally {
    await context.close();
  }
}

test.describe('F9 / Z24 shell-png-browser-r8: black-box browser acceptance for local PNG brand icons', () => {
  test('1. repeatable builds on stable inputs and distinct releaseId on PNG-byte-only replacement', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const stageA = stageNormalWorkspace(origin, MARK_V1_BYTES);
    const stageB = stageNormalWorkspace(origin, MARK_V1_BYTES);
    try {
      const v1A = await buildApp({
        appJsonPath: stageA.appJsonPath,
        workDir: join(stageA.root, 'work-v1-a'),
        pluginDirs: { [PLUGIN_ID]: stageA.pluginDir },
      });
      const v1B = await buildApp({
        appJsonPath: stageB.appJsonPath,
        workDir: join(stageB.root, 'work-v1-b'),
        pluginDirs: { [PLUGIN_ID]: stageB.pluginDir },
      });

      expect(
        v1A.lock.artifacts.map((a) => a.role),
        'shell-only PNG build must lock only shell-source and index-html',
      ).toEqual(['shell-source', 'index-html']);
      expect(
        v1B.releaseId,
        'stable v1 PNG inputs across distinct paths must produce identical releaseId',
      ).toBe(v1A.releaseId);
      expect(
        v1B.lock.artifacts,
        'stable v1 PNG inputs across distinct paths must produce identical artifact digests',
      ).toEqual(v1A.lock.artifacts);

      // Replace ONLY mark.png bytes (v1 -> v2); shell.html, plugin.json, app.json, version stay identical.
      writeFileSync(stageA.markPngPath, MARK_V2_BYTES);
      writeFileSync(stageB.markPngPath, MARK_V2_BYTES);

      const v2A = await buildApp({
        appJsonPath: stageA.appJsonPath,
        workDir: join(stageA.root, 'work-v2-a'),
        pluginDirs: { [PLUGIN_ID]: stageA.pluginDir },
      });
      const v2B = await buildApp({
        appJsonPath: stageB.appJsonPath,
        workDir: join(stageB.root, 'work-v2-b'),
        pluginDirs: { [PLUGIN_ID]: stageB.pluginDir },
      });

      expect(
        v2B.releaseId,
        'stable v2 PNG inputs across distinct paths must produce identical releaseId',
      ).toBe(v2A.releaseId);
      expect(
        v2B.lock.artifacts,
        'stable v2 PNG inputs across distinct paths must produce identical artifact digests',
      ).toEqual(v2A.lock.artifacts);

      expect(
        v2A.releaseId,
        'replacing only mark.png bytes must produce a different releaseId',
      ).not.toBe(v1A.releaseId);

      const v1ShellSource = v1A.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const v2ShellSource = v2A.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const v1IndexHtml = v1A.lock.artifacts.find((a) => a.role === 'index-html')!;
      const v2IndexHtml = v2A.lock.artifacts.find((a) => a.role === 'index-html')!;

      expect(
        v2ShellSource.digest,
        'shell-source digest must stay unchanged when only mark.png changes',
      ).toBe(v1ShellSource.digest);
      expect(
        v2IndexHtml.digest,
        'index-html digest must change when mark.png bytes change',
      ).not.toBe(v1IndexHtml.digest);
    } finally {
      rmSync(stageA.root, { recursive: true, force: true });
      rmSync(stageB.root, { recursive: true, force: true });
    }
  });

  test('2. JS-disabled browser decodes & renders v1 then v2 across PNG-only update with zero host dispatch', async ({
    browser,
    request,
  }) => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const stage = stageNormalWorkspace(origin, MARK_V1_BYTES);
    let server: DevServer | undefined;
    try {
      const v1Build = await buildApp({
        appJsonPath: stage.appJsonPath,
        workDir: stage.workDir,
        pluginDirs: { [PLUGIN_ID]: stage.pluginDir },
      });
      expect(v1Build.lock.artifacts.map((a) => a.role)).toEqual(['shell-source', 'index-html']);

      const v1Init = initHello({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        allowedOrigins: [origin],
      });
      expect(v1Init.releaseId).toBe(v1Build.releaseId);
      expect(v1Init.releaseCreated).toBe(true);

      server = await startDevServer({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        port,
      });

      // Verify zero host dispatches right after startup (before first browser visit).
      await assertZeroHostDispatchBoth(server, request, origin, 'initial startup');

      const v1Obs = await inspectNoJsPngDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: v1Build.releaseId,
        expectedPngBytes: MARK_V1_BYTES,
        expectedLeftRgb: MARK_V1_LEFT_RGB,
        expectedRightRgb: MARK_V1_RIGHT_RGB,
        label: 'release-1 (v1 cobalt/amber)',
      });
      await assertZeroHostDispatchBoth(server, request, origin, 'after release-1 browse');

      // Replace ONLY mark.png bytes (v1 -> v2), rebuild, and formally activate.
      writeFileSync(stage.markPngPath, MARK_V2_BYTES);
      const v2Build = await buildApp({
        appJsonPath: stage.appJsonPath,
        workDir: stage.workDir,
        pluginDirs: { [PLUGIN_ID]: stage.pluginDir },
      });
      expect(v2Build.releaseId).not.toBe(v1Build.releaseId);

      const v2Init = initHello({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        allowedOrigins: [origin],
      });
      expect(v2Init.releaseId).toBe(v2Build.releaseId);
      expect(v2Init.releaseCreated).toBe(true);

      const prepared = prepareActivation({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        appId: APP_ID,
        environment: 'local',
        targetReleaseId: v2Build.releaseId,
      });
      const activated = activateRelease({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        appId: APP_ID,
        environment: 'local',
        targetReleaseId: v2Build.releaseId,
        expectedReleaseGeneration: prepared.expectedReleaseGeneration,
      });
      expect(activated.activeReleaseId).toBe(v2Build.releaseId);

      const v2Obs = await inspectNoJsPngDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: v2Build.releaseId,
        expectedPngBytes: MARK_V2_BYTES,
        expectedLeftRgb: MARK_V2_LEFT_RGB,
        expectedRightRgb: MARK_V2_RIGHT_RGB,
        label: 'release-2 (v2 emerald/coral)',
      });

      expect(v2Obs.imgDataUrl, 'delivered <img> data URL must change on PNG update').not.toBe(
        v1Obs.imgDataUrl,
      );
      expect(v2Obs.iconDataUrl, 'delivered icon data URL must change on PNG update').not.toBe(
        v1Obs.iconDataUrl,
      );
      expect(v2Obs.leftSampleRgb, 'rendered left pixel must change on PNG update').not.toEqual(
        v1Obs.leftSampleRgb,
      );
      expect(v2Obs.rightSampleRgb, 'rendered right pixel must change on PNG update').not.toEqual(
        v1Obs.rightSampleRgb,
      );

      await assertZeroHostDispatchBoth(server, request, origin, 'after release-2 browse');
    } finally {
      if (server !== undefined) {
        await server.close();
      }
      rmSync(stage.root, { recursive: true, force: true });
    }
  });

  test('3. closed-source shell export renders in JS-disabled browser after provider source deletion and stops on export revocation', async ({
    browser,
    request,
  }) => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const scratch = mkdtempSync(join(tmpdir(), 'aiapp-shell-png-closed-r8-'));
    let server: DevServer | undefined;
    try {
      // Provider stages plugin source and produces a closed-source fixed shell export.
      const providerRoot = join(scratch, 'provider');
      const providerPluginDir = join(providerRoot, 'plugin');
      cpSync(join(FIXTURE_DIR, 'plugin'), providerPluginDir, { recursive: true });
      writeFileSync(join(providerPluginDir, 'mark.png'), MARK_V1_BYTES);

      const exportedShell = await buildPackageExport({
        pluginDir: providerPluginDir,
        exportName: 'shell',
      });

      const catalogWork = join(scratch, 'catalog-work');
      mkdirSync(catalogWork, { recursive: true });
      const dbPath = join(scratch, 'catalog.sqlite');

      const published = publishExport({
        dbPath,
        workDir: catalogWork,
        item: exportedShell,
      });
      expect(published.created).toBe(true);
      expect(published.artifactDigest).toBe(exportedShell.artifactDigest);

      // Physically delete provider source directory before consumer builds or runs.
      rmSync(providerRoot, { recursive: true, force: true });
      expect(existsSync(providerRoot), 'provider source directory must be deleted').toBe(false);

      // Consumer reads published export and assembles with pluginDirs: {}.
      const fetchedExport = readPublishedExport({
        dbPath,
        workDir: catalogWork,
        packageId: PLUGIN_ID,
        version: '1.0.0',
        exportName: 'shell',
      });

      const consumerTemplate = readFileSync(
        join(FIXTURE_DIR, 'consumer-app.template.json'),
        'utf8',
      );
      const consumerAppJsonPath = join(scratch, 'consumer.app.json');
      writeFileSync(
        consumerAppJsonPath,
        consumerTemplate.replaceAll('__ORIGIN__', origin),
        'utf8',
      );

      const consumerWork = join(scratch, 'consumer-work');
      mkdirSync(consumerWork, { recursive: true });
      const consumerBuild = await buildApp({
        appJsonPath: consumerAppJsonPath,
        workDir: consumerWork,
        pluginDirs: {},
        publishedExports: [fetchedExport],
      });
      expect(consumerBuild.lock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
      ]);

      const initRes = initHello({
        dbPath,
        workDir: consumerWork,
        allowedOrigins: [origin],
      });
      expect(initRes.releaseId).toBe(consumerBuild.releaseId);

      server = await startDevServer({
        dbPath,
        workDir: consumerWork,
        port,
      });

      await assertZeroHostDispatchBoth(server, request, origin, 'closed-source initial startup');

      // Consumer JS-disabled browser displays decoded PNG without provider source on disk.
      const obs = await inspectNoJsPngDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: consumerBuild.releaseId,
        expectedPngBytes: MARK_V1_BYTES,
        expectedLeftRgb: MARK_V1_LEFT_RGB,
        expectedRightRgb: MARK_V1_RIGHT_RGB,
        label: 'closed-source consumer (provider deleted)',
      });
      expect(obs.naturalWidth).toBe(24);
      expect(obs.naturalHeight).toBe(16);

      // Warm up direct GET / before export revocation.
      const warmRes = await request.get(`${origin}/`);
      expect(warmRes.status(), 'pre-revoke direct GET / must return 200').toBe(200);
      await assertZeroHostDispatchBoth(server, request, origin, 'closed-source pre-revoke warmup');

      // Revoke the published shell export -> warmed consumer stops serving with 410.
      revokePublishedExport({
        dbPath,
        packageId: PLUGIN_ID,
        version: '1.0.0',
        exportName: 'shell',
      });

      const revokedBefore = server.stats().revoked;
      const directAfter = await request.get(`${origin}/`);
      expect(directAfter.status(), 'post-export-revoke GET / must return 410').toBe(410);
      expect(directAfter.headers()['x-aiapp-release']).toBeUndefined();
      const bodyAfter = await directAfter.text();
      expect(bodyAfter).not.toContain(EXPECTED_HEADING);
      expect(bodyAfter).not.toContain(DATA_PNG_PREFIX);
      expect(server.stats().revoked).toBeGreaterThan(revokedBefore);

      const postCtx = await browser.newContext({ javaScriptEnabled: false });
      try {
        const postPage = await postCtx.newPage();
        const postNav = await postPage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(postNav).not.toBeNull();
        expect(postNav!.status(), 'post-export-revoke browser GET / must return 410').toBe(410);
        await expect(postPage.locator('[data-testid="brand-mark"]')).toHaveCount(0);
      } finally {
        await postCtx.close();
      }

      assertZeroHostDispatch(server.stats(), 'closed-source post-export-revoke (in-process stats)');
    } finally {
      if (server !== undefined) {
        await server.close();
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('4. revoking warmed normal entry stops page and inline PNG delivery with 410 and zero host dispatch', async ({
    browser,
    request,
  }) => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const stage = stageNormalWorkspace(origin, MARK_V2_BYTES);
    let server: DevServer | undefined;
    try {
      const v2Build = await buildApp({
        appJsonPath: stage.appJsonPath,
        workDir: stage.workDir,
        pluginDirs: { [PLUGIN_ID]: stage.pluginDir },
      });
      const initRes = initHello({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        allowedOrigins: [origin],
      });
      expect(initRes.releaseId).toBe(v2Build.releaseId);

      server = await startDevServer({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        port,
      });

      await assertZeroHostDispatchBoth(server, request, origin, 'normal revoke initial startup');

      // Warm up via JS-disabled browser and direct HTTP GET.
      await inspectNoJsPngDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: v2Build.releaseId,
        expectedPngBytes: MARK_V2_BYTES,
        expectedLeftRgb: MARK_V2_LEFT_RGB,
        expectedRightRgb: MARK_V2_RIGHT_RGB,
        label: 'normal pre-revoke warmup (v2)',
      });
      const warmHome = await request.get(`${origin}/`);
      expect(warmHome.status(), 'pre-revoke GET / must return 200').toBe(200);
      await assertZeroHostDispatchBoth(server, request, origin, 'normal pre-revoke warmup');

      // Revoke the entry.
      const revokeRes = revokeEntry({ dbPath: stage.dbPath, origin });
      expect(revokeRes.revoked, 'revokeEntry must transition active entry to revoked').toBe(true);

      const revokedBefore = server.stats().revoked;
      const afterHome = await request.get(`${origin}/`);
      expect(afterHome.status(), 'revoked GET / must return 410').toBe(410);
      expect(afterHome.headers()['x-aiapp-release']).toBeUndefined();
      const afterBody = await afterHome.text();
      expect(afterBody).not.toContain(EXPECTED_HEADING);
      expect(afterBody).not.toContain(DATA_PNG_PREFIX);
      expect(afterBody).not.toContain(MARK_V2_BYTES.toString('base64'));
      expect(server.stats().revoked).toBeGreaterThan(revokedBefore);

      // Fresh JS-disabled browser navigation must observe 410 and zero rendered mark/icon.
      const postCtx = await browser.newContext({ javaScriptEnabled: false });
      try {
        const postPage = await postCtx.newPage();
        const postNav = await postPage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(postNav).not.toBeNull();
        expect(postNav!.status(), 'revoked browser GET / must return 410').toBe(410);
        await expect(postPage.locator('[data-testid="brand-mark"]')).toHaveCount(0);
        await expect(postPage.locator('link[rel="icon"]')).toHaveCount(0);
      } finally {
        await postCtx.close();
      }

      // Checked in-process because /_aiapp/stats is also gated (410) on revoked entries.
      assertZeroHostDispatch(server.stats(), 'normal post-revoke (in-process stats)');
    } finally {
      if (server !== undefined) {
        await server.close();
      }
      rmSync(stage.root, { recursive: true, force: true });
    }
  });
});
