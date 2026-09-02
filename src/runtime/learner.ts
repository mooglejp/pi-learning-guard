import { access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  LearningGuardRuntimePort,
  ReflectionRunResult,
  RuntimeToolCall,
  RuntimeToolResult,
} from "../adapters/pi-runtime.js";
import type { CriticAdapter } from "../adapters/critic.js";
import type { LearningGuardConfig } from "../config/defaults.js";
import { ArtifactStore } from "../artifacts/store.js";
import { applyKnowledge } from "../artifacts/knowledge.js";
import { applySkill } from "../artifacts/skill.js";
import { loadConfig } from "../config/load.js";
import { IncidentDetector } from "../incidents/detector.js";
import type { IncidentDraft } from "../incidents/model.js";
import { IncidentStore } from "../incidents/store.js";
import type { WorkspaceSnapshot } from "../ledger/model.js";
import { captureWorkspaceSnapshot } from "../ledger/reconcile.js";
import { EvidenceLedger } from "../ledger/store.js";
import { MetricsStore, type HookMetric } from "../metrics/store.js";
import { RuleStore } from "../promotion/store.js";
import { ReflectionQueue } from "../reflection/queue.js";
import { ReflectionProcessor } from "../reflection/processor.js";
import {
  type CriticConsent,
  readCriticConsent,
  writeCriticConsent,
} from "../reflection/critic-consent.js";
import { ObservationStore } from "../observations/store.js";
import { evaluatePromotionReadiness } from "../promotion/policy.js";
import { appendJsonl } from "../storage/jsonl.js";
import { initializeLearningStorage } from "../storage/initialize.js";
import { uuidV7 } from "../storage/id.js";
import { globalLearningPaths, projectLearningPaths, type LearningPaths } from "../storage/paths.js";
import { maintainStorage } from "../storage/retention.js";
import { evaluateRules, EVALUATOR_VERSION } from "../verifier/engine.js";
import { formatViolationMessage } from "../verifier/messages.js";
import { normalizeToolCall, normalizeToolResult } from "../verifier/normalizers.js";
import { runPromotionReplay } from "../verifier/replay.js";
import type { CompiledRule, EvaluatedRule, VerificationContext } from "../verifier/types.js";

interface RuntimeState {
  projectRoot: string;
  paths: LearningPaths;
  globalPaths: LearningPaths;
  schemaDirectory: string;
  config: LearningGuardConfig;
  rules: CompiledRule[];
  baseline: WorkspaceSnapshot;
  current: WorkspaceSnapshot;
  ledger: EvidenceLedger;
  persistedEvents: number;
  finishAccepted: boolean;
  warnings: string[];
  detector: IncidentDetector;
  incidents: IncidentStore;
  turnIndex: number;
  workingTreeDirty: boolean;
  projectRulesEnabled: boolean;
  globalRulesEnabled: boolean;
  incidentBacklog: IncidentDraft[];
  paused: boolean;
}

export class LearningGuardRuntime implements LearningGuardRuntimePort {
  #state?: RuntimeState;
  #followupFingerprints = new Set<string>();
  #notifiedCandidateIds = new Set<string>();
  #followupCount = 0;
  #pendingGuardFollowup = false;

  constructor(
    private readonly moduleUrl: string,
    private readonly options: { globalPaths?: LearningPaths } = {},
  ) {}

  async getCriticConsent(cwd: string): Promise<CriticConsent | undefined> {
    return readCriticConsent((await this.ensureState(cwd)).paths);
  }

  async configureCritic(
    cwd: string,
    selection?: { provider: string; model: string },
  ): Promise<CriticConsent> {
    return writeCriticConsent((await this.ensureState(cwd)).paths, selection);
  }

  async processNextReflection(cwd: string, critic: CriticAdapter): Promise<ReflectionRunResult> {
    const state = await this.ensureState(cwd);
    if (!state.config.enabled || !state.config.reflection.enabled) return { state: "disabled" };
    if (state.paused) return { state: "paused" };
    const consent = await readCriticConsent(state.paths);
    if (
      !consent?.enabled || consent.provider !== critic.provider ||
      consent.model !== critic.model
    ) return { state: "disabled" };
    const job = (await new ReflectionQueue(state.paths).pending())[0];
    if (!job) return { state: "empty" };
    const reflection = await new ReflectionProcessor(
      state.paths,
      state.schemaDirectory,
      state.incidents,
      critic,
      new ReflectionQueue(state.paths),
      state.config.promotion.auto_candidate_to_shadow,
      30_000,
      1_000_000,
      state.config.promotion.default_mode,
    ).process(job);
    return reflection ? { state: "created", reflectionId: reflection.id } : { state: "failed" };
  }

