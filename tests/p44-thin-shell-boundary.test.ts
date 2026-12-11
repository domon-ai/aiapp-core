// P44 Seat 1 — thin-shell boundary deepening over the P41 hosts/tauri
// contracts (app-switch + signed updater-manifest.json) and the P43
// negative-control discipline: multi-app profile switching matrix with
// per-profile allowlist isolation, byte-exact whitelist anti-escalation,
// signature tamper / rollback-downgrade faces, artifact-size and module
// export-surface gates, and keystore exact-key rotation semantics.
//
// Pure control-plane suite: no ports, no network, no clock, no billing.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

import {
  parseTauriAppSwitchTarget,
  TAURI_APP_SWITCH_FIELDS,
  type TauriAppSwitchTarget,
} from '../hosts/tauri/contracts/app-switch.js';
import * as appSwitchModule from '../hosts/tauri/contracts/app-switch.js';
import {
  TAURI_UPDATER_MANIFEST_FIELDS,
  TAURI_UPDATER_MANIFEST_KIND,
  createHmacSha256SignatureAlgorithm,
  parseTauriUpdaterKeystore,
  signTauriUpdaterManifest,
  verifyTauriUpdaterManifest,
} from '../hosts/tauri/contracts/updater-manifest.js';
import * as updaterManifestModule from '../hosts/tauri/contracts/updater-manifest.js';
import { ContractError } from '../src/contracts/errors.js';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');

function expectContractError(run: () => unknown, messageIncludes: readonly string[]): ContractError {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  expect(returned, 'expected a ContractError throw, got a normal return').toBe(false);
  if (!(caught instanceof ContractError)) {
    throw new Error(`expected ContractError, got ${String(caught)}`);
  }
  for (const part of messageIncludes) {
    expect(caught.message).toContain(part);
  }
  return caught;
}

type ShellRefusalCode = 'profile-unregistered' | 'target-not-in-profile-allowlist';

type ShellSwitchVerdict =
  | { readonly verdict: 'admit'; readonly appProfile: string; readonly resolvedUrl: string }
  | { readonly verdict: 'refuse'; readonly code: ShellRefusalCode };

interface ProfileShellHarness {
  readonly allowlists: Readonly<Record<string, ReadonlySet<string>>>;
  resolveUrl(appProfile: string, url: string): string | null;
  judgeSwitch(rawTarget: unknown): ShellSwitchVerdict;
}

const PINNED_ALLOWLISTS: Readonly<Record<string, readonly string[]>> = {
  'alpha-app': ['https://apps.example.com/guide/start', 'http://127.0.0.1:19910'],
  'beta-app': ['https://apps.example.com/home', 'http://127.0.0.1:19911'],
};

function buildProfileShell(allowlists: Readonly<Record<string, readonly string[]>>): ProfileShellHarness {
  const sets: Record<string, ReadonlySet<string>> = {};
  for (const [appProfile, urls] of Object.entries(allowlists)) {
    for (const url of urls) {
      parseTauriAppSwitchTarget({ url, appProfile });
    }
    sets[appProfile] = new Set(urls);
  }
  const frozenSets: Readonly<Record<string, ReadonlySet<string>>> = sets;
  return {
    allowlists: frozenSets,
    resolveUrl(appProfile: string, url: string): string | null {
      const allowed = frozenSets[appProfile];
      if (allowed === undefined || !allowed.has(url)) {
        return null;
      }
      return url;
    },
    judgeSwitch(rawTarget: unknown): ShellSwitchVerdict {
      const target = parseTauriAppSwitchTarget(rawTarget);
      const registered = Object.hasOwn(frozenSets, target.appProfile);
      if (!registered) {
        return { verdict: 'refuse', code: 'profile-unregistered' };
      }
      const resolved = this.resolveUrl(target.appProfile, target.url);
      if (resolved === null) {
        return { verdict: 'refuse', code: 'target-not-in-profile-allowlist' };
      }
      return { verdict: 'admit', appProfile: target.appProfile, resolvedUrl: resolved };
    },
  };
}

const shell = buildProfileShell(PINNED_ALLOWLISTS);

