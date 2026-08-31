import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { createSchemaRegistry } from "../schemas/validator.js";
import { contentHash } from "../storage/canonical-json.js";
import { uuidV7 } from "../storage/id.js";
import { appendJsonl, readJsonlRecover } from "../storage/jsonl.js";
import type { LearningPaths } from "../storage/paths.js";
import type { LearningGuardConfig } from "../config/defaults.js";
import { incidentFingerprint } from "./dedupe.js";
import type { Incident, IncidentDraft } from "./model.js";
import { redactText } from "./redact.js";

export interface IncidentContext {
  projectRoot: string;
  sessionId: string;
  turnIndex: number;
  cwd: string;
}

export class IncidentStore {
  #sessionCount = 0;

  constructor(
    private readonly paths: LearningPaths,
    private readonly schemaDirectory: string,
    private readonly config: LearningGuardConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(draft: IncidentDraft, context: IncidentContext): Promise<Incident> {
    if (this.#sessionCount >= this.config.limits.max_incidents_per_session) {
      throw new Error("Incident limit reached for this session");
    }
    const createdAt = this.now();
    const projectFingerprint = contentHash(resolvePrivacySafeRoot(context.projectRoot));
    const fields = [draft.summary, draft.expected, draft.observed].map((value) =>
      redactText(value, {
        redactHome: this.config.privacy.redact_absolute_home_paths,
        secretPatterns: this.config.privacy.secret_patterns,
      })
    );
    const patterns = [...new Set(fields.flatMap(({ patterns }) => patterns))];
    const redactedDraft = { ...draft, summary: fields[0]!.value, expected: fields[1]!.value, observed: fields[2]!.value };
    const incident: Incident = {
      schema_version: 1,
      id: uuidV7(createdAt.getTime()),
      created_at: createdAt.toISOString(),
      scope: { kind: "project", project_root_fingerprint: projectFingerprint },
      session: { id: context.sessionId, turn_index: context.turnIndex, cwd: context.cwd },
      trigger: draft.trigger,
      summary: redactedDraft.summary,
      expected: redactedDraft.expected,
      observed: redactedDraft.observed,
      evidence_refs: [...new Set(draft.evidenceRefs)],
      redaction: { applied: patterns.length > 0, patterns },
      status: draft.status ?? "open",
      dedupe_fingerprint: incidentFingerprint(projectFingerprint, redactedDraft),
    };
    const schemas = await createSchemaRegistry(this.schemaDirectory);
    schemas.assert("incident", incident);
    const related = (await this.list()).filter(
      ({ dedupe_fingerprint: fingerprint }) => fingerprint === incident.dedupe_fingerprint,
    );
    await appendJsonl(join(this.paths.incidents, `${createdAt.toISOString().slice(0, 7)}.jsonl`), incident);
    for (const previous of related) {
      await this.appendRelation(previous.id, incident.id, "automatic-dedupe");
    }
    this.#sessionCount += 1;
    return incident;
  }

  async list(): Promise<Incident[]> {
    const names = await readdir(this.paths.incidents).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const records = (
      await Promise.all(
        names.filter((name) => /^\d{4}-\d{2}(?:\..+)?\.jsonl$/u.test(name)).sort()
          .map((name) => readJsonlRecover<Incident>(join(this.paths.incidents, name))),
      )
    ).flatMap(({ records: items }) => items);
    const schemas = await createSchemaRegistry(this.schemaDirectory);
    for (const incident of records) schemas.assert("incident", incident);
    return records;
  }

  async get(id: string): Promise<Incident> {
    const incident = (await this.list()).find((item) => item.id === id);
    if (!incident) throw new Error(`Incident not found: ${id}`);
    return incident;
  }

  async relate(leftId: string, rightId: string, actor: string): Promise<void> {
    if (leftId === rightId) throw new Error("Cannot relate an incident to itself");
    await Promise.all([this.get(leftId), this.get(rightId)]);
    await this.appendRelation(leftId, rightId, actor);
  }

  private async appendRelation(leftId: string, rightId: string, actor: string): Promise<void> {
    const timestamp = this.now();
    await appendJsonl(join(this.paths.incidents, "relations.jsonl"), {
      schema_version: 1,
      id: uuidV7(timestamp.getTime()),
      timestamp: timestamp.toISOString(),
      left_incident_id: leftId,
      right_incident_id: rightId,
      actor,
    });
  }
}

function resolvePrivacySafeRoot(projectRoot: string): string {
  return projectRoot.replace(/\\/gu, "/").normalize("NFC");
}
