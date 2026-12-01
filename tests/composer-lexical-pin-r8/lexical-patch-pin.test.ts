import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'dsh-official-composer');
const PATCH_PATH = join(EXAMPLE_DIR, 'patches', 'lexical@0.49.0.patch');
const LOCKFILE_PATH = join(EXAMPLE_DIR, 'pnpm-lock.yaml');
const WORKSPACE_YAML_PATH = join(EXAMPLE_DIR, 'pnpm-workspace.yaml');
const APP_JSON_PATH = join(EXAMPLE_DIR, 'app.json');

const EXPECTED_PATCH_BYTES = 647960;
const EXPECTED_PATCH_GIT_BLOB_SHA1 = '9581885353570681024d139372ed6f62868afdd1';
const UPSTREAM_PATCH_HASH = '54c4413db208cf234cb68c6a837f2523d3b319aa17911f1da385af08362e1356';

function gitBlobSha1(buf: Buffer): string {
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return createHash('sha1').update(header).update(buf).digest('hex');
}

function copyLeafPackageWithoutNodeModules(destDir: string): void {
  cpSync(EXAMPLE_DIR, destDir, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(EXAMPLE_DIR.length);
      if (rel === '/node_modules' || rel.startsWith('/node_modules/')) return false;
      if (rel === '/.local' || rel.startsWith('/.local/')) return false;
      if (rel.includes('/node_modules/') || rel.endsWith('/node_modules')) return false;
      return true;
    },
  });
}

