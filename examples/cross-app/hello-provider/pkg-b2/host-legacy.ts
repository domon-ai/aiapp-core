// HISTORICAL LEGACY FIXTURE ONLY — NOT DEFAULT, NO RUNTIME FALLBACK.
// Preserved solely for legacy non-DSH `default.services` contract fixtures.
// Default provider B2 uses DSH plugin `./host.ts` via `app-b2.json`.

export interface GreetInput {
  name?: unknown;
}

export interface HostCallContext {
  provider?: {
    appId?: string;
    releaseId?: string;
  };
  caller?: {
    appId?: string;
    releaseId?: string;
  };
  user?: {
    id?: string;
  };
}

export interface ProviderGreetResult {
  message: string;
  providerVersion: string;
  executingAppId: string | null;
  servedByReleaseId: string | null;
  callerAppId: string | null;
  callerReleaseId: string | null;
  userId: string | null;
}

const legacyHost = {
  services: {
    greet: async (input: unknown, ctx?: HostCallContext): Promise<ProviderGreetResult> => {
      const rawName = (input as GreetInput | null | undefined)?.name;
      const name =
        typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
      return {
        message: "Hello from provider B2 FIXED (v1.0.1): " + name,
        providerVersion: "B2",
        executingAppId: ctx?.provider?.appId ?? null,
        servedByReleaseId: ctx?.provider?.releaseId ?? null,
        callerAppId: ctx?.caller?.appId ?? null,
        callerReleaseId: ctx?.caller?.releaseId ?? null,
        userId: ctx?.user?.id ?? null,
      };
    },
  },
};

export default legacyHost;
