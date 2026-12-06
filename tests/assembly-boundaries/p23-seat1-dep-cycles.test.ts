// P23 Seat 1 — Face A: assembly-time plugin export-dependency graph cycle
// detection. Cycles (self, mutual, long) fail closed naming the deterministic
// cycle path; deep chains hit an explicit assembly depth limit instead of the
// call stack; the walk is iterative so graph scale cannot blow the stack.
import { expect, test } from '@playwright/test';

import { resolvePluginExportDependencies } from '../../src/build/packaging.js';
import { digestOf } from '../../src/contracts/hash.js';
import { ContractError } from '../../src/contracts/errors.js';
import type { ExportDependencyDecl, PublishedExportInput } from '../../src/contracts/index.js';

const ROOT_ID = '@p23/root';
const ROOT_VERSION = '1.0.0';
const ROOT_EXPORT = 'view';
const DEPTH_LIMIT = 64;

interface GraphSpec {
  readonly nodeCount: number;
  readonly cycle: boolean;
}

interface BuiltGraph {
  readonly declaredDependencies: readonly ExportDependencyDecl[];
  readonly publishedMap: ReadonlyMap<string, PublishedExportInput>;
}

function nodeId(index: number): string {
  return `@p23/node-${String(index).padStart(5, '0')}`;
}

function publishedStub(
  packageId: string,
  source: string,
  dependencies: readonly ExportDependencyDecl[],
): [string, PublishedExportInput] {
  const bytes = Buffer.from(source, 'utf8');
  return [
    `${packageId}@1.0.0#lib`,
    {
      sourceKind: 'local',
      packageId,
      version: '1.0.0',
      exportName: 'lib',
      exportKind: 'library',
      interfaceVersion: null,
      artifactDigest: digestOf(bytes),
      mediaType: 'text/javascript',
      byteSize: bytes.byteLength,
      dependencies: [...dependencies],
      bytes,
    },
  ];
}

function buildGraph(spec: GraphSpec): BuiltGraph {
  const publishedMap = new Map<string, PublishedExportInput>();
  for (let i = 0; i < spec.nodeCount; i += 1) {
    const deps: ExportDependencyDecl[] = [];
    const hasNext = i + 1 < spec.nodeCount;
    if (hasNext) {
      deps.push({ packageId: nodeId(i + 1), version: '1.0.0', exportName: 'lib' });
    } else if (spec.cycle) {
      deps.push({ packageId: nodeId(0), version: '1.0.0', exportName: 'lib' });
    }
    publishedMap.set(...publishedStub(nodeId(i), `export const n${String(i)} = ${String(i)};\n`, deps));
  }
  return {
    declaredDependencies: [
      { packageId: nodeId(0), version: '1.0.0', exportName: 'lib' },
    ],
    publishedMap,
  };
}

function resolveRoot(graph: BuiltGraph): ReturnType<typeof resolvePluginExportDependencies> {
  return resolvePluginExportDependencies({
    rootPackageId: ROOT_ID,
    rootVersion: ROOT_VERSION,
    rootExportName: ROOT_EXPORT,
    declaredDependencies: graph.declaredDependencies,
    publishedMap: graph.publishedMap,
  });
}

function selfLoopGraph(): BuiltGraph {
  const selfId = '@p23/self';
  const dep: ExportDependencyDecl = { packageId: selfId, version: '1.0.0', exportName: 'lib' };
  return {
    declaredDependencies: [dep],
    publishedMap: new Map<string, PublishedExportInput>([
      publishedStub(selfId, 'export const s = 1;\n', [dep]),
    ]),
  };
}

