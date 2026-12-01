// Ambient module declarations for typechecking the Public Detail DSH host plugin
// (`@deepseek-ai/cordis` is resolved to `./cordis.js` by the DSH host bundler).

declare module '@deepseek-ai/cordis' {
  export class Context {
    plugin(plugin: unknown, config?: unknown): unknown;
    provide(key: string, value: unknown): void;
    inject(deps: readonly string[], callback: (ctx: Context) => void): unknown;
    get(key: string): unknown;
    [key: string]: unknown;
  }

  export class Service {
    ctx: Context;
    name: string;
    constructor(ctx: Context, name?: string);
  }

  export const symbols: Record<string, symbol>;
}
