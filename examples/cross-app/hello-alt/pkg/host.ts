// Second provider (hello-alt) pure DSH host plugin (v1.0.0).
// Registers `aiappHost` via Cordis `ctx.provide`; does NOT export legacy `default.services`.

import { Context } from "@deepseek-ai/cordis";

export const name = "hello-alt-dsh-host";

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

export interface AltProviderGreetResult {
  message: string;
  providerVersion: string;
  hostMode: "dsh-plugin";
  executingAppId: string | null;
  servedByReleaseId: string | null;
  callerAppId: string | null;
  callerReleaseId: string | null;
  userId: string | null;
}

export function apply(ctx: Context): void {
  ctx.provide("aiappHost", {
    services: {
      greet: async (input: unknown, callContext?: HostCallContext): Promise<AltProviderGreetResult> => {
        const rawName = (input as GreetInput | null | undefined)?.name;
        const targetName =
          typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
        return {
          message: "Hello from ALT provider (v1.0.0): " + targetName,
          providerVersion: "ALT-1",
          hostMode: "dsh-plugin",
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
