#!/usr/bin/env node
import { access, mkdir, readdir, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { stringify } from "yaml";

import { DEFAULT_CONFIG } from "../config/defaults.js";
import { loadConfig } from "../config/load.js";
import { ArtifactStore } from "../artifacts/store.js";
import { applyKnowledge, knowledgeDiff } from "../artifacts/knowledge.js";
import { applySkill, validateSkillCandidate } from "../artifacts/skill.js";
import { IncidentDetector } from "../incidents/detector.js";
import { IncidentStore } from "../incidents/store.js";
import { FunctionCriticAdapter } from "../adapters/critic.js";
import { evaluatePromotionReadiness, type PromotionStatistics } from "../promotion/policy.js";
import { RuleStore } from "../promotion/store.js";
import { ReflectionProcessor } from "../reflection/processor.js";
import { ReflectionQueue } from "../reflection/queue.js";
import { ObservationStore } from "../observations/store.js";
import { MetricsStore } from "../metrics/store.js";
import { createSchemaRegistry } from "../schemas/validator.js";
import { atomicWriteFile } from "../storage/atomic-file.js";
import { globalLearningPaths, learningPaths, projectLearningPaths } from "../storage/paths.js";
import { maintainStorage } from "../storage/retention.js";
import { compileRuleFile } from "../verifier/compiler.js";
import { evaluateReplayFixture, runPromotionReplay, type ReplayFixture } from "../verifier/replay.js";
import type { RuleState } from "../verifier/types.js";

export async function main(argv = process.argv.slice(2)): Promise<number> {
  try {
    const [command, subcommand, ...rest] = argv;
    if (!command || command === "help" || command === "--help" || command === "-h") {
      process.stdout.write(help());
      return 0;
    }
    const projectRoot = process.cwd();
    const requestedGlobal = hasFlag(argv, "--global") || (command === "init" && option(argv, "--scope") === "global");
    const paths = requestedGlobal ? globalLearningPaths() : projectLearningPaths(projectRoot);
    const schemaDirectory = await findSchemaDirectory();
    const store = new RuleStore(paths, schemaDirectory);

    if (command === "init") return initialize(paths.root, requestedGlobal ? "global" : "project");
    if (command === "status") return status(store, paths.root);
    if (command === "doctor") return doctor(schemaDirectory, paths.root, store);
    if (command === "config" && subcommand === "show") return showConfig(paths.config, schemaDirectory);
    if (command === "rule") return ruleCommand(subcommand, rest, store, schemaDirectory, paths.root, projectRoot);
    if (command === "incident") return incidentCommand(subcommand, rest, paths, schemaDirectory);
    if (command === "candidate") return candidateCommand(subcommand, rest, paths, schemaDirectory);
    if (command === "reflect") return reflectCommand(subcommand, rest, paths, schemaDirectory);
    if (command === "shadow") return shadowCommand(subcommand, rest, paths, schemaDirectory, store);
    if (command === "knowledge") return knowledgeCommand(subcommand, rest, paths);
    if (command === "skill") return skillCommand(subcommand, rest, paths);
    if (command === "metrics" && subcommand === "report") {
      process.stdout.write(`${JSON.stringify(await new MetricsStore(paths).report(), null, 2)}\n`);
      return 0;
    }
    if (command === "maintenance" && subcommand === "run") {
      const result = await maintainStorage(paths, { dryRun: !hasFlag(rest, "--apply") });
      process.stdout.write(`${JSON.stringify({ dry_run: !hasFlag(rest, "--apply"), ...result }, null, 2)}\n`);
      return 0;
    }
    throw new Error(`Unknown command: ${[command, subcommand].filter(Boolean).join(" ")}`);
  } catch (error) {
    process.stderr.write(`pi-learn: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function knowledgeCommand(
  command: string | undefined,
  args: string[],
  paths: ReturnType<typeof projectLearningPaths>,
): Promise<number> {
  const store = new ArtifactStore(paths);
  const candidate = await store.get(required(args[0], "candidate id"));
  const target = resolve(option(args, "--target") ?? "AGENTS.md");
  if (command === "diff") {
    process.stdout.write(`${await knowledgeDiff(candidate, target)}\n`);
    return 0;
  }
  if (command === "apply") {
    if (target !== resolve("AGENTS.md")) throw new Error("Knowledge may only be applied to project AGENTS.md");
    await applyKnowledge(candidate, target);
    await store.activateStaged(candidate.id);
    process.stdout.write(`Applied knowledge candidate ${candidate.id} to ${target}\n`);
    return 0;
  }
  throw new Error(`Unknown knowledge command: ${command ?? ""}`);
}

async function skillCommand(
  command: string | undefined,
  args: string[],
  paths: ReturnType<typeof projectLearningPaths>,
): Promise<number> {
  const store = new ArtifactStore(paths);
  const candidate = await store.get(required(args[0], "candidate id"));
  if (command === "validate") {
    validateSkillCandidate(candidate);
    process.stdout.write("Skill candidate is valid.\n");
    return 0;
  }
  if (command === "apply") {
    if ((option(args, "--scope") ?? "project") !== "project") throw new Error("Only project skill scope is enabled");
    const path = await applySkill(candidate, process.cwd());
    await store.activateStaged(candidate.id);
    process.stdout.write(`Applied skill candidate ${candidate.id} to ${path}\n`);
    return 0;
  }
  throw new Error(`Unknown skill command: ${command ?? ""}`);
}

async function shadowCommand(
  command: string | undefined,
  args: string[],
  paths: ReturnType<typeof projectLearningPaths>,
  schemaDirectory: string,
  rules: RuleStore,
): Promise<number> {
  const observations = new ObservationStore(paths, schemaDirectory);
  if (command === "report") {
    const since = parseSince(option(args, "--since"));
    const report = await observations.report(since, option(args, "--rule"));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  if (command === "export") {
    if ((option(args, "--format") ?? "json") !== "json") throw new Error("Only JSON export is supported");
    process.stdout.write(`${JSON.stringify(await observations.list(parseSince(option(args, "--since"))), null, 2)}\n`);
    return 0;
  }
  if (command === "dispute" || command === "confirm") {
    const feedback = command === "dispute" ? "disputed" : "confirmed_violation";
    const event = await observations.feedback(required(args[0], "observation id"), feedback);
    if (feedback === "disputed") {
      const config = (await loadConfig(paths.config, schemaDirectory)).config;
      const current = await rules.get(event.rule_id);
      if (config.promotion.auto_suspend_on_dispute && current.rule.state === "active") {
        await rules.transition({
          id: current.rule.id,
          to: "suspended",
          expectedRevision: current.rule.revision,
          reason: `Disputed observation ${event.id}`,
          actor: process.env.USER ?? "local-user",
        });
      }
    }
    process.stdout.write(`${JSON.stringify(event, null, 2)}\n`);
    return 0;
  }
  throw new Error(`Unknown shadow command: ${command ?? ""}`);
}

function parseSince(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const match = /^(\d+)([dh])$/u.exec(value);
  if (!match) throw new Error("--since must use Nd or Nh syntax");
  const amount = Number(match[1]);
  const milliseconds = amount * (match[2] === "d" ? 86_400_000 : 3_600_000);
  return new Date(Date.now() - milliseconds);
}

async function reflectCommand(
  first: string | undefined,
  args: string[],
  paths: ReturnType<typeof projectLearningPaths>,
  schemaDirectory: string,
): Promise<number> {
  const queue = new ReflectionQueue(paths);
  if (first === "--pending") {
    process.stdout.write(`${JSON.stringify(await queue.pending(), null, 2)}\n`);
    return 0;
  }
  const incidentId = required(first, "incident id");
  const config = (await loadConfig(paths.config, schemaDirectory)).config;
  const incidents = new IncidentStore(paths, schemaDirectory, config);
  await incidents.get(incidentId);
  const job = await queue.enqueue(incidentId);
  const inputPath = option(args, "--input");
  if (!inputPath) {
    process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
    return 0;
  }
  const source = await readFile(resolve(inputPath), "utf8");
  const critic = new FunctionCriticAdapter("import", "import", async () => source);
  const result = await new ReflectionProcessor(
    paths,
    schemaDirectory,
    incidents,
    critic,
    queue,
    config.promotion.auto_candidate_to_shadow,
    30_000,
    1_000_000,
    config.promotion.default_mode,
  ).process(job);
  if (!result) throw new Error("Reflection import failed validation; inspect quarantine");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

async function candidateCommand(
  command: string | undefined,
  args: string[],
  paths: ReturnType<typeof projectLearningPaths>,
  schemaDirectory: string,
): Promise<number> {
  const store = new ArtifactStore(paths);
  if (command === "list") {
    process.stdout.write(`${JSON.stringify(await store.list(), null, 2)}\n`);
    return 0;
  }
  if (command === "show") {
    process.stdout.write(`${JSON.stringify(await store.get(required(args[0], "candidate id")), null, 2)}\n`);
    return 0;
  }
  if (command === "reject") {
    const candidate = await store.reject(
      required(args[0], "candidate id"),
      option(args, "--reason") ?? "Candidate rejected from CLI",
      process.env.USER ?? "local-user",
    );
    process.stdout.write(`${JSON.stringify(candidate, null, 2)}\n`);
    return 0;
  }
  if (command === "shadow") {
    const candidate = await store.promoteVerifierToShadow(required(args[0], "candidate id"), schemaDirectory);
    process.stdout.write(`${JSON.stringify(candidate, null, 2)}\n`);
    return 0;
  }
  throw new Error(`Unknown candidate command: ${command ?? ""}`);
}

async function incidentCommand(
  command: string | undefined,
  args: string[],
  paths: ReturnType<typeof projectLearningPaths>,
  schemaDirectory: string,
): Promise<number> {
  const config = (await loadConfig(paths.config, schemaDirectory)).config;
  const store = new IncidentStore(paths, schemaDirectory, config);
  if (command === "add") {
    const kind = option(args, "--kind") ?? "manual";
    if (kind !== "manual") throw new Error("CLI incident add currently accepts --kind manual");
    const summary = required(option(args, "--summary"), "--summary");
    const expected = required(option(args, "--expected"), "--expected");
    const observed = option(args, "--observed") ?? "Manually reported";
    const incident = await store.create(
      new IncidentDetector().manual(summary, expected, observed),
      { projectRoot: process.cwd(), sessionId: `cli-${Date.now()}`, turnIndex: 0, cwd: "." },
    );
    process.stdout.write(`${JSON.stringify(incident, null, 2)}\n`);
    return 0;
  }
  if (command === "list") {
    const status = option(args, "--status");
    const incidents = (await store.list()).filter((incident) => !status || incident.status === status);
    process.stdout.write(`${JSON.stringify(incidents, null, 2)}\n`);
    return 0;
  }
  if (command === "show") {
    process.stdout.write(`${JSON.stringify(await store.get(required(args[0], "incident id")), null, 2)}\n`);
    return 0;
  }
  if (command === "relate") {
    await store.relate(required(args[0], "left incident id"), required(args[1], "right incident id"), process.env.USER ?? "local-user");
    process.stdout.write("Incidents related.\n");
    return 0;
  }
  throw new Error(`Unknown incident command: ${command ?? ""}`);
}

async function initialize(root: string, scope: "project" | "global"): Promise<number> {
  const paths = learningPaths(root);
  await Promise.all(
    [paths.incidents, paths.reflections, paths.candidates, paths.rules, paths.observations,
      paths.transitions, paths.ledger, paths.snapshots, paths.quarantine, paths.locks]
      .map((path) => mkdir(path, { recursive: true })),
  );
  await access(paths.config).catch(() => atomicWriteFile(paths.config, stringify({ ...DEFAULT_CONFIG, scope })));
  process.stdout.write(`Initialized ${root}\n`);
  return 0;
}

async function status(store: RuleStore, root: string): Promise<number> {
  const rules = await store.list();
  const counts = Object.fromEntries(
    ["candidate", "shadow", "active", "rejected", "suspended", "retired"].map((state) => [
      state,
      rules.filter(({ rule }) => rule.state === state).length,
    ]),
  );
  process.stdout.write(`${JSON.stringify({ root, rules: counts }, null, 2)}\n`);
  return 0;
}

async function doctor(schemaDirectory: string, root: string, store: RuleStore): Promise<number> {
  await createSchemaRegistry(schemaDirectory);
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  const nodeOk = nodeMajor! > 22 || (nodeMajor === 22 && nodeMinor! >= 19);
  const paths = learningPaths(root);
  const packageManifest = JSON.parse(await readFile(resolve(schemaDirectory, "..", "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  let ruleHealth: string;
  try {
    ruleHealth = `${(await store.list()).length} rule(s) valid`;
  } catch (error) {
    ruleHealth = `error: ${String(error)}`;
  }
  const snapshotCount = (await readdir(paths.snapshots).catch(() => []))
    .filter((name) => name.startsWith("active-rules.") && name.endsWith(".json")).length;
  const locks = await readdir(paths.locks).catch(() => []);
  const report = {
    ok: nodeOk && !ruleHealth.startsWith("error:"),
    node: process.versions.node,
    node_requirement: ">=22.19.0",
    pi_api: {
      package: "@earendil-works/pi-coding-agent",
      expected_version: packageManifest.devDependencies?.["@earendil-works/pi-coding-agent"] ?? "unknown",
    },
    schemas: "ok",
    storage_initialized: await access(root).then(() => true, () => false),
    rule_health: ruleHealth,
    active_snapshots: snapshotCount,
    lock_files: locks,
    metrics: await new MetricsStore(paths).report(),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

async function showConfig(path: string, schemaDirectory: string): Promise<number> {
  const result = await loadConfig(path, schemaDirectory);
  for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`);
  process.stdout.write(stringify(result.config));
  return 0;
}

async function ruleCommand(
  command: string | undefined,
  args: string[],
  store: RuleStore,
  schemaDirectory: string,
  learningRoot: string,
  projectRoot: string,
): Promise<number> {
  if (command === "validate") {
    const path = required(args[0], "rule path");
    const compiled = await compileRuleFile(resolve(path), schemaDirectory, { allowGlobal: hasFlag(args, "--allow-global") });
    process.stdout.write(`${JSON.stringify(ruleSummary(compiled), null, 2)}\n`);
    return 0;
  }
  if (command === "list") {
    const state = option(args, "--state");
    const rules = (await store.list()).filter(({ rule }) => !state || rule.state === state);
    process.stdout.write(`${JSON.stringify(rules.map(ruleSummary), null, 2)}\n`);
    return 0;
  }
  if (command === "show" || command === "explain") {
    const compiled = await store.get(required(args[0], "rule id"));
    const output = command === "show" ? compiled.rule : {
      ...ruleSummary(compiled),
      when: compiled.rule.when,
      require: compiled.rule.require,
      violation: compiled.rule.on_violation,
      promotion: compiled.rule.promotion,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return 0;
  }
  if (command === "replay") return replayRule(required(args[0], "rule id"), args, store);
  if (["promote", "reject", "suspend", "resume", "retire"].includes(command ?? "")) {
    return transitionRule(command!, args, store, learningRoot, schemaDirectory, projectRoot);
  }
  throw new Error(`Unknown rule command: ${command ?? ""}`);
}

async function replayRule(id: string, args: string[], store: RuleStore): Promise<number> {
  const sessionPath = required(option(args, "--session"), "--session path");
  const fixture = JSON.parse(await readFile(resolve(sessionPath), "utf8")) as ReplayFixture;
  const compiled = await store.get(id);
  const result = evaluateReplayFixture(compiled, fixture, sessionPath);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.passed ? 0 : 1;
}

async function transitionRule(
  command: string,
  args: string[],
  store: RuleStore,
  learningRoot: string,
  schemaDirectory: string,
  projectRoot: string,
): Promise<number> {
  const id = required(args[0], "rule id");
  const revision = Number(required(option(args, "--expected-revision"), "--expected-revision"));
  if (!Number.isInteger(revision) || revision < 1) throw new Error("Expected revision must be a positive integer");
  const reason = required(option(args, "--reason"), "--reason");
  const actor = option(args, "--actor") ?? process.env.USER ?? "local-user";
  const to = transitionTarget(command, option(args, "--to"));
  const requiresResumeApproval = command === "resume" && to === "active";
  if (requiresResumeApproval && !hasFlag(args, "--yes")) {
    throw new Error("Resuming directly to active requires explicit --yes approval");
  }
  let statistics: PromotionStatistics | undefined;
  if (command === "promote") {
    if (!hasFlag(args, "--yes")) throw new Error("Promotion requires explicit --yes approval");
    const compiled = await store.get(id);
    const highImpact = compiled.rule.scope.kind === "global" ||
      (compiled.rule.phase === "pre_tool" && compiled.rule.on_violation.action === "block");
    if (highImpact && !hasFlag(args, "--approve-high-impact")) {
      throw new Error("Global or pre-tool block promotion requires --approve-high-impact as a second approval");
    }
    const report = (await new ObservationStore(learningPaths(learningRoot), schemaDirectory)
      .report(undefined, id, compiled.contentHash))[0];
    const replay = await runPromotionReplay(compiled, projectRoot);
    statistics = {
      shadowMatches: report?.wouldBlock ?? 0,
      distinctSessions: report?.distinctSessions ?? 0,
      disputes: report?.disputed ?? 0,
      feedbackCount: report?.feedbackCount ?? 0,
      distinctIncidents: compiled.rule.metadata.source_incidents.length,
      evaluationErrors: report?.evaluationError ?? 0,
      replayPassed: replay.passed,
      humanApproved: true,
      previousDisputes: report?.disputed ?? 0,
      singleIncidentApproved: hasFlag(args, "--approve-single-incident"),
    };
    const config = (await loadConfig(join(learningRoot, "config.yaml"), schemaDirectory)).config;
    const preview = {
      transition: { from: compiled.rule.state, to: "active", content_changed: false },
      rule: ruleSummary(compiled),
      source_incidents: compiled.rule.metadata.source_incidents,
      impact: {
        scope: compiled.rule.scope.kind,
        phase: compiled.rule.phase,
        action: compiled.rule.on_violation.action,
      },
      statistics,
      replay: replay.results,
      readiness: evaluatePromotionReadiness(compiled.rule, statistics, { completionMode: config.completion_mode }),
    };
    process.stderr.write(`Promotion preview:\n${JSON.stringify(preview, null, 2)}\n`);
    if (!replay.passed) {
      throw new Error(`Promotion replay failed: ${JSON.stringify(replay.results)}`);
    }
  }
  const config = (await loadConfig(join(learningRoot, "config.yaml"), schemaDirectory)).config;
  const result = await store.transition({
    id,
    to,
    expectedRevision: revision,
    reason,
    actor,
    explicitlyApproved: command === "promote" || requiresResumeApproval,
    ...(statistics ? { statistics, promotionContext: { completionMode: config.completion_mode }, cliVersion: "0.1.0" } : {}),
  });
  process.stdout.write(`${JSON.stringify(ruleSummary(result), null, 2)}\n`);
  return 0;
}

function transitionTarget(command: string, requested: string | undefined): RuleState {
  if (command === "promote") return "active";
  if (command === "reject") return "rejected";
  if (command === "suspend") return "suspended";
  if (command === "retire") return "retired";
  if (command === "resume" && (requested === "shadow" || requested === "active")) return requested;
  throw new Error("resume requires --to shadow|active");
}

function ruleSummary(compiled: Awaited<ReturnType<RuleStore["get"]>>) {
  return {
    id: compiled.rule.id,
    revision: compiled.rule.revision,
    state: compiled.rule.state,
    phase: compiled.rule.phase,
    action: compiled.rule.on_violation.action,
    content_hash: compiled.contentHash,
  };
}

async function findSchemaDirectory(): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, "../../../schemas"), resolve(here, "../../schemas"), resolve("schemas")];
  for (const candidate of candidates) {
    if (await access(join(candidate, "rule.schema.json")).then(() => true, () => false)) return candidate;
  }
  throw new Error("Could not locate schemas directory");
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function help(): string {
  return `pi-learn init [--scope project|global] | status|doctor|config show [--global]\n\n` +
    `pi-learn incident add --kind manual --summary <text> --expected <text>\n` +
    `pi-learn incident list [--status open] | show <id> | relate <id-a> <id-b>\n` +
    `pi-learn candidate list | show <id> | reject <id> | shadow <id>\n` +
    `pi-learn reflect <incident-id> [--input reflection.json] | reflect --pending\n` +
    `pi-learn shadow report [--since 30d] [--rule id] | export --format json\n` +
    `pi-learn shadow dispute|confirm <observation-id>\n` +
    `pi-learn knowledge diff|apply <candidate-id> [--target AGENTS.md]\n` +
    `pi-learn skill validate|apply <candidate-id> [--scope project]\n` +
    `pi-learn metrics report | maintenance run [--apply]\n` +
    `pi-learn rule validate <path>\n` +
    `pi-learn rule list [--state <state>]\n` +
    `pi-learn rule show|explain <id>\n` +
    `pi-learn rule replay <id> --session <fixture.json>\n` +
    `pi-learn rule promote <id> --expected-revision N --reason <text> --yes\n` +
    `pi-learn rule reject|suspend|retire <id> --expected-revision N --reason <text>\n` +
    `pi-learn rule resume <id> --to shadow|active --expected-revision N --reason <text>\n`;
}

if (isMainModule()) {
  process.exitCode = await main();
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}
