import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertArtifactTreeHygiene } from '../../src/build/artifact-hygiene.js';
import { buildApp } from '../../src/build/index.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return parsed;
}

function rewriteAppConfig(
  srcPath: string,
  dstPath: string,
  overrides: Record<string, unknown>,
): void {
  const base = parseJsonRecord(readFileSync(srcPath, 'utf8'), srcPath);
  writeFileSync(dstPath, `${JSON.stringify({ ...base, ...overrides }, null, 2)}\n`, 'utf8');
}

test.describe('Epoch 2 Wave 19: all standalone examples build determinism and artifact hygiene audit', () => {
  test('hello, public-detail, public-guide, react-first-screen, and scoped-host-lifecycle build deterministically with zero hygiene violations', async () => {
    const scratch = createScratchDir('ep2-w19-examples-audit-');
    const targets: ReadonlyArray<{
      name: string;
      appJsonPath: string;
      pluginDirs: Record<string, string>;
    }> = [
      {
        name: 'hello',
        appJsonPath: join(REPO_ROOT, 'examples', 'hello', 'app.json'),
        pluginDirs: { 'hello-plugin': join(REPO_ROOT, 'examples', 'hello', 'plugin') },
      },
      {
        name: 'public-detail',
        appJsonPath: join(REPO_ROOT, 'examples', 'public-detail', 'app.json'),
        pluginDirs: { 'pd-plugin': join(REPO_ROOT, 'examples', 'public-detail', 'plugin') },
      },
      {
        name: 'public-guide',
        appJsonPath: join(REPO_ROOT, 'examples', 'public-guide', 'app.json'),
        pluginDirs: { 'public-guide-plugin': join(REPO_ROOT, 'examples', 'public-guide', 'plugin') },
      },
      {
        name: 'react-first-screen',
        appJsonPath: join(REPO_ROOT, 'examples', 'react-first-screen', 'app.json'),
        pluginDirs: {
          'react-first-screen-shell': join(REPO_ROOT, 'examples', 'react-first-screen', 'shell'),
          'react-first-screen-client': join(REPO_ROOT, 'examples', 'react-first-screen', 'client'),
          'react-first-screen-deferred': join(REPO_ROOT, 'examples', 'react-first-screen', 'deferred'),
          'react-first-screen-host': join(REPO_ROOT, 'examples', 'react-first-screen', 'host'),
        },
      },
      {
        name: 'scoped-host-lifecycle',
        appJsonPath: join(REPO_ROOT, 'examples', 'scoped-host-lifecycle', 'app.json'),
        pluginDirs: {
          'scoped-host-lifecycle-ui': join(REPO_ROOT, 'examples', 'scoped-host-lifecycle', 'app'),
          'scoped-host-lifecycle-host': join(REPO_ROOT, 'examples', 'scoped-host-lifecycle', 'host'),
        },
      },
    ];

    for (const target of targets) {
      const stagedAppJson = join(scratch, `${target.name}.app.json`);
      rewriteAppConfig(target.appJsonPath, stagedAppJson, {
        domains: ['http://127.0.0.1:19716'],
      });
      const workDirA = join(scratch, `${target.name}-a`);
      const workDirB = join(scratch, `${target.name}-b`);

      const buildA = await buildApp({
        appJsonPath: stagedAppJson,
        workDir: workDirA,
        pluginDirs: target.pluginDirs,
      });
      const buildB = await buildApp({
        appJsonPath: stagedAppJson,
        workDir: workDirB,
        pluginDirs: target.pluginDirs,
      });

      expect(buildA.releaseId, `${target.name} releaseId determinism`).toBe(buildB.releaseId);
      expect(buildA.lock.artifacts, `${target.name} artifacts determinism`).toEqual(
        buildB.lock.artifacts,
      );
      expect(
        assertArtifactTreeHygiene({ rootDir: join(workDirA, 'artifacts') }).violations,
        `${target.name} workDirA hygiene`,
      ).toEqual([]);
      expect(
        assertArtifactTreeHygiene({ rootDir: join(workDirB, 'artifacts') }).violations,
        `${target.name} workDirB hygiene`,
      ).toEqual([]);
    }
  });
});
