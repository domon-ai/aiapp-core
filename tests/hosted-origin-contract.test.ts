// L4 origin contract extension: app.json / composition-lock `domains` admit
// deployer-vetted non-loopback hosted origins (`https://<slug>.<zone>`) when an
// explicit allowlist is passed (publish control plane's scope.allowedOrigins
// projection); with NO options the behavior is byte-identical to the legacy
// loopback-only contract. Boundary pins: allowlist membership, https-only,
// canonical bare-origin shape (no path/query/fragment/userinfo/port/trailing
// dot, slug-aligned DNS labels), invalid allowlist fails the build, catalog
// published-read-face mode, and the hosted-serve adapter's scheme derivation.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import {
  ContractError,
  digestOfJson,
  parseAppDeclaration,
  parseCompositionLock,
  type CompositionLock,
} from '../src/contracts/index.js';
import {
  expectHostedOriginAllowlist,
  isCanonicalHostedOrigin,
  resolveOriginAdmission,
} from '../src/contracts/validate.js';
import { initHello, verifyWorkDirArtifacts } from '../src/control/index.js';
import { resolveActiveEntry } from '../src/runtime/catalog.js';
import { createHostedRequestHandler } from '../scripts/hosted-serve.js';
import type { HostedArtifactFace, HostedCatalogFace } from '../src/runtime/hosted-entry.js';
import { parseConfiguredPortBand, pickPort, releasePorts } from './helpers/pickPort.js';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const HOSTED_ORIGIN = 'https://demo.aiapp.run';
const LOOPBACK_ORIGIN = 'http://127.0.0.1:19940';
const LEGACY_LOCAL_ORIGIN_MESSAGE =
  'expected an exact local origin "http://127.0.0.1:<port>" or "http://localhost:<port>" (no path, no query)';

function appDeclarationWith(domains: unknown[]): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'demo',
    name: 'demo',
    environment: 'local',
    domains,
    plugins: [{ id: 'demo-plugin', version: '1.0.0', exports: ['shell'] }],
  };
}

function lockInputWith(domains: string[], indexHtmlBytes?: Uint8Array): Record<string, unknown> {
  const bytes = indexHtmlBytes ?? Buffer.from('<!doctype html><p>demo</p>', 'utf8');
  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '1.0.0' },
    app: { id: 'demo', environment: 'local', domains },
    plugins: [{ id: 'demo-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
    hostInterfaceVersion: null,
    artifacts: [
      { role: 'index-html', digest: `sha256:${sha256Hex(bytes)}`, mediaType: 'text/html', byteSize: bytes.byteLength },
    ],
  };
}

function writeWorkDir(dir: string, lock: CompositionLock, indexHtmlBytes: Uint8Array): void {
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  const hex = lock.artifacts[0]!.digest.slice('sha256:'.length);
  writeFileSync(join(dir, 'artifacts', hex), indexHtmlBytes);
  writeFileSync(join(dir, 'lock.json'), JSON.stringify(lock));
}

test.describe('hosted origin contract: legacy loopback behavior is byte-identical without an allowlist', () => {
  test('no options: loopback domains keep parsing and hosted origins stay refused', () => {
    const loopbackApp = parseAppDeclaration(appDeclarationWith([LOOPBACK_ORIGIN]));
    expect(loopbackApp.domains).toEqual([LOOPBACK_ORIGIN]);

    expect(() => parseAppDeclaration(appDeclarationWith([HOSTED_ORIGIN]))).toThrow(ContractError);
    expect(() => parseCompositionLock(lockInputWith([HOSTED_ORIGIN]))).toThrow(ContractError);
  });

  test('no options: the refusal message is the exact legacy local-origin message at both document sites', () => {
    expect(() => parseAppDeclaration(appDeclarationWith([HOSTED_ORIGIN]))).toThrow(LEGACY_LOCAL_ORIGIN_MESSAGE);
    expect(() => parseCompositionLock(lockInputWith([HOSTED_ORIGIN]))).toThrow(LEGACY_LOCAL_ORIGIN_MESSAGE);
    expect(expectHostedOriginAllowlist([HOSTED_ORIGIN], 'options.hostedOriginAllowlist')).toEqual([
      HOSTED_ORIGIN,
    ]);
  });

  test('no options: every non-loopback shape still refuses through the legacy helper', () => {
    const legacyShapes = [
      'https://demo.aiapp.run',
      'http://demo.aiapp.run',
      'http://example.com:19940',
      'http://127.0.0.1:0',
      'http://localhost:99999',
    ];
    for (const origin of legacyShapes) {
      expect(() => parseAppDeclaration(appDeclarationWith([origin])), origin).toThrow(ContractError);
    }
    expect(expectHostedOriginAllowlist([LOOPBACK_ORIGIN], 'options.hostedOriginAllowlist')).toEqual([
      LOOPBACK_ORIGIN,
    ]);
    expect(resolveOriginAdmission(undefined)).toEqual({ kind: 'loopback-only' });
  });
});

