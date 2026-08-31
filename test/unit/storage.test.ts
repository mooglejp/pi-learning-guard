import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { atomicWriteFile } from "../../src/storage/atomic-file.js";
import { canonicalize, contentHash } from "../../src/storage/canonical-json.js";
import { appendJsonl, readJsonlRecover } from "../../src/storage/jsonl.js";
import { learningPaths } from "../../src/storage/paths.js";
import { maintainStorage } from "../../src/storage/retention.js";
import { MetricsStore } from "../../src/metrics/store.js";

test("canonical JSON is stable, newline-normalized, and rejects unsafe values", () => {
  const left = { z: 1, a: "one\r\ntwo", nested: { b: true, a: false } };
  const right = { nested: { a: false, b: true }, a: "one\ntwo", z: 1 };
  assert.equal(canonicalize(left), canonicalize(right));
  assert.equal(contentHash(left), contentHash(right));
  assert.match(contentHash(left), /^sha256:[0-9a-f]{64}$/u);
  assert.throws(() => canonicalize({ value: Number.NaN }), /non-finite/u);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalize(cyclic), /cyclic/u);
});

test("atomic writes replace a complete file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-storage-"));
  try {
    const path = join(directory, "state.json");
    await atomicWriteFile(path, "first");
    await atomicWriteFile(path, "second");
    assert.equal(await readFile(path, "utf8"), "second");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent JSONL writers retain every complete record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-jsonl-"));
  try {
    const path = join(directory, "events.jsonl");
    await Promise.all(Array.from({ length: 40 }, (_, index) => appendJsonl(path, { index })));
    const result = await readJsonlRecover<{ index: number }>(path);
    assert.equal(result.recovered, false);
    assert.deepEqual(
      result.records.map(({ index }) => index).sort((a, b) => a - b),
      Array.from({ length: 40 }, (_, index) => index),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an incomplete JSONL tail is quarantined and the valid prefix restored", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-recovery-"));
  try {
    const path = join(directory, "events.jsonl");
    await writeFile(path, '{"index":1}\n{"index":2', "utf8");
    const result = await readJsonlRecover<{ index: number }>(path);
    assert.equal(result.recovered, true);
    assert.deepEqual(result.records, [{ index: 1 }]);
    assert.equal(await readFile(path, "utf8"), '{"index":1}\n');
    assert.equal(await readFile(result.quarantinedTailPath!, "utf8"), '{"index":2');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("corruption before the tail fails instead of discarding later records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-corruption-"));
  try {
    const path = join(directory, "events.jsonl");
    await writeFile(path, '{"index":1}\nnot-json\n{"index":3}\n', "utf8");
    await assert.rejects(readJsonlRecover(path), /line 2/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("metrics aggregate without storing a raw session id", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-metrics-"));
  try {
    const paths = learningPaths(directory);
    const metrics = new MetricsStore(paths);
    await metrics.record("tool_call", "private-session", performance.now(), {
      blocked: false, evaluations: [], violations: [], warnings: [], shadowObservations: [],
    });
    const source = await readFile(join(directory, "metrics", `${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8");
    assert.doesNotMatch(source, /private-session/u);
    assert.deepEqual((await metrics.report()).records, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("retention is dry-run by default and apply removes expired ledger files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-retention-"));
  const paths = learningPaths(directory);
  const old = join(paths.ledger, "old.jsonl");
  try {
    await mkdir(paths.ledger, { recursive: true });
    await writeFile(old, "{}\n", "utf8");
    await utimes(old, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const now = new Date("2026-08-31T00:00:00Z");
    assert.equal((await maintainStorage(paths, { now, dryRun: true })).deleted.length, 1);
    assert.equal(await access(old).then(() => true, () => false), true);
    await maintainStorage(paths, { now });
    assert.equal(await access(old).then(() => true, () => false), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
