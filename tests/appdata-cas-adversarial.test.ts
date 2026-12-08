import { expect, test } from '@playwright/test';

import { createD1AppDataHostStore, openAppDataHostScope, type AppDataD1Database } from '../src/control/appdata-host.js';
import { ContractError } from '../src/contracts/errors.js';

test('openD1Scope converges idempotently on concurrent INSERT OR IGNORE race and enforces declaration parity', () => {
  let nsRow: Record<string, unknown> | undefined;
  let getCalls = 0;

  const db: AppDataD1Database = {
    prepare(sql: string) {
      return {
        all() {
          return [];
        },
        get() {
          if (sql.includes('FROM appdata_namespaces')) {
            getCalls += 1;
            if (getCalls === 1) return undefined;
            return nsRow;
          }
          if (sql.includes('FROM appdata_entries')) {
            return { value_json: '{"ok":true}', byte_size: 11, expires_at: null };
          }
          return undefined;
        },
        run(...params: unknown[]) {
          if (sql.includes('INSERT OR IGNORE INTO appdata_namespaces')) {
            // Simulate concurrent winner already inserting a different quota
            nsRow = {
              max_total_bytes: 2048,
              max_value_bytes: 512,
              max_entries: 16,
              default_ttl_seconds: params[5] ?? null,
              max_ttl_seconds: params[6] ?? null,
            };
            return { changes: 0 };
          }
          if (sql.includes('DELETE FROM appdata_entries')) {
            return { changes: 0 };
          }
          return { changes: 1 };
        },
      };
    },
  };

  const store = createD1AppDataHostStore(db);
  expect(() =>
    openAppDataHostScope(store, {
      appId: 'app-cas',
      userId: 'user-1',
      quota: { maxTotalBytes: 4096, maxValueBytes: 512, maxEntries: 16 },
    }),
  ).toThrow(ContractError);

  getCalls = 0;
  const scope = openAppDataHostScope(store, {
    appId: 'app-cas',
    userId: 'user-1',
    quota: { maxTotalBytes: 2048, maxValueBytes: 512, maxEntries: 16 },
  });
  expect(scope.delete('key-1')).toBe(false);
});
