/**
 * R10 CLI end-to-end tests for published `public-detail` reuse via
 * `scripts/export-admin.ts` and `scripts/build.ts`:
 *
 * 1. Shell publish control (`export-admin.ts publish --export shell`).
 * 2. `public-detail` guide publish (`export-admin.ts publish --export guide --provider-app ...`).
 * 3. Physical deletion of provider source directory.
 * 4. Consumer CLI build (`scripts/build.ts --catalog ... --export-work-dir ...`)
 *    with `asRole: 'public-page'` + `artifactDigest` -> `publicPages`.
 * 5. Wrong `artifactDigest` rejection via CLI.
 * 6. Wrong source (`packageId` / `version` / `exportName`) rejection via CLI.
 * 7. `revoke-export` CLI revokes the published guide export and blocks subsequent CLI builds.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { repoRoot } from '../helpers/modules.js';

const CLI_TIMEOUT_MS = 60_000;
const DIGEST_RE = /digest:\s+(sha256:[0-9a-f]{64})/;

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(relativeScriptPath: string, args: string[]): Promise<CliResult> {
  const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const scriptPath = join(repoRoot, relativeScriptPath);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [tsxCli, scriptPath, ...args],
      { cwd: repoRoot, encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : 1;
        resolve({ exitCode: code, stdout, stderr });
      },
    );
  });
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256Digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function createFixtureWorkspace(rootDir: string): {
  catalogWorkDir: string;
  dbPath: string;
  providerSrcDir: string;
  providerPluginDir: string;
  consumerPluginDir: string;
  guideHtmlBytes: Buffer;
} {
  const catalogWorkDir = join(rootDir, 'catalog-work');
  const dbPath = join(rootDir, 'catalog.sqlite');
  const providerSrcDir = join(rootDir, 'provider-src');
  const providerPluginDir = join(providerSrcDir, 'plugin');
  const consumerPluginDir = join(rootDir, 'consumer-plugin');
  mkdirSync(catalogWorkDir, { recursive: true });
  mkdirSync(providerPluginDir, { recursive: true });
  mkdirSync(consumerPluginDir, { recursive: true });

  writeJson(join(providerPluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'cli-guide-provider',
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
      guide: { kind: 'public-detail', entry: './guide.html' },
    },
  });
  writeFileSync(
    join(providerPluginDir, 'shell.html'),
    '<!doctype html><html><head><title>Provider Shell</title></head><body><h1>Provider Shell</h1></body></html>\n',
    'utf8',
  );
  const guideHtml =
    '<!doctype html><html><head><title>CLI Guide</title></head><body><article data-cli-guide="r10"><h1>CLI Published Guide</h1></article></body></html>\n';
  writeFileSync(join(providerPluginDir, 'guide.html'), guideHtml, 'utf8');

  writeJson(join(consumerPluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'cli-guide-consumer',
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
    },
  });
  writeFileSync(
    join(consumerPluginDir, 'shell.html'),
    '<!doctype html><html><head><title>Consumer Shell</title></head><body><h1>Consumer Shell</h1></body></html>\n',
    'utf8',
  );

  return {
    catalogWorkDir,
    dbPath,
    providerSrcDir,
    providerPluginDir,
    consumerPluginDir,
    guideHtmlBytes: Buffer.from(guideHtml, 'utf8'),
  };
}

test.describe('published-guide CLI R10', () => {
  test('shell + public-detail publish, delete provider source, consumer CLI build with --catalog + artifactDigest, negative rejections, and revoke-export CLI', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-cli-'));
    try {
      const {
        catalogWorkDir,
        dbPath,
        providerSrcDir,
        providerPluginDir,
        consumerPluginDir,
        guideHtmlBytes,
      } = createFixtureWorkspace(rootDir);

      // 1. Shell publish control via scripts/export-admin.ts
      const shellPub = await runCli('scripts/export-admin.ts', [
        dbPath,
        catalogWorkDir,
        'publish',
        providerPluginDir,
        '--export',
        'shell',
        '--provider-app',
        'cli-provider-app',
      ]);
      expect(shellPub.exitCode, `shell publish stderr: ${shellPub.stderr}`).toBe(0);
      expect(shellPub.stdout).toContain('publish ok');
      expect(shellPub.stdout).toContain('cli-guide-provider@1.0.0#shell (shell)');

      // 2. public-detail guide publish via scripts/export-admin.ts
      const guidePub = await runCli('scripts/export-admin.ts', [
        dbPath,
        catalogWorkDir,
        'publish',
        providerPluginDir,
        '--export',
        'guide',
        '--provider-app',
        'cli-provider-app',
      ]);
      expect(guidePub.exitCode, `guide publish stderr: ${guidePub.stderr}`).toBe(0);
      expect(guidePub.stdout).toContain('publish ok');
      expect(guidePub.stdout).toContain('cli-guide-provider@1.0.0#guide (public-detail)');
      const digestMatch = DIGEST_RE.exec(guidePub.stdout);
      expect(digestMatch?.[1]).toBeDefined();
      const guideDigest = digestMatch![1]!;
      expect(guideDigest).toBe(sha256Digest(guideHtmlBytes));

      // 3. Delete provider source directory
      rmSync(providerSrcDir, { recursive: true, force: true });
      expect(existsSync(providerSrcDir)).toBe(false);

      // 4. Consumer CLI build with --catalog + --export-work-dir + artifactDigest
      const consumerAppJson = join(rootDir, 'consumer.app.json');
      const consumerWorkDir = join(rootDir, 'consumer-work');
      writeJson(consumerAppJson, {
        schemaVersion: 1,
        id: 'cli-consumer-app',
        name: 'CLI Consumer App',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        plugins: [{ id: 'cli-guide-consumer', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'guide' }],
        assembledExports: [
          {
            packageId: 'cli-guide-provider',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: guideDigest,
          },
        ],
      });

      const okBuild = await runCli('scripts/build.ts', [
        consumerAppJson,
        consumerWorkDir,
        '--plugin',
        `cli-guide-consumer=${consumerPluginDir}`,
        '--catalog',
        dbPath,
        '--export-work-dir',
        catalogWorkDir,
      ]);
      expect(okBuild.exitCode, `consumer build stderr: ${okBuild.stderr}`).toBe(0);
      expect(okBuild.stdout).toContain('build ok');
      expect(okBuild.stdout).toContain('public-page:/learn/start');

      const lock = JSON.parse(readFileSync(join(consumerWorkDir, 'lock.json'), 'utf8')) as {
        publicPages?: Array<{ path: string; artifactDigest: string }>;
        artifacts: Array<{ role: string; digest: string }>;
        exportDeps?: Array<{
          packageId: string;
          version: string;
          exportName: string;
          exportKind: string;
          artifactDigest: string;
        }>;
      };
      expect(lock.publicPages).toEqual([{ path: '/learn/start', artifactDigest: guideDigest }]);
      expect(
        lock.artifacts.some((a) => a.role === 'public-page:/learn/start' && a.digest === guideDigest),
      ).toBe(true);
      expect(
        lock.exportDeps?.some(
          (d) =>
            d.packageId === 'cli-guide-provider' &&
            d.version === '1.0.0' &&
            d.exportName === 'guide' &&
            d.exportKind === 'public-detail' &&
            d.artifactDigest === guideDigest,
        ),
      ).toBe(true);

      const storedBytes = readFileSync(
        join(consumerWorkDir, 'artifacts', guideDigest.slice('sha256:'.length)),
      );
      expect(storedBytes.equals(guideHtmlBytes)).toBe(true);

      // 5. Wrong artifactDigest rejection via CLI
      const wrongDigestAppJson = join(rootDir, 'wrong-digest.app.json');
      writeJson(wrongDigestAppJson, {
        schemaVersion: 1,
        id: 'cli-consumer-wrong-digest',
        name: 'CLI Consumer Wrong Digest',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        plugins: [{ id: 'cli-guide-consumer', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'guide' }],
        assembledExports: [
          {
            packageId: 'cli-guide-provider',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: `sha256:${'0'.repeat(64)}`,
          },
        ],
      });
      const wrongDigestBuild = await runCli('scripts/build.ts', [
        wrongDigestAppJson,
        join(rootDir, 'work-wrong-digest'),
        '--plugin',
        `cli-guide-consumer=${consumerPluginDir}`,
        '--catalog',
        dbPath,
        '--export-work-dir',
        catalogWorkDir,
      ]);
      expect(wrongDigestBuild.exitCode).not.toBe(0);
      expect(wrongDigestBuild.stderr).toMatch(/artifactDigest mismatch/i);

      // 6. Wrong source (packageId / version / exportName) rejection via CLI
      const wrongSourceCases = [
        {
          label: 'wrong-packageId',
          ref: { packageId: 'nonexistent-provider', version: '1.0.0', exportName: 'guide' },
        },
        {
          label: 'wrong-version',
          ref: { packageId: 'cli-guide-provider', version: '9.9.9', exportName: 'guide' },
        },
        {
          label: 'wrong-exportName',
          ref: { packageId: 'cli-guide-provider', version: '1.0.0', exportName: 'missing-guide' },
        },
      ];
      for (const testCase of wrongSourceCases) {
        const badSourceJson = join(rootDir, `${testCase.label}.app.json`);
        writeJson(badSourceJson, {
          schemaVersion: 1,
          id: `cli-consumer-${testCase.label}`,
          name: `CLI Consumer ${testCase.label}`,
          environment: 'local',
          domains: ['http://127.0.0.1:8787'],
          plugins: [{ id: 'cli-guide-consumer', version: '1.0.0', exports: ['shell'] }],
          publicPages: [{ path: '/learn/start', exportName: testCase.ref.exportName }],
          assembledExports: [
            {
              ...testCase.ref,
              asRole: 'public-page',
              artifactDigest: guideDigest,
            },
          ],
        });
        const badSourceBuild = await runCli('scripts/build.ts', [
          badSourceJson,
          join(rootDir, `work-${testCase.label}`),
          '--plugin',
          `cli-guide-consumer=${consumerPluginDir}`,
          '--catalog',
          dbPath,
          '--export-work-dir',
          catalogWorkDir,
        ]);
        expect(badSourceBuild.exitCode, `${testCase.label} should fail`).not.toBe(0);
        expect(badSourceBuild.stderr).toMatch(/build failed:/);
      }

      // 7. revoke-export CLI
      const revokeRes = await runCli('scripts/export-admin.ts', [
        dbPath,
        catalogWorkDir,
        'revoke-export',
        'cli-guide-provider',
        '1.0.0',
        'guide',
      ]);
      expect(revokeRes.exitCode, `revoke-export stderr: ${revokeRes.stderr}`).toBe(0);
      expect(revokeRes.stdout).toContain('revoke-export ok');
      expect(revokeRes.stdout).toContain('revoked:  true');

      const postRevokeBuild = await runCli('scripts/build.ts', [
        consumerAppJson,
        join(rootDir, 'work-post-revoke'),
        '--plugin',
        `cli-guide-consumer=${consumerPluginDir}`,
        '--catalog',
        dbPath,
        '--export-work-dir',
        catalogWorkDir,
      ]);
      expect(postRevokeBuild.exitCode).not.toBe(0);
      expect(postRevokeBuild.stderr).toMatch(/revoked/i);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
