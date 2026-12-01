// Provider B1 DSH storage-backed host export (v1.0.0).
// Uses `examples/dsh-plugins/dsh-storage-adapter/adapter-lib.ts` to mount the
// verbatim `@deepseek-ai/dsh-storage` hub onto the real DSH minimal kernel and
// returns real storage KV read/write business results from `greet` and `storage-probe`.

import {
  mountOfficialStorageAdapter,
  runStorageProbe,
  runStorageRoundTrip,
  type DshAdapterContext,
  type StorageRoundTripResult,
} from "../../../dsh-plugins/dsh-storage-adapter/adapter-lib.ts";

export const name = "hello-provider-b1-dsh-storage";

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

export interface ProviderStorageGreetResult {
  message: string;
  providerVersion: "B1";
  hostMode: "dsh-storage-plugin";
  executingAppId: string | null;
  servedByReleaseId: string | null;
  callerAppId: string | null;
  callerReleaseId: string | null;
  userId: string | null;
  storageRoundTrip: StorageRoundTripResult;
}

export function apply(ctx: DshAdapterContext): void {
  mountOfficialStorageAdapter(ctx, "provider-b1-mem", (handle, storageCtx) => {
    storageCtx.provide("aiappHost", {
      services: {
        greet: async (
          input: unknown,
          callContext?: HostCallContext,
        ): Promise<ProviderStorageGreetResult> => {
          const rawName = (input as GreetInput | null | undefined)?.name;
          const targetName =
            typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
          const message = "Hello from provider B1 (v1.0.0): " + targetName;
          const storageRoundTrip = await runStorageRoundTrip(handle, {
            unit: "provider_greetings",
            table: "greetings",
            key: `b1-${targetName}`,
            value: { message, providerVersion: "B1", targetName },
          });
          return {
            message,
            providerVersion: "B1",
            hostMode: "dsh-storage-plugin",
            executingAppId: callContext?.provider?.appId ?? null,
            servedByReleaseId: callContext?.provider?.releaseId ?? null,
            callerAppId: callContext?.caller?.appId ?? null,
            callerReleaseId: callContext?.caller?.releaseId ?? null,
            userId: callContext?.user?.id ?? null,
            storageRoundTrip,
          };
        },
        "storage-probe": async () => {
          return runStorageProbe(handle, name, "b1-probe", { providerVersion: "B1" });
        },
      },
    });
  });
}