test.describe('hosted origin contract: explicit deployer allowlist', () => {
  test('allowlist mode accepts the admitted hosted origin, keeps loopback accepted, and preserves domains verbatim', () => {
    const options = { hostedOriginAllowlist: [HOSTED_ORIGIN] as const };
    const app = parseAppDeclaration(appDeclarationWith([HOSTED_ORIGIN, LOOPBACK_ORIGIN]), options);
    expect(app.domains).toEqual([HOSTED_ORIGIN, LOOPBACK_ORIGIN]);

    const lock = parseCompositionLock(lockInputWith([HOSTED_ORIGIN]), options);
    expect(lock.app.domains).toEqual([HOSTED_ORIGIN]);
  });

  test('allowlist membership is exact: origins outside the allowlist are refused with a readable error', () => {
    const options = { hostedOriginAllowlist: [HOSTED_ORIGIN] as const };
    expect(() => parseAppDeclaration(appDeclarationWith(['https://other.aiapp.run']), options)).toThrow(
      'not admitted',
    );
    expect(() => parseAppDeclaration(appDeclarationWith(['https://demo.other-zone.run']), options)).toThrow(
      ContractError,
    );
    expect(() => parseCompositionLock(lockInputWith(['https://other.aiapp.run']), options)).toThrow(
      ContractError,
    );
  });

  test('http:// (non-https) production origins are refused in both admission modes', () => {
    const options = { hostedOriginAllowlist: ['https://demo.aiapp.run'] as const };
    expect(() => parseAppDeclaration(appDeclarationWith(['http://demo.aiapp.run']), options)).toThrow(
      ContractError,
    );
    expect(() =>
      parseCompositionLock(lockInputWith(['http://demo.aiapp.run']), { admitPublishedHostedOrigins: true }),
    ).toThrow(ContractError);
  });

  test('non-canonical origin shapes are refused: path, query, fragment, userinfo, port, trailing dot, case, slash', () => {
    const options = { hostedOriginAllowlist: ['https://demo.aiapp.run'] as const };
    const badShapes = [
      'https://demo.aiapp.run/',
      'https://demo.aiapp.run/x',
      'https://demo.aiapp.run?x=1',
      'https://demo.aiapp.run#frag',
      'https://user@demo.aiapp.run',
      'https://demo.aiapp.run:8443',
      'https://demo.aiapp.run.',
      'https://DEMO.aiapp.run',
      'https://demo.aiapp.run:443',
    ];
    for (const shape of badShapes) {
      expect(() => parseAppDeclaration(appDeclarationWith([shape])), shape).toThrow(ContractError);
    }
    const publishedBad = ['https://demo.aiapp.run/x', 'https://DEMO.aiapp.run', 'https://demo.aiapp.run.'];
    for (const shape of publishedBad) {
      expect(() =>
        parseCompositionLock(lockInputWith([shape]), { admitPublishedHostedOrigins: true }),
        shape,
      ).toThrow(ContractError);
    }
  });

  test('slug charset aligns with the store SLUG_PATTERN character class under DNS label bounds', () => {
    const shapeOk = [
      'https://demo.aiapp.run',
      'https://d0-z.4pp.run',
      'https://localhost.aiapp.run',
      'https://long-enough-slug-name.aiapp.run',
    ];
    for (const origin of shapeOk) {
      expect(isCanonicalHostedOrigin(origin), origin).toBe(true);
    }

    const shapeBad = [
      'https://demo_2.aiapp.run',
      'https://-demo.aiapp.run',
      'https://demo-.aiapp.run',
      `https://${'a'.repeat(64)}.aiapp.run`,
      `https://${'a'.repeat(80)}.aiapp.run`,
      'https://DEMO.aiapp.run',
      'https://demo..aiapp.run',
      'https://demo',
      'http://demo.aiapp.run',
    ];
    for (const origin of shapeBad) {
      expect(isCanonicalHostedOrigin(origin), origin).toBe(false);
    }
  });

  test('an invalid allowlist fails the build/publish face with a readable error naming the option', () => {
    const invalidAllowlists: unknown[] = [
      [],
      ['demo.aiapp.run'],
      ['https://demo.aiapp.run/x'],
      ['http://demo.aiapp.run'],
      ['https://demo.aiapp.run:8443'],
      ['https://demo.aiapp.run.'],
      ['https://DEMO.aiapp.run'],
      ['https://demo.aiapp.run', 'https://demo.aiapp.run'],
      ['not-a-url'],
      [42],
    ];
    for (const allowlist of invalidAllowlists) {
      expect(() =>
        parseAppDeclaration(appDeclarationWith([LOOPBACK_ORIGIN]), {
          hostedOriginAllowlist: allowlist as readonly string[],
        }),
        JSON.stringify(allowlist),
      ).toThrow(/options\.hostedOriginAllowlist/);
      expect(
        () => expectHostedOriginAllowlist(allowlist, 'options.hostedOriginAllowlist'),
        JSON.stringify(allowlist),
      ).toThrow(ContractError);
    }
  });

  test('allowlist admission and published admission produce identical lock bytes (release identity unchanged)', () => {
    const admitted = parseCompositionLock(lockInputWith([HOSTED_ORIGIN]), {
      hostedOriginAllowlist: [HOSTED_ORIGIN],
    });
    const published = parseCompositionLock(lockInputWith([HOSTED_ORIGIN]), {
      admitPublishedHostedOrigins: true,
    });
    expect(digestOfJson(admitted)).toBe(digestOfJson(published));

    const bothModes = { hostedOriginAllowlist: [HOSTED_ORIGIN], admitPublishedHostedOrigins: true };
    expect(() => parseCompositionLock(lockInputWith([HOSTED_ORIGIN]), bothModes)).toThrow(/mutually exclusive/);
    expect(() => resolveOriginAdmission(bothModes)).toThrow(ContractError);
  });
});

