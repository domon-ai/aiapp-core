import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { releasePorts } from './pickPort.js';

export interface Scenario {
  /** Unique temp root under os.tmpdir(). */
  root: string;
  /** Fresh, empty build work directory (lock.json + artifacts/ appear here). */
  workDir: string;
  /** Catalog database path (does not exist until initHello creates it). */
  dbPath: string;
  /** Scenario-local copy of the declaration with domains replaced. */
  appJsonPath: string;
  /** Every origin this scenario is allowed to use, in declaration order. */
  origins: string[];
  /** The first (canonical) origin: origins[0]. */
  origin: string;
  /** The scenario ports, in declaration order. */
  ports: number[];
  /** The first (canonical) port: ports[0]. */
  port: number;
}

export interface ScenarioSource {
  /** Name fragment used in the unique temp prefix. */
  name: string;
  /** Declaration file to copy (examples/hello/app.json or the shell-only fixture). */
  fixturePath: string;
  /** Free ports obtained via pickPort(); one entry origin per port. */
  ports: number[];
}

/**
 * Create a fresh isolated scenario: a unique temp root, an empty work dir, a
 * not-yet-existing db path, and a copy of `fixturePath` in which the whole
 * `domains` field is replaced by exactly the scenario origin list
 * (`["http://127.0.0.1:<p0>", ...]`, one per requested port, in order) —
 * every other field stays as written in the source declaration. Single-port
 scenarios therefore behave exactly like the round-1 ones.
 */
export function makeScenario(source: ScenarioSource): Scenario {
  if (source.ports.length === 0 || source.ports.some((port) => !Number.isInteger(port) || port <= 0)) {
    throw new Error(`makeScenario: ports 必须为非空正整数端口数组，实际：${JSON.stringify(source.ports)}`);
  }
  const origins = source.ports.map((port) => `http://127.0.0.1:${port}`);
  const root = mkdtempSync(join(tmpdir(), `aiapp-f-${source.name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const parsed = JSON.parse(readFileSync(source.fixturePath, 'utf8')) as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...parsed, domains: [...origins] };
  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, `${JSON.stringify(copy, null, 2)}\n`, 'utf8');
  return {
    root,
    workDir,
    dbPath,
    appJsonPath,
    origins,
    origin: origins[0]!,
    ports: [...source.ports],
    port: source.ports[0]!,
  };
}

/** Remove the whole scenario root (servers must be closed first). */
export function cleanupScenario(scenario: Scenario | undefined): void {
  if (scenario) {
    releasePorts(scenario.ports);
    rmSync(scenario.root, { recursive: true, force: true });
  }
}
