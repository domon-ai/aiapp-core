// HISTORICAL LEGACY FIXTURE ONLY — NOT DEFAULT, NO RUNTIME FALLBACK.
// Interface version 2 legacy fixture.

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

const legacyHost = {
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

export default legacyHost;
