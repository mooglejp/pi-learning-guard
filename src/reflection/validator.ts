import type { Incident } from "../incidents/model.js";
import { createSchemaRegistry } from "../schemas/validator.js";
import type { Reflection } from "./model.js";

export const ALLOWED_TEMPLATES = [
  "knowledge_note",
  "skill_procedure",
  "required_command_after_change",
  "forbidden_command_when_dirty",
  "required_file",
] as const;

export async function validateReflection(
  value: unknown,
  incident: Incident,
  schemaDirectory: string,
  metadata: { commands?: readonly string[]; paths?: readonly string[] } = {},
): Promise<Reflection> {
  if (incident.status === "possible_correction") {
    throw new Error("Possible corrections cannot enter reflection until confirmed");
  }
  const schemas = await createSchemaRegistry(schemaDirectory);
  const reflection = schemas.assert<Reflection>("reflection", value);
  if (reflection.incident_id !== incident.id) throw new Error("Reflection incident_id does not match input incident");
  if (reflection.classification !== reflection.proposal.artifact_type) {
    throw new Error("Reflection classification and proposal artifact_type disagree");
  }
  if (!ALLOWED_TEMPLATES.includes(reflection.proposal.template as (typeof ALLOWED_TEMPLATES)[number])) {
    throw new Error(`Unknown artifact template: ${reflection.proposal.template}`);
  }
  validateTemplateParameters(reflection);
  validateGrounding(reflection, incident, metadata);
  return reflection;
}

function validateTemplateParameters(reflection: Reflection): void {
  const allowed: Record<string, ReadonlySet<string>> = {
    knowledge_note: new Set(["text"]),
    skill_procedure: new Set(["title", "steps"]),
    required_command_after_change: new Set(["title", "changed_globs", "required_commands"]),
    forbidden_command_when_dirty: new Set(["title", "forbidden_commands"]),
    required_file: new Set(["title", "paths"]),
  };
  const keys = Object.keys(reflection.proposal.parameters);
  const accepted = allowed[reflection.proposal.template]!;
  const unknown = keys.filter((key) => !accepted.has(key));
  if (unknown.length > 0) throw new Error(`Unknown template parameters: ${unknown.join(", ")}`);
}

function validateGrounding(
  reflection: Reflection,
  incident: Incident,
  metadata: { commands?: readonly string[]; paths?: readonly string[] },
): void {
  const parameters = reflection.proposal.parameters;
  const source = `${incident.summary}\n${incident.expected}\n${incident.observed}`;
  const commands = readStrings(parameters.required_commands ?? parameters.forbidden_commands);
  for (const command of commands) {
    const executable = command.trim().split(/\s+/u)[0] ?? "";
    if (!source.includes(command) && !source.includes(executable) && !metadata.commands?.includes(command)) {
      throw new Error(`Proposed command is not grounded in incident evidence: ${command}`);
    }
  }
  const paths = readStrings(parameters.paths ?? parameters.changed_globs);
  for (const path of paths) {
    const extension = /\.[A-Za-z0-9*]+$/u.exec(path)?.[0];
    if (!source.includes(path) && !(extension && source.includes(extension)) && !metadata.paths?.includes(path)) {
      throw new Error(`Proposed path is not grounded in incident evidence: ${path}`);
    }
  }
}

function readStrings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("Template command/path parameters must be string arrays");
  }
  return value as string[];
}
