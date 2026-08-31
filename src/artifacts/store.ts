import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { stringify } from "yaml";

import type { Incident } from "../incidents/model.js";
import type { Reflection } from "../reflection/model.js";
import { atomicWriteFile } from "../storage/atomic-file.js";
import { contentHash } from "../storage/canonical-json.js";
import { uuidV7 } from "../storage/id.js";
import { appendJsonl } from "../storage/jsonl.js";
import type { LearningPaths } from "../storage/paths.js";
import { classifyReflection } from "./classifier.js";
import type { ArtifactCandidate } from "./model.js";
import { instantiateVerifier } from "./verifier.js";
import { compileRuleYaml } from "../verifier/compiler.js";
import type { VerifierRule } from "../verifier/types.js";

export class ArtifactStore {
  constructor(
    private readonly paths: LearningPaths,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async stage(
    reflection: Reflection,
    incident: Incident,
    options: { promotionMode?: "manual" | "automatic" } = {},
  ): Promise<ArtifactCandidate> {
    const artifactType = classifyReflection(reflection);
    const content = artifactType === "verifier"
      ? instantiateVerifier(reflection, incident, options.promotionMode)
      : artifactType === "knowledge"
        ? knowledgeContent(reflection)
        : skillContent(reflection);
    const hash = contentHash(content);
    const duplicate = await this.findByHash(artifactType, hash);
    if (duplicate) return duplicate;
    const createdAt = this.now();
    const candidate: ArtifactCandidate = {
      schema_version: 1,
      id: uuidV7(createdAt.getTime()),
      incident_ids: [incident.id],
      reflection_ids: [reflection.id],
      artifact_type: artifactType,
      scope: "project",
      state: "candidate",
      created_at: createdAt.toISOString(),
      created_by: "critic",
      content_hash: hash,
      content,
    };
    await this.write(candidate);
    return candidate;
  }

  async list(): Promise<ArtifactCandidate[]> {
    const candidates: ArtifactCandidate[] = [];
    for (const type of ["knowledge", "skills", "verifiers"] as const) {
      const directory = join(this.paths.candidates, type);
      const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const name of names.filter((value) => value.endsWith(".json"))) {
        const path = join(directory, name);
        const metadata = await lstat(path);
        if (!metadata.isFile() || metadata.isSymbolicLink()) {
          throw new Error(`Candidate source must be a regular file: ${name}`);
        }
        if (process.platform !== "win32" && (metadata.mode & 0o022) !== 0) {
          throw new Error(`Candidate source is group/world writable: ${name}`);
        }
        const uid = process.getuid?.();
        if (process.platform !== "win32" && uid !== undefined && metadata.uid !== uid) {
          throw new Error(`Candidate source owner is not the current user: ${name}`);
        }
        const candidate = JSON.parse(await readFile(path, "utf8")) as ArtifactCandidate;
        if (name !== `${candidate.id}.json`) throw new Error(`Candidate filename/id mismatch: ${name}`);
        if (candidate.content_hash !== contentHash(candidate.content)) {
          throw new Error(`Candidate content integrity check failed: ${candidate.id}`);
        }
        candidates.push(candidate);
      }
    }
    return candidates;
  }

  async get(id: string): Promise<ArtifactCandidate> {
    const candidate = (await this.list()).find((item) => item.id === id);
    if (!candidate) throw new Error(`Candidate not found: ${id}`);
    return candidate;
  }

  async reject(id: string, reason = "Candidate rejected", actor = "local-user"): Promise<ArtifactCandidate> {
    const candidate = await this.get(id);
    if (candidate.state !== "candidate" && candidate.state !== "shadow") {
      throw new Error(`Candidate cannot be rejected from state ${candidate.state}`);
    }
    return this.update(candidate, { ...candidate, state: "rejected" }, reason, actor);
  }

  async promoteVerifierToShadow(id: string, schemaDirectory: string): Promise<ArtifactCandidate> {
    const candidate = await this.get(id);
    if (candidate.artifact_type !== "verifier" || candidate.state !== "candidate") {
      throw new Error("Only verifier candidates can enter shadow");
    }
    const rule = structuredClone(candidate.content) as VerifierRule;
    rule.state = "shadow";
    const source = stringify(rule, { lineWidth: 0, aliasDuplicateObjects: false });
    const compiled = await compileRuleYaml(source, schemaDirectory);
    await atomicWriteFile(
      join(this.paths.rules, `${compiled.rule.id}.r${compiled.rule.revision}.yaml`),
      source,
    );
    return this.update(candidate, {
      ...candidate,
      state: "shadow",
      content: rule,
      content_hash: contentHash(rule),
    }, "Verifier passed static and policy validation", "learning-guard");
  }

