import { join } from "node:path";
import { homedir } from "node:os";

export interface LearningPaths {
  root: string;
  config: string;
  critic: string;
  incidents: string;
  reflections: string;
  candidates: string;
  rules: string;
  observations: string;
  transitions: string;
  ledger: string;
  snapshots: string;
  quarantine: string;
  locks: string;
}

export function projectLearningPaths(projectRoot: string): LearningPaths {
  return learningPaths(join(projectRoot, ".pi", "learning"));
}

export function globalLearningPaths(agentDirectory = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")): LearningPaths {
  return learningPaths(join(agentDirectory, "learning"));
}

export function learningPaths(root: string): LearningPaths {
  return {
    root,
    config: join(root, "config.yaml"),
    critic: join(root, "critic.json"),
    incidents: join(root, "incidents"),
    reflections: join(root, "reflections"),
    candidates: join(root, "candidates"),
    rules: join(root, "rules"),
    observations: join(root, "observations"),
    transitions: join(root, "transitions"),
    ledger: join(root, "ledger"),
    snapshots: join(root, "snapshots"),
    quarantine: join(root, "quarantine"),
    locks: join(root, "locks"),
  };
}
