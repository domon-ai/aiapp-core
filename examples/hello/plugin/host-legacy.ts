// HISTORICAL LEGACY FIXTURE ONLY — NOT DEFAULT, NO RUNTIME FALLBACK.
// Preserved solely for historical non-DSH `default.services` fixtures.
// Default hello host uses DSH plugin `./host.ts` via `examples/hello/app.json`.

export interface GreetServiceInput {
  name?: unknown;
}

export interface GreetServiceResult {
  message: string;
  servedAt: string;
  /** OS pid under Node; the string "workerd" when hosted in a Cloudflare workerd runtime. */
  pid: number | string;
}

const legacyHost = {
  services: {
    greet: async (input: unknown): Promise<GreetServiceResult> => {
      const rawName = (input as GreetServiceInput | null | undefined)?.name;
      const name =
        typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
      return {
        message: `Hello, ${name}! — from aiapp-core host`,
        servedAt: new Date().toISOString(),
        pid: typeof process !== "undefined" && typeof process.pid === "number" && process.pid > 1 ? process.pid : "workerd",
      };
    },
  },
};

export default legacyHost;