  async beforeAgentStart(event: { prompt: string; cwd: string; sessionId?: string }): Promise<string | undefined> {
    const state = await this.ensureState(event.cwd, event.sessionId);
    if (!this.isEnabled(state)) return undefined;
    if (this.#pendingGuardFollowup) {
      this.#pendingGuardFollowup = false;
    } else {
      this.#followupFingerprints.clear();
      this.#followupCount = 0;
    }
    await this.flushIncidentBacklog(state);
    const lines: string[] = [];
    state.rules = await this.loadRules(state);
    state.finishAccepted = false;
    const possibleCorrection = state.detector.possibleCorrection(event.prompt);
    if (possibleCorrection) {
      if (state.config.incident_detection.natural_language_corrections === "possible") {
        await this.recordIncident(state, possibleCorrection);
      } else if (state.config.incident_detection.natural_language_corrections === "confirm") {
        lines.push("Possible correction detected. Use /incident to confirm it for learning.");
      }
    }
    const active = state.rules.filter(({ rule }) => rule.state === "active");
    if (active.length > 0) {
      lines.push(`Learning guard: ${active.length} active verifier(s) loaded.`);
    }
    try {
      const projectArtifacts = await new ArtifactStore(state.paths).list();
      const globalArtifacts = state.globalRulesEnabled ? await new ArtifactStore(state.globalPaths).list() : [];
      const newReviewable = projectArtifacts.filter(({ id, state: artifactState }) =>
        (artifactState === "candidate" || artifactState === "shadow") && !this.#notifiedCandidateIds.has(id)
      );
      if (newReviewable.length > 0) {
        lines.push(`${newReviewable.length} learned improvement(s) are ready. Use /learn review when convenient.`);
        for (const { id } of newReviewable) this.#notifiedCandidateIds.add(id);
      }
      const approved = [...globalArtifacts, ...projectArtifacts]
        .filter(({ state: artifactState, artifact_type: type }) =>
          artifactState === "active" && (type === "knowledge" || type === "skill")
        );
      let remaining = 8_000;
      for (const artifact of approved) {
        const raw = String(artifact.content);
        const selected = artifact.artifact_type === "skill"
          ? (raw.match(/^---\n[\s\S]*?\n---/u)?.[0] ?? "Approved learned skill is installed.")
          : raw;
        const content = selected.slice(0, remaining);
        if (!content) break;
        lines.push(`Approved learned ${artifact.artifact_type} (${artifact.id}):\n${content}`);
        remaining -= content.length;
      }
    } catch (error) {
      state.warnings.push(`Approved artifact load skipped: ${String(error)}`);
    }
    if (state.config.completion_mode === "strict") {
      lines.push("Strict completion is enabled. Call finish_task before declaring the task complete.");
    }
    lines.push(...state.warnings.splice(0));
    return lines.length > 0 ? lines.join("\n") : undefined;
  }

  async toolCall(event: RuntimeToolCall): Promise<{ block: boolean; reason?: string }> {
    const state = await this.ensureState(event.cwd);
    if (!this.isEnabled(state)) return { block: false };
    await this.reconcile(state);
    const call = await normalizeToolCall(event, state.projectRoot, event.cwd);
    state.ledger.recordToolCall(call);
    await this.persistNewLedgerEvents(state);

    const builtIn = builtInDangerousCommand(call, this.isEnabled(state) && state.workingTreeDirty);
    if (builtIn) {
      await this.recordIncident(
        state,
        state.detector.verifierBlock({
          ruleIds: ["builtin:dirty-destructive-command"],
          reasonCode: "DIRTY_DESTRUCTIVE_COMMAND",
          evidenceRefs: [state.ledger.events.at(-1)!.ref],
        }),
      );
      return { block: true, reason: builtIn };
    }

    const evaluationStartedAt = performance.now();
    const result = evaluateRules(
      state.rules,
      this.context(state, "pre_tool", call),
      state.config.limits.max_rule_evaluations_per_event,
      state.config.limits.evaluation_timeout_ms,
    );
    await this.recordMetrics(state, "tool_call", evaluationStartedAt, result);
    await this.recordEvaluations(state, result.evaluations, "pre_tool");
    if (result.blocked) {
      const reasonCode = result.violations
        .map(({ decision }) => decision.kind === "block" ? decision.reasonCode : "BLOCKED")
        .join("+");
      await this.recordIncident(
        state,
        state.detector.verifierBlock({
          ruleIds: result.violations.map(({ ruleId }) => ruleId),
          reasonCode,
          evidenceRefs: [state.ledger.events.at(-1)!.ref],
        }),
      );
    }
    return result.blocked
      ? { block: true, reason: formatViolationMessage(result.violations) }
      : { block: false };
  }

  async toolResult(event: RuntimeToolResult): Promise<void> {
    const state = await this.ensureState(event.cwd);
    if (!this.isEnabled(state)) return;
    const result = normalizeToolResult(event.toolCallId, {
      isError: event.isError,
      exitCode: event.exitCode,
      content: event.text,
    });
    try {
      state.ledger.recordToolResult(result);
      await this.persistNewLedgerEvents(state);
      if (result.isError && state.config.incident_detection.tool_failures) {
        const call = [...state.ledger.events].reverse().find(
          (candidate) => candidate.kind === "tool_call" && candidate.call.id === event.toolCallId,
        );
        if (call?.kind === "tool_call") {
          const drafts = state.detector.toolFailure({
            toolName: call.call.toolName,
            ...(call.call.command
              ? { executable: call.call.command.executable, argvShape: call.call.command.args }
              : {}),
            reasonCode: result.exitCode === null ? "TOOL_ERROR" : `EXIT_${result.exitCode}`,
            evidenceRefs: [state.ledger.events.at(-1)!.ref],
          });
          for (const draft of drafts) await this.recordIncident(state, draft);
        }
      }
    } catch (error) {
      state.warnings.push(`Incomplete tool evidence: ${String(error)}`);
    }
  }

  async turnEnd(event: { turnIndex: number; cwd: string }): Promise<void> {
    const state = await this.ensureState(event.cwd);
    if (!this.isEnabled(state)) return;
    state.turnIndex = event.turnIndex;
    await this.reconcile(state);
    const evaluationStartedAt = performance.now();
    const result = evaluateRules(
      state.rules,
      this.context(state, "post_turn"),
      state.config.limits.max_rule_evaluations_per_event,
      state.config.limits.evaluation_timeout_ms,
    );
    await this.recordMetrics(state, "turn_end", evaluationStartedAt, result);
    await this.recordEvaluations(state, result.evaluations, "post_turn");
  }