test.describe('hosted origin contract: catalog published read face and registration face', () => {
  test('verifyWorkDirArtifacts admits a hosted workdir under the allowlist and refuses without it', () => {
    const tmp = mkdtempSync(join('/tmp', 'hosted-origin-contract-'));
    try {
      const indexBytes = Buffer.from('<!doctype html><p>demo workdir</p>', 'utf8');
      const lock = parseCompositionLock(lockInputWith([HOSTED_ORIGIN], indexBytes), {
        hostedOriginAllowlist: [HOSTED_ORIGIN],
      });
      const workDir = join(tmp, 'work');
      writeWorkDir(workDir, lock, indexBytes);

      const admitted = verifyWorkDirArtifacts(workDir, { hostedOriginAllowlist: [HOSTED_ORIGIN] });
      expect(admitted.app.domains).toEqual([HOSTED_ORIGIN]);
      expect(() => verifyWorkDirArtifacts(workDir)).toThrow(ContractError);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('published mode: the catalog read face resolves a registered hosted origin end-to-end', () => {
    const tmp = mkdtempSync(join('/tmp', 'hosted-origin-contract-'));
    try {
      const indexBytes = Buffer.from('<!doctype html><p>demo catalog</p>', 'utf8');
      const lock = parseCompositionLock(lockInputWith([HOSTED_ORIGIN], indexBytes), {
        hostedOriginAllowlist: [HOSTED_ORIGIN],
      });
      const workDir = join(tmp, 'work');
      writeWorkDir(workDir, lock, indexBytes);
      const dbPath = join(tmp, 'catalog.sqlite');

      const registered = initHello({ dbPath, workDir, allowedOrigins: [HOSTED_ORIGIN] });
      expect(registered.entriesRegistered).toEqual([HOSTED_ORIGIN]);

      const resolution = resolveActiveEntry(dbPath, HOSTED_ORIGIN);
      expect(resolution.status).toBe('ok');
      if (resolution.status !== 'ok') return;
      expect(resolution.lock.app.domains).toEqual([HOSTED_ORIGIN]);
      expect(resolution.canonicalOrigin).toBe(HOSTED_ORIGIN);

      const db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE origin = ?').get(HOSTED_ORIGIN);
      db.close();
      expect(row === undefined ? 0 : Number((row as Record<string, unknown>)['n'])).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

test.describe('hosted-serve adapter scheme derivation', () => {
  const ADAPTER_RELEASE_ID = `sha256:${sha256Hex(Buffer.from('adapter-release'))}`;
  const indexBytes = Buffer.from('<!doctype html><p id="m">https-host-ok</p>', 'utf8');
  const INDEX_DIGEST = `sha256:${sha256Hex(indexBytes)}`;

  const catalog: HostedCatalogFace = {
    resolveEntry(origin: string) {
      if (origin !== HOSTED_ORIGIN) return { status: 'not-found' };
      return {
        status: 'ok',
        appId: 'demo',
        environment: 'local',
        releaseId: ADAPTER_RELEASE_ID,
        canonicalOrigin: origin,
        publicOrigins: [origin],
        hostDepsRevoked: false,
        artifacts: [{ role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html' }],
      };
    },
  };

  const artifacts: HostedArtifactFace = {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      return digest === INDEX_DIGEST ? indexBytes : null;
    },
  };

  function fetchWithHost(port: number, hostHeader: string): Promise<{ status: number | undefined; body: string; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/', headers: { host: hostHeader } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void, port: number): Promise<http.Server> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    return server;
  }

  test('handler scheme=https derives the origin from the bare production Host and routes the catalog entry', async () => {
    const bandConfigured = parseConfiguredPortBand() !== null;
    const port = bandConfigured ? await pickPort({ min: 19940, max: 19949 }) : 19940;
    const legacyPort = bandConfigured ? await pickPort({ min: 19940, max: 19949 }) : 19941;
    const httpsServer = await listen(createHostedRequestHandler({ catalog, artifacts, scheme: 'https' }), port);
    const legacyServer = await listen(createHostedRequestHandler({ catalog, artifacts }), legacyPort);
    try {
      const ok = await fetchWithHost(port, 'demo.aiapp.run');
      expect(ok.status).toBe(200);
      expect(ok.body).toContain('https-host-ok');
      expect(ok.headers['link']).toBe(`<${HOSTED_ORIGIN}/>; rel="canonical"`);
      expect(ok.headers['x-aiapp-release']).toBe(ADAPTER_RELEASE_ID);

      const other = await fetchWithHost(port, 'other.aiapp.run');
      expect(other.status).toBe(404);
      expect(other.body).not.toContain('https-host-ok');

      const trailingDot = await fetchWithHost(port, 'demo.aiapp.run.');
      expect(trailingDot.status).toBe(404);
      expect(trailingDot.body).not.toContain('https-host-ok');

      const legacyHosted = await fetchWithHost(legacyPort, 'demo.aiapp.run');
      expect(legacyHosted.status).toBe(404);
    } finally {
      await new Promise((resolve) => httpsServer.close(() => resolve(undefined)));
      await new Promise((resolve) => legacyServer.close(() => resolve(undefined)));
      releasePorts([port, legacyPort]);
    }
  });

  test('the adapter judges Host headers by the URL-canonicalized origin: case folds, dots are never folded away', async () => {
    const port = await pickPort();
    const server = await listen(createHostedRequestHandler({ catalog, artifacts, scheme: 'https' }), port);
    try {
      const foldedCase = await fetchWithHost(port, 'DEMO.AIAPP.RUN');
      expect(foldedCase.status).toBe(200);
      expect(foldedCase.body).toContain('https-host-ok');

      const doubleTrailingDot = await fetchWithHost(port, 'demo.aiapp.run..');
      expect(doubleTrailingDot.status).toBe(404);
      expect(doubleTrailingDot.body).not.toContain('https-host-ok');

      const dotAndCase = await fetchWithHost(port, 'DEMO.AIAPP.RUN.');
      expect(dotAndCase.status).toBe(404);
      expect(dotAndCase.body).not.toContain('https-host-ok');
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      releasePorts([port]);
    }
  });
});
