import fs from "node:fs";
import path from "node:path";
import type { Citation, ConfidenceBreakdown, Telemetry } from "./types.js";

export interface AuditEntry {
  auditId: string;
  timestamp: string;
  tool: string;
  projectId: string;
  deviceId: string;
  status: string;
  confidence: number;
  requiresHumanReview: boolean;
  summary: string;
  citations: Citation[];
  telemetry: Telemetry;
}

export function appendAuditEntry(
  projectDir: string,
  entry: Omit<AuditEntry, "auditId" | "timestamp">
): AuditEntry {
  const fullEntry: AuditEntry = {
    auditId: `AUD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  const logDir = path.join(projectDir, ".sitelens");
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, "audit.jsonl");
  fs.appendFileSync(logPath, JSON.stringify(fullEntry) + "\n", "utf8");
  return fullEntry;
}

export function readAuditEntries(projectDir: string, limit = 50): AuditEntry[] {
  const logPath = path.join(projectDir, ".sitelens", "audit.jsonl");
  if (!fs.existsSync(logPath)) return [];
  const lines = fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const parsed: AuditEntry[] = [];
  for (const line of lines.slice(-limit)) {
    try {
      parsed.push(JSON.parse(line) as AuditEntry);
    } catch {
      // ignore malformed trailing line
    }
  }
  return parsed.reverse();
}

export function computeConfidence(params: {
  perceptionQuality: number;
  entityMatchScore: number;
  matchMargin: number;
  specCompleteness: number;
  notes?: string[];
}): ConfidenceBreakdown {
  const marginScore = Math.min(1, params.matchMargin / 0.25);
  const overall = Number(
    Math.min(
      1,
      Math.max(
        0,
        0.3 * params.perceptionQuality +
          0.35 * params.entityMatchScore +
          0.2 * marginScore +
          0.15 * params.specCompleteness
      )
    ).toFixed(3)
  );
  return {
    overall,
    perceptionQuality: Number(params.perceptionQuality.toFixed(3)),
    entityMatchScore: Number(params.entityMatchScore.toFixed(3)),
    matchMargin: Number(params.matchMargin.toFixed(3)),
    specCompleteness: Number(params.specCompleteness.toFixed(3)),
    notes: params.notes ?? [],
  };
}
