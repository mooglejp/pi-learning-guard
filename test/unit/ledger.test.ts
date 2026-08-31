import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EvidenceLedger } from "../../src/ledger/store.js";
import {
  captureWorkspaceSnapshot,
  normalizeProjectPath,
} from "../../src/ledger/reconcile.js";
import type { CanonicalCommand } from "../../src/ledger/model.js";
import {
  normalizeCommand,
  normalizeToolCall,
  normalizeToolResult,
} from "../../src/verifier/normalizers.js";

const fixedTime = () => "2026-08-31T00:00:00.000Z";

test("command evidence is invalidated by a later relevant change", () => {
  const ledger = new EvidenceLedger("session-1", fixedTime);
  const command: CanonicalCommand = {
    executable: "npm",
    args: ["run", "typecheck"],
    cwd: "/project",
  };
  ledger.recordToolCall({
    id: "call-1",
    toolName: "bash",
    input: { command: "npm run typecheck" },
    cwd: "/project",
    command,
    targetPaths: [],
  });
  ledger.recordToolResult({ toolCallId: "call-1", isError: false, exitCode: 0 });

  assert.equal(
    ledger.commandSucceeded({
      command,
      relevantPaths: new Set(["src/index.ts"]),
      afterLastRelevantChange: true,
    }).matched,
    true,
  );

  ledger.reconcile(
    { capturedAt: fixedTime(), files: new Map() },
    {
      capturedAt: fixedTime(),
      files: new Map([
        [
          "src/index.ts",
          { path: "src/index.ts", hash: `sha256:${"a".repeat(64)}`, size: 1 },
        ],
      ]),
    },
  );
  assert.equal(
    ledger.commandSucceeded({
      command,
      relevantPaths: new Set(["src/index.ts"]),
      afterLastRelevantChange: true,
    }).matched,
    false,
  );
});

test("workspace reconciliation sees changes made outside edit/write tools", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-workspace-"));
  try {
    await writeFile(join(directory, "existing.txt"), "before", "utf8");
    const before = await captureWorkspaceSnapshot(directory);
    await writeFile(join(directory, "existing.txt"), "after", "utf8");
    await writeFile(join(directory, "created.txt"), "new", "utf8");
    const after = await captureWorkspaceSnapshot(directory);
    const ledger = new EvidenceLedger("session-2", fixedTime);
    assert.deepEqual(
      ledger.reconcile(before, after).map((event) =>
        event.kind === "file_change" ? [event.path, event.change] : []
      ),
      [
        ["created.txt", "added"],
        ["existing.txt", "modified"],
      ],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("path normalization rejects traversal and symlink escape", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-path-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-learning-outside-"));
  try {
    await assert.rejects(normalizeProjectPath(directory, "../outside"), /escapes project root/u);
    await symlink(outside, join(directory, "escape"), "dir");
    await assert.rejects(normalizeProjectPath(directory, "escape"), /escapes project root/u);
    await assert.rejects(normalizeProjectPath(directory, "escape/not-created.txt"), /escapes project root/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("normalizers preserve argv exactly and refuse compound shell programs", async () => {
  assert.deepEqual(normalizeCommand('npm run "type check"', "/project"), {
    executable: "npm",
    args: ["run", "type check"],
    cwd: "/project",
  });
  assert.equal(normalizeCommand("npm test && npm publish", "/project"), undefined);
  assert.deepEqual(normalizeToolResult("call-1", { content: "exit code: 7" }), {
    toolCallId: "call-1",
    isError: true,
    exitCode: 7,
  });

  const directory = await mkdtemp(join(tmpdir(), "pi-learning-normalizer-"));
  try {
    const call = await normalizeToolCall(
      { toolCallId: "edit-1", toolName: "edit", input: { path: "src/file.ts" } },
      directory,
    );
    assert.deepEqual(call.targetPaths, ["src/file.ts"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