const HMAC = createHmacSha256SignatureAlgorithm();
const KEY_ID = 'key-a';
const KEY_ID_B = 'key-b';
const DUAL_KEYSTORE = parseTauriUpdaterKeystore({ keys: { [KEY_ID]: 'secret-a', [KEY_ID_B]: 'secret-b' } });
const BASE_ARTIFACT = { name: 'bundles/app.js', sha256: 'sha256:' + 'c'.repeat(64), size: 2048 };

function signedDocument(over: {
  readonly version?: string;
  readonly appProfile?: string;
  readonly artifactName?: string;
  readonly artifactSha256?: string;
  readonly artifactSize?: number;
  readonly keyId?: string;
} = {}): string {
  return signTauriUpdaterManifest({
    kind: TAURI_UPDATER_MANIFEST_KIND,
    version: over.version ?? '1.2.3',
    appProfile: over.appProfile ?? 'demo-app',
    artifact: {
      name: over.artifactName ?? BASE_ARTIFACT.name,
      sha256: over.artifactSha256 ?? BASE_ARTIFACT.sha256,
      size: over.artifactSize ?? BASE_ARTIFACT.size,
    },
    keyId: over.keyId ?? KEY_ID,
    keystore: DUAL_KEYSTORE,
    algorithm: HMAC,
  }).document;
}

function verifyOk(rawDocument: string, keystore: typeof DUAL_KEYSTORE = DUAL_KEYSTORE) {
  return verifyTauriUpdaterManifest({ rawDocument, keystore, algorithm: HMAC });
}

function flipPayloadField(document: string, fieldPath: readonly string[], value: unknown): string {
  const doc = JSON.parse(document) as Record<string, unknown>;
  let container: Record<string, unknown> = doc;
  for (const key of fieldPath.slice(0, -1)) {
    const next = container[key];
    if (typeof next !== 'object' || next === null) {
      throw new Error(`flipPayloadField: ${fieldPath.join('.')} has no object container at ${key}`);
    }
    container = next as Record<string, unknown>;
  }
  const last = fieldPath[fieldPath.length - 1];
  if (last === undefined) {
    throw new Error('flipPayloadField: empty path');
  }
  container[last] = value;
  return JSON.stringify(doc);
}

