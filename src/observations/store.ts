import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { createSchemaRegistry } from "../schemas/validator.js";
import { uuidV7 } from "../storage/id.js";
import { appendJsonl, readJsonlRecover } from "../storage/jsonl.js";
import type { LearningPaths } from "../storage/paths.js";
import type { Observation, ObservationReport } from "./model.js";

export class ObservationStore {
  constructor(
    private readonly paths: LearningPaths,
    private readonly schemaDirectory: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record(observation: Observation): Promise<void> {
    const schemas = await createSchemaRegistry(this.schemaDirectory);
    schemas.assert("observation", observation);
    await appendJsonl(
      join(this.paths.observations, `${observation.timestamp.slice(0, 7)}.jsonl`),
      observation,
    );
  }

  async list(since?: Date): Promise<Observation[]> {
    const names = await readdir(this.paths.observations).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const observations = (
      await Promise.all(
        names.filter((name) => /^\d{4}-\d{2}(?:\..+)?\.jsonl$/u.test(name)).sort()
          .map((name) => readJsonlRecover<Observation>(join(this.paths.observations, name))),
      )
    ).flatMap(({ records }) => records)
      .filter((observation) => !since || new Date(observation.timestamp) >= since);
    const schemas = await createSchemaRegistry(this.schemaDirectory);
    for (const observation of observations) schemas.assert("observation", observation);
    return observations;
  }

  async feedback(observationId: string, feedback: "confirmed_violation" | "disputed"): Promise<Observation> {
    const original = (await this.list()).find(({ id }) => id === observationId);
    if (!original) throw new Error(`Observation not found: ${observationId}`);
    const timestamp = this.now();
    const event: Observation = {
      ...original,
      id: uuidV7(timestamp.getTime()),
      timestamp: timestamp.toISOString(),
      matched: false,
      decision: "not_applicable",
      evidence_refs: [],
      user_feedback: feedback,
    };
    await this.record(event);
    return event;
  }

  async report(since?: Date, ruleId?: string, ruleContentHash?: string): Promise<ObservationReport[]> {
    const observations = (await this.list(since)).filter((item) =>
      (!ruleId || item.rule_id === ruleId) &&
      (!ruleContentHash || item.rule_content_hash === ruleContentHash)
    );
    const grouped = new Map<string, Observation[]>();
    for (const observation of observations) {
      const values = grouped.get(observation.rule_id) ?? [];
      values.push(observation);
      grouped.set(observation.rule_id, values);
    }
    return [...grouped.entries()].map(([id, values]) => {
      const confirmed = values.filter(({ user_feedback }) => user_feedback === "confirmed_violation").length;
      const disputed = values.filter(({ user_feedback }) => user_feedback === "disputed").length;
      const feedbackCount = confirmed + disputed;
      return {
        ruleId: id,
        matched: values.filter(({ matched }) => matched).length,
        wouldBlock: values.filter(({ decision }) => decision === "would_block").length,
        confirmedViolation: confirmed,
        disputed,
        evaluationError: values.filter(({ decision }) => decision === "evaluation_error").length,
        distinctSessions: new Set(values.map(({ session_id }) => session_id)).size,
        feedbackCount,
        disputeRate: feedbackCount === 0 ? 0 : disputed / feedbackCount,
      };
    }).sort((left, right) => left.ruleId.localeCompare(right.ruleId));
  }
}
