import { join } from "node:path";

import { uuidV7 } from "../storage/id.js";
import { appendJsonl, readJsonlRecover } from "../storage/jsonl.js";
import type { LearningPaths } from "../storage/paths.js";
import type { ReflectionJob } from "./model.js";

export class ReflectionQueue {
  constructor(
    private readonly paths: LearningPaths,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async enqueue(incidentId: string): Promise<ReflectionJob> {
    const existing = (await this.latest()).find(
      (job) => job.incident_id === incidentId && ["pending", "processing"].includes(job.state),
    );
    if (existing) return existing;
    return this.append({
      schema_version: 1,
      id: uuidV7(this.now().getTime()),
      incident_id: incidentId,
      state: "pending",
      attempts: 0,
      timestamp: this.now().toISOString(),
    });
  }

  async pending(): Promise<ReflectionJob[]> {
    return (await this.latest()).filter(({ state }) => state === "pending");
  }

  async mark(job: ReflectionJob, state: ReflectionJob["state"], detail?: { error?: string; reflectionId?: string }): Promise<ReflectionJob> {
    return this.append({
      ...job,
      state,
      attempts: state === "processing" ? job.attempts + 1 : job.attempts,
      timestamp: this.now().toISOString(),
      ...(detail?.error ? { error: detail.error.slice(0, 4000) } : {}),
      ...(detail?.reflectionId ? { reflection_id: detail.reflectionId } : {}),
    });
  }

  private async latest(): Promise<ReflectionJob[]> {
    const result = await readJsonlRecover<ReflectionJob>(join(this.paths.reflections, "queue.jsonl"));
    const latest = new Map<string, ReflectionJob>();
    for (const job of result.records) latest.set(job.id, job);
    return [...latest.values()];
  }

  private async append(job: ReflectionJob): Promise<ReflectionJob> {
    await appendJsonl(join(this.paths.reflections, "queue.jsonl"), job);
    return job;
  }
}