test.describe('P44 D1 — multi-app profile switching matrix', () => {
  test('T1: the pinned registry admits only through the production parse gate', () => {
    expect(Object.keys(PINNED_ALLOWLISTS).sort()).toEqual(['alpha-app', 'beta-app']);
    for (const [appProfile, urls] of Object.entries(PINNED_ALLOWLISTS)) {
      for (const url of urls) {
        const parsed: TauriAppSwitchTarget = parseTauriAppSwitchTarget({ url, appProfile });
        expect(parsed).toEqual({ url, appProfile });
      }
    }
    expect(shell.allowlists['alpha-app']).toBeTruthy();
  });

  test('T2: an in-profile admit resolves the exact input bytes with zero normalization', () => {
    const verdict = shell.judgeSwitch({ url: 'https://apps.example.com/guide/start', appProfile: 'alpha-app' });
    expect(verdict).toEqual({
      verdict: 'admit',
      appProfile: 'alpha-app',
      resolvedUrl: 'https://apps.example.com/guide/start',
    });
    const loopback = shell.judgeSwitch({ url: 'http://127.0.0.1:19910', appProfile: 'alpha-app' });
    expect(loopback).toEqual({ verdict: 'admit', appProfile: 'alpha-app', resolvedUrl: 'http://127.0.0.1:19910' });
  });

  test('T3: the full switching matrix admits exactly when the declared profile owns the URL', () => {
    const profileIds = ['alpha-app', 'beta-app', 'ghost-app'];
    const targetUrls = [
      { url: 'https://apps.example.com/guide/start', owner: 'alpha-app' },
      { url: 'http://127.0.0.1:19910', owner: 'alpha-app' },
      { url: 'https://apps.example.com/home', owner: 'beta-app' },
      { url: 'http://127.0.0.1:19911', owner: 'beta-app' },
    ];
    for (const appProfile of profileIds) {
      for (const target of targetUrls) {
        const verdict = shell.judgeSwitch({ url: target.url, appProfile });
        if (appProfile === target.owner) {
          expect(verdict, `${appProfile} owns ${target.url}`).toEqual({
            verdict: 'admit',
            appProfile,
            resolvedUrl: target.url,
          });
        } else if (appProfile === 'ghost-app') {
          expect(verdict).toEqual({ verdict: 'refuse', code: 'profile-unregistered' });
        } else {
          expect(verdict, `${appProfile} must not resolve ${target.url}`).toEqual({
            verdict: 'refuse',
            code: 'target-not-in-profile-allowlist',
          });
        }
      }
    }
  });

  test('T4: a grammar-illegal profile refuses at the production parse face before any policy judgment', () => {
    for (const badProfile of ['Big_App', 'a_b', '-lead', '9start', '']) {
      expectContractError(() => parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:19910', appProfile: badProfile }), [
        'tauriAppSwitch.appProfile',
        'an app profile id matching',
      ]);
    }
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:19910', appProfile: 42 }),
      ['tauriAppSwitch.appProfile', 'expected a string'],
    );
  });

  test('T5: a grammar-valid unregistered profile refuses by policy code after parsing', () => {
    expect(shell.judgeSwitch({ url: 'https://apps.example.com/guide/start', appProfile: 'ghost-app' })).toEqual({
      verdict: 'refuse',
      code: 'profile-unregistered',
    });
  });

  test('T6: cross-profile privilege-escalation targets refuse in both directions', () => {
    const betaOnAlpha = shell.judgeSwitch({ url: 'https://apps.example.com/home', appProfile: 'alpha-app' });
    expect(betaOnAlpha).toEqual({ verdict: 'refuse', code: 'target-not-in-profile-allowlist' });
    const alphaOnBeta = shell.judgeSwitch({ url: 'https://apps.example.com/guide/start', appProfile: 'beta-app' });
    expect(alphaOnBeta).toEqual({ verdict: 'refuse', code: 'target-not-in-profile-allowlist' });
    const betaPortOnAlpha = shell.judgeSwitch({ url: 'http://127.0.0.1:19911', appProfile: 'alpha-app' });
    expect(betaPortOnAlpha).toEqual({ verdict: 'refuse', code: 'target-not-in-profile-allowlist' });
    const alphaPortOnBeta = shell.judgeSwitch({ url: 'http://127.0.0.1:19910', appProfile: 'beta-app' });
    expect(alphaPortOnBeta).toEqual({ verdict: 'refuse', code: 'target-not-in-profile-allowlist' });
  });

  test('T7: the per-profile resolution context is isolated — profile A never resolves profile B targets', () => {
    expect(shell.resolveUrl('alpha-app', 'https://apps.example.com/home')).toBeNull();
    expect(shell.resolveUrl('alpha-app', 'http://127.0.0.1:19911')).toBeNull();
    expect(shell.resolveUrl('beta-app', 'https://apps.example.com/guide/start')).toBeNull();
    expect(shell.resolveUrl('beta-app', 'http://127.0.0.1:19910')).toBeNull();
    expect(shell.resolveUrl('alpha-app', 'https://apps.example.com/guide/start')).toBe(
      'https://apps.example.com/guide/start',
    );
    expect(shell.resolveUrl('ghost-app', 'https://apps.example.com/guide/start')).toBeNull();
    expect(shell.allowlists['alpha-app']?.has('https://apps.example.com/home')).toBe(false);
    expect(shell.allowlists['beta-app']?.has('https://apps.example.com/guide/start')).toBe(false);
  });

  test('T8: the profile id grammar is unbounded at the parse face and the registration gate catches it', () => {
    const overlong = 'a'.repeat(200);
    const parsed = parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:19910', appProfile: overlong });
    expect(parsed.appProfile).toBe(overlong);
    expect(shell.judgeSwitch({ url: 'http://127.0.0.1:19910', appProfile: overlong })).toEqual({
      verdict: 'refuse',
      code: 'profile-unregistered',
    });
  });

  test('T9: the closed mutation matrix over the switch-target document fails closed by name', () => {
    const canonical = { url: 'https://apps.example.com/guide/start', appProfile: 'alpha-app' };
    const cases: readonly {
      readonly name: string;
      readonly document: Record<string, unknown>;
      readonly expectedMessageIncludes: readonly string[];
    }[] = [
      { name: 'delete-url', document: { appProfile: canonical.appProfile }, expectedMessageIncludes: ['missing field "url"'] },
      { name: 'delete-appProfile', document: { url: canonical.url }, expectedMessageIncludes: ['missing field "appProfile"'] },
      { name: 'url-type-confusion', document: { ...canonical, url: 42 }, expectedMessageIncludes: ['malformed-url', 'expected a string URL'] },
      { name: 'url-empty', document: { ...canonical, url: '' }, expectedMessageIncludes: ['malformed-url', 'non-empty'] },
      { name: 'url-relative', document: { ...canonical, url: '/guide/start' }, expectedMessageIncludes: ['not an absolute URL'] },
      { name: 'appProfile-type-confusion', document: { ...canonical, appProfile: 7 }, expectedMessageIncludes: ['appProfile', 'expected a string'] },
      { name: 'appProfile-empty', document: { ...canonical, appProfile: '' }, expectedMessageIncludes: ['appProfile', 'an app profile id matching'] },
      { name: 'appProfile-grammar-drift', document: { ...canonical, appProfile: 'Alpha_App' }, expectedMessageIncludes: ['appProfile', 'an app profile id matching'] },
      { name: 'unknown-field', document: { ...canonical, origin: 'pinned' }, expectedMessageIncludes: ['unknown field', '"origin"'] },
    ];
    for (const { name, document, expectedMessageIncludes } of cases) {
      expectContractError(() => parseTauriAppSwitchTarget(document), expectedMessageIncludes);
      const policyVerdict = safeJudge(document);
      expect(policyVerdict, `mutation ${name} must not admit`).toEqual({
        verdict: 'refuse',
        code: 'target-not-in-profile-allowlist',
      });
    }
    expect(shell.judgeSwitch(canonical)).toEqual({
      verdict: 'admit',
      appProfile: 'alpha-app',
      resolvedUrl: canonical.url,
    });
    expect(TAURI_APP_SWITCH_FIELDS).toEqual(['url', 'appProfile']);
  });

  function safeJudge(document: Record<string, unknown>): ShellSwitchVerdict {
    try {
      return shell.judgeSwitch(document);
    } catch {
      return { verdict: 'refuse', code: 'target-not-in-profile-allowlist' };
    }
  }
});

