// Standalone DSH storage adapter plugin.
// Composes the verbatim published `official-dsh-storage@0.2.2-rc.4#storage-lib`
// export through `adapter-lib.ts` and exposes explicit host operations on
// `ctx.provide('aiappHost', { services })`.

import {
  mountOfficialStorageAdapter,
  runStorageProbe,
  runStorageRoundTrip,
  type DshAdapterContext,
} from './adapter-lib.ts';

export const name = 'dsh-storage-adapter';

interface StorageCallInput {
  unit?: unknown;
  table?: unknown;
  key?: unknown;
  value?: unknown;
}

function asNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

export function apply(ctx: DshAdapterContext): void {
  mountOfficialStorageAdapter(ctx, 'adapter-mem', (handle, storageCtx) => {
    storageCtx.provide('aiappHost', {
      services: {
        'storage-probe': async (input: unknown) => {
          const record = (input ?? {}) as StorageCallInput;
          const key = asNonEmptyString(record.key, 'probe-key');
          const value = record.value !== undefined ? record.value : { probed: true, adapter: name };
          return runStorageProbe(handle, name, key, value);
        },

        'storage-roundtrip': async (input: unknown) => {
          const record = (input ?? {}) as StorageCallInput;
          const unit = asNonEmptyString(record.unit, 'adapter_kv');
          const table = asNonEmptyString(record.table, 'records');
          const key = asNonEmptyString(record.key, 'sample-key');
          const value = record.value !== undefined ? record.value : 'stored-via-dsh-storage-adapter';
          const result = await runStorageRoundTrip(handle, { unit, table, key, value });
          return {
            ok: true,
            plugin: '@deepseek-ai/dsh-storage',
            adapter: name,
            ...result,
          };
        },
      },
    });
  });
}
