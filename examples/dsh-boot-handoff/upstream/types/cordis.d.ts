export class Service<T = unknown, C extends Context = Context> {
  protected ctx: C
  constructor(ctx: C, name: string, immediate?: boolean)
}

export class Context {
  constructor(config?: unknown)
  readonly fiber: {
    dispose(): Promise<void>
  }
  plugin(plugin: unknown, config?: unknown): Promise<unknown>
  provide(name: string, value?: unknown): void
  inject(deps: readonly string[] | Record<string, unknown>): Context
  on(name: string, listener: (...args: unknown[]) => unknown): () => void
}
