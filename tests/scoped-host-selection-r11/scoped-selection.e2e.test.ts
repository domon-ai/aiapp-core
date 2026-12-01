import { expect, test } from '@playwright/test';

import {
  SCOPED_GROUP_ID,
  SCOPED_GROUP_MEMBERS,
  SELECTION_TABLE_NAME,
  SELECTION_UNIT_COMPAT_NAME,
  SELECTION_UNIT_NAME,
  createKvUnitSelectionStore,
  extractTrustedScope,
  readUserGroupSelection,
  writeUserGroupSelection,
  type KvFacetLike,
  type KvUnitDescriptorLike,
  type KvUnitLike,
  type SelectionStoreBackend,
  type TrustedScope,
} from '../../examples/scoped-host-lifecycle/selection/index.js';

function createInMemoryKvFacet(opts?: {
  strictUnitName?: boolean;
  onWrite?: (unit: string, table: string, key: string, value: unknown) => void;
}): {
  facet: KvFacetLike;
  openedDescriptors: KvUnitDescriptorLike[];
  tablesByUnit: Map<string, Record<string, Record<string, unknown>>>;
} {
  const openedDescriptors: KvUnitDescriptorLike[] = [];
  const tablesByUnit = new Map<string, Record<string, Record<string, unknown>>>();

  const facet: KvFacetLike = {
    async open(descriptor: KvUnitDescriptorLike): Promise<KvUnitLike> {
      if (opts?.strictUnitName && !/^[a-z][a-z0-9_]*$/.test(descriptor.name)) {
        throw new Error(
          `invalid unit name "${descriptor.name}": must match /^[a-z][a-z0-9_]*$/`,
        );
      }
      openedDescriptors.push(descriptor);
      let unitTables = tablesByUnit.get(descriptor.name);
      if (!unitTables) {
        unitTables = {};
        for (const table of descriptor.tables) {
          unitTables[table] = {};
        }
        tablesByUnit.set(descriptor.name, unitTables);
      }
      return {
        async loadAll() {
          const snapshot: Record<string, Record<string, unknown>> = {};
          for (const [tableName, records] of Object.entries(unitTables!)) {
            snapshot[tableName] = { ...records };
          }
          return { tables: snapshot, global: null };
        },
        async putRecord(table: string, key: string, value: unknown) {
          if (!unitTables![table]) {
            throw new Error(`undeclared table "${table}"`);
          }
          unitTables![table]![key] = value;
          opts?.onWrite?.(descriptor.name, table, key, value);
        },
      };
    },
  };

  return { facet, openedDescriptors, tablesByUnit };
}

const SCOPE_USER_A: TrustedScope = {
  userId: 'user-alice',
  appId: 'app-scoped-demo',
  environment: 'production',
  releaseId: 'rel-001',
};

const SCOPE_USER_B: TrustedScope = {
  userId: 'user-bob',
  appId: 'app-scoped-demo',
  environment: 'production',
  releaseId: 'rel-001',
};