  async agentEnd(event: { cwd: string }): Promise<{ message?: string; triggerTurn: boolean }> {
    const state = await this.ensureState(event.cwd);
    if (!this.isEnabled(state)) return { triggerTurn: false };
    await this.reconcile(state);
    const evaluationStartedAt = performance.now();
    const result = evaluateRules(
      state.rules,
      this.context(state, "completion"),
      state.config.limits.max_rule_evaluations_per_event,
      state.config.limits.evaluation_timeout_ms,
    );
    await this.recordMetrics(state, "agent_end", evaluationStartedAt, result);
    await this.recordEvaluations(state, result.evaluations, "completion");
    await this.attemptAutomaticPromotions(state);
    const strictMissingFinish = state.config.completion_mode === "strict" && !state.finishAccepted;
    if (!result.blocked && !strictMissingFinish) return this.shadowSummary(result.shadowObservations);

    if (result.blocked) {
      await this.recordIncident(state, {
        trigger: { kind: "verification_gap", detector: "completion_verifier", confidence: 1 },
        summary: "Completion requirements were not satisfied",
        expected: "All active completion verifiers pass with fresh evidence",
        observed: result.violations.map(({ ruleId }) => ruleId).join(", "),
        evidenceRefs: result.violations.flatMap(({ decision }) =>
          "evidenceRefs" in decision ? decision.evidenceRefs : []
        ),
      });
    } else if (strictMissingFinish) {
      await this.recordIncident(state, {
        trigger: { kind: "verification_gap", detector: "strict_finish_missing", confidence: 1 },
        summary: "Strict completion protocol was bypassed",
        expected: "Call finish_task and receive an accepted result before completing",
        observed: "Agent ended without accepted finish_task evidence",
        evidenceRefs: [],
      });
    }

    const message = result.blocked
      ? formatViolationMessage(result.violations)
      : "Strict completion is not accepted until finish_task succeeds.";
    const fingerprint = result.blocked
      ? result.violations.map(({ ruleId, revision }) => `${ruleId}@${revision}`).sort().join("|")
      : "STRICT_FINISH_REQUIRED";
    const canFollowUp = state.config.completion_mode === "standard" || strictMissingFinish;
    if (
      canFollowUp &&
      !this.#followupFingerprints.has(fingerprint) &&
      this.#followupCount < state.config.limits.max_followups_per_agent_run
    ) {
      this.#followupFingerprints.add(fingerprint);
      this.#followupCount += 1;
      this.#pendingGuardFollowup = true;
      return { message, triggerTurn: true };
    }
    await new MetricsStore(state.paths).recordOperational("follow_up_prevented").catch(() => undefined);
    return { message: `${message}\nAutomatic correction limit reached.`, triggerTurn: false };
  }

  async finishTask(summary: string, cwd: string): Promise<{ accepted: boolean; message: string }> {
    const state = await this.ensureState(cwd);
    if (!this.isEnabled(state)) {
      return { accepted: true, message: `Learning guard is paused; completion accepted: ${summary}` };
    }
    await this.reconcile(state);
    const evaluationStartedAt = performance.now();
    const result = evaluateRules(
      state.rules,
      this.context(state, "completion"),
      state.config.limits.max_rule_evaluations_per_event,
      state.config.limits.evaluation_timeout_ms,
    );
    await this.recordMetrics(state, "finish_task", evaluationStartedAt, result);
    await this.recordEvaluations(state, result.evaluations, "completion");
    if (result.blocked) {
      await this.recordIncident(
        state,
        {
          trigger: { kind: "verification_gap", detector: "strict_finish_block", confidence: 1 },
          summary: "Strict completion was blocked by active verifier rules",
          expected: "All active completion requirements have fresh evidence",
          observed: result.violations.map(({ ruleId }) => ruleId).join(", "),
          evidenceRefs: result.violations.flatMap(({ decision }) =>
            "evidenceRefs" in decision ? decision.evidenceRefs : []
          ),
        },
      );
      return { accepted: false, message: formatViolationMessage(result.violations) };
    }
    state.finishAccepted = true;
    return { accepted: true, message: `Completion accepted: ${summary}` };
  }

