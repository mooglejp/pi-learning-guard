import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { EvidenceLedger } from "../../src/ledger/store.js";
import { canonicalize } from "../../src/storage/canonical-json.js";
import { compileRuleYaml } from "../../src/verifier/compiler.js";
import { evaluateRules } from "../../src/verifier/engine.js";
import type { VerificationContext } from "../../src/verifier/types.js";

const schemaDirectory = resolve("schemas");

test("property: canonicalization is idempotent for generated JSON values", () => {
  const random = lcg(42);
  for (let index = 0; index < 500; index += 1) {
    const value = generatedJson(random, 0);
    const once = canonicalize(value);
    assert.equal(canonicalize(JSON.parse(once)), once);
  }
});

test("property: arbitrary YAML never escapes as a non-Error crash", async () => {
  const random = lcg(7);
  const alphabet = "abcXYZ0123: []{}&*!\n-_/.$";
  for (let index = 0; index < 100; index += 1) {
    const length = Math.floor(random() * 200);
    const source = Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
    try {
      await compileRuleYaml(source, schemaDirectory);
    } catch (error) {
      assert.equal(error instanceof Error, true);
    }
  }
});

test("property: a shadow rule never blocks any generated context", async () => {
  const compiled = await compileRuleYaml(shadowRuleYaml(), schemaDirectory);
  const random = lcg(99);
  for (let index = 0; index < 200; index += 1) {
    const context = contextWithFile(random() > 0.5 ? "src/file.ts" : "README.md");
    assert.equal(evaluateRules([compiled], context).blocked, false);
  }
});

function contextWithFile(path: string): VerificationContext {
  return {
    projectRoot: "/project",
    phase: "completion",
    timestamp: "2026-08-31T00:00:00Z",
    baseline: { capturedAt: "before", files: new Map() },
    current: {
      capturedAt: "after",
      files: new Map([[path, { path, hash: `sha256:${"a".repeat(64)}`, size: 1 }]]),
    },
    ledger: new EvidenceLedger("property-session"),
    sessionMode: "standard",
    workingTreeDirty: true,
  };
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function generatedJson(random: () => number, depth: number): unknown {
  if (depth > 3) return Math.floor(random() * 1000);
  const kind = Math.floor(random() * 6);
  if (kind === 0) return null;
  if (kind === 1) return random() > 0.5;
  if (kind === 2) return Math.floor(random() * 10000) / 10;
  if (kind === 3) return `text-${Math.floor(random() * 1000)}\r\nline`;
  if (kind === 4) return Array.from({ length: Math.floor(random() * 5) }, () => generatedJson(random, depth + 1));
  return Object.fromEntries(
    Array.from({ length: Math.floor(random() * 5) }, (_, index) => [
      `key-${index}-${Math.floor(random() * 100)}`,
      generatedJson(random, depth + 1),
    ]),
  );
}

function shadowRuleYaml(): string {
  return `schema_version: 1
id: property-shadow
revision: 1
scope: { kind: project }
metadata:
  title: Property rule
  description: Property rule
  source_incidents: []
  owner: test
  created_at: 2026-08-31T00:00:00Z
state: shadow
severity: error
phase: completion
when:
  all: [{ fact: changed_files, operator: any_glob, value: ["**/*.ts"] }]
require:
  all: [{ evidence: working_tree_clean }]
on_violation:
  action: block
  reason_code: PROPERTY_TEST
  message: Test
  remediation: [Test]
promotion:
  mode: manual
  minimum_shadow_matches: 1
  minimum_distinct_sessions: 1
  maximum_dispute_rate: 0
  minimum_distinct_incidents: 0
safety: { side_effect: none, may_execute_command: false, timeout_ms: 0 }
`;
}
