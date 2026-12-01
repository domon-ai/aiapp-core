import {
  createLoaderGateway,
  type CreateLoaderGatewayOptions,
  type LoaderGateway,
  type TestAppStorageBinding,
} from '../../../src/runtime/loader/index.js';
import { createScopedStorageHandler } from '../backend/http-handler.js';
import type { AppStorageScope, SqliteAppKvStore } from '../backend/sqlite-store.js';

export interface CreateAppStorageGatewayOptions {
  store: SqliteAppKvStore;
  scopes: ReadonlyArray<AppStorageScope>;
  onBeforeLoaderGet?: CreateLoaderGatewayOptions['onBeforeLoaderGet'];
}

/**
 * Create a LoaderGateway wired with per-scope `APP_STORAGE` service bindings
 * backed by `SqliteAppKvStore` via `createScopedStorageHandler`.
 */
export async function createAppStorageGateway(
  options: CreateAppStorageGatewayOptions,
): Promise<LoaderGateway> {
  const testAppStorageBindings: TestAppStorageBinding[] = options.scopes.map((scope) => ({
    appId: scope.appId,
    environment: scope.environment,
    handler: createScopedStorageHandler(options.store, scope),
  }));

  return createLoaderGateway({
    ...(options.onBeforeLoaderGet !== undefined
      ? { onBeforeLoaderGet: options.onBeforeLoaderGet }
      : {}),
    testAppStorageBindings,
  });
}

/**
 * Create a default LoaderGateway with no `APP_STORAGE` bindings configured.
 */
export async function createUnconfiguredGateway(
  options?: Pick<CreateLoaderGatewayOptions, 'onBeforeLoaderGet'>,
): Promise<LoaderGateway> {
  return createLoaderGateway(options);
}
