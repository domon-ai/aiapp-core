import type { Context } from '@deepseek-ai/cordis';

import {
  APP_STORAGE_SQLITE_BACKEND_NAME,
  AppStorageBindingMissingError,
  AppStorageUnavailableError,
  ServiceBindingKvBackend,
} from '../../app-storage-restart/host/service-binding-kv-backend.ts';
import { Storage } from '../../dsh-official-composer/session-reopen/upstream/index.ts';
import {
  independentCounterPlugin,
  mountScopedContributionGroup,
  type CordisContextLike,
  type ScopedLifecycleEvidence,
  type ScopedTextCounterService,
  type TextCounterResult,
  type TextNormalizerService,
  type TextStyleMode,
  type TextStylerService,
} from '../contributions/index.ts';
import {
  SCOPED_GROUP_ID,
  createKvUnitSelectionStore,
  extractTrustedScope,
  readUserGroupSelection,
  writeUserGroupSelection,
  type SelectionStoreBackend,
  type TrustedScope,
} from '../selection/index.ts';

export const name = 'scoped-host-lifecycle-host' as const;

export interface HostErrorResponse {
  ok: false;
  persisted?: false;
  code: string;
  error: string;
}

export interface GetSelectionResponseOk {
  ok: true;
  hostMode: 'dsh-plugin';
  userId: string;
  appId: string;
  environment: string;
  groupId: typeof SCOPED_GROUP_ID;
  members: string[];
  enabled: boolean;
  revision: number;
  updatedAt: string | null;
  persisted: boolean;
}

export interface SetGroupEnabledResponseOk {
  ok: true;
  persisted: true;
  hostMode: 'dsh-plugin';
  userId: string;
  appId: string;
  environment: string;
  groupId: typeof SCOPED_GROUP_ID;
  members: string[];
  enabled: boolean;
  revision: number;
  updatedAt: string | null;
}

export interface CountTextResponseOk extends TextCounterResult {
  ok: true;
  operation: 'countText';
  hostMode: 'dsh-plugin';
  userId: string;
  independentMounted: true;
}

export interface RunFormatPackResponseOk {
  ok: true;
  executed: true;
  operation: 'runFormatPack';
  hostMode: 'dsh-plugin';
  userId: string;
  groupId: typeof SCOPED_GROUP_ID;
  mode: TextStyleMode;
  normalized: string;
  styled: string;
  lifecycle: ScopedLifecycleEvidence;
}

export interface NormalizeOnlyResponseOk {
  ok: true;
  executed: true;
  operation: 'normalizeOnly';
  hostMode: 'dsh-plugin';
  userId: string;
  groupId: typeof SCOPED_GROUP_ID;
  normalized: string;
  lifecycle: ScopedLifecycleEvidence;
}

export interface ScopedGroupNotMountedResponse {
  ok: false;
  executed: false;
  operation: 'runFormatPack' | 'normalizeOnly';
  code: 'contribution_group_not_mounted';
  error: string;
  hostMode: 'dsh-plugin';
  userId: string;
  groupId: typeof SCOPED_GROUP_ID;
  lifecycle: ScopedLifecycleEvidence;
}

type HostStorageErrorCode = 'storage_unconfigured' | 'storage_unavailable' | 'storage_error';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapStorageError(err: unknown): {
  ok: false;
  persisted: false;
  code: HostStorageErrorCode;
  error: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  if (
    err instanceof AppStorageBindingMissingError ||
    (typeof err === 'object' &&
      err !== null &&
      ((err as { name?: unknown }).name === 'AppStorageBindingMissingError' ||
        (err as { code?: unknown }).code === 'storage_unconfigured'))
  ) {
    return {
      ok: false,
      persisted: false,
      code: 'storage_unconfigured',
      error: message,
    };
  }
  if (
    err instanceof AppStorageUnavailableError ||
    (typeof err === 'object' &&
      err !== null &&
      ((err as { name?: unknown }).name === 'AppStorageUnavailableError' ||
        (err as { code?: unknown }).code === 'storage_unavailable'))
  ) {
    return {
      ok: false,
      persisted: false,
      code: 'storage_unavailable',
      error: message,
    };
  }
  return {
    ok: false,
    persisted: false,
    code: 'storage_error',
    error: message,
  };
}

function requireTrustedScope(
  trustedContext: unknown,
  forWrite = false,
): { ok: true; scope: TrustedScope } | HostErrorResponse {
  const result = extractTrustedScope(trustedContext);
  if (!result.ok) {
    return forWrite
      ? { ok: false, persisted: false, code: result.code, error: result.error }
      : { ok: false, code: result.code, error: result.error };
  }
  return result;
}

