import { createServer, type AddressInfo } from 'node:net';

/**
 * Ask the OS for a currently free TCP port on 127.0.0.1:
 * bind port 0, read the assigned port, then release the socket.
 */
export async function pickPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      const port = address.port;
      probe.close(() => {
        if (port > 0) {
          resolve(port);
        } else {
          reject(new Error('pickPort: OS did not return a usable port'));
        }
      });
    });
  });
}

/**
 * Assert that a TCP port on 127.0.0.1 can be bound right now (i.e. a server
 * that closed it has fully released the socket). Resolves when a probe binds
 * and closes cleanly; rejects with a descriptive error otherwise.
 */
export async function expectPortBindable(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (err: NodeJS.ErrnoException) => {
      reject(new Error(`端口 ${port} 在 close 后未能立即复用（bind 失败：${err.code ?? err.message}）`));
    });
    probe.listen(port, '127.0.0.1', () => {
      probe.close(() => resolve());
    });
  });
}
