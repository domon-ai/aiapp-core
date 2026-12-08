// P20 Seat 1 — Faces B/C: served CSP header consistency and zero path leakage
// on the runtime log face.
// - The HTML fallback CSP must pin the actual resource surface of the served
//   artifacts (`script-src 'self'` on top of the W9 deny posture) — no widened
//   script surface.
// - Error evidence on the dispatch faces must identify artifacts by role and
//   digest only: neither the HTTP envelope nor the stderr log may echo the
//   workDir or any absolute filesystem path (P18 envelope posture preserved).
// Real servers, real catalog, real workerd dispatch. Port band 19900-19909 only.
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import { sanitizeBundleBytes } from '../../src/build/bundle.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { HostArtifactDigestMismatch } from '../../src/runtime/execute.js';
import { startDevServer } from '../../src/runtime/server.js';
import type { DevServer } from '../../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from '../helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from '../helpers/makeScenario.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;
const EXPECTED_FALLBACK_CSP =
  "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'";

async function dispatch(
  port: number,
  path: string,
  body: unknown,
): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.text() };
}

async function startHelloServer(scenario: Scenario): Promise<DevServer> {
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  return await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port: scenario.port });
}

function artifactPath(scenario: Scenario, role: string): string {
  const lock = JSON.parse(readFileSync(join(scenario.workDir, 'lock.json'), 'utf8')) as {
    artifacts: { role: string; digest: string }[];
  };
  const found = lock.artifacts.find((artifact) => artifact.role === role);
  if (found === undefined) throw new Error(`fixture must carry a ${role} artifact`);
  return join(scenario.workDir, 'artifacts', found.digest.slice('sha256:'.length));
}

/** Capture process.stderr writes while `run` executes. */
async function captureStderr(run: () => Promise<void>): Promise<string> {
  const original = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stderr.write = original;
  }
  return chunks.join('');
}

test.describe('P20-C: the served CSP pins the actual artifact script surface', () => {
  test('GET / carries the fallback CSP with script-src self and no wider script surface', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p20-csp', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp, 'fallback CSP must pin the self-only script surface').toBe(EXPECTED_FALLBACK_CSP);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});

test.describe('P20-C: zero path leakage on the dispatch log face', () => {
  test('digest-mismatch refusal names digests only: envelope stays code-only and stderr carries no workDir', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p20-leak', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const hostPath = artifactPath(scenario, 'host-module');
      const original = readFileSync(hostPath);
      try {
        writeFileSync(hostPath, Buffer.from('tampered-bytes-not-the-locked-digest', 'utf8'));
        let logged = '';
        let inner: { status: number; body: string } = { status: 0, body: '' };
        await captureStderr(async () => {
          inner = await dispatch(port, '/host/greet', { name: 'p20' });
        }).then((text) => {
          logged = text;
        });
        expect(inner.status, 'tampered artifact must refuse dispatch').toBe(500);
        expect(inner.body, 'envelope stays the deterministic code-only body').toBe(
          '{"error":"internal_error"}',
        );
        expect(logged, 'the refusal must be logged (evidence preserved)').toContain('digest mismatch');
        expect(logged, 'stderr must not echo the workDir').not.toContain(scenario.workDir);
        expect(logged, 'stderr must not echo any tmp path').not.toContain('/tmp/');
      } finally {
        writeFileSync(hostPath, original);
      }
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('unreadable host artifact: stderr identifies the digest, never the filesystem path', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p20-unreadable', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const hostPath = artifactPath(scenario, 'host-module');
      const original = readFileSync(hostPath);
      try {
        unlinkSync(hostPath);
        let logged = '';
        let inner: { status: number; body: string } = { status: 0, body: '' };
        await captureStderr(async () => {
          inner = await dispatch(port, '/host/greet', { name: 'p20' });
        }).then((text) => {
          logged = text;
        });
        expect(inner.status, 'missing artifact must refuse dispatch').toBe(500);
        expect(inner.body).toBe('{"error":"internal_error"}');
        expect(logged.length, 'the refusal must be logged').toBeGreaterThan(0);
        expect(logged, 'stderr must not echo the workDir').not.toContain(scenario.workDir);
        expect(logged, 'stderr must not echo any tmp path').not.toContain('/tmp/');
      } finally {
        writeFileSync(hostPath, original);
      }
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('HostArtifactDigestMismatch messages identify artifacts by digest, not by path', () => {
    const err = new HostArtifactDigestMismatch(
      'sha256:' + 'a'.repeat(64),
      'sha256:' + 'b'.repeat(64),
    );
    expect(err.message).toContain('digest mismatch');
    expect(err.message).toContain('sha256:' + 'a'.repeat(64));
    expect(err.message, 'no filesystem path in the message').not.toContain('/abs/');
    expect(err.message, 'no absolute-path shape in the message').not.toMatch(/(^|\s)\/[A-Za-z]/);
  });

  test('bundled JS never ships host-absolute paths in comments or wrapper keys', () => {
    const bundled = Buffer.from(
      [
        '// ../../../../../../home/alice/repos/app/examples/p/node_modules/.pnpm/react@19/node_modules/react',
        'import { a } from "./a.js";',
        '// node_modules/.pnpm/clsx@2/dist/clsx.mjs',
        '// ../../../tmp/build-cache/entry.ts',
        'var require_react = __commonJS({',
        '  "../../../../../../../home/alice/repos/app/p/node_modules/react/cjs/react.development.js"(exports) {',
        '    exports.a = 1;',
        '  },',
        '  "/home/alice/repos/app/p/node_modules/react/index.js"(exports) {',
        '    exports.b = 2;',
        '  },',
        '  "../../../tmp/cache/p/node_modules/react/jsx-runtime.js"(exports) {',
        '    exports.c = 3;',
        '  },',
        '  "../../../../../../home/alice/repos/app/p/src/util.js"(exports) {',
        '    exports.d = 4;',
        '  }',
        '});',
        'export { a };',
        'const note = "plain code stays";',
      ].join('\n'),
      'utf8',
    );
    const out = Buffer.from(sanitizeBundleBytes(bundled)).toString('utf8');
    expect(out, 'no /home/ survives').not.toContain('/home/');
    expect(out, 'no /tmp/ survives').not.toContain('/tmp/');
    expect(out, 'repo-relative module comments survive').toContain(
      '// node_modules/.pnpm/clsx@2/dist/clsx.mjs',
    );
    expect(out, 'code survives').toContain('const note = "plain code stays";');
    expect(out, 'wrapper structure survives with a canonical key').toContain(
      'var require_react = __commonJS({',
    );
    expect(out).toContain('"node_modules/react/cjs/react.development.js"(exports)');
    expect(out, 'absolute host keys canonicalize identically').toContain(
      '"node_modules/react/index.js"(exports)',
    );
    expect(out, 'tmp-anchored keys canonicalize identically').toContain(
      '"node_modules/react/jsx-runtime.js"(exports)',
    );
    expect(out, 'non-node_modules keys keep the neutralized form').toContain(
      '[host]/repos/app/p/src/util.js',
    );
    expect(out).toContain('exports.a = 1;');
    expect(out).toContain('exports.d = 4;');
  });
});
