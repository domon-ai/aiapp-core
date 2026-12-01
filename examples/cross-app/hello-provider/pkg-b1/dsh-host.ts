// Provider B1 pure DSH host plugin (v1.0.0). Zero external dependencies.
// Registers `aiappHost` via Cordis `ctx.provide`; does NOT export `default.services`.

export const name = "hello-provider-dsh-host";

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

export interface DshPluginContext {
  provide(key: string, value: unknown): void;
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

export function apply(ctx: DshPluginContext): void {
  ctx.provide("aiappHost", {
    services: {
      greet: async (input: unknown, callContext?: HostCallContext): Promise<ProviderGreetResult> => {
        const rawName = (input as GreetInput | null | undefined)?.name;
        const targetName =
          typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
        return {
          message: "Hello from provider B1 (v1.0.0): " + targetName,
          providerVersion: "B1",
          executingAppId: callContext?.provider?.appId ?? null,
          servedByReleaseId: callContext?.provider?.releaseId ?? null,
          callerAppId: callContext?.caller?.appId ?? null,
          callerReleaseId: callContext?.caller?.releaseId ?? null,
          userId: callContext?.user?.id ?? null,
        };
      },
    },
  });
}