test.describe('lexical@0.49.0 patch pin (A04 Stage 1)', () => {
  test('3a: patch file bytes, Git blob SHA-1, SHA-256, and pnpm v11.3.0 lockfile patch_hash match upstream', () => {
    expect(existsSync(PATCH_PATH)).toBe(true);
    expect(existsSync(WORKSPACE_YAML_PATH)).toBe(true);
    expect(existsSync(LOCKFILE_PATH)).toBe(true);

    const patchBytes = readFileSync(PATCH_PATH);
    expect(patchBytes.length).toBe(EXPECTED_PATCH_BYTES);

    const blobSha1 = gitBlobSha1(patchBytes);
    expect(blobSha1).toBe(EXPECTED_PATCH_GIT_BLOB_SHA1);

    const cliBlobSha1 = execFileSync('git', ['hash-object', PATCH_PATH], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    expect(cliBlobSha1).toBe(EXPECTED_PATCH_GIT_BLOB_SHA1);

    const sha256 = createHash('sha256').update(patchBytes).digest('hex');
    expect(sha256).toBe(UPSTREAM_PATCH_HASH);

    const lockfile = readFileSync(LOCKFILE_PATH, 'utf8');
    expect(lockfile).toContain('patchedDependencies:');
    expect(lockfile).toContain(`lexical@0.49.0: ${UPSTREAM_PATCH_HASH}`);
    expect(lockfile).toContain(`patch_hash=${UPSTREAM_PATCH_HASH}`);

    const workspaceYaml = readFileSync(WORKSPACE_YAML_PATH, 'utf8');
    expect(workspaceYaml).toContain('lexical@0.49.0: patches/lexical@0.49.0.patch');

    console.log(
      `[3a] patch bytes=${patchBytes.length}, blobSha1=${blobSha1}, sha256=${sha256}, lockfile patch_hash=${UPSTREAM_PATCH_HASH} (matches upstream dsh-v0.2.2-rc.4)`,
    );
  });

  test('3b: installed node_modules/lexical/dist/Lexical.{dev,prod}.{js,mjs} all have the patch applied', () => {
    const lexicalDistDir = join(EXAMPLE_DIR, 'node_modules', 'lexical', 'dist');
    const devFiles = ['Lexical.dev.js', 'Lexical.dev.mjs'];
    const prodFiles = ['Lexical.prod.js', 'Lexical.prod.mjs'];

    for (const file of devFiles) {
      const content = readFileSync(join(lexicalDistDir, file), 'utf8');
      expect(content).toContain('visualViewport.pageTop - defaultView.scrollY');
      expect(content).not.toContain('const offsetTop = visualViewport.offsetTop;');
    }

    for (const file of prodFiles) {
      const content = readFileSync(join(lexicalDistDir, file), 'utf8');
      expect(content).toMatch(/\.visualViewport;if\([a-zA-Z_$][\w$]*\)\{const [a-zA-Z_$][\w$]*=[a-zA-Z_$][\w$]*\.pageTop-[a-zA-Z_$][\w$]*\.scrollY/);
      expect(content).not.toContain('const offsetTop = visualViewport.offsetTop;');
      expect(content).not.toMatch(/\.visualViewport;if\([a-zA-Z_$][\w$]*\)\{const [a-zA-Z_$][\w$]*=[a-zA-Z_$][\w$]*\.offsetTop/);
    }
  });

  test('3c: buildApp on examples/dsh-official-composer/app.json bundles patched Lexical in view JS asset', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-lexical-build-'));
    try {
      const workDir = join(tempRoot, 'work');
      const { buildApp } = (await import(
        pathToFileURL(join(REPO_ROOT, 'src', 'build', 'index.ts')).href
      )) as {
        buildApp: (opts: {
          appJsonPath: string;
          workDir: string;
          pluginDirs: Record<string, string>;
        }) => Promise<{
          lock: {
            artifacts: Array<{ role: string; digest: string; mediaType: string; byteSize: number }>;
          };
          workDir: string;
        }>;
      };

      const result = await buildApp({
        appJsonPath: APP_JSON_PATH,
        workDir,
        pluginDirs: {
          'dsh-official-composer-shell': join(EXAMPLE_DIR, 'shell'),
          'dsh-official-composer-editor': join(EXAMPLE_DIR, 'editor'),
          'dsh-official-composer-host': join(EXAMPLE_DIR, 'action'),
        },
      });

      const viewArtifact = result.lock.artifacts.find((a) => a.role.startsWith('view-module:'));
      expect(viewArtifact).toBeDefined();
      const hex = viewArtifact!.digest.replace(/^sha256:/, '');
      const assetPath = join(result.workDir, 'artifacts', hex);
      expect(existsSync(assetPath)).toBe(true);

      const viewBundle = readFileSync(assetPath, 'utf8');
      const hasDevPatch = viewBundle.includes('visualViewport.pageTop - defaultView.scrollY');
      const hasProdPatch = /\.pageTop\s*-\s*[a-zA-Z_$][\w$]*\.scrollY/.test(viewBundle);
      expect(hasDevPatch || hasProdPatch).toBe(true);
      expect(viewBundle).not.toContain('const offsetTop = visualViewport.offsetTop;');
      expect(viewBundle).not.toContain('visualViewport.offsetTop');

      const selectedBranch = hasDevPatch ? 'Lexical.dev.mjs (unminified)' : 'Lexical.prod.mjs (minified)';
      console.log(
        `[3c] buildApp bundled view asset (${viewArtifact!.role}, artifacts/${hex}) selected ${selectedBranch}`,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('3d: fresh leaf copy frozen offline install applies patch; mutated or deleted patch fails non-zero', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-lexical-frozen-'));
    try {
      // 1. Clean copy: pnpm install --frozen-lockfile --offline succeeds and applies patch
      const cleanCopy = join(tempRoot, 'clean');
      copyLeafPackageWithoutNodeModules(cleanCopy);
      const cleanRes = spawnSync('pnpm', ['--dir', cleanCopy, 'install', '--frozen-lockfile', '--offline'], {
        encoding: 'utf8',
      });
      expect(cleanRes.status, `clean install stderr: ${cleanRes.stderr}`).toBe(0);
      const installedDev = readFileSync(
        join(cleanCopy, 'node_modules', 'lexical', 'dist', 'Lexical.dev.mjs'),
        'utf8',
      );
      expect(installedDev).toContain('visualViewport.pageTop - defaultView.scrollY');
      expect(installedDev).not.toContain('const offsetTop = visualViewport.offsetTop;');

      // 2. Mutated patch: must fail non-zero and never install vanilla lexical
      const mutatedCopy = join(tempRoot, 'mutated');
      copyLeafPackageWithoutNodeModules(mutatedCopy);
      const mutatedPatchPath = join(mutatedCopy, 'patches', 'lexical@0.49.0.patch');
      writeFileSync(mutatedPatchPath, `${readFileSync(mutatedPatchPath, 'utf8')}\n# mutated\n`, 'utf8');
      const mutatedRes = spawnSync('pnpm', ['--dir', mutatedCopy, 'install', '--frozen-lockfile', '--offline'], {
        encoding: 'utf8',
      });
      expect(mutatedRes.status).not.toBe(0);
      expect(existsSync(join(mutatedCopy, 'node_modules', 'lexical', 'dist', 'Lexical.dev.mjs'))).toBe(false);

      // 3. Deleted patch: must fail non-zero and never install vanilla lexical
      const deletedCopy = join(tempRoot, 'deleted');
      copyLeafPackageWithoutNodeModules(deletedCopy);
      unlinkSync(join(deletedCopy, 'patches', 'lexical@0.49.0.patch'));
      const deletedRes = spawnSync('pnpm', ['--dir', deletedCopy, 'install', '--frozen-lockfile', '--offline'], {
        encoding: 'utf8',
      });
      expect(deletedRes.status).not.toBe(0);
      expect(existsSync(join(deletedCopy, 'node_modules', 'lexical', 'dist', 'Lexical.dev.mjs'))).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('3e: controlled geometric assertion for visualViewport.pageTop - defaultView.scrollY (NOT mobile human soft-keyboard verification)', () => {
    // Controlled geometric verification only — does NOT prove real mobile OS soft-keyboard behavior.
    const computePatchedViewportBounds = (
      visualViewport: { pageTop: number; height: number } | null,
      defaultView: { scrollY: number; innerHeight: number },
    ): { offsetTop: number; offsetBottom: number } => {
      if (visualViewport !== null) {
        const offsetTop = visualViewport.pageTop - defaultView.scrollY;
        return { offsetTop, offsetBottom: offsetTop + visualViewport.height };
      }
      return { offsetTop: 0, offsetBottom: defaultView.innerHeight };
    };

    // Case 1: layout and visual viewports aligned at scrollY=120, pageTop=120
    expect(computePatchedViewportBounds({ pageTop: 120, height: 420 }, { scrollY: 120, innerHeight: 844 })).toEqual({
      offsetTop: 0,
      offsetBottom: 420,
    });

    // Case 2: visual viewport panned down 80px below layout scrollY (pageTop=200, scrollY=120)
    // In layout-viewport-relative DOM rect coordinates, visible top is 200 - 120 = 80px.
    expect(computePatchedViewportBounds({ pageTop: 200, height: 420 }, { scrollY: 120, innerHeight: 844 })).toEqual({
      offsetTop: 80,
      offsetBottom: 500,
    });

    // Case 3: null visualViewport fallback
    expect(computePatchedViewportBounds(null, { scrollY: 120, innerHeight: 844 })).toEqual({
      offsetTop: 0,
      offsetBottom: 844,
    });
  });
});