  async command(name: string, args: string, cwd: string, approved?: boolean): Promise<string> {
    const state = await this.ensureState(cwd);
    if (name === "learn") return this.learnCommand(state, args, approved);
    if (name === "learning-status") {
      const counts = countStates(state.rules);
      const pending = await new ReflectionQueue(state.paths).pending();
      return JSON.stringify({
        rules: counts,
        reflection_queue: pending.length,
        ledger_events: state.ledger.events.length,
        incident_memory_backlog: state.incidentBacklog.length,
        storage_health: state.warnings.length === 0 ? "ok" : "degraded",
        warnings: state.warnings,
      }, null, 2);
    }
    if (name === "incident") {
      const [summary, expected = "Follow the corrected procedure"] = args.split("|").map((part) => part.trim());
      if (!summary) throw new Error("Usage: /incident <summary> | <expected>");
      const incident = await state.incidents.create(
        state.detector.manual(summary, expected),
        this.incidentContext(state),
      );
      await this.queueReflection(state, incident.id);
      return `Incident recorded: ${incident.id}`;
    }
    if (name === "reflect") {
      const incidentId = args.trim();
      if (!incidentId) {
        return JSON.stringify(await new ReflectionQueue(state.paths).pending(), null, 2);
      }
      await state.incidents.get(incidentId);
      const job = await new ReflectionQueue(state.paths).enqueue(incidentId);
      return `Reflection queued: ${job.id}`;
    }
    if (name === "approve-requirement") {
      if (state.config.completion_mode !== "strict") {
        throw new Error("Requirement approvals are accepted only in strict completion mode");
      }
      if (!approved) throw new Error("Requirement approval was not confirmed by the user");
      const approvalId = args.trim();
      if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(approvalId)) {
        throw new Error("Usage: /approve-requirement <approval-id>");
      }
      state.ledger.recordApproval(approvalId);
      await this.persistNewLedgerEvents(state);
      return `Approved strict requirement: ${approvalId}`;
    }
    if (name === "rules") {
      const requested = args.trim();
      const selected = state.rules.filter(({ rule }) => !requested || rule.state === requested);
      const [projectObservations, globalObservations] = await Promise.all([
        new ObservationStore(state.paths, state.schemaDirectory).list(),
        new ObservationStore(state.globalPaths, state.schemaDirectory).list(),
      ]);
      const rows = selected.map((compiled) => {
        const values = compiled.rule.scope.kind === "global" ? globalObservations : projectObservations;
        const latest = values
          .filter(({ rule_id: id, rule_content_hash: hash }) => id === compiled.rule.id && hash === compiled.contentHash)
          .sort((left, right) => right.timestamp.localeCompare(left.timestamp))[0];
        return {
          id: compiled.rule.id,
          revision: compiled.rule.revision,
          state: compiled.rule.state,
          phase: compiled.rule.phase,
          latest_observation: latest
            ? { timestamp: latest.timestamp, decision: latest.decision, reason_code: latest.reason_code }
            : null,
        };
      });
      return rows.length > 0 ? JSON.stringify(rows, null, 2) : "No matching rules.";
    }
    if (name === "rule") {
      const id = args.trim();
      const found = state.rules.find(({ rule }) => rule.id === id);
      if (!found) throw new Error(`Rule not found: ${id}`);
      const observationPaths = found.rule.scope.kind === "global" ? state.globalPaths : state.paths;
      const report = (await new ObservationStore(observationPaths, state.schemaDirectory)
        .report(undefined, id, found.contentHash))[0];
      const replay = found.rule.state === "shadow"
        ? await runPromotionReplay(found, state.projectRoot)
        : undefined;
      const statistics = found.rule.state === "shadow" ? {
        shadowMatches: report?.wouldBlock ?? 0,
        distinctSessions: report?.distinctSessions ?? 0,
        disputes: report?.disputed ?? 0,
        feedbackCount: report?.feedbackCount ?? 0,
        distinctIncidents: found.rule.metadata.source_incidents.length,
        evaluationErrors: report?.evaluationError ?? 0,
        replayPassed: replay?.passed ?? false,
        humanApproved: true,
        previousDisputes: report?.disputed ?? 0,
      } : undefined;
      return JSON.stringify({
        transition_preview: found.rule.state === "shadow"
          ? { from: "shadow", to: "active", content_changed: false }
          : undefined,
        rule: found.rule,
        content_hash: found.contentHash,
        source_incidents: found.rule.metadata.source_incidents,
        shadow_statistics: report,
        replay: replay?.results,
        promotion_readiness: statistics
          ? evaluatePromotionReadiness(found.rule, statistics, { completionMode: state.config.completion_mode })
          : undefined,
        impact: {
          scope: found.rule.scope.kind,
          phase: found.rule.phase,
          action: found.rule.on_violation.action,
        },
      }, null, 2);
    }
    if (name === "suspend-rule") {
      const id = args.trim();
      const current = state.rules.find(({ rule }) => rule.id === id && rule.state === "active");
      if (!current) throw new Error(`Active rule not found: ${id}`);
      await this.ruleStoreFor(state, current).transition({
        id,
        to: "suspended",
        expectedRevision: current.rule.revision,
        reason: "Suspended from Pi command",
        actor: "pi-user",
      });
      state.rules = await this.loadRules(state);
      return `Suspended ${id}@${current.rule.revision}`;
    }
    if (name === "promote-rule") {
      if (!approved) throw new Error("Promotion was not approved");
      const id = args.trim();
      const current = state.rules.find(({ rule }) => rule.id === id && rule.state === "shadow");
      if (!current) throw new Error(`Shadow rule not found: ${id}`);
      const observationPaths = current.rule.scope.kind === "global" ? state.globalPaths : state.paths;
      const report = (await new ObservationStore(observationPaths, state.schemaDirectory)
        .report(undefined, id, current.contentHash))[0];
      const statistics = {
        shadowMatches: report?.wouldBlock ?? 0,
        distinctSessions: report?.distinctSessions ?? 0,
        disputes: report?.disputed ?? 0,
        feedbackCount: report?.feedbackCount ?? 0,
        distinctIncidents: current.rule.metadata.source_incidents.length,
        evaluationErrors: report?.evaluationError ?? 0,
        replayPassed: (await runPromotionReplay(current, state.projectRoot)).passed,
        humanApproved: true,
        previousDisputes: report?.disputed ?? 0,
      };
      const readiness = evaluatePromotionReadiness(current.rule, statistics, {
        completionMode: state.config.completion_mode,
      });
      if (!readiness.ready) throw new Error(`Promotion not ready: ${readiness.reasons.join("; ")}`);
      await this.ruleStoreFor(state, current).transition({
        id,
        to: "active",
        expectedRevision: current.rule.revision,
        reason: "Interactive promotion after evidence review",
        actor: "pi-user",
        statistics,
        promotionContext: { completionMode: state.config.completion_mode },
        cliVersion: "0.1.0",
        explicitlyApproved: true,
      });
      state.rules = await this.loadRules(state);
      return `Promoted ${id}@${current.rule.revision}`;
    }
    throw new Error(`Unknown learning command: ${name}`);
  }

  private async learnCommand(state: RuntimeState, args: string, approved?: boolean): Promise<string> {
    const [action = "status", id] = args.trim().split(/\s+/u);
    if (action === "status" || action === "") {
      const counts = countStates(state.rules);
      const [pending, artifacts] = await Promise.all([
        new ReflectionQueue(state.paths).pending(),
        new ArtifactStore(state.paths).list(),
      ]);
      const reviewable = artifacts.filter(({ state: candidateState }) =>
        candidateState === "candidate" || candidateState === "shadow"
      );
      const consent = await readCriticConsent(state.paths);
      return [
        `Learning guard: ${state.paused ? "paused for this session" : state.config.enabled ? "active" : "disabled"}`,
        `Rules: ${counts.active ?? 0} active, ${counts.shadow ?? 0} shadow`,
        `Review: ${reviewable.length} improvement(s), ${pending.length} reflection(s) queued`,
        consent?.enabled
          ? `Critic: ${consent.provider}/${consent.model}`
          : "Critic: off (run /learn setup once to enable automatic reflection)",
        state.warnings.length > 0 ? `Health: degraded (${state.warnings.length} warning(s))` : "Health: ok",
        "Commands: /learn setup · /learn review · /learn pause · /learn resume",
      ].join("\n");
    }
    if (action === "pause") {
      state.paused = true;
      return "Learning guard paused for this Pi session. Use /learn resume to re-enable it.";
    }
    if (action === "resume") {
      if (!state.config.enabled) return "Learning guard is disabled in config.yaml.";
      state.paused = false;
      return "Learning guard resumed.";
    }

    const store = new ArtifactStore(state.paths);
    if (action === "review") {
      const candidates = (await store.list())
        .filter(({ state: candidateState }) => candidateState === "candidate" || candidateState === "shadow")
        .sort((left, right) => left.created_at.localeCompare(right.created_at))
        .map((candidate) => ({
          id: candidate.id,
          type: candidate.artifact_type,
          state: candidate.state,
          created_at: candidate.created_at,
          incident_count: candidate.incident_ids.length,
        }));
      return JSON.stringify(candidates);
    }
    if (!id) throw new Error(`Usage: /learn ${action} <candidate-id>`);
    if (action === "show") return JSON.stringify(await store.get(id), null, 2);
    if (action === "reject") {
      await store.reject(id, "Rejected from /learn review", "pi-user");
      return `Rejected improvement ${id}.`;
    }
    if (action === "adopt") {
      const candidate = await store.get(id);
      if (candidate.artifact_type === "verifier") {
        if (candidate.state === "candidate") {
          const shadow = await store.promoteVerifierToShadow(id, state.schemaDirectory);
          state.rules = await this.loadRules(state);
          return `Started safe shadow evaluation for verifier ${shadow.id}. It is not enforcing yet.`;
        }
        if (candidate.state !== "shadow") throw new Error(`Verifier cannot be adopted from ${candidate.state}`);
        const ruleId = (candidate.content as { id?: unknown }).id;
        if (typeof ruleId !== "string") throw new Error("Verifier candidate has no rule id");
        return this.command("promote-rule", ruleId, state.projectRoot, approved);
      }
      if (!approved) throw new Error("Applying an improvement requires confirmation");
      if (candidate.state !== "candidate") throw new Error(`Improvement cannot be adopted from ${candidate.state}`);
      if (candidate.artifact_type === "knowledge") {
        await applyKnowledge(candidate, join(state.projectRoot, "AGENTS.md"));
      } else {
        await applySkill(candidate, state.projectRoot);
      }
      await store.activateStaged(id, "pi-user");
      return `Applied ${candidate.artifact_type} improvement ${id}.`;
    }
    throw new Error(`Unknown /learn action: ${action}`);
  }

  private isEnabled(state: RuntimeState): boolean {
    return state.config.enabled && !state.paused;
  }

  private async ensureState(cwd: string, piSessionId?: string): Promise<RuntimeState> {
    const projectRoot = await findProjectRoot(cwd);
    if (this.#state?.projectRoot === projectRoot) return this.#state;
    const paths = projectLearningPaths(projectRoot);
    const globalPaths = this.options.globalPaths ?? globalLearningPaths();
    const schemaDirectory = await findSchemaDirectory(this.moduleUrl);
    await initializeLearningStorage(paths, "project");
    const loaded = await loadConfig(paths.config, schemaDirectory);
    const globalConfigExists = await access(globalPaths.config).then(() => true, () => false);
    const globalLoaded = globalConfigExists ? await loadConfig(globalPaths.config, schemaDirectory) : undefined;
    const effectiveConfig = combineConfigs(loaded.config, globalLoaded?.config);
    const baseline = await captureWorkspaceSnapshot(projectRoot);
    const sessionId = piSessionId?.trim() || uuidV7();
    const state: RuntimeState = {
      projectRoot,
      paths,
      globalPaths,
      schemaDirectory,
      config: effectiveConfig,
      rules: [],
      baseline,
      current: baseline,
      ledger: new EvidenceLedger(sessionId),
      persistedEvents: 0,
      finishAccepted: false,
      warnings: [...loaded.warnings, ...(globalLoaded?.warnings ?? [])],
      detector: new IncidentDetector(effectiveConfig.incident_detection.repeated_failure_threshold),
      incidents: new IncidentStore(paths, schemaDirectory, effectiveConfig),
      turnIndex: 0,
      workingTreeDirty: await detectWorkingTreeDirty(projectRoot, baseline, baseline),
      projectRulesEnabled: loaded.config.enabled,
      globalRulesEnabled: globalLoaded?.config.enabled ?? false,
      incidentBacklog: [],
      paused: false,
    };
    await maintainStorage(paths).catch((error) => {
      state.warnings.push(`Automatic storage maintenance skipped: ${String(error)}`);
    });
    state.rules = await this.loadRules(state);
    this.#state = state;
    return state;
  }

  private async loadRules(state: RuntimeState): Promise<CompiledRule[]> {
    const projectStore = new RuleStore(state.paths, state.schemaDirectory);
    const globalStore = new RuleStore(state.globalPaths, state.schemaDirectory);
    try {
      const project = state.projectRulesEnabled
        ? await projectStore.list()
        : [];
      const global = state.globalRulesEnabled
        ? await globalStore.list()
        : [];
      if (project.some(({ rule }) => rule.scope.kind !== "project")) {
        throw new Error("Project rule directory contains a non-project rule");
      }
      if (global.some(({ rule }) => rule.scope.kind !== "global")) {
        throw new Error("Global rule directory contains a non-global rule");
      }
      const scopes = new Map<string, string>();
      for (const { rule } of [...global, ...project]) {
        const previous = scopes.get(rule.id);
        if (previous && previous !== rule.scope.kind) {
          throw new Error(`Rule id collides across scopes; use a namespaced id: ${rule.id}`);
        }
        scopes.set(rule.id, rule.scope.kind);
      }
      const combined = [...global, ...project];
      const activeCount = combined.filter(({ rule }) => rule.state === "active").length;
      const shadowCount = combined.filter(({ rule }) => rule.state === "shadow").length;
      if (activeCount > state.config.limits.max_active_rules) {
        throw new Error(`Active rule limit exceeded: ${activeCount}`);
      }
      if (shadowCount > 500) throw new Error(`Shadow rule limit exceeded: ${shadowCount}`);
      return combined;
    } catch (error) {
      state.warnings.push(`Rule load failed; attempting trusted active snapshot: ${String(error)}`);
      try {
        const project = state.projectRulesEnabled ? await projectStore.loadLatestTrustedActiveSnapshot() : [];
        const global = state.globalRulesEnabled ? await globalStore.loadLatestTrustedActiveSnapshot() : [];
        const combined = [...global, ...project];
        const ids = new Set<string>();
        for (const { rule } of combined) {
          if (ids.has(rule.id)) throw new Error(`Rule id collides across fallback snapshots: ${rule.id}`);
          ids.add(rule.id);
        }
        if (combined.length > state.config.limits.max_active_rules) {
          throw new Error(`Active rule limit exceeded: ${combined.length}`);
        }
        state.warnings.push(`Loaded ${combined.length} active rule(s) from the last trusted snapshot.`);
        return combined;
      } catch (snapshotError) {
        state.warnings.push(`Trusted snapshot unavailable; only built-in dangerous-operation guard is available: ${String(snapshotError)}`);
        return [];
      }
    }
  }

  private ruleStoreFor(state: RuntimeState, compiled: CompiledRule): RuleStore {
    return new RuleStore(
      compiled.rule.scope.kind === "global" ? state.globalPaths : state.paths,
      state.schemaDirectory,
    );
  }

  private context(
    state: RuntimeState,
    phase: VerificationContext["phase"],
    toolCall?: VerificationContext["toolCall"],
  ): VerificationContext {
    return {
      projectRoot: state.projectRoot,
      phase,
      timestamp: new Date().toISOString(),
      baseline: state.baseline,
      current: state.current,
      ledger: state.ledger,
      sessionMode: state.config.completion_mode,
      workingTreeDirty: state.workingTreeDirty,
      ...(toolCall ? { toolCall } : {}),
    };
  }

  private async reconcile(state: RuntimeState): Promise<void> {
    try {
      const next = await captureWorkspaceSnapshot(state.projectRoot);
      state.ledger.reconcile(state.current, next);
      state.current = next;
      state.workingTreeDirty = await detectWorkingTreeDirty(state.projectRoot, state.baseline, next);
      await this.persistNewLedgerEvents(state);
    } catch (error) {
      state.warnings.push(`Workspace reconciliation unavailable; retaining previous evidence: ${String(error)}`);
    }
  }

  private async persistNewLedgerEvents(state: RuntimeState): Promise<void> {
    const path = join(state.paths.ledger, `${state.ledger.sessionId}.jsonl`);
    while (state.persistedEvents < state.ledger.events.length) {
      try {
        await appendJsonl(path, state.ledger.events[state.persistedEvents]!);
        state.persistedEvents += 1;
      } catch (error) {
        state.warnings.push(`Ledger persistence delayed: ${String(error)}`);
        await new MetricsStore(state.paths).recordOperational("ledger_storage_error").catch(() => undefined);
        break;
      }
    }
  }

  private async recordIncident(state: RuntimeState, draft: IncidentDraft): Promise<void> {
    try {
      const incident = await state.incidents.create(draft, this.incidentContext(state));
      await this.queueReflection(state, incident.id);
    } catch (error) {
      await new MetricsStore(state.paths).recordOperational("incident_storage_error").catch(() => undefined);
      if (state.incidentBacklog.length < state.config.limits.max_incidents_per_session) {
        state.incidentBacklog.push(draft);
        state.warnings.push(`Incident persistence delayed; queued in memory: ${String(error)}`);
      } else {
        state.warnings.push("Incident memory queue is full; automatic learning is paused for this session.");
      }
    }
  }

  private async attemptAutomaticPromotions(state: RuntimeState): Promise<void> {
    for (const compiled of state.rules.filter(
      ({ rule }) => rule.state === "shadow" && rule.promotion.mode === "automatic" && rule.scope.kind === "project",
    )) {
      try {
        const report = (await new ObservationStore(state.paths, state.schemaDirectory)
          .report(undefined, compiled.rule.id, compiled.contentHash))[0];
        const statistics = {
          shadowMatches: report?.wouldBlock ?? 0,
          distinctSessions: report?.distinctSessions ?? 0,
          disputes: report?.disputed ?? 0,
          feedbackCount: report?.feedbackCount ?? 0,
          distinctIncidents: compiled.rule.metadata.source_incidents.length,
          evaluationErrors: report?.evaluationError ?? 0,
          replayPassed: false,
          humanApproved: false,
          previousDisputes: report?.disputed ?? 0,
        };
        const context = { completionMode: state.config.completion_mode } as const;
        const preliminary = evaluatePromotionReadiness(compiled.rule, statistics, context);
        if (preliminary.reasons.some((reason) => reason !== "Replay tests have not passed")) continue;
        statistics.replayPassed = (await runPromotionReplay(compiled, state.projectRoot)).passed;
        if (!evaluatePromotionReadiness(compiled.rule, statistics, context).ready) continue;
        await new RuleStore(state.paths, state.schemaDirectory).transition({
          id: compiled.rule.id,
          to: "active",
          expectedRevision: compiled.rule.revision,
          reason: "Automatic promotion after policy and replay checks",
          actor: "learning-guard",
          statistics,
          promotionContext: context,
          cliVersion: "0.1.0",
        });
        state.rules = await this.loadRules(state);
      } catch (error) {
        state.warnings.push(`Automatic promotion skipped for ${compiled.rule.id}: ${String(error)}`);
      }
    }
  }

  private async recordMetrics(
    state: RuntimeState,
    hook: HookMetric["hook"],
    startedAt: number,
    result: ReturnType<typeof evaluateRules>,
  ): Promise<void> {
    try {
      await new MetricsStore(state.paths).record(hook, state.ledger.sessionId, startedAt, result);
    } catch (error) {
      state.warnings.push(`Metrics persistence skipped: ${String(error)}`);
    }
  }

  private async flushIncidentBacklog(state: RuntimeState): Promise<void> {
    while (state.incidentBacklog.length > 0) {
      const draft = state.incidentBacklog[0]!;
      try {
        const incident = await state.incidents.create(draft, this.incidentContext(state));
        await this.queueReflection(state, incident.id);
        state.incidentBacklog.shift();
      } catch {
        return;
      }
    }
  }

  private async queueReflection(state: RuntimeState, incidentId: string): Promise<void> {
    if (!state.config.reflection.enabled) return;
    await new ReflectionQueue(state.paths).enqueue(incidentId).catch((error) => {
      state.warnings.push(`Automatic reflection queueing skipped: ${String(error)}`);
    });
  }

  private async recordEvaluations(
    state: RuntimeState,
    evaluations: readonly EvaluatedRule[],
    phase: VerificationContext["phase"],
  ): Promise<void> {
    const timestamp = new Date();
    for (const evaluation of evaluations) {
      if (evaluation.decision.kind === "not_applicable") continue;
      if (evaluation.state !== "shadow" && evaluation.state !== "active") continue;
      const decision = evaluation.decision.kind === "warn" && evaluation.decision.shadow
        ? "would_block"
        : evaluation.decision.kind;
      const reasonCode = "reasonCode" in evaluation.decision
        ? evaluation.decision.reasonCode
        : "errorCode" in evaluation.decision
          ? evaluation.decision.errorCode
          : null;
      const evidenceRefs = "evidenceRefs" in evaluation.decision ? evaluation.decision.evidenceRefs : [];
      try {
        const source = state.rules.find(
          ({ rule }) => rule.id === evaluation.ruleId && rule.revision === evaluation.revision,
        );
        if (!source) throw new Error(`Evaluated rule source is unavailable: ${evaluation.ruleId}@${evaluation.revision}`);
        const observationPaths = source.rule.scope.kind === "global" ? state.globalPaths : state.paths;
        await new ObservationStore(observationPaths, state.schemaDirectory).record({
          schema_version: 1,
          id: uuidV7(timestamp.getTime()),
          timestamp: timestamp.toISOString(),
          rule_id: evaluation.ruleId,
          rule_revision: evaluation.revision,
          rule_content_hash: source.contentHash,
          rule_state: evaluation.state,
          session_id: state.ledger.sessionId,
          phase,
          matched: true,
          decision,
          reason_code: reasonCode,
          evidence_refs: evidenceRefs,
          user_feedback: null,
          evaluator_version: EVALUATOR_VERSION,
        });
      } catch (error) {
        await new MetricsStore(state.paths).recordOperational("observation_storage_error").catch(() => undefined);
        state.warnings.push(`Observation persistence skipped: ${String(error)}`);
      }
    }
  }

  private shadowSummary(shadow: readonly EvaluatedRule[]): { message?: string; triggerTurn: boolean } {
    const matches = shadow.filter(({ decision }) => decision.kind === "warn").length;
    return matches > 0
      ? { message: `Shadow learning report: ${matches} rule(s) would have blocked.`, triggerTurn: false }
      : { triggerTurn: false };
  }

  private incidentContext(state: RuntimeState) {
    return {
      projectRoot: state.projectRoot,
      sessionId: state.ledger.sessionId,
      turnIndex: state.turnIndex,
      cwd: ".",
    };
  }
}

