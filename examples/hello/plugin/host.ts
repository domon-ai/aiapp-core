// Host contribution of the hello plugin (DSH minimal kernel path).
// Registers `aiappHost` via Cordis `ctx.provide`; does NOT export legacy `default.services`.

import { Context } from "@deepseek-ai/cordis";

export const name = "hello-dsh-host";

export interface GreetServiceInput {
  name?: unknown;
}

export interface GreetServiceResult {
  message: string;
  servedAt: string;
  /** OS pid under Node; the string "workerd" when hosted in a Cloudflare workerd runtime. */
  pid: number | string;
  hostMode: "dsh-plugin";
}

export function apply(ctx: Context): void {
  ctx.provide("aiappHost", {
    services: {
      greet: async (input: unknown): Promise<GreetServiceResult> => {
        const rawName = (input as GreetServiceInput | null | undefined)?.name;
        const targetName =
          typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
        return {
          message: `Hello, ${targetName}! — from aiapp-core host`,
          servedAt: new Date().toISOString(),
          pid:
            typeof process !== "undefined" && typeof process.pid === "number" && process.pid > 1
              ? process.pid
              : "workerd",
          hostMode: "dsh-plugin",
        };
      },
    },
  });
}
