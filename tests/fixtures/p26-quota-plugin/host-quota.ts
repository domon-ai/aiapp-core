// P26 Seat 1 quota fixture host (DSH minimal kernel path).
// Registers `aiappHost` via Cordis `ctx.provide` with:
// - `greet`: answers normally (healthy control dispatch)
// - `slowGreet`: parks ~400ms before answering (in-flight window for the
//   concurrency-quota admission matrix; consumes no CPU, so workerd's cpuMs
//   limit never fires)
// - `slowUntilOverrun`: parks ~700ms (outlives a tight quota wall-clock for
//   the 504 coordination pin)
import { Context } from "@deepseek-ai/cordis";

export const name = "hello-p26-quota-host";

export interface GreetServiceResult {
  message: string;
  hostMode: "dsh-plugin";
}

function park(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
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
      slowGreet: async (input: unknown): Promise<GreetServiceResult> => {
        await park(400);
        const rawName =
          typeof input === "object" && input !== null
            ? (input as { name?: unknown }).name
            : undefined;
        const targetName = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "slow";
        return { message: `Slow hello, ${targetName}!`, hostMode: "dsh-plugin" };
      },
      slowUntilOverrun: async (): Promise<GreetServiceResult> => {
        await park(700);
        return { message: "too late", hostMode: "dsh-plugin" };
      },
    },
  });
}
