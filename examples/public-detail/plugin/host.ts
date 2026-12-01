// Minimal on-demand host module for Public Detail Showcase (no DSH kernel lock required).
// Exists solely to contrast root-page host dispatch against zero-host `/detail` delivery.

export interface GreetInput {
  name?: unknown;
}

export interface GreetResult {
  ok: true;
  app: 'public-detail-app';
  message: string;
  servedAt: string;
  pid: number | string;
}

export interface StatusResult {
  ok: true;
  app: 'public-detail-app';
  mode: 'on-demand-host';
  servedAt: string;
  pid: number | string;
}

function runtimePid(): number | string {
  return typeof process !== 'undefined' && typeof process.pid === 'number' && process.pid > 1
    ? process.pid
    : 'workerd';
}

const publicDetailHost = {
  services: {
    greet: async (input: unknown): Promise<GreetResult> => {
      const rawName = (input as GreetInput | null | undefined)?.name;
      const targetName =
        typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : 'visitor';
      return {
        ok: true,
        app: 'public-detail-app',
        message: `Hello, ${targetName}! — on-demand host ready`,
        servedAt: new Date().toISOString(),
        pid: runtimePid(),
      };
    },
    status: async (): Promise<StatusResult> => ({
      ok: true,
      app: 'public-detail-app',
      mode: 'on-demand-host',
      servedAt: new Date().toISOString(),
      pid: runtimePid(),
    }),
  },
};

export default publicDetailHost;
