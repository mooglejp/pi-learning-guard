import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { loadConfig } from "../../src/config/load.js";
import { createSchemaRegistry } from "../../src/schemas/validator.js";

const schemaDirectory = resolve("schemas");

test("all schema documents compile and defaults validate", async () => {
  const schemas = await createSchemaRegistry(schemaDirectory);
  assert.equal(schemas.validate("config", DEFAULT_CONFIG).valid, true);
});

test("strict schemas reject unknown fields", async () => {
  const schemas = await createSchemaRegistry(schemaDirectory);
  const invalid = { ...DEFAULT_CONFIG, surprise: true };
  const result = schemas.validate("config", invalid);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.keyword === "additionalProperties"));
});

test("rule schema rejects unknown operators", async () => {
  const schemas = await createSchemaRegistry(schemaDirectory);
  const rule = sampleRule();
  assert.equal(schemas.validate("rule", rule).valid, true);
  rule.when.all[0]!.operator = "regex";
  assert.equal(schemas.validate("rule", rule).valid, false);
});

test("invalid config safely falls back to defaults with a warning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-config-"));
  try {
    const path = join(directory, "config.yaml");
    await writeFile(path, "schema_version: 1\nenabled: true\nunknown: true\n", "utf8");
    const result = await loadConfig(path, schemaDirectory);
    assert.equal(result.config, DEFAULT_CONFIG);
    assert.equal(result.warnings.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function sampleRule() {
  return {
    schema_version: 1,
    id: "ts-typecheck-after-edit",
    revision: 1,
    scope: { kind: "project" },
    metadata: {
      title: "Typecheck",
      description: "Require typecheck after TypeScript edits",
      source_incidents: ["0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1"],
      owner: "local-user",
      created_at: "2026-08-31T10:20:00Z",
    },
    state: "shadow",
    severity: "error",
    phase: "completion",
    when: {
      all: [{ fact: "changed_files", operator: "any_glob", value: ["**/*.ts"] }],
    },
    require: {
      all: [
        {
          evidence: "command_succeeded",
          command: { executable: "npm", args: ["run", "typecheck"] },
          cwd: "project_root",
          after_last_relevant_change: true,
        },
      ],
    },
    on_violation: {
      action: "block",
      reason_code: "REQUIRED_TYPECHECK_MISSING",
      message: "Typecheck evidence is missing.",
      remediation: ["Run npm run typecheck."],
    },
    promotion: {
      mode: "manual",
      minimum_shadow_matches: 10,
      minimum_distinct_sessions: 3,
      maximum_dispute_rate: 0.01,
      minimum_distinct_incidents: 2,
    },
    safety: { side_effect: "none", may_execute_command: false, timeout_ms: 0 },
  };
}