  async activateStaged(id: string, actor = "local-user"): Promise<ArtifactCandidate> {
    const candidate = await this.get(id);
    if (candidate.artifact_type === "verifier") throw new Error("Verifier activation must use promotion policy");
    if (candidate.state !== "candidate") throw new Error(`Candidate cannot activate from ${candidate.state}`);
    return this.update(candidate, { ...candidate, state: "active" }, "Approved artifact applied", actor);
  }

  private async findByHash(type: ArtifactCandidate["artifact_type"], hash: string): Promise<ArtifactCandidate | undefined> {
    return (await this.list()).find((candidate) => candidate.artifact_type === type && candidate.content_hash === hash);
  }

  private async write(candidate: ArtifactCandidate): Promise<void> {
    const directoryName = candidate.artifact_type === "knowledge"
      ? "knowledge"
      : candidate.artifact_type === "skill"
        ? "skills"
        : "verifiers";
    const directory = join(this.paths.candidates, directoryName);
    await mkdir(directory, { recursive: true });
    await atomicWriteFile(join(directory, `${candidate.id}.json`), `${JSON.stringify(candidate, null, 2)}\n`);
    if (candidate.artifact_type === "knowledge") {
      await atomicWriteFile(join(directory, `${candidate.id}.md`), String(candidate.content));
    } else if (candidate.artifact_type === "skill") {
      const skillDirectory = join(directory, candidate.id);
      await mkdir(skillDirectory, { recursive: true });
      await atomicWriteFile(join(skillDirectory, "SKILL.md"), String(candidate.content));
    } else {
      await atomicWriteFile(join(directory, `${candidate.id}.yaml`), stringify(candidate.content, { lineWidth: 0 }));
    }
  }

  private async update(
    previous: ArtifactCandidate,
    candidate: ArtifactCandidate,
    reason: string,
    actor: string,
  ): Promise<ArtifactCandidate> {
    const directoryName = candidate.artifact_type === "knowledge"
      ? "knowledge"
      : candidate.artifact_type === "skill"
        ? "skills"
        : "verifiers";
    await atomicWriteFile(
      join(this.paths.candidates, directoryName, `${candidate.id}.json`),
      `${JSON.stringify(candidate, null, 2)}\n`,
    );
    const timestamp = this.now();
    await appendJsonl(join(this.paths.transitions, `${timestamp.toISOString().slice(0, 7)}.jsonl`), {
      schema_version: 1,
      id: uuidV7(timestamp.getTime()),
      timestamp: timestamp.toISOString(),
      rule_id: candidate.id,
      revision: 1,
      from: previous.state,
      to: candidate.state,
      reason,
      actor,
      content_hash: candidate.content_hash,
      artifact_type: candidate.artifact_type,
    });
    return candidate;
  }
}

function knowledgeContent(reflection: Reflection): string {
  const text = reflection.proposal.parameters.text;
  if (typeof text !== "string" || !text.trim()) throw new Error("knowledge_note requires text");
  return `## Learned repository knowledge\n\n${text.trim()}\n`;
}

function skillContent(reflection: Reflection): string {
  const title = reflection.proposal.parameters.title;
  const steps = reflection.proposal.parameters.steps;
  if (typeof title !== "string" || !Array.isArray(steps) || steps.some((step) => typeof step !== "string")) {
    throw new Error("skill_procedure requires title and string steps");
  }
  if (steps.some((step) => /(?:rm\s+-rf|git\s+reset\s+--hard|curl.+\|\s*(?:sh|bash))/iu.test(String(step)))) {
    throw new Error("Skill candidate contains an unsafe command");
  }
  const name = title.toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "") || "learned-procedure";
  const frontmatter = stringify({ name, description: reflection.classification_reason }, { lineWidth: 0 }).trimEnd();
  return `---\n${frontmatter}\n---\n\n# ${title.replace(/[\r\n]+/gu, " ")}\n\n${steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}\n`;
}
