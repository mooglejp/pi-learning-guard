import { createHash } from "node:crypto";
import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { WorkspaceFile, WorkspaceSnapshot } from "./model.js";

const DEFAULT_IGNORES = new Set([".git", "node_modules", ".pi"]);

export interface SnapshotOptions {
  ignoredDirectories?: ReadonlySet<string>;
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface FileChange {
  path: string;
  change: "added" | "modified" | "deleted";
}

export async function captureWorkspaceSnapshot(
  projectRoot: string,
  options: SnapshotOptions = {},
): Promise<WorkspaceSnapshot> {
  const root = await realpath(projectRoot);
  const files = new Map<string, WorkspaceFile>();
  const ignored = options.ignoredDirectories ?? DEFAULT_IGNORES;
  const maxFiles = options.maxFiles ?? 100_000;
  const maxFileBytes = options.maxFileBytes ?? 10 * 1024 * 1024;

  await walk(root, "");
  return { capturedAt: new Date().toISOString(), files };

  async function walk(directory: string, relativeDirectory: string): Promise<void> {
    const entries = [];
    const handle = await opendir(directory);
    for await (const entry of handle) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.includes("\0")) throw new Error("NUL is forbidden in workspace paths");
      if (entry.isDirectory() && ignored.has(entry.name)) continue;
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolutePath = resolve(root, relativePath);
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (info.isFile()) {
        if (files.size >= maxFiles) throw new Error(`Workspace snapshot exceeds ${maxFiles} files`);
        if (info.size > maxFileBytes) continue;
        const data = await readFile(absolutePath);
        files.set(relativePath, {
          path: relativePath,
          hash: `sha256:${createHash("sha256").update(data).digest("hex")}`,
          size: info.size,
        });
      }
    }
  }
}

export function diffSnapshots(previous: WorkspaceSnapshot, current: WorkspaceSnapshot): FileChange[] {
  const paths = new Set([...previous.files.keys(), ...current.files.keys()]);
  const changes: FileChange[] = [];
  for (const path of [...paths].sort()) {
    const before = previous.files.get(path);
    const after = current.files.get(path);
    if (!before && after) changes.push({ path, change: "added" });
    else if (before && !after) changes.push({ path, change: "deleted" });
    else if (before?.hash !== after?.hash) changes.push({ path, change: "modified" });
  }
  return changes;
}

export async function normalizeProjectPath(projectRoot: string, input: string): Promise<string> {
  if (input.includes("\0")) throw new Error("NUL is forbidden in paths");
  const root = await realpath(projectRoot);
  const candidate = resolve(root, input.replaceAll("\\", "/"));
  assertInside(root, candidate);

  const existingAncestor = await nearestExistingRealPath(candidate);
  assertInside(root, existingAncestor);
  return relative(root, candidate).split(sep).join("/") || ".";
}

async function nearestExistingRealPath(candidate: string): Promise<string> {
  let current = candidate;
  for (;;) {
    const existing = await realpath(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing) return existing;
    const parent = dirname(current);
    if (parent === current) throw new Error(`No existing path ancestor: ${candidate}`);
    current = parent;
  }
}

function assertInside(root: string, candidate: string): void {
  const path = relative(root, candidate);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`Path escapes project root: ${candidate}`);
  }
}
