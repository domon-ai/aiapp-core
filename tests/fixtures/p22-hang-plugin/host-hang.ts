// P22 Seat 1 hang fixture host (DSH minimal kernel path).
// Registers `aiappHost` via Cordis `ctx.provide` with:
// - `greet`: answers normally (healthy control dispatch)
// - `hangForever`: awaits a promise that never settles (deterministic wall
//   clock timeout face — consumes no CPU, so workerd's cpuMs limit never fires)
import { Context } from "@deepseek-ai/cordis";

export const name = "hello-p22-hang-host";

export interface GreetServiceResult {
  message: string;
  hostMode: "dsh-plugin";
}

export function apply(ctx: Context): void {
  ctx.provide("aiappHost", {
    services: {
      greet: async (input: unknown): Promise<GreetServiceResult> => {
        const rawName =
          typeof input === "object" && input !== null
            ? (input as { name?: unknown }).name
            : undefined;
        const targetName = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
        return { message: `Hello, ${targetName}! — from aiapp-core host`, hostMode: "dsh-plugin" };
      },
      hangForever: async (): Promise<never> => {
        await new Promise<never>(() => {});
        throw new Error("unreachable");
      },
    },
  });
}
