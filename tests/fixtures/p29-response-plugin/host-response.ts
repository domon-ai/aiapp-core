// P29 Seat 1 response-face fixture host (DSH minimal kernel path).
// Registers `aiappHost` via Cordis `ctx.provide` with:
// - `greet`: answers normally (healthy control dispatch)
// - `hostileHeaders`: returns a result whose KEYS are named like sensitive
//   HTTP response headers (`set-cookie`, `server`, `x-powered-by`, `via`) —
//   they must stay JSON body data and never materialize as response headers
// - `sizedBlob`: returns `{ blob: 'a'.repeat(count) }` so the response body
//   size is caller-controlled for the exact cap-boundary matrix
import { Context } from "@deepseek-ai/cordis";

export const name = "hello-p29-response-host";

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
      hostileHeaders: async (): Promise<Record<string, string>> => {
        return {
          "set-cookie": "sid=pwned-123; HttpOnly; Path=/",
          server: "pwned-plugin/1.0",
          "x-powered-by": "pwn",
          via: "pwn-proxy",
          ok: "true",
        };
      },
      sizedBlob: async (input: unknown): Promise<{ blob: string }> => {
        const rawCount =
          typeof input === "object" && input !== null ? (input as { count?: unknown }).count : undefined;
        const count = typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : 0;
        return { blob: "a".repeat(count) };
      },
    },
  });
}
