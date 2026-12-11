import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const PATCH_PATH = join(
  REPO_ROOT,
  'examples/official-web-profile/reference/offline-safety.patch.yml',
);

interface PatchEntry {
  id: string;
  disabled?: boolean;
  config?: Record<string, string>;
}

/**
 * Parse the YAML sequence of plugin patch entries in `offline-safety.patch.yml`.
 * Rejects duplicate IDs, unexpected top-level keys, and malformed lines.
 */
function parseOfflineSafetyPatch(raw: string): PatchEntry[] {
  const entries: PatchEntry[] = [];
  const seenIds = new Set<string>();
  let current: PatchEntry | null = null;
  let inConfig = false;

  for (const [index, rawLine] of raw.split(/\r?\n/).entries()) {
    const lineNo = index + 1;
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const idMatch = /^- id:\s*([A-Za-z0-9_-]+)\s*$/.exec(rawLine);
    if (idMatch) {
      const id = idMatch[1]!;
      assert.equal(seenIds.has(id), false, `Duplicate plugin id "${id}" at line ${lineNo}`);
      seenIds.add(id);
      current = { id };
      entries.push(current);
      inConfig = false;
      continue;
    }

    assert.ok(current !== null, `Unexpected line ${lineNo} before first "- id:" entry: ${rawLine}`);

    const disabledMatch = /^  disabled:\s*(true|false)\s*$/.exec(rawLine);
    if (disabledMatch) {
      current.disabled = disabledMatch[1] === 'true';
      inConfig = false;
      continue;
    }

    if (/^  config:\s*$/.test(rawLine)) {
      current.config = current.config ?? {};
      inConfig = true;
      continue;
    }

    const configKvMatch = /^    ([A-Za-z0-9_-]+):\s*(.+?)\s*$/.exec(rawLine);
    if (inConfig && configKvMatch) {
      const key = configKvMatch[1]!;
      let value = configKvMatch[2]!;
      if (
        (value.startsWith("'") && value.endsWith("'")) ||
        (value.startsWith('"') && value.endsWith('"'))
      ) {
        value = value.slice(1, -1);
      }
      current.config![key] = value;
      continue;
    }

    assert.fail(`Unrecognized YAML structure at line ${lineNo}: ${rawLine}`);
  }

  return entries;
}

const REQUIRED_DISABLED_NETWORK_AND_WEB_PROVIDERS = [
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  'tool-web',
  'api-remotes',
  'typert-gateway',
  'remote-access',
  'plugin-package-inventory-deepseek',
  'plugin-manager',
] as const;

const REQUIRED_DISABLED_TELEMETRY = [
  'otel',
  'session-telemetry-otel',
  'desktop-product-telemetry',
  'product-analytics',
] as const;

const REQUIRED_DISABLED_LLM_AND_AUTH = [
  'llm-deepseek',
  'llm-deepseek-account',
  'llm-pi-ai',
  'deepseek-account',
  'authorization',
  'credentials',
  'session-title-llm',
] as const;

const REQUIRED_DISABLED_EXECUTION_AND_UI = [
  'subprocess',
  'sandbox',
  'bash-sandbox',
  'pwsh-sandbox',
  'tool-bash',
  'tool-pwsh',
  'open-in-app',
  'terminal-controller',
  'ui-sidebar-terminal',
  'ui-sidebar-browser',
  'office-kit',
  'skill-office',
] as const;

describe('offline-safety.patch.yml contract', () => {
  it('parses cleanly and keeps session-query-sqlite in-memory and dormant', async () => {
    const raw = await readFile(PATCH_PATH, 'utf8');
    const entries = parseOfflineSafetyPatch(raw);
    assert.ok(entries.length > 0, 'Expected at least one patch entry');

    const sqlite = entries.find((entry) => entry.id === 'session-query-sqlite');
    assert.ok(sqlite, 'Expected session-query-sqlite entry');
    assert.equal(sqlite.disabled, undefined);
    assert.deepEqual(sqlite.config, {
      path: ':memory:',
      openAt: 'never',
    });
  });

  it('does not disable the in-memory `web` registry while disabling all external web/network providers', async () => {
    const raw = await readFile(PATCH_PATH, 'utf8');
    const entries = parseOfflineSafetyPatch(raw);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    const webEntry = byId.get('web');
    assert.equal(
      webEntry?.disabled ?? false,
      false,
      '`web` registry must not be disabled so POST /api/web/listProviders returns HTTP 200',
    );

    for (const id of REQUIRED_DISABLED_NETWORK_AND_WEB_PROVIDERS) {
      assert.equal(byId.get(id)?.disabled, true, `Expected "${id}" to have disabled: true`);
    }
  });

  it('disables all telemetry, real LLM/auth providers, and sandbox/terminal/browser/office plugins', async () => {
    const raw = await readFile(PATCH_PATH, 'utf8');
    const entries = parseOfflineSafetyPatch(raw);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    const allRequiredDisabled = [
      ...REQUIRED_DISABLED_TELEMETRY,
      ...REQUIRED_DISABLED_LLM_AND_AUTH,
      ...REQUIRED_DISABLED_EXECUTION_AND_UI,
    ];

    for (const id of allRequiredDisabled) {
      assert.equal(byId.get(id)?.disabled, true, `Expected "${id}" to have disabled: true`);
    }
  });

  it('documents why `web` is allowed and why `subprocess` is retained by the local reference runner', async () => {
    const raw = await readFile(PATCH_PATH, 'utf8');
    assert.match(raw, /web\/listProviders/i);
    assert.match(raw, /subprocess.*workspace onboarding|workspace onboarding.*subprocess/is);
  });
});