function parseTextInput(input: unknown): { ok: true; text: string; mode: TextStyleMode } | HostErrorResponse {
  if (!isPlainRecord(input) || typeof input.text !== 'string') {
    return { ok: false, code: 'invalid_input', error: 'input.text must be a string' };
  }
  const rawMode = input.mode;
  let mode: TextStyleMode = 'upper';
  if (rawMode !== undefined) {
    if (rawMode !== 'upper' && rawMode !== 'title' && rawMode !== 'slug') {
      return {
        ok: false,
        code: 'invalid_input',
        error: 'input.mode must be one of "upper", "title", or "slug"',
      };
    }
    mode = rawMode;
  }
  return { ok: true, text: input.text, mode };
}

function resolveService<T>(ctx: CordisContextLike, serviceName: string): T | undefined {
  const fromGet = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
  return (fromGet ?? ctx[serviceName]) as T | undefined;
}

export function createScopedHostServices(
  ctx: CordisContextLike,
  selectionStore: SelectionStoreBackend,
) {
  async function getSelection(
    input: unknown,
    trustedContext?: unknown,
  ): Promise<GetSelectionResponseOk | HostErrorResponse> {
    const scopeResult = requireTrustedScope(trustedContext);
    if (!scopeResult.ok) {
      return scopeResult;
    }

    if (isPlainRecord(input) && input.groupId !== undefined && input.groupId !== SCOPED_GROUP_ID) {
      return {
        ok: false,
        code: 'invalid_group_id',
        error: `Unsupported groupId "${String(input.groupId)}": expected "${SCOPED_GROUP_ID}"`,
      };
    }

    try {
      const record = await readUserGroupSelection(selectionStore, scopeResult.scope);
      return {
        ok: true,
        hostMode: 'dsh-plugin',
        userId: record.userId,
        appId: record.appId,
        environment: record.environment,
        groupId: record.groupId,
        members: [...record.members],
        enabled: record.enabled,
        revision: record.revision,
        updatedAt: record.updatedAt,
        persisted: record.persisted,
      };
    } catch (err) {
      return mapStorageError(err);
    }
  }

  async function setGroupEnabled(
    input: unknown,
    trustedContext?: unknown,
  ): Promise<SetGroupEnabledResponseOk | HostErrorResponse> {
    const scopeResult = requireTrustedScope(trustedContext, true);
    if (!scopeResult.ok) {
      return scopeResult;
    }

    if (!isPlainRecord(input)) {
      return {
        ok: false,
        persisted: false,
        code: 'invalid_input',
        error: 'input must be a JSON object',
      };
    }
    if (input.groupId !== SCOPED_GROUP_ID) {
      return {
        ok: false,
        persisted: false,
        code: 'invalid_group_id',
        error: `Invalid groupId "${String(input.groupId)}": expected "${SCOPED_GROUP_ID}"`,
      };
    }
    if (typeof input.enabled !== 'boolean') {
      return {
        ok: false,
        persisted: false,
        code: 'invalid_input',
        error: 'input.enabled must be a boolean',
      };
    }

    try {
      const record = await writeUserGroupSelection(selectionStore, scopeResult.scope, {
        groupId: SCOPED_GROUP_ID,
        enabled: input.enabled,
      });
      return {
        ok: true,
        persisted: true,
        hostMode: 'dsh-plugin',
        userId: record.userId,
        appId: record.appId,
        environment: record.environment,
        groupId: record.groupId,
        members: [...record.members],
        enabled: record.enabled,
        revision: record.revision,
        updatedAt: record.updatedAt,
      };
    } catch (err) {
      return mapStorageError(err);
    }
  }

  async function countText(
    input: unknown,
    trustedContext?: unknown,
  ): Promise<CountTextResponseOk | HostErrorResponse> {
    const scopeResult = requireTrustedScope(trustedContext);
    if (!scopeResult.ok) {
      return scopeResult;
    }

    const parsed = parseTextInput(input);
    if (!parsed.ok) {
      return parsed;
    }

    const counter = resolveService<ScopedTextCounterService>(ctx, 'scopedTextCounter');
    if (!counter || typeof counter.count !== 'function') {
      return {
        ok: false,
        code: 'service_unavailable',
        error: 'scopedTextCounter service is not mounted',
      };
    }

    const counts = counter.count(parsed.text);
    return {
      ok: true,
      operation: 'countText',
      hostMode: 'dsh-plugin',
      userId: scopeResult.scope.userId,
      ...counts,
      independentMounted: true,
    };
  }

  async function runFormatPack(
    input: unknown,
    trustedContext?: unknown,
  ): Promise<RunFormatPackResponseOk | ScopedGroupNotMountedResponse | HostErrorResponse> {
    const scopeResult = requireTrustedScope(trustedContext);
    if (!scopeResult.ok) {
      return scopeResult;
    }

    const parsed = parseTextInput(input);
    if (!parsed.ok) {
      return parsed;
    }

    let enabled: boolean;
    try {
      const record = await readUserGroupSelection(selectionStore, scopeResult.scope);
      enabled = record.enabled;
    } catch (err) {
      return mapStorageError(err);
    }

    const { result, lifecycle } = await mountScopedContributionGroup(
      ctx,
      { enabled },
      (groupCtx) => {
        if (!enabled) {
          return { executed: false as const };
        }
        const normalizer = resolveService<TextNormalizerService>(groupCtx, 'textNormalizer');
        const styler = resolveService<TextStylerService>(groupCtx, 'textStyler');
        if (!normalizer || !styler) {
          throw new Error('Scoped text-format-pack services failed to mount');
        }
        return {
          executed: true as const,
          normalized: normalizer.normalize(parsed.text),
          styled: styler.style(parsed.text, parsed.mode),
        };
      },
    );

    if (!result.executed) {
      return {
        ok: false,
        executed: false,
        operation: 'runFormatPack',
        code: 'contribution_group_not_mounted',
        error: `Contribution group "${SCOPED_GROUP_ID}" is disabled for user "${scopeResult.scope.userId}"`,
        hostMode: 'dsh-plugin',
        userId: scopeResult.scope.userId,
        groupId: SCOPED_GROUP_ID,
        lifecycle,
      };
    }

    return {
      ok: true,
      executed: true,
      operation: 'runFormatPack',
      hostMode: 'dsh-plugin',
      userId: scopeResult.scope.userId,
      groupId: SCOPED_GROUP_ID,
      mode: parsed.mode,
      normalized: result.normalized,
      styled: result.styled,
      lifecycle,
    };
  }

  async function normalizeOnly(
    input: unknown,
    trustedContext?: unknown,
  ): Promise<NormalizeOnlyResponseOk | ScopedGroupNotMountedResponse | HostErrorResponse> {
    const scopeResult = requireTrustedScope(trustedContext);
    if (!scopeResult.ok) {
      return scopeResult;
    }

    const parsed = parseTextInput(input);
    if (!parsed.ok) {
      return parsed;
    }

    let enabled: boolean;
    try {
      const record = await readUserGroupSelection(selectionStore, scopeResult.scope);
      enabled = record.enabled;
    } catch (err) {
      return mapStorageError(err);
    }

    const { result, lifecycle } = await mountScopedContributionGroup(
      ctx,
      { enabled },
      (groupCtx) => {
        if (!enabled) {
          return { executed: false as const };
        }
        const normalizer = resolveService<TextNormalizerService>(groupCtx, 'textNormalizer');
        if (!normalizer) {
          throw new Error('Scoped textNormalizer service failed to mount');
        }
        return {
          executed: true as const,
          normalized: normalizer.normalize(parsed.text),
        };
      },
    );

    if (!result.executed) {
      return {
        ok: false,
        executed: false,
        operation: 'normalizeOnly',
        code: 'contribution_group_not_mounted',
        error: `Contribution group "${SCOPED_GROUP_ID}" is disabled for user "${scopeResult.scope.userId}"`,
        hostMode: 'dsh-plugin',
        userId: scopeResult.scope.userId,
        groupId: SCOPED_GROUP_ID,
        lifecycle,
      };
    }

    return {
      ok: true,
      executed: true,
      operation: 'normalizeOnly',
      hostMode: 'dsh-plugin',
      userId: scopeResult.scope.userId,
      groupId: SCOPED_GROUP_ID,
      normalized: result.normalized,
      lifecycle,
    };
  }

  return {
    getSelection,
    setGroupEnabled,
    countText,
    runFormatPack,
    normalizeOnly,
  };
}

type InjectWithCallback = (deps: readonly string[], callback: (ctx: Context) => void) => unknown;

export function apply(ctx: Context): void {
  ctx.plugin(independentCounterPlugin as unknown as Parameters<Context['plugin']>[0]);
  ctx.plugin(Storage);

  (ctx.inject as unknown as InjectWithCallback)(['storage', 'scopedTextCounter'], (injectedCtx) => {
    const storage = (injectedCtx as Context & { storage: Storage }).storage;
    const backend = new ServiceBindingKvBackend();
    const disposeBackend = storage.backend.register(APP_STORAGE_SQLITE_BACKEND_NAME, backend);
    injectedCtx.on('dispose', async () => {
      disposeBackend();
      await backend.close();
    });

    const selectionStore = createKvUnitSelectionStore(
      storage.backend.get(APP_STORAGE_SQLITE_BACKEND_NAME),
    );
    const services = createScopedHostServices(
      injectedCtx as unknown as CordisContextLike,
      selectionStore,
    );

    injectedCtx.provide('aiappHost', {
      services,
    });
  });
}
