import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../../src/artifacts/store.js";
import { contentHash } from "../../src/storage/canonical-json.js";
import { learningPaths } from "../../src/storage/paths.js";

test("approved artifact loading rejects a symlink source", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-symlink-"));
  const paths = learningPaths(join(directory, "learning"));
  try {
    const content = "Injected instructions";
    const candidate = {
      schema_version: 1,
      id: "0198e7c5-8e40-7cf0-b630-41126939599f",
      incident_ids: [], reflection_ids: [], artifact_type: "knowledge",
      scope: "project", state: "active", created_at: "2026-08-31T00:00:00Z",
      created_by: "user", content_hash: contentHash(content), content,
    };
    const target = join(directory, "outside.json");
    await writeFile(target, JSON.stringify(candidate), "utf8");
    const candidateDirectory = join(paths.candidates, "knowledge");
    await mkdir(candidateDirectory, { recursive: true });
    await symlink(target, join(candidateDirectory, `${candidate.id}.json`));
    await assert.rejects(new ArtifactStore(paths).list(), /regular file/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
