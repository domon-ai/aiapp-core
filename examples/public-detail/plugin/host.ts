// Host contribution of the Public Detail Showcase plugin (DSH minimal kernel path).
// Registers `aiappHost` via Cordis `ctx.provide`; does NOT export legacy `default.services`.

import type { Context } from '@deepseek-ai/cordis';

export const name = 'public-detail-dsh-host';

export interface GreetInput {
  name?: unknown;
}

export interface GreetResult {
  ok: true;
  app: 'public-detail-app';
  message: string;
  servedAt: string;
  /** OS pid under Node; the string "workerd" when hosted in a Cloudflare workerd runtime. */
  pid: number | string;
  hostMode: 'dsh-plugin';
}

export interface StatusResult {
  ok: true;
  app: 'public-detail-app';
  mode: 'dsh-plugin';
  hostMode: 'dsh-plugin';
  servedAt: string;
  pid: number | string;
}

function runtimePid(): number | string {
  return typeof process !== 'undefined' && typeof process.pid === 'number' && process.pid > 1
    ? process.pid
    : 'workerd';
}

export function apply(ctx: Context): void {
  ctx.provide('aiappHost', {
    services: {
      greet: async (input: unknown): Promise<GreetResult> => {
        const rawName = (input as GreetInput | null | undefined)?.name;
        const targetName =
          typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : 'visitor';
        return {
          ok: true,
          app: 'public-detail-app',
          message: `Hello, ${targetName}! — from public-detail DSH host`,
          servedAt: new Date().toISOString(),
          pid: runtimePid(),
          hostMode: 'dsh-plugin',
        };
      },
      status: async (): Promise<StatusResult> => ({
        ok: true,
        app: 'public-detail-app',
        mode: 'dsh-plugin',
        hostMode: 'dsh-plugin',
        servedAt: new Date().toISOString(),
        pid: runtimePid(),
      }),
    },
  });
}