test.describe('P44 D2 — URL whitelist anti-escalation byte discipline', () => {
  test('T10: byte-drift faces refuse by pinned name at the production parse face', () => {
    const declared = 'alpha-app';
    const faces: readonly {
      readonly url: string;
      readonly expectedMessageIncludes: readonly string[];
    }[] = [
      { url: 'https://%61pps.example.com/guide/start', expectedMessageIncludes: ['url-not-canonical'] },
      { url: 'https://apps.example.com/guide/%41', expectedMessageIncludes: ['url-path', 'percent-encoding'] },
      { url: 'https://apps.example.com/a%2Fb', expectedMessageIncludes: ['url-path', 'percent-encoding'] },
      { url: 'https://apps.example.com:443/guide/start', expectedMessageIncludes: ['url-not-canonical'] },
      { url: 'http://127.0.0.1:08787', expectedMessageIncludes: ['url-not-canonical'] },
      { url: 'https://user@apps.example.com/guide/start', expectedMessageIncludes: ['url-credentials'] },
      { url: 'https://apps.example.com@evil.io/guide/start', expectedMessageIncludes: ['url-credentials'] },
      { url: 'https://APPS.EXAMPLE.COM/guide/start', expectedMessageIncludes: ['url-not-canonical'] },
      { url: 'https://apps.example.com./guide/start', expectedMessageIncludes: ['url-host'] },
      { url: 'https://0x7f.1/x', expectedMessageIncludes: ['url-host', 'not an all-numeric address'] },
      { url: 'http://localhost.evil.com:8787', expectedMessageIncludes: ['url-host', 'loopback-only'] },
      { url: 'http://apps.example.com/guide/start', expectedMessageIncludes: ['url-host', 'loopback-only'] },
      { url: 'https://127.0.0.1:19910', expectedMessageIncludes: ['url-host', 'not an all-numeric address'] },
      { url: ' https://apps.example.com/guide/start', expectedMessageIncludes: ['url-not-canonical'] },
    ];
    for (const { url, expectedMessageIncludes } of faces) {
      expectContractError(() => parseTauriAppSwitchTarget({ url, appProfile: declared }), expectedMessageIncludes);
    }
  });

  test('T11: grammar-valid confusions admit at the parse face and refuse at the whitelist gate', () => {
    const confusions: readonly string[] = [
      'https://apps.example.com.evil.io/guide/start',
      'https://apps.example.com.evil.io',
      'https://apps.example.com/guide/start-x',
      'https://apps.example.com/home-x',
      'https://apps.example.com',
      'http://127.0.0.1:19912',
    ];
    for (const url of confusions) {
      const parsed = parseTauriAppSwitchTarget({ url, appProfile: 'alpha-app' });
      expect(parsed.url, `${url} must survive the parse gate byte-identically`).toBe(url);
      expect(shell.judgeSwitch({ url, appProfile: 'alpha-app' })).toEqual({
        verdict: 'refuse',
        code: 'target-not-in-profile-allowlist',
      });
      expect(shell.resolveUrl('alpha-app', url)).toBeNull();
    }
  });

  test('T12: whitelist resolution is byte-exact — no prefix, suffix or host relaxation resolves a target', () => {
    const pinned = 'https://apps.example.com/guide/start';
    for (const drift of [
      pinned.slice(0, -1),
      `${pinned}-x`,
      `${pinned}.`,
      `${pinned}?x`,
      pinned.replace('guide', 'guid'),
      pinned.toUpperCase(),
      'https://apps.example.com.evil.io/guide/start',
    ]) {
      expect(shell.resolveUrl('alpha-app', drift), `drift ${drift} must not resolve`).toBeNull();
    }
    expect(shell.resolveUrl('alpha-app', pinned)).toBe(pinned);
  });

  test('T13: the admit echo is the exact input bytes for every pinned allowlist entry', () => {
    for (const [appProfile, urls] of Object.entries(PINNED_ALLOWLISTS)) {
      for (const url of urls) {
        const verdict = shell.judgeSwitch({ url, appProfile });
        expect(verdict.verdict).toBe('admit');
        if (verdict.verdict === 'admit') {
          expect(verdict.resolvedUrl).toBe(url);
          expect(verdict.appProfile).toBe(appProfile);
        }
      }
    }
  });
});

