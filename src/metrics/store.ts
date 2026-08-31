import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { contentHash } from "../storage/canonical-json.js";
import { appendJsonl, readJsonlRecover } from "../storage/jsonl.js";
import type { LearningPaths } from "../storage/paths.js";
import type { VerificationResult } from "../verifier/types.js";

export interface HookMetric {
  schema_version: 1;
  timestamp: string;
  session_hash: string;
  hook: "tool_call" | "turn_end" | "agent_end" | "finish_task";
  latency_ms: number;
  evaluations: number;
  blocks: number;
  warnings: number;
  shadow_events: number;
  evaluation_errors: number;
  active_passes: number;
  active_warns: number;
  active_blocks: number;
  shadow_matches: number;
}

interface OperationalMetric {
  schema_version: 1;
  timestamp: string;
  event: "ledger_storage_error" | "observation_storage_error" | "incident_storage_error" | "follow_up_prevented";
  count: number;
}

export class MetricsStore {
  constructor(private readonly paths: LearningPaths) {}

  async record(hook: HookMetric["hook"], sessionId: string, startedAt: number, result: VerificationResult): Promise<void> {
    const timestamp = new Date();
    const record: HookMetric = {
      schema_version: 1,
      timestamp: timestamp.toISOString(),
      session_hash: contentHash(sessionId),
      hook,
      latency_ms: Math.max(0, performance.now() - startedAt),
      evaluations: result.evaluations.length,
      blocks: result.violations.length,
      warnings: result.warnings.length,
      shadow_events: result.shadowObservations.length,
      evaluation_errors: result.evaluations.filter(({ decision }) => decision.kind === "evaluation_error").length,
      active_passes: result.evaluations.filter(({ state, decision }) => state === "active" && decision.kind === "pass").length,
      active_warns: result.evaluations.filter(({ state, decision }) => state === "active" && decision.kind === "warn").length,
      active_blocks: result.evaluations.filter(({ state, decision }) => state === "active" && decision.kind === "block").length,
      shadow_matches: result.evaluations.filter(({ state, decision }) => state === "shadow" && decision.kind !== "not_applicable").length,
    };
    await appendJsonl(join(this.paths.root, "metrics", `${timestamp.toISOString().slice(0, 7)}.jsonl`), record);
  }

  async recordOperational(event: OperationalMetric["event"]): Promise<void> {
    const timestamp = new Date();
    await appendJsonl(join(this.paths.root, "metrics", `${timestamp.toISOString().slice(0, 7)}.operations.jsonl`), {
      schema_version: 1,
      timestamp: timestamp.toISOString(),
      event,
      count: 1,
    } satisfies OperationalMetric);
  }

  async report(): Promise<Record<string, unknown>> {
    const directory = join(this.paths.root, "metrics");
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const records: HookMetric[] = [];
    for (const name of names.filter((value) =>
      /^\d{4}-\d{2}(?:\..+)?\.jsonl$/u.test(value) && !value.includes(".operations")
    ).sort()) {
      records.push(...(await readJsonlRecover<HookMetric>(join(directory, name))).records);
    }
    const latencies = records.map(({ latency_ms: value }) => value).sort((a, b) => a - b);
    const incidents = await readJsonlDirectory(this.paths.incidents, /^\d{4}-\d{2}(?:\..+)?\.jsonl$/u);
    const relations = await readJsonlDirectory(this.paths.incidents, /^relations(?:\..+)?\.jsonl$/u);
    const queue = await readJsonlRecover<Record<string, unknown>>(join(this.paths.reflections, "queue.jsonl"))
      .then(({ records: values }) => values, () => []);
    const observations = await readJsonlDirectory(this.paths.observations, /^\d{4}-\d{2}(?:\..+)?\.jsonl$/u);
    const transitions = await readJsonlDirectory(this.paths.transitions, /^\d{4}-\d{2}(?:\..+)?\.jsonl$/u);
    const candidates = await readCandidates(this.paths.candidates);
    const operational = await readJsonlDirectory(directory, /^\d{4}-\d{2}\.operations(?:\..+)?\.jsonl$/u) as unknown as OperationalMetric[];
    return {
      records: records.length,
      blocks: records.reduce((sum, value) => sum + value.blocks, 0),
      evaluation_errors: records.reduce((sum, value) => sum + value.evaluation_errors, 0),
      active: {
        passes: records.reduce((sum, value) => sum + (value.active_passes ?? 0), 0),
        warns: records.reduce((sum, value) => sum + (value.active_warns ?? 0), 0),
        blocks: records.reduce((sum, value) => sum + (value.active_blocks ?? 0), 0),
      },
      latency_ms: {
        p50: percentile(latencies, 0.5),
        p95: percentile(latencies, 0.95),
        p99: percentile(latencies, 0.99),
      },
      incidents: {
        created: incidents.length,
        deduplicated: relations.filter(({ actor }) => actor === "automatic-dedupe").length,
      },
      reflection: {
        completed: queue.filter(({ state }) => state === "completed").length,
        failed: queue.filter(({ state }) => state === "failed").length,
        timeout: queue.filter(({ state, error }) => state === "failed" && /timed out/iu.test(String(error))).length,
      },
      candidates: Object.fromEntries(["knowledge", "skill", "verifier"].map((type) => [
        type,
        candidates.filter(({ artifact_type: candidateType }) => candidateType === type).length,
      ])),
      observations: {
        shadow_matches: records.reduce((sum, value) => sum + (value.shadow_matches ?? 0), 0),
        would_block: observations.filter(({ decision }) => decision === "would_block").length,
        disputed: observations.filter(({ user_feedback }) => user_feedback === "disputed").length,
        evaluation_error: observations.filter(({ decision }) => decision === "evaluation_error").length,
      },
      transitions: {
        promoted: transitions.filter(({ to, artifact_type: type }) => to === "active" && type === undefined).length,
        suspended: transitions.filter(({ to, artifact_type: type }) => to === "suspended" && type === undefined).length,
        retired: transitions.filter(({ to, artifact_type: type }) => to === "retired" && type === undefined).length,
      },
      operational: {
        ledger_storage_errors: sumOperational(operational, "ledger_storage_error"),
        observation_storage_errors: sumOperational(operational, "observation_storage_error"),
        incident_storage_errors: sumOperational(operational, "incident_storage_error"),
        follow_up_prevented: sumOperational(operational, "follow_up_prevented"),
      },
    };
  }
}

function sumOperational(records: readonly OperationalMetric[], event: OperationalMetric["event"]): number {
  return records.filter((record) => record.event === event).reduce((sum, record) => sum + record.count, 0);
}

async function readJsonlDirectory(directory: string, pattern: RegExp): Promise<Record<string, unknown>[]> {
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const values: Record<string, unknown>[] = [];
  for (const name of names.filter((value) => pattern.test(value)).sort()) {
    values.push(...(await readJsonlRecover<Record<string, unknown>>(join(directory, name))).records);
  }
  return values;
}

async function readCandidates(root: string): Promise<Record<string, unknown>[]> {
  const values: Record<string, unknown>[] = [];
  for (const directoryName of ["knowledge", "skills", "verifiers"]) {
    const directory = join(root, directoryName);
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : Promise.reject(error));
    for (const name of names.filter((value) => value.endsWith(".json"))) {
      values.push(JSON.parse(await readFile(join(directory, name), "utf8")) as Record<string, unknown>);
    }
  }
  return values;
}

function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!;
}
