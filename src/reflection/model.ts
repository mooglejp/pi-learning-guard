export interface Reflection {
  schema_version: 1;
  id: string;
  incident_id: string;
  critic: { provider: string; model: string; prompt_version: string };
  direct_cause: string;
  recurrence_conditions: string[];
  generalizable: boolean;
  classification: "knowledge" | "skill" | "verifier";
  classification_reason: string;
  false_positive_risks: string[];
  proposal: {
    artifact_type: "knowledge" | "skill" | "verifier";
    template: string;
    parameters: Record<string, unknown>;
  };
  confidence: number;
  created_at: string;
}

export interface ReflectionJob {
  schema_version: 1;
  id: string;
  incident_id: string;
  state: "pending" | "processing" | "completed" | "failed";
  attempts: number;
  timestamp: string;
  error?: string;
  reflection_id?: string;
}
