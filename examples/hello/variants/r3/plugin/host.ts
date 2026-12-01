// Host contribution of the hello plugin, interface version 2. Zero
// dependencies: only Node.js built-ins.
//
// INCOMPATIBLE with interface version 1: the greet result renamed `message`
// to `greeting` (see plugin.json exports.host.interfaceVersion). Pages built
// against interface 1 that call this host are answered 409 reload_required by
// the runtime instead of being dispatched.

export interface GreetServiceInput {
  name?: unknown;
}

export interface GreetServiceResultV2 {
  /** Human-readable greeting (replaces the v1 `message` field). */
  greeting: string;
  servedAt: string;
  /** OS pid under Node; the string "workerd" when hosted in a Cloudflare workerd runtime. */
  pid: number | string;
}

const host = {
  services: {
    greet: async (input: unknown): Promise<GreetServiceResultV2> => {
      const rawName = (input as GreetServiceInput | null | undefined)?.name;
      const name =
        typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
      return {
        greeting: `Hello, ${name}! — from aiapp-core host v2`,
        servedAt: new Date().toISOString(),
        pid: typeof process !== "undefined" && typeof process.pid === "number" && process.pid > 1 ? process.pid : "workerd",
      };
    },
  },
};

export default host;
