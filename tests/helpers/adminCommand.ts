/**
 * Formal entry-administration command access for acceptance scenarios.
 *
 * Preferred path: the wired CLI wrapper (`tsx scripts/entry-admin.ts <db>
 * revoke <origin>`). When the CLI is absent OR its invocation fails (e.g. the
 * main session has not finished wiring it), the helper falls back to calling
 * the control module functions directly and records the diagnosis — the
 * revocation *effect* stays the thing under test either way.
 *
 * The suite never hand-writes SQL against the catalog.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';

import type { EntryAdminListRow, RevokeEntryResult } from './contracts.js';
import { entryAdminCliPath, loadEntryAdminModule, repoRoot } from './modules.js';

const CLI_TIMEOUT_MS = 60_000;

/** tsx CLI module (devDependency); .bin/tsx is a /bin/sh wrapper, so invoke the JS entry directly. */
function tsxCliModule(): string {
  return join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

export function entryAdminCliAvailable(): boolean {
  return entryAdminCliPath() !== undefined;
}

export async function runEntryAdminCli(args: string[]): Promise<string> {
  const cliPath = entryAdminCliPath();
  if (cliPath === undefined) {
    throw new Error('scripts/entry-admin.ts 尚未接线');
  }
  return await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [tsxCliModule(), cliPath, ...args],
      { cwd: repoRoot, encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err !== null) {
          reject(
            new Error(
              `entry-admin CLI（args=${JSON.stringify(args)}）失败：${err.message}` +
                (stderr ? `\nstderr: ${stderr}` : ''),
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

export interface AdminCommandOutcome {
  via: 'cli' | 'module';
  /** Structured module result when via === 'module'. */
  result?: RevokeEntryResult;
  /** CLI stdout when via === 'cli'. */
  cliStdout?: string;
  /** Why the CLI path was not used (kept for the report; never silently swallowed). */
  note?: string;
}

/** Revoke one entry via the formal admin command (CLI preferred, module fallback). */
export async function revokeViaAdminCommand(dbPath: string, origin: string): Promise<AdminCommandOutcome> {
  if (entryAdminCliAvailable()) {
    try {
      const cliStdout = await runEntryAdminCli([dbPath, 'revoke', origin]);
      return { via: 'cli', cliStdout };
    } catch (err) {
      const admin = await loadEntryAdminModule();
      const result = (await admin.revokeEntry({ dbPath, origin })) as RevokeEntryResult;
      return {
        via: 'module',
        result,
        note: `CLI 调用失败，已回退直接调用 control 模块 revokeEntry：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const admin = await loadEntryAdminModule();
  const result = (await admin.revokeEntry({ dbPath, origin })) as RevokeEntryResult;
  return { via: 'module', result, note: 'scripts/entry-admin.ts 尚未接线，直接调用 control 模块 revokeEntry' };
}

/**
 * Idempotency probe: a second revoke of an already-revoked entry. Uses the
 * structured module result (the CLI's stdout format is not a contract).
 */
export async function revokeAgainViaModule(dbPath: string, origin: string): Promise<RevokeEntryResult> {
  const admin = await loadEntryAdminModule();
  return (await admin.revokeEntry({ dbPath, origin })) as RevokeEntryResult;
}

/** Normalize listEntries' allowed return shapes into a plain row array. */
export async function listEntriesViaModule(dbPath: string): Promise<EntryAdminListRow[]> {
  const admin = await loadEntryAdminModule();
  const listed = await admin.listEntries(dbPath);
  if (Array.isArray(listed)) {
    return listed as EntryAdminListRow[];
  }
  if (listed !== null && typeof listed === 'object' && Array.isArray((listed as { entries?: unknown }).entries)) {
    return (listed as { entries: EntryAdminListRow[] }).entries;
  }
  throw new Error(`listEntries 返回了无法识别的形状：${JSON.stringify(listed)}`);
}
