/**
 * Shared stats-over-HTTP observation helpers (black-box: everything is read
 * from the public GET /_aiapp/stats endpoint).
 */
import { expect, type APIRequestContext } from '@playwright/test';

import type { HostLastDispatch, Row, ServerStats } from './contracts.js';

/** Numeric kernel counters exposed by GET /_aiapp/stats. */
export const STATS_KEYS = [
  'requests',
  'entryChecks',
  'entryOk',
  'notFound',
  'revoked',
  'unavailable',
  'hostModuleLoads',
  'hostDispatches',
] as const;

export async function fetchStatsJson(base: string, request: APIRequestContext): Promise<Row> {
  const response = await request.get(`${base}/_aiapp/stats`);
  expect(response.status(), 'GET /_aiapp/stats 应为 200').toBe(200);
  return (await response.json()) as Row;
}

export function expectStatsShape(stats: Row): void {
  for (const key of STATS_KEYS) {
    expect(stats, `/_aiapp/stats 缺少字段 ${key}`).toHaveProperty(key);
    expect(typeof stats[key], `/_aiapp/stats.${key} 应为数字`).toBe('number');
  }
  expect(stats, '/_aiapp/stats 缺少字段 hostLastDispatch').toHaveProperty('hostLastDispatch');
}

/**
 * Check the hostLastDispatch field of a stats payload. Pass `expected` to
 * assert a fully-formed dispatch record (runtime marker, service, status and
 * a response snippet that contains `snippetContains`).
 */
export function expectHostLastDispatch(
  stats: Row,
  expected?: { service?: string; status?: number; runtime?: string; snippetContains?: string },
): HostLastDispatch | null {
  expect(stats, '/_aiapp/stats 缺少字段 hostLastDispatch').toHaveProperty('hostLastDispatch');
  const last = stats['hostLastDispatch'] as HostLastDispatch | null;
  if (expected === undefined) {
    return last;
  }
  expect(last, 'hostLastDispatch 应已记录最近一次宿主派发').toBeTruthy();
  expect(last!.runtime, 'hostLastDispatch.runtime 应为 workerd（真实动态 Worker 路径）').toBe(
    expected.runtime ?? 'workerd',
  );
  if (expected.service !== undefined) {
    expect(last!.service, 'hostLastDispatch.service 应为本次派发的服务名').toBe(expected.service);
  }
  if (expected.status !== undefined) {
    expect(last!.status, 'hostLastDispatch.status 应为本次派发的 HTTP 状态').toBe(expected.status);
  }
  if (expected.snippetContains !== undefined) {
    expect(
      String(last!.responseSnippet),
      `hostLastDispatch.responseSnippet 应包含宿主响应片段 "${expected.snippetContains}"`,
    ).toContain(expected.snippetContains);
  }
  return last;
}

/** Exact-equality helper between the HTTP stats view and server.stats(). */
export function expectStatsFieldsMatch(live: ServerStats, httpStats: Row): void {
  for (const key of STATS_KEYS) {
    expect(live[key], `stats().${key} 与 /_aiapp/stats 的值不一致`).toBe(httpStats[key]);
  }
  expect(live.hostLastDispatch, 'stats().hostLastDispatch 与 /_aiapp/stats 的值不一致').toEqual(
    httpStats['hostLastDispatch'],
  );
}