test.describe('P23-A: assembly-time export-dependency graph cycle detection', () => {
  test('self-loop fails closed naming the exact cycle path', () => {
    expect(() => resolveRoot(selfLoopGraph())).toThrow(
      new RegExp(
        `circular dependency detected \\(${ROOT_ID}@${ROOT_VERSION}#${ROOT_EXPORT} -> ` +
          `@p23/self@1\\.0\\.0#lib -> @p23/self@1\\.0\\.0#lib\\)`,
      ),
    );
    try {
      resolveRoot(selfLoopGraph());
      throw new Error('expected the self-loop to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
    }
  });

  test('mutual cycle fails closed naming the full path root -> a -> b -> a', () => {
    const aId = '@p23/mut-a';
    const bId = '@p23/mut-b';
    const depA: ExportDependencyDecl = { packageId: aId, version: '1.0.0', exportName: 'lib' };
    const depB: ExportDependencyDecl = { packageId: bId, version: '1.0.0', exportName: 'lib' };
    const graph: BuiltGraph = {
      declaredDependencies: [depA],
      publishedMap: new Map<string, PublishedExportInput>([
        publishedStub(aId, 'export const a = 1;\n', [depB]),
        publishedStub(bId, 'export const b = 2;\n', [depA]),
      ]),
    };
    expect(() => resolveRoot(graph)).toThrow(
      new RegExp(
        `circular dependency detected \\(${ROOT_ID}@${ROOT_VERSION}#${ROOT_EXPORT} -> ` +
          `${aId}@1\\.0\\.0#lib -> ${bId}@1\\.0\\.0#lib -> ${aId}@1\\.0\\.0#lib\\)`,
      ),
    );
  });

  test('long cycle within the depth cap (60 nodes) names the exact full cycle path', () => {
    const graph = buildGraph({ nodeCount: 60, cycle: true });
    const expectedCycle =
      `${ROOT_ID}@${ROOT_VERSION}#${ROOT_EXPORT} -> ${nodeId(0)}@1.0.0#lib -> ` +
      [...Array.from({ length: 59 }, (_, i) => `${nodeId(i + 1)}@1.0.0#lib`)].join(' -> ') +
      ` -> ${nodeId(0)}@1.0.0#lib)`;
    try {
      resolveRoot(graph);
      throw new Error('expected the long cycle to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      const message = (err as Error).message;
      expect(message).toContain('circular dependency detected (');
      expect(message).toContain(expectedCycle);
    }
  });

  test('a cycle longer than the depth cap (50,000 nodes) is refused by the depth gate, not a stack crash', () => {
    const graph = buildGraph({ nodeCount: 50_000, cycle: true });
    const expectedPrefix = `${ROOT_ID}@${ROOT_VERSION}#${ROOT_EXPORT} -> ${nodeId(0)}@1.0.0#lib`;
    try {
      resolveRoot(graph);
      throw new Error('expected the over-cap cycle to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      const message = (err as Error).message;
      expect(message).toContain(
        `export dependency graph depth ${String(DEPTH_LIMIT + 1)} exceeds the assembly depth limit ${String(DEPTH_LIMIT)}`,
      );
      expect(message).toContain(`(chain: ${expectedPrefix}`);
    }
  });

  test('deep acyclic chain (50,000 nodes) hits the assembly depth limit, not the call stack', () => {
    const graph = buildGraph({ nodeCount: 50_000, cycle: false });
    try {
      resolveRoot(graph);
      throw new Error('expected the deep chain to be refused at the depth limit');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      const message = (err as Error).message;
      expect(message).toContain(
        `export dependency graph depth ${String(DEPTH_LIMIT + 1)} exceeds the assembly depth limit ${String(DEPTH_LIMIT)}`,
      );
    }
  });

  test('depth boundary: a 63-node chain (path depth 64) resolves; a 64-node chain (path depth 65) is refused', () => {
    const atLimit = buildGraph({ nodeCount: DEPTH_LIMIT - 1, cycle: false });
    const resolvedAtLimit = resolveRoot(atLimit);
    expect(resolvedAtLimit.locked).toHaveLength(DEPTH_LIMIT - 1);
    expect(resolvedAtLimit.locked[0]?.packageId).toBe(nodeId(0));
    expect(resolvedAtLimit.locked[DEPTH_LIMIT - 2]?.packageId).toBe(nodeId(DEPTH_LIMIT - 2));

    const overLimit = buildGraph({ nodeCount: DEPTH_LIMIT, cycle: false });
    expect(() => resolveRoot(overLimit)).toThrow(
      new RegExp(`depth ${String(DEPTH_LIMIT + 1)} exceeds the assembly depth limit ${String(DEPTH_LIMIT)}`),
    );
  });

  test('wide acyclic graph (branch fan-out at bounded depth) resolves with deterministic locked order', () => {
    const fanOut = 400;
    const leavesPerBranch = 40;
    const publishedMap = new Map<string, PublishedExportInput>();
    const declaredDependencies: ExportDependencyDecl[] = [];
    const leafDeps: ExportDependencyDecl[] = [];
    for (let leaf = 0; leaf < leavesPerBranch; leaf += 1) {
      const leafId = `@p23/leaf-${String(leaf).padStart(3, '0')}`;
      publishedMap.set(
        ...publishedStub(leafId, `export const leaf = ${String(leaf)};\n`, []),
      );
      leafDeps.push({ packageId: leafId, version: '1.0.0', exportName: 'lib' });
    }
    for (let branch = 0; branch < fanOut; branch += 1) {
      const branchId = `@p23/branch-${String(branch).padStart(3, '0')}`;
      publishedMap.set(
        ...publishedStub(branchId, `export const branch = ${String(branch)};\n`, leafDeps),
      );
      declaredDependencies.push({ packageId: branchId, version: '1.0.0', exportName: 'lib' });
    }
    const resolved = resolveRoot({ declaredDependencies, publishedMap });
    expect(resolved.locked).toHaveLength(fanOut + leavesPerBranch);
    const packageIds = resolved.locked.map((entry) => entry.packageId);
    expect([...packageIds].sort()).toEqual(packageIds);
    expect(
      resolved.locked.filter((entry) => entry.packageId.startsWith('@p23/leaf-')).every((entry) => !entry.direct),
    ).toBe(true);
  });
});
