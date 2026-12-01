// Provider B2 pure DSH host plugin (v1.0.1, compatible fix).
// Runs inside the real versioned DSH minimal kernel (Cordis): mounts a real
// Cordis Service (`providerB2Store`) and registers `aiappHost` via `ctx.provide`.
// Does NOT export legacy `default.services`.

import { Context, Service } from "@deepseek-ai/cordis";

export const name = "hello-provider-b2-dsh";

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
  hostMode: "dsh-plugin";
  executingAppId: string | null;
  servedByReleaseId: string | null;
  callerAppId: string | null;
  callerReleaseId: string | null;
  userId: string | null;
  storedRecord: {
    key: string;
    value: string;
  };
}

class ProviderB2StoreService extends Service {
  private readonly records = new Map<string, string>();

  constructor(ctx: Context) {
    super(ctx, "providerB2Store");
  }

  writeAndRead(key: string, value: string): { key: string; value: string } {
    this.records.set(key, value);
    return { key, value: this.records.get(key) ?? value };
  }
}

export function apply(ctx: Context): void {
  ctx.plugin(ProviderB2StoreService);
  ctx.inject(["providerB2Store"], (storeCtx) => {
    const store = storeCtx["providerB2Store"] as ProviderB2StoreService;
    storeCtx.provide("aiappHost", {
      services: {
        greet: async (input: unknown, callContext?: HostCallContext): Promise<ProviderGreetResult> => {
          const rawName = (input as GreetInput | null | undefined)?.name;
          const targetName =
            typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
          const message = "Hello from provider B2 FIXED (v1.0.1): " + targetName;
          const recordKey = `greet:${targetName}`;
          const storedRecord = store.writeAndRead(recordKey, message);
          return {
            message,
            providerVersion: "B2",
            hostMode: "dsh-plugin",
            executingAppId: callContext?.provider?.appId ?? null,
            servedByReleaseId: callContext?.provider?.releaseId ?? null,
            callerAppId: callContext?.caller?.appId ?? null,
            callerReleaseId: callContext?.caller?.releaseId ?? null,
            userId: callContext?.user?.id ?? null,
            storedRecord,
          };
        },
      },
    });
  });
}
