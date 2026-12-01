/**
 * Formal release-administration CLI access for acceptance scenarios.
 *
 * All release rollouts and rollbacks in Scenario 5 go through the formal
 * control-plane CLI (`tsx scripts/release-admin.ts`), never hand-written SQL.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';

import { releaseAdminCliPath, repoRoot } from './modules.js';

const CLI_TIMEOUT_MS = 60_000;

function tsxCliModule(): string {
  return join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

export async function runReleaseAdminCli(args: string[]): Promise<string> {
  const cliPath = releaseAdminCliPath();
  return await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [tsxCliModule(), cliPath, ...args],
      { cwd: repoRoot, encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err !== null) {
          reject(
            new Error(
              `release-admin CLI（args=${JSON.stringify(args)}）失败：${err.message}` +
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

export interface CliPrepareResult {
  targetReleaseId: string;
  expectedReleaseGeneration: number;
  stdout: string;
}

export interface CliActivateResult {
  activeReleaseId: string;
  releaseGeneration: number;
  stdout: string;
}

export interface CliStatusResult {
  activeReleaseId: string | null;
  releaseGeneration: number;
  stdout: string;
}

export async function cliStatus(
  dbPath: string,
  workDir: string,
  appId: string,
  env = 'local',
): Promise<CliStatusResult> {
  const stdout = await runReleaseAdminCli([dbPath, workDir, 'status', '--app', appId, '--env', env]);
  const activeMatch = /^\s*activeReleaseId:\s+(\S+)/m.exec(stdout);
  const genMatch = /^\s*releaseGeneration:\s+(\d+)/m.exec(stdout);
  if (!activeMatch || !genMatch) {
    throw new Error(`无法解析 release-admin status 输出：\n${stdout}`);
  }
  const activeRaw = activeMatch[1]!;
  return {
    activeReleaseId: activeRaw === '(none)' ? null : activeRaw,
    releaseGeneration: Number(genMatch[1]!),
    stdout,
  };
}

export async function cliPrepare(
  dbPath: string,
  workDir: string,
  appId: string,
  targetReleaseId?: string,
  env = 'local',
): Promise<CliPrepareResult> {
  const args = [dbPath, workDir, 'prepare', '--app', appId, '--env', env];
  if (targetReleaseId !== undefined) {
    args.push(targetReleaseId);
  }
  const stdout = await runReleaseAdminCli(args);
  const targetMatch = /^\s*targetReleaseId:\s+(\S+)/m.exec(stdout);
  const genMatch = /^\s*expectedReleaseGeneration:\s+(\d+)/m.exec(stdout);
  if (!targetMatch || !genMatch) {
    throw new Error(`无法解析 release-admin prepare 输出：\n${stdout}`);
  }
  return {
    targetReleaseId: targetMatch[1]!,
    expectedReleaseGeneration: Number(genMatch[1]!),
    stdout,
  };
}

export async function cliActivate(
  dbPath: string,
  workDir: string,
  appId: string,
  targetReleaseId: string,
  expectedReleaseGeneration: number,
  env = 'local',
): Promise<CliActivateResult> {
  const stdout = await runReleaseAdminCli([
    dbPath,
    workDir,
    'activate',
    targetReleaseId,
    '--app',
    appId,
    '--env',
    env,
    '--expect-gen',
    String(expectedReleaseGeneration),
  ]);
  const activeMatch = /^\s*activeReleaseId:\s+(\S+)/m.exec(stdout);
  const genMatch = /^\s*releaseGeneration:\s+(\d+)/m.exec(stdout);
  if (!activeMatch || !genMatch) {
    throw new Error(`无法解析 release-admin activate 输出：\n${stdout}`);
  }
  return {
    activeReleaseId: activeMatch[1]!,
    releaseGeneration: Number(genMatch[1]!),
    stdout,
  };
}

export async function cliPrepareAndActivate(
  dbPath: string,
  workDir: string,
  appId: string,
  targetReleaseId: string,
  env = 'local',
): Promise<CliActivateResult> {
  const prep = await cliPrepare(dbPath, workDir, appId, targetReleaseId, env);
  if (prep.targetReleaseId !== targetReleaseId) {
    throw new Error(`prepare 返回的 targetReleaseId (${prep.targetReleaseId}) 与预期 (${targetReleaseId}) 不一致`);
  }
  return await cliActivate(dbPath, workDir, appId, targetReleaseId, prep.expectedReleaseGeneration, env);
}