test.describe('P44 D3 — signature tamper and rollback-downgrade face', () => {
  test('T14: every payload key is individually signature-bound — flipping any one refuses by name', () => {
    const document = signedDocument();
    const flips: readonly { readonly fieldPath: readonly string[]; readonly value: unknown }[] = [
      { fieldPath: ['version'], value: '9.9.9' },
      { fieldPath: ['appProfile'], value: 'other-app' },
      { fieldPath: ['artifact', 'name'], value: 'bundles/other.js' },
      { fieldPath: ['artifact', 'sha256'], value: 'sha256:' + 'd'.repeat(64) },
      { fieldPath: ['artifact', 'size'], value: 4096 },
    ];
    for (const { fieldPath, value } of flips) {
      expectContractError(() => verifyOk(flipPayloadField(document, fieldPath, value)), ['signature-mismatch']);
    }
    expect(() => verifyOk(document)).not.toThrow();
  });

  test('T15: a mac byte flip and a keyId swap to a second registered key refuse by name', () => {
    const document = signedDocument();
    const doc = JSON.parse(document) as Record<string, unknown>;
    const signature = doc['signature'];
    expect(signature).toBeTruthy();
    const mac = (signature as Record<string, unknown>)['mac'];
    expect(typeof mac).toBe('string');
    const flippedMac = (mac as string)[0] === 'A' ? `B${(mac as string).slice(1)}` : `A${(mac as string).slice(1)}`;
    expectContractError(
      () => verifyOk(JSON.stringify({ ...doc, signature: { keyId: KEY_ID, mac: flippedMac } })),
      ['signature-mismatch'],
    );
    expectContractError(
      () => verifyOk(JSON.stringify({ ...doc, signature: { keyId: KEY_ID_B, mac } })),
      ['signature-mismatch'],
    );
    const reSignedUnderB = signedDocument({ keyId: KEY_ID_B });
    expect(() => verifyOk(reSignedUnderB)).not.toThrow();
  });

  test('T16: trailing bytes refuse by name for every non-whitespace suffix; whitespace drifts freely', () => {
    const document = signedDocument();
    for (const suffix of ['\u0000', ';', '}', 'x', ']', 'null']) {
      expectContractError(() => verifyOk(document + suffix), ['trailing-bytes']);
    }
    for (const suffix of ['\n', '\t ', ' \n\t']) {
      expect(() => verifyOk(document + suffix)).not.toThrow();
    }
  });

  test('T17: signing is deterministic — same payload and key emit byte-identical documents and digests', () => {
    const first = signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '1.2.3',
      appProfile: 'demo-app',
      artifact: BASE_ARTIFACT,
      keyId: KEY_ID,
      keystore: DUAL_KEYSTORE,
      algorithm: HMAC,
    });
    const second = signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '1.2.3',
      appProfile: 'demo-app',
      artifact: BASE_ARTIFACT,
      keyId: KEY_ID,
      keystore: DUAL_KEYSTORE,
      algorithm: HMAC,
    });
    expect(first.document).toBe(second.document);
    expect(first.manifestDigest).toBe(second.manifestDigest);
  });

  test('T18: canonical binding survives envelope key reordering and artifact sub-key reordering', () => {
    const doc = JSON.parse(signedDocument()) as Record<string, unknown>;
    const reordered = JSON.stringify({
      signature: doc['signature'],
      artifact: reorderKeys(doc['artifact'], ['sha256', 'size', 'name']),
      appProfile: doc['appProfile'],
      version: doc['version'],
      kind: doc['kind'],
    });
    expect(() => verifyOk(reordered)).not.toThrow();
    expectContractError(() => verifyOk(flipPayloadField(reordered, ['artifact', 'name'], 'bundles/other.js')), [
      'signature-mismatch',
    ]);
  });

  function reorderKeys(value: unknown, order: readonly string[]): Record<string, unknown> {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of order) {
      out[key] = source[key];
    }
    return out;
  }

  test('GAP PIN — rollback downgrade is not gated at the contract face: an older validly-signed manifest still verifies above a newer installed version', () => {
    const installLedger: string[] = [];
    const newer = verifyOk(signedDocument({ version: '2.0.0' }));
    expect(newer.manifest.version).toBe('2.0.0');
    installLedger.push(newer.manifest.version);
    expect(installLedger).toEqual(['2.0.0']);
    const older = verifyOk(signedDocument({ version: '1.9.9' }));
    expect(older.manifest.version).toBe('1.9.9');
    expect(() => verifyOk(signedDocument({ version: '1.9.9' }))).not.toThrow();
  });
});

