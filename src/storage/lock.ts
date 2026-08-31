import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

export interface FileLockOptions {
  timeoutMs?: number;
  retryMs?: number;
  staleMs?: number;
}

const DEFAULTS = { timeoutMs: 30_000, retryMs: 20, staleMs: 60_000 } as const;

export async function withFileLock<T>(
  lockPath: string,
  action: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const release = await acquireFileLock(lockPath, options);
  try {
    return await action();
  } finally {
    await release();
  }
}

export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {},
): Promise<() => Promise<void>> {
  const settings = { ...DEFAULTS, ...options };
  const startedAt = Date.now();
  await mkdir(dirname(lockPath), { recursive: true });

  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      await handle.sync();
      await handle.close();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await rm(lockPath, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await removeStaleLock(lockPath, settings.staleMs);
      if (Date.now() - startedAt >= settings.timeoutMs) {
        const owner = await readFile(lockPath, "utf8").catch(() => "unknown");
        throw new Error(`Timed out acquiring lock ${lockPath}; owner=${owner}`);
      }
      await delay(settings.retryMs);
    }
  }
}

async function removeStaleLock(lockPath: string, staleMs: number): Promise<void> {
  const info = await stat(lockPath).catch(() => undefined);
  if (!info || Date.now() - info.mtimeMs <= staleMs) return;
  const owner: { pid?: unknown } = await readFile(lockPath, "utf8").then(
    (value) => JSON.parse(value) as { pid?: unknown },
    () => ({}),
  );
  if (typeof owner.pid === "number" && processIsAlive(owner.pid)) return;
  await rm(lockPath, { force: true });
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
