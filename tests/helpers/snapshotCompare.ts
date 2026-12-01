import { expect } from '@playwright/test';

import type { AdminSnapshot, Row } from './contracts.js';

/**
 * A column is treated as a time column when its name looks like
 * created_at / applied_at / createdAt / timestamp / time / date.
 */
export function isTimeColumn(name: string): boolean {
  return (
    /_at$/i.test(name) ||
    /At$/.test(name) ||
    /(^|_)time(stamp)?$/.test(name) ||
    /^timestamp$/.test(name) ||
    /(^|_)date$/.test(name)
  );
}

function stripTimeColumns(table: Row[]): Row[] {
  return table.map((row) => {
    const kept: Row = {};
    for (const [key, value] of Object.entries(row)) {
      if (!isTimeColumn(key)) {
        kept[key] = value;
      }
    }
    return kept;
  });
}

/**
 * Compare two admin snapshots table by table and row by row, in order.
 * Time columns (created_at and friends) are excluded from the comparison;
 * everything else must match exactly.
 */
export function snapshotCompare(actual: AdminSnapshot, expected: AdminSnapshot): void {
  const tableNames = Object.keys(expected).sort();
  expect(Object.keys(actual).sort(), 'adminReadState 返回的表集合不一致').toEqual(tableNames);
  for (const table of tableNames) {
    const actualRows = stripTimeColumns((actual[table] as Row[] | undefined) ?? []);
    const expectedRows = stripTimeColumns((expected[table] as Row[] | undefined) ?? []);
    expect(actualRows, `表 ${table} 的行不一致（已排除时间列）`).toEqual(expectedRows);
  }
}