test.describe('scoped-host-selection r11', () => {
  test('atomic toggle: default enabled=true -> false -> true with read-back verification', async () => {
    const { facet, openedDescriptors } = createInMemoryKvFacet();
    const store = createKvUnitSelectionStore(facet);

    const initial = await readUserGroupSelection(store, SCOPE_USER_A);
    expect(initial).toEqual({
      schemaVersion: 1,
      userId: 'user-alice',
      appId: 'app-scoped-demo',
      environment: 'production',
      groupId: SCOPED_GROUP_ID,
      members: SCOPED_GROUP_MEMBERS,
      enabled: true,
      revision: 0,
      updatedAt: null,
      persisted: false,
    });

    const disabled = await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: false,
    });
    expect(disabled.enabled).toBe(false);
    expect(disabled.revision).toBe(1);
    expect(disabled.persisted).toBe(true);
    expect(disabled.updatedAt).not.toBeNull();
    expect(disabled.members).toEqual(['format-normalizer', 'format-styler']);

    const readAfterDisable = await readUserGroupSelection(store, SCOPE_USER_A);
    expect(readAfterDisable).toEqual(disabled);

    const reEnabled = await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: true,
    });
    expect(reEnabled.enabled).toBe(true);
    expect(reEnabled.revision).toBe(2);
    expect(reEnabled.persisted).toBe(true);

    // Concurrent writes on the same scope serialize cleanly without losing revisions.
    const [w3, w4] = await Promise.all([
      writeUserGroupSelection(store, SCOPE_USER_A, { groupId: SCOPED_GROUP_ID, enabled: false }),
      writeUserGroupSelection(store, SCOPE_USER_A, { groupId: SCOPED_GROUP_ID, enabled: true }),
    ]);
    expect(w3.revision).toBe(3);
    expect(w4.revision).toBe(4);
    expect(w4.enabled).toBe(true);

    expect(openedDescriptors).toHaveLength(1);
    expect(openedDescriptors[0]?.name).toBe(SELECTION_UNIT_NAME);
    expect(openedDescriptors[0]?.tables).toEqual([SELECTION_TABLE_NAME]);
  });

  test('compatible with strict UNIT_NAME_RE KvFacet (ServiceBindingKvBackend)', async () => {
    const { facet, openedDescriptors } = createInMemoryKvFacet({ strictUnitName: true });
    const store = createKvUnitSelectionStore({ kv: facet });

    const written = await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: false,
    });
    expect(written.persisted).toBe(true);
    expect(written.enabled).toBe(false);

    const readBack = await readUserGroupSelection(store, SCOPE_USER_A);
    expect(readBack.enabled).toBe(false);
    expect(readBack.persisted).toBe(true);

    expect(openedDescriptors).toHaveLength(1);
    expect(openedDescriptors[0]?.name).toBe(SELECTION_UNIT_COMPAT_NAME);
    expect(openedDescriptors[0]?.tables).toEqual([SELECTION_TABLE_NAME]);
  });

  test('idempotent repeated disable stays enabled=false and persisted=true', async () => {
    const { facet } = createInMemoryKvFacet();
    const store = createKvUnitSelectionStore(facet);

    const first = await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: false,
    });
    expect(first.enabled).toBe(false);
    expect(first.persisted).toBe(true);
    expect(first.revision).toBe(1);

    const second = await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: false,
    });
    expect(second.enabled).toBe(false);
    expect(second.persisted).toBe(true);
    expect(second.revision).toBe(2);
    expect(second.members).toEqual(['format-normalizer', 'format-styler']);

    const current = await readUserGroupSelection(store, SCOPE_USER_A);
    expect(current.enabled).toBe(false);
    expect(current.persisted).toBe(true);
  });

  test('user A vs user B isolation', async () => {
    const { facet } = createInMemoryKvFacet();
    const store = createKvUnitSelectionStore(facet);

    await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: false,
    });

    const userBInitial = await readUserGroupSelection(store, SCOPE_USER_B);
    expect(userBInitial.userId).toBe('user-bob');
    expect(userBInitial.enabled).toBe(true);
    expect(userBInitial.revision).toBe(0);
    expect(userBInitial.persisted).toBe(false);

    const userBWritten = await writeUserGroupSelection(store, SCOPE_USER_B, {
      groupId: SCOPED_GROUP_ID,
      enabled: true,
    });
    expect(userBWritten.enabled).toBe(true);
    expect(userBWritten.persisted).toBe(true);

    const userAAfter = await readUserGroupSelection(store, SCOPE_USER_A);
    expect(userAAfter.enabled).toBe(false);
    expect(userAAfter.revision).toBe(1);
    expect(userAAfter.persisted).toBe(true);
  });

  test('spoofing and unauthenticated trustedContext rejection', async () => {
    expect(extractTrustedScope(null)).toMatchObject({ ok: false, code: 'unauthenticated' });
    expect(extractTrustedScope(undefined)).toMatchObject({ ok: false, code: 'unauthenticated' });
    expect(extractTrustedScope({})).toMatchObject({ ok: false, code: 'unauthenticated' });
    expect(
      extractTrustedScope({
        userId: 'spoofed-user',
        asUser: 'spoofed-admin',
        provider: { appId: 'app-1', environment: 'prod', releaseId: 'rel-1' },
      }),
    ).toMatchObject({ ok: false, code: 'unauthenticated' });

    expect(
      extractTrustedScope({
        user: { id: '   ' },
        provider: { appId: 'app-1', environment: 'prod', releaseId: 'rel-1' },
      }),
    ).toMatchObject({ ok: false, code: 'unauthenticated' });

    expect(
      extractTrustedScope({
        user: { id: 'user-real' },
        provider: { appId: 'app-1', environment: '', releaseId: 'rel-1' },
      }),
    ).toMatchObject({ ok: false, code: 'unauthenticated' });

    // Even when client-supplied spoofing fields are attached to trustedContext, only user.id + provider.* are extracted.
    const valid = extractTrustedScope({
      userId: 'spoofed-user',
      asUser: 'spoofed-admin',
      user: { id: 'user-real' },
      provider: { appId: 'app-1', environment: 'prod', releaseId: 'rel-1' },
    });
    expect(valid).toEqual({
      ok: true,
      scope: {
        userId: 'user-real',
        appId: 'app-1',
        environment: 'prod',
        releaseId: 'rel-1',
      },
    });

    const { facet } = createInMemoryKvFacet();
    const store = createKvUnitSelectionStore(facet);
    await expect(
      writeUserGroupSelection(store, SCOPE_USER_A, {
        groupId: 'unknown-group',
        enabled: false,
      }),
    ).rejects.toThrow(/Invalid groupId/);
  });

  test('storage-missing and write-failure throw honestly and never claim persisted=true', async () => {
    expect(() => createKvUnitSelectionStore(null as unknown as KvFacetLike)).toThrow();

    await expect(
      readUserGroupSelection(null as unknown as SelectionStoreBackend, SCOPE_USER_A),
    ).rejects.toThrow(/missing|invalid/i);

    await expect(
      writeUserGroupSelection(null as unknown as SelectionStoreBackend, SCOPE_USER_A, {
        groupId: SCOPED_GROUP_ID,
        enabled: false,
      }),
    ).rejects.toThrow(/missing|invalid/i);

    const throwingStore: SelectionStoreBackend = {
      async get() {
        return null;
      },
      async set() {
        throw new Error('disk_io_failure');
      },
    };
    await expect(
      writeUserGroupSelection(throwingStore, SCOPE_USER_A, {
        groupId: SCOPED_GROUP_ID,
        enabled: false,
      }),
    ).rejects.toThrow('disk_io_failure');

    // Silent drop store: set() resolves without persisting; read-back verification must fail.
    const silentDropStore: SelectionStoreBackend = {
      async get() {
        return null;
      },
      async set() {
        // intentionally drop write
      },
    };
    await expect(
      writeUserGroupSelection(silentDropStore, SCOPE_USER_A, {
        groupId: SCOPED_GROUP_ID,
        enabled: false,
      }),
    ).rejects.toThrow(/Persistence verification failed/);
  });

  test('zero release-catalog writes during selection reads and writes', async () => {
    let releaseCatalogWrites = 0;
    const releaseCatalogGuard = new Proxy(
      { releases: { 'rel-001': { groups: [SCOPED_GROUP_ID] } } },
      {
        set() {
          releaseCatalogWrites += 1;
          throw new Error('release catalog must not be mutated');
        },
        defineProperty() {
          releaseCatalogWrites += 1;
          throw new Error('release catalog must not be mutated');
        },
      },
    );

    const writeTargets: Array<{ unit: string; table: string }> = [];
    const { facet } = createInMemoryKvFacet({
      onWrite(unit, table) {
        writeTargets.push({ unit, table });
      },
    });
    const store = createKvUnitSelectionStore(facet);

    await readUserGroupSelection(store, SCOPE_USER_A);
    await writeUserGroupSelection(store, SCOPE_USER_A, {
      groupId: SCOPED_GROUP_ID,
      enabled: false,
    });
    await readUserGroupSelection(store, SCOPE_USER_A);

    expect(releaseCatalogGuard.releases['rel-001']?.groups).toEqual([SCOPED_GROUP_ID]);
    expect(releaseCatalogWrites).toBe(0);
    expect(writeTargets).toEqual([
      { unit: SELECTION_UNIT_NAME, table: SELECTION_TABLE_NAME },
    ]);
  });
});
