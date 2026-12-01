import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Scenario {
  /** Unique temp root under os.tmpdir(). */
  root: string;
  /** Fresh, empty build work directory (lock.json + artifacts/ appear here). */
  workDir: string;
  /** Catalog database path (does not exist until initHello creates it). */
  dbPath: string;
  /** Scenario-local copy of the declaration with domains replaced. */
  appJsonPath: string;
  /** The exact origin this scenario is allowed to use. */
  origin: string;
  port: number;
}

export interface ScenarioSource {
  /** Name fragment used in the unique temp prefix. */
  name: string;
  /** Declaration file to copy (examples/hello/app.json or the shell-only fixture). */
  fixturePath: string;
  /** Free port obtained via pickPort(). */
  port: number;
}

/**
 * Create a fresh isolated scenario: a unique temp root, an empty work dir, a
 * not-yet-existing db path, and a copy of `fixturePath` in which only the
 * `domains` field is replaced by exactly `[origin]` — every other field stays
 * as written in the source declaration.
 */
export function makeScenario(source: ScenarioSource): Scenario {
  const origin = `http://127.0.0.1:${source.port}`;
  const root = mkdtempSync(join(tmpdir(), `aiapp-f-${source.name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const parsed = JSON.parse(readFileSync(source.fixturePath, 'utf8')) as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...parsed, domains: [origin] };
  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, `${JSON.stringify(copy, null, 2)}\n`, 'utf8');
  return { root, workDir, dbPath, appJsonPath, origin, port: source.port };
}

/** Remove the whole scenario root (server must be closed first). */
export function cleanupScenario(scenario: Scenario | undefined): void {
  if (scenario) {
    rmSync(scenario.root, { recursive: true, force: true });
  }
}