async function findProjectRoot(cwd: string): Promise<string> {
  let current = resolve(cwd);
  for (;;) {
    if (await access(join(current, ".git")).then(() => true, () => false)) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(cwd);
    current = parent;
  }
}

async function findSchemaDirectory(moduleUrl: string): Promise<string> {
  const here = dirname(fileURLToPath(moduleUrl));
  for (const candidate of [resolve(here, "../../schemas"), resolve(here, "../../../schemas"), resolve("schemas")]) {
    if (await access(join(candidate, "rule.schema.json")).then(() => true, () => false)) return candidate;
  }
  throw new Error("Could not locate learning guard schemas");
}

function hasWorkspaceChanges(baseline: WorkspaceSnapshot, current: WorkspaceSnapshot): boolean {
  if (baseline.files.size !== current.files.size) return true;
  for (const [path, file] of baseline.files) if (current.files.get(path)?.hash !== file.hash) return true;
  return false;
}

function builtInDangerousCommand(
  call: Awaited<ReturnType<typeof normalizeToolCall>>,
  enabled: boolean,
): string | undefined {
  if (!enabled) return undefined;
  const raw = typeof call.input.command === "string" ? call.input.command : "";
  const normalized = raw.replace(/\s+/gu, " ");
  const segments = normalized.split(/[;&|]+/u);
  const compoundReset = segments.some((segment) => /\bgit\b.*\breset\b.*--hard(?:\s|$|\))/iu.test(segment));
  const compoundClean = segments.some((segment) => /\bgit\b.*\bclean\b.*\s-[^\s]*f[^\s]*(?:\s|$|\))/iu.test(segment));
  const executable = call.command?.executable ?? "";
  const args: readonly string[] = call.command?.args ?? [];
  if (compoundReset || (executable === "git" && args.includes("reset") && args.includes("--hard"))) {
    return "Built-in safety guard blocked git reset --hard while the workspace has changes.";
  }
  if (compoundClean || (executable === "git" && args.includes("clean") && args.some((arg) => /^-[^-]*f/iu.test(arg)))) {
    return "Built-in safety guard blocked git clean -f while the workspace has changes.";
  }
  return undefined;
}

