import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { auditHandshakeNoTmpPaths } from '../scripts/check-all.mjs';
import {
  buildHandshakeDocument,
  coreHeadShaOf,
  pluginLayersExports,
  resolveMainRepoRoot,
} from '../scripts/write-core-contract-ready.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const TEMPLATE = {
  schemaVersion: 1,
  ready: true,
  generatedAt: '2026-12-03T13:10:00.000Z',
  coreRepoPath: '/opt/repos/aiapp-core',
  coreHeadSha: '0000000000000000000000000000000000000000',
  z2Commits: ['c41f1e7'],
  consumers: ['aiapp-store', 'aiapp-dsh', 'aiapp-domon', 'GitCell', 'ComfyUI'],
  exports: {
    types: ['PluginLayerContract'],
    functions: ['outdated-function'],
    constants: ['outdated-constant'],
  },
  layers: { layer1: { kind: 'layer1:static-first-screen' } },
  integrationPoints: {},
  packageExports: ['./contracts'],
  stagingTopology: {
    artifactPath: '/tmp/aiapp-6repo-sync/staging-topology.json',
    topologyDigest: 'sha256:' + '0'.repeat(64),
    repoCount: 6,
  },
  verification: { coreTestsPassed: 65, evidenceDir: '/tmp/aiapp-core-verify-evidence' },
  updatedAt: '2026-12-03T13:10:00.000Z',
};

test('buildHandshakeDocument overwrites the computed fields and templates the rest', () => {
  const now = '2027-01-05T00:00:00.000Z';
  const doc = buildHandshakeDocument(TEMPLATE, {
    now,
    coreHeadSha: 'a'.repeat(40),
    pluginLayersExports: { functions: ['parsePluginLayerContract'], constants: ['PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION'] },
    packageExports: ['.', './contracts'],
    topologyDigest: 'sha256:' + 'b'.repeat(64),
    topologyRepoCount: 6,
  });
  assert.equal(doc.coreHeadSha, 'a'.repeat(40));
  assert.equal(doc.generatedAt, now);
  assert.equal(doc.updatedAt, now);
  assert.deepEqual(doc.exports.functions, ['parsePluginLayerContract']);
  assert.deepEqual(doc.exports.constants, ['PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION']);
  assert.equal(doc.stagingTopology.topologyDigest, 'sha256:' + 'b'.repeat(64));
  assert.equal(doc.stagingTopology.repoCount, 6);
  assert.deepEqual(doc.packageExports, ['.', './contracts']);
  // Descriptive fields stay templated verbatim.
  assert.deepEqual(doc.consumers, TEMPLATE.consumers);
  assert.deepEqual(doc.z2Commits, TEMPLATE.z2Commits);
  assert.equal(doc.layers.layer1.kind, 'layer1:static-first-screen');
  // The template object is not mutated by the assembly.
  assert.equal(TEMPLATE.exports.functions[0], 'outdated-function');
  assert.equal(TEMPLATE.coreHeadSha, '0000000000000000000000000000000000000000');
});

test('the assembled document passes the handshake no-tmp-paths gate', () => {
  const doc = buildHandshakeDocument(TEMPLATE, {
    now: '2027-01-05T00:00:00.000Z',
    coreHeadSha: 'a'.repeat(40),
    pluginLayersExports: { functions: [], constants: [] },
    packageExports: ['./contracts'],
    topologyDigest: 'sha256:' + 'b'.repeat(64),
    topologyRepoCount: 6,
  });
  const audit = auditHandshakeNoTmpPaths(doc);
  assert.deepEqual(audit.violations, []);
  assert.ok(audit.allowedTmpMatches >= 1, 'the sync artifact path stays allowlisted');
});

test('pluginLayersExports splits the runtime surface by typeof', () => {
  const fake = { aFunction: () => undefined, aConstant: 42, _internal: true };
  assert.deepEqual(pluginLayersExports(fake), {
    functions: ['aFunction'],
    constants: ['aConstant'],
  });
});

test('resolveMainRepoRoot falls back to the given root outside a worktree', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aiapp-main-root-'));
  assert.equal(resolveMainRepoRoot(root), root);
});

test('coreHeadShaOf resolves a 40-hex HEAD for the canonical checkout', () => {
  const sha = coreHeadShaOf(resolveMainRepoRoot(REPO_ROOT));
  assert.match(sha, /^[0-9a-f]{40}$/);
});
