// Minimal ambient type facades for tsc --noEmit resolution of extracted
// @deepseek-ai/dsh-client-resources, @deepseek-ai/dsh-client-store, and
// @deepseek-ai/dsh-typert-protocol contracts.

declare module '@deepseek-ai/dsh-typert-protocol' {
  export interface RemoteFailure {
    code?: string
    message: string
    [key: string]: unknown
  }

  export type RemoteResult<T = unknown> =
    | { ok: true; value: T }
    | { ok: false; error: RemoteFailure }

  export interface TypertResource<_T = unknown> {
    [key: string]: unknown
  }
}

declare module '@deepseek-ai/dsh-client-store' {
  export interface ObservableSnapshot<T> {
    getSnapshot(): T
    subscribe(fn: () => void): () => void
  }

  export type SnapshotSelectorHook<T> = <S>(
    sel: (s: T) => S,
    eq?: (a: S, b: S) => boolean,
  ) => S

  export type MaybeSnapshotSelectorHook<T> = <S>(
    sel: (s: T) => S,
    eq?: (a: S, b: S) => boolean,
  ) => S | undefined

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type ActionsDecl<T> = Record<string, (draft: T, ...params: any[]) => void>

  export type BakedActions<T, A extends ActionsDecl<T>> = {
    [K in keyof A]: A[K] extends (draft: T, ...params: infer P) => void
      ? (...params: P) => void
      : never
  }

  export interface StoreSpec<T, A extends ActionsDecl<T>> {
    init: () => T
    persist?: string
    actions: A
  }

  export interface StoreInstance<T, A extends ActionsDecl<T>> {
    readonly actions: BakedActions<T, A>
    getSnapshot(): T
    subscribe(fn: () => void): () => void
    clearPersisted(): void
  }

  export interface StoreHandle<T, A extends ActionsDecl<T>> {
    readonly spec: StoreSpec<T, A>
    create(scopeKey?: string): StoreInstance<T, A>
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type StoreFactory = () => StoreHandle<any, any>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type StoreDecl = StoreHandle<any, any> | StoreFactory
  export type HandleOf<H> = H extends () => infer R ? R : H
  export type BoundActions<H> = H extends StoreHandle<infer T, infer A>
    ? BakedActions<T, A>
    : never
  export type PropsStore<H> = H extends StoreHandle<infer T, infer A>
    ? { useStore: SnapshotSelectorHook<T>; actions: BakedActions<T, A> }
    : object

  export type DefineStore = <T, A extends ActionsDecl<T>>(
    spec: StoreSpec<T, A>,
  ) => StoreHandle<T, A>

  export interface SnapshotStore<T> extends ObservableSnapshot<T> {
    update(mutator: (draft: T) => void): void
    set(next: T): void
  }

  export interface EngineStoreInstance<T, A extends ActionsDecl<T>>
    extends StoreInstance<T, A> {
    readonly store: SnapshotStore<T>
  }

  export interface EngineStoreHandle<T, A extends ActionsDecl<T>>
    extends StoreHandle<T, A> {
    create(scopeKey?: string): EngineStoreInstance<T, A>
  }

  export function notifySubscribers<Args extends readonly unknown[]>(
    listeners: Iterable<(...args: Args) => void>,
    label: string,
    ...args: Args
  ): void
  export function shallowEqual(a: unknown, b: unknown): boolean
  export function createSnapshotStore<T>(
    init: T,
    opts?: { flush?: 'raf' | 'sync'; persist?: { name: string } },
  ): SnapshotStore<T>
  export function defineStore<T, A extends ActionsDecl<T>>(
    decl: StoreSpec<T, A> & { actions: A & ActionsDecl<T> },
  ): EngineStoreHandle<T, A>
}

declare module '@deepseek-ai/dsh-client-resources' {
  import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
  import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

  export interface ResourceProtocolMap {
    [protocol: string]: unknown
  }

  export type ResourceProtocol = Extract<keyof ResourceProtocolMap, string>
  export type ResourceStatus = 'none' | 'loading' | 'live' | 'failed'

  export interface ResourceSnapshot<Value> {
    readonly status: ResourceStatus
    readonly value: Value | undefined
    readonly failure: RemoteFailure | undefined
  }

  export type UseResource = <P extends ResourceProtocol>(
    address: string,
  ) => ResourceSnapshot<ResourceProtocolMap[P]>

  export interface ResourceOpenContext {
    readonly signal: AbortSignal
  }

  export interface ResourceProvider<P extends ResourceProtocol = ResourceProtocol> {
    readonly protocol: P
    open(
      address: string,
      ctx: ResourceOpenContext,
    ): AsyncIterable<RemoteResult<ResourceProtocolMap[P]>>
  }

  export interface Resources {
    register<P extends ResourceProtocol>(provider: ResourceProvider<P>): () => void
    pin(address: string, signal: AbortSignal): void
    source(address: string): ObservableSnapshot<ResourceSnapshot<unknown>>
  }

  export const inject: readonly string[]
  export function apply(ctx: unknown): void
}