test.describe('P44 D4 — artifact size bound and module export-surface gate', () => {
  test('GAP PIN — no artifact size upper bound at the contract face: a signed manifest attesting Number.MAX_SAFE_INTEGER bytes verifies end to end', () => {
    const document = signedDocument({ artifactSize: Number.MAX_SAFE_INTEGER });
    const verified = verifyOk(document);
    expect(verified.manifest.artifact.size).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('T19: the artifact size schema face admits exactly positive safe integers', () => {
    for (const badSize of [0, -1, 1.5, '2048', Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectContractError(() => signedDocument({ artifactSize: badSize as number }), ['artifact.size']);
    }
    expect(() => signedDocument({ artifactSize: 1 })).not.toThrow();
  });

  test('T20: a size flip after signing refuses by name — the size is signature-bound', () => {
    const document = signedDocument();
    expectContractError(() => verifyOk(flipPayloadField(document, ['artifact', 'size'], 4096)), [
      'signature-mismatch',
    ]);
  });

  test('T21: the app-switch module runtime export surface is exactly the pinned set', () => {
    expect(Object.getOwnPropertyNames(appSwitchModule).sort()).toEqual([
      'TAURI_APP_SWITCH_FIELDS',
      'parseTauriAppSwitchTarget',
    ]);
    expect(typeof appSwitchModule.parseTauriAppSwitchTarget).toBe('function');
    expect(appSwitchModule.TAURI_APP_SWITCH_FIELDS).toEqual(['url', 'appProfile']);
  });

  test('T22: the updater module runtime export surface is exactly the pinned set with no execute/write face', () => {
    const names = Object.getOwnPropertyNames(updaterManifestModule).sort();
    expect(names).toEqual([
      'TAURI_UPDATER_MANIFEST_FIELDS',
      'TAURI_UPDATER_MANIFEST_KIND',
      'createHmacSha256SignatureAlgorithm',
      'parseTauriUpdaterKeystore',
      'signTauriUpdaterManifest',
      'verifyTauriUpdaterManifest',
    ]);
    const executeWritePattern = /^(execute|exec|spawn|fork|eval|write|append|remove|unlink|rm|chmod|run)/;
    for (const name of names) {
      expect(name, `export ${name} must not carry an execute/write verb`).not.toMatch(executeWritePattern);
      const value = (updaterManifestModule as Record<string, unknown>)[name];
      expect(['function', 'string', 'object']).toContain(typeof value);
    }
    expect(updaterManifestModule.TAURI_UPDATER_MANIFEST_FIELDS).toEqual([
      'kind',
      'version',
      'appProfile',
      'artifact',
      'signature',
    ]);
    expect(updaterManifestModule.TAURI_UPDATER_MANIFEST_KIND).toBe('aiapp-tauri-updater-manifest/1');
  });

  test('T23: the contract modules statically import no side-effectful node builtins', () => {
    const sources = {
      'hosts/tauri/contracts/app-switch.ts': readFileSync(
        path.join(REPO_ROOT, 'hosts/tauri/contracts/app-switch.ts'),
        'utf8',
      ),
      'hosts/tauri/contracts/updater-manifest.ts': readFileSync(
        path.join(REPO_ROOT, 'hosts/tauri/contracts/updater-manifest.ts'),
        'utf8',
      ),
    };
    const specifiers: Record<string, readonly string[]> = {};
    for (const [file, source] of Object.entries(sources)) {
      const found = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1] ?? '');
      expect(found.length, `${file} must declare its imports`).toBeGreaterThan(0);
      specifiers[file] = found.sort();
      for (const specifier of found) {
        if (specifier.startsWith('node:')) {
          expect(specifier, `${file} may import only node:crypto`).toBe('node:crypto');
        } else {
          expect(specifier.startsWith('.'), `${file} specifier ${specifier} must be relative`).toBe(true);
        }
      }
      expect(source).not.toMatch(/require\(/);
      expect(source).not.toMatch(/await import\(/);
      expect(source).not.toMatch(/\beval\(/);
      expect(source).not.toMatch(/new Function\(/);
      expect(source).not.toMatch(/node:(fs|child_process|vm|worker_threads|net|http|https|os|process|path|stream)/);
    }
    expect(specifiers['hosts/tauri/contracts/app-switch.ts']).toEqual([
      '../../../src/contracts/errors.js',
      '../../../src/contracts/validate.js',
    ]);
    expect(specifiers['hosts/tauri/contracts/updater-manifest.ts']).toEqual([
      '../../../src/contracts/errors.js',
      '../../../src/contracts/hash.js',
      '../../../src/contracts/types.js',
      '../../../src/contracts/validate.js',
      '../../../src/contracts/version-range.js',
      './safe-json.js',
      'node:crypto',
    ]);
  });
});

test.describe('P44 D5 — keystore exact-key and rotation semantics', () => {
  test('T24: verify-time unknown keyId refuses by name even when other keys exist, and names the keyId', () => {
    const otherKeystore = parseTauriUpdaterKeystore({ keys: { 'unrelated-key': 'unrelated-secret' } });
    expectContractError(() => verifyOk(signedDocument(), otherKeystore), ['keystore-key-unknown', `"${KEY_ID}"`]);
    const emptyKeystore = parseTauriUpdaterKeystore({ keys: {} });
    expectContractError(() => verifyOk(signedDocument(), emptyKeystore), ['keystore-key-unknown', `"${KEY_ID}"`]);
  });

  test('T25: sign-time unknown keyId refuses by name', () => {
    expectContractError(
      () =>
        signTauriUpdaterManifest({
          kind: TAURI_UPDATER_MANIFEST_KIND,
          version: '1.2.3',
          appProfile: 'demo-app',
          artifact: BASE_ARTIFACT,
          keyId: 'ghost-key',
          keystore: DUAL_KEYSTORE,
          algorithm: HMAC,
        }),
      ['keystore-key-unknown', '"ghost-key"'],
    );
  });

  test('T26: malformed keystore key ids refuse by name at the keystore face', () => {
    for (const badKeyId of ['_bad', '1key', 'k'.repeat(129), 'has space', '']) {
      expectContractError(() => parseTauriUpdaterKeystore({ keys: { [badKeyId]: 'secret' } }), ['malformed-keystore']);
    }
  });

  test('T27: a document keyId outside the key grammar refuses at the schema face before any keystore lookup', () => {
    const emptyKeystore = parseTauriUpdaterKeystore({ keys: {} });
    const doc = JSON.parse(signedDocument()) as Record<string, unknown>;
    const signature = doc['signature'];
    const badKeyIdDocument = JSON.stringify({
      ...doc,
      signature: { ...(signature as Record<string, unknown>), keyId: '_underscore' },
    });
    expectContractError(() => verifyOk(badKeyIdDocument, emptyKeystore), [
      'signature.keyId',
      'a key id (a letter followed by',
    ]);
    const overlongKeyIdDocument = JSON.stringify({
      ...doc,
      signature: { ...(signature as Record<string, unknown>), keyId: 'k'.repeat(129) },
    });
    expectContractError(() => verifyOk(overlongKeyIdDocument, emptyKeystore), ['signature.keyId']);
  });

  test('T28: rotation as-is — dual-key window verifies both docs; retirement refuses keystore-key-unknown; re-keying refuses signature-mismatch', () => {
    const docA = signedDocument({ keyId: KEY_ID });
    const docB = signedDocument({ keyId: KEY_ID_B });
    expect(verifyOk(docA).manifest.signature.keyId).toBe(KEY_ID);
    expect(verifyOk(docB).manifest.signature.keyId).toBe(KEY_ID_B);
    const rotatedKeystore = parseTauriUpdaterKeystore({ keys: { [KEY_ID_B]: 'secret-b' } });
    expect(() => verifyOk(docB, rotatedKeystore)).not.toThrow();
    expectContractError(() => verifyOk(docA, rotatedKeystore), ['keystore-key-unknown', `"${KEY_ID}"`]);
    const reKeyedKeystore = parseTauriUpdaterKeystore({ keys: { [KEY_ID]: 'secret-a-rotated', [KEY_ID_B]: 'secret-b' } });
    expectContractError(() => verifyOk(docA, reKeyedKeystore), ['signature-mismatch']);
  });

  test('T29: the keyId is a keystore lookup label — the same secret relabeled under a second keyId still verifies', () => {
    const relabeledKeystore = parseTauriUpdaterKeystore({
      keys: { [KEY_ID]: 'secret-a', 'key-copy': 'secret-a' },
    });
    const doc = JSON.parse(signedDocument({ keyId: KEY_ID })) as Record<string, unknown>;
    const relabeled = JSON.stringify({ ...doc, signature: { keyId: 'key-copy', mac: (doc['signature'] as Record<string, unknown>)['mac'] } });
    expect(() => verifyOk(relabeled, relabeledKeystore)).not.toThrow();
    expect(() => verifyOk(signedDocument({ keyId: KEY_ID }), relabeledKeystore)).not.toThrow();
    const unknownCopyKeystore = parseTauriUpdaterKeystore({ keys: { [KEY_ID]: 'secret-a' } });
    expectContractError(() => verifyOk(relabeled, unknownCopyKeystore), ['keystore-key-unknown', '"key-copy"']);
  });
});