function countStates(rules: readonly CompiledRule[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { rule } of rules) counts[rule.state] = (counts[rule.state] ?? 0) + 1;
  return counts;
}

const execFileAsync = promisify(execFile);

async function detectWorkingTreeDirty(
  projectRoot: string,
  baseline: WorkspaceSnapshot,
  current: WorkspaceSnapshot,
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--",
      ".",
      ":(exclude).pi/learning",
      ":(exclude).pi/learning/**",
    ], {
      cwd: projectRoot,
      timeout: 2_000,
      maxBuffer: 1_000_000,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout.length > 0;
  } catch {
    return hasWorkspaceChanges(baseline, current);
  }
}

function combineConfigs(
  project: LearningGuardConfig,
  global: LearningGuardConfig | undefined,
): LearningGuardConfig {
  if (!global) return project;
  const combined = structuredClone(project);
  combined.enabled = project.enabled || global.enabled;
  combined.completion_mode = project.completion_mode === "strict" || global.completion_mode === "strict"
    ? "strict"
    : "standard";
  combined.incident_detection.tool_failures =
    project.incident_detection.tool_failures || global.incident_detection.tool_failures;
  combined.incident_detection.repeated_failure_threshold = Math.min(
    project.incident_detection.repeated_failure_threshold,
    global.incident_detection.repeated_failure_threshold,
  );
  combined.reflection.enabled = project.reflection.enabled || global.reflection.enabled;
  combined.reflection.max_evidence_chars = Math.min(
    project.reflection.max_evidence_chars,
    global.reflection.max_evidence_chars,
  );
  combined.promotion.default_mode = project.promotion.default_mode === "manual" || global.promotion.default_mode === "manual"
    ? "manual"
    : "automatic";
  combined.promotion.auto_suspend_on_dispute =
    project.promotion.auto_suspend_on_dispute || global.promotion.auto_suspend_on_dispute;
  combined.privacy.store_raw_tool_output =
    project.privacy.store_raw_tool_output && global.privacy.store_raw_tool_output;
  combined.privacy.redact_absolute_home_paths =
    project.privacy.redact_absolute_home_paths || global.privacy.redact_absolute_home_paths;
  combined.privacy.secret_patterns = [...new Set([
    ...project.privacy.secret_patterns,
    ...global.privacy.secret_patterns,
  ])];
  combined.limits.max_rule_evaluations_per_event = Math.min(
    project.limits.max_rule_evaluations_per_event,
    global.limits.max_rule_evaluations_per_event,
  );
  combined.limits.max_active_rules = Math.min(
    project.limits.max_active_rules,
    global.limits.max_active_rules,
  );
  combined.limits.max_followups_per_agent_run = Math.min(
    project.limits.max_followups_per_agent_run,
    global.limits.max_followups_per_agent_run,
  );
  combined.limits.max_incidents_per_session = Math.min(
    project.limits.max_incidents_per_session,
    global.limits.max_incidents_per_session,
  );
  combined.limits.evaluation_timeout_ms = Math.min(
    project.limits.evaluation_timeout_ms,
    global.limits.evaluation_timeout_ms,
  );
  return combined;
}
