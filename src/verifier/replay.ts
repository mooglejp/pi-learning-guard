import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { LedgerEvent, WorkspaceSnapshot } from "../ledger/model.js";
import { EvidenceLedger } from "../ledger/store.js";
import { evaluateRule } from "./engine.js";
import type { CompiledRule, RuleDecision, RulePhase, VerificationContext } from "./types.js";

export interface ReplaySnapshot {
  captured_at: string;
  files: Array<{ path: string; hash: string; size: number }>;
}

export interface ReplayFixture {
  schema_version?: 1;
  session_id: string;
  project_root: string;
  phase: RulePhase;
  timestamp: string;
  baseline: ReplaySnapshot;
  current: ReplaySnapshot;
  events: LedgerEvent[];
  session_mode: "standard" | "strict";
  working_tree_dirty: boolean;
  expected_violation?: boolean;
  tool_call?: VerificationContext["toolCall"];
  tool_result_error?: boolean;
  exit_code?: number | null;
}

export interface ReplayResult {
  fixture: string;
  expectedViolation: boolean;
  actualViolation: boolean;
  decision: RuleDecision;
  passed: boolean;
}

export function evaluateReplayFixture(
  compiled: CompiledRule,
  fixture: ReplayFixture,
  fixtureName = "fixture",
): ReplayResult {
  const context: VerificationContext = {
    projectRoot: fixture.project_root,
    phase: fixture.phase,
    timestamp: fixture.timestamp,
    baseline: reviveSnapshot(fixture.baseline),
    current: reviveSnapshot(fixture.current),
    ledger: EvidenceLedger.fromEvents(fixture.session_id, fixture.events),
    sessionMode: fixture.session_mode,
    workingTreeDirty: fixture.working_tree_dirty,
    ...(fixture.tool_call ? { toolCall: fixture.tool_call } : {}),
    ...(fixture.tool_result_error === undefined ? {} : { toolResultError: fixture.tool_result_error }),
    ...(fixture.exit_code === undefined ? {} : { exitCode: fixture.exit_code }),
  };
  const decision = evaluateRule(compiled, context).decision;
  const actualViolation = decision.kind === "block" || decision.kind === "warn";
  const expectedViolation = fixture.expected_violation ?? fixtureName.endsWith(".positive.json");
  return {
    fixture: fixtureName,
    expectedViolation,
    actualViolation,
    decision,
    passed: actualViolation === expectedViolation && decision.kind !== "evaluation_error",
  };
}

export async function runPromotionReplay(
  compiled: CompiledRule,
  projectRoot: string,
): Promise<{ passed: boolean; results: ReplayResult[] }> {
  const directory = join(projectRoot, "test", "replay");
  const names = [`${compiled.rule.id}.positive.json`, `${compiled.rule.id}.negative.json`];
  const results: ReplayResult[] = [];
  for (const name of names) {
    const source = await readFile(join(directory, name), "utf8");
    const fixture = JSON.parse(source) as ReplayFixture;
    results.push(evaluateReplayFixture(compiled, fixture, name));
  }
  return { passed: results.every((result) => result.passed), results };
}

function reviveSnapshot(snapshot: ReplaySnapshot): WorkspaceSnapshot {
  return {
    capturedAt: snapshot.captured_at,
    files: new Map(snapshot.files.map((file) => [file.path, { path: file.path, hash: file.hash, size: file.size }])),
  };
}
