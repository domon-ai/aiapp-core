import { test, expect } from '@playwright/test';
import { createInMemoryAppDataHostStore, openAppDataHostScope } from '../src/control/appdata-host.js';
import { ContractError } from '../src/contracts/index.js';

test('appdata-host rejects ttlSeconds and defaultTtlSeconds that overflow Number.MAX_SAFE_INTEGER', () => {
  const store = createInMemoryAppDataHostStore({ now: () => 1_700_000_000 });
  const scope = openAppDataHostScope(store, {
    appId: 'app-1',
    userId: 'user-1',
    quota: { maxTotalBytes: 4096, maxValueBytes: 1024, maxEntries: 10 },
    ttl: { defaultTtlSeconds: 60, maxTtlSeconds: Number.MAX_SAFE_INTEGER },
  });

  expect(() => scope.set('k', 'v', Number.MAX_SAFE_INTEGER)).toThrow(ContractError);
  expect(scope.get('k')).toBeUndefined();

  const overflowDefault = openAppDataHostScope(store, {
    appId: 'app-2',
    userId: 'user-1',
    quota: { maxTotalBytes: 4096, maxValueBytes: 1024, maxEntries: 10 },
    ttl: { defaultTtlSeconds: Number.MAX_SAFE_INTEGER, maxTtlSeconds: Number.MAX_SAFE_INTEGER },
  });
  expect(() => overflowDefault.set('k', 'v')).toThrow(ContractError);
});
