import { appendAuditEntry, computeConfidence } from "../core/audit-log.js";
import { normalizeCode } from "../core/entity-resolver.js";
import { normalizeSyntheticActorId } from "../core/privacy.js";
import { ProjectStore } from "../core/project-store.js";
import type {
  Citation,
  ConfidenceBreakdown,
  Discrepancy,
  Telemetry,
  YardInventoryRecord,
} from "../core/types.js";

export interface LocateMaterialInput {
  projectDir: string;
  query?: string;
  lookaheadDays?: number;
  deviceId?: string;
}

export interface MaterialLocationHit {
  itemTag: string;
  partNumber: string;
  description: string;
  currentZoneId: string;
  bayCode: string;
  quantity: number;
  condition: YardInventoryRecord["condition"];
  isIndoorOnly: boolean;
  isWeatherProtected: boolean;
  lastSeenAt: string;
  lastSeenByDevice: string;
  upcomingTask?: {
    taskId: string;
    name: string;
    targetZoneId: string;
    plannedStart: string;
    daysUntilStart: number;
    criticalPath: boolean;
  };
  riskFlags: Discrepancy[];
  citations: Citation[];
}

export interface LocateMaterialResult {
  tool: "locate_site_material";
  status: "located" | "risks_flagged" | "not_found";
  requiresHumanReview: boolean;
  matches: MaterialLocationHit[];
  discrepancies: Discrepancy[];
  confidence: ConfidenceBreakdown;
  citations: Citation[];
  nextActions: string[];
  telemetry: Telemetry;
}

export function locateSiteMaterial(input: LocateMaterialInput): LocateMaterialResult {
  const started = Date.now();
  const store = ProjectStore.loadFromDirectory(input.projectDir);
  const { actorId: deviceId } = normalizeSyntheticActorId(input.deviceId, "HANDHELD-YARD-01");
  const lookaheadDays = input.lookaheadDays ?? 14;
  const refDateMs = new Date(store.bundle.meta.referenceDate).getTime();

  const qNorm = normalizeCode(input.query);
  const qUpper = input.query?.trim().toUpperCase() ?? "";

  const records = qUpper
    ? store.bundle.yardInventory.filter((r) => {
        const hay = `${r.itemTag} ${r.partNumber} ${r.description} ${r.bayCode} ${r.currentZoneId}`.toUpperCase();
        return (
          normalizeCode(r.itemTag).includes(qNorm) ||
          normalizeCode(r.partNumber).includes(qNorm) ||
          hay.includes(qUpper)
        );
      })
    : store.bundle.yardInventory;

  const matches: MaterialLocationHit[] = [];
  const allRisks: Discrepancy[] = [];
  const allCitations: Citation[] = [];

  for (const rec of records) {
    const invCite: Citation = {
      sourceType: "inventory",
      document: "yard_inventory.json",
      locator: `${rec.recordId} (${rec.bayCode}, seen ${rec.lastSeenAt})`,
      snippet: `${rec.itemTag} / ${rec.partNumber} qty=${rec.quantity}, evidence=${rec.evidenceRef}`,
    };
    const evidenceCite: Citation = {
      sourceType: "photo",
      document: rec.evidenceRef,
      locator: `Device ${rec.lastSeenByDevice} @ ${rec.lastSeenAt}`,
    };
    const itemCites: Citation[] = [invCite, evidenceCite];
    const riskFlags: Discrepancy[] = [];

    if (rec.isIndoorOnly && !rec.isWeatherProtected) {
      riskFlags.push({
        code: "WEATHER_EXPOSURE",
        severity: "critical",
        summary: `${rec.itemTag} (${rec.description}) is indoor-rated but currently stored without weather protection in ${rec.bayCode}.`,
        expected: "Covered indoor storage (e.g., YARD-INDOOR-A1)",
        observed: `${rec.bayCode} (isWeatherProtected=false)`,
        citations: [invCite],
      });
    }

    if (rec.condition !== "good") {
      riskFlags.push({
        code: "DAMAGED_CARGO",
        severity: "critical",
        summary: `${rec.itemTag} in ${rec.bayCode} is flagged as "${rec.condition}".`,
        citations: [invCite, evidenceCite],
      });
    }

    // Link upcoming schedule demand
    const tasks = store
      .getTasksForTagOrZone(rec.itemTag)
      .filter((t) => t.status !== "completed")
      .sort(
        (a, b) =>
          new Date(a.plannedStart).getTime() - new Date(b.plannedStart).getTime()
      );
    const nextTask = tasks[0];
    let upcomingTask: MaterialLocationHit["upcomingTask"];

    if (nextTask) {
      const daysUntilStart = Math.round(
        (new Date(nextTask.plannedStart).getTime() - refDateMs) / (1000 * 60 * 60 * 24)
      );
      upcomingTask = {
        taskId: nextTask.taskId,
        name: nextTask.name,
        targetZoneId: nextTask.zoneId,
        plannedStart: nextTask.plannedStart,
        daysUntilStart,
        criticalPath: nextTask.criticalPath,
      };
      const schedCite: Citation = {
        sourceType: "schedule",
        document: "schedule.json",
        locator: `Task ${nextTask.taskId} (${nextTask.plannedStart})`,
        snippet: `${nextTask.name} -> target ${nextTask.zoneId}`,
      };
      itemCites.push(schedCite);

      if (
        daysUntilStart <= lookaheadDays &&
        normalizeCode(rec.currentZoneId) !== normalizeCode(nextTask.zoneId)
      ) {
        riskFlags.push({
          code: "SCHEDULE_CONFLICT",
          severity: nextTask.criticalPath ? "critical" : "warning",
          summary: `${rec.itemTag} is needed in ${nextTask.zoneId} in ${daysUntilStart} day(s) (${nextTask.taskId}${nextTask.criticalPath ? ", CRITICAL PATH" : ""}), currently still in ${rec.bayCode}.`,
          expected: `Staged in ${nextTask.zoneId}`,
          observed: `${rec.currentZoneId} / ${rec.bayCode}`,
          citations: [invCite, schedCite],
        });
      }
    }

    allRisks.push(...riskFlags);
    allCitations.push(...itemCites);
    matches.push({
      itemTag: rec.itemTag,
      partNumber: rec.partNumber,
      description: rec.description,
      currentZoneId: rec.currentZoneId,
      bayCode: rec.bayCode,
      quantity: rec.quantity,
      condition: rec.condition,
      isIndoorOnly: rec.isIndoorOnly,
      isWeatherProtected: rec.isWeatherProtected,
      lastSeenAt: rec.lastSeenAt,
      lastSeenByDevice: rec.lastSeenByDevice,
      upcomingTask,
      riskFlags,
      citations: itemCites,
    });
  }

  const status: LocateMaterialResult["status"] =
    matches.length === 0
      ? "not_found"
      : allRisks.length > 0
        ? "risks_flagged"
        : "located";

  const confidence = computeConfidence({
    perceptionQuality: 0.95,
    entityMatchScore: matches.length > 0 ? 0.94 : 0,
    matchMargin: matches.length === 1 ? 0.5 : matches.length > 1 ? 0.25 : 0,
    specCompleteness: matches.length > 0 ? 0.95 : 0.2,
    notes: [`Scanned ${store.bundle.yardInventory.length} yard/warehouse records.`],
  });

  const nextActions: string[] = [];
  if (matches.length === 0) {
    nextActions.push(
      `No yard sighting matched "${input.query ?? ""}". Escalate to Receiving/Yard Lead for physical bay sweep.`
    );
  } else {
    for (const r of allRisks) {
      nextActions.push(r.summary);
    }
    if (nextActions.length === 0) {
      nextActions.push(
        `Confirmed ${matches.length} item(s) safely staged with zero lookahead/weather conflicts.`
      );
    }
  }

  const telemetry: Telemetry = {
    mode: "local_ocr_deterministic",
    visionModel: "spatial-yard-index-v1",
    reasoningEngine: "sitelens-lookahead-matcher-v1",
    latencyMs: Date.now() - started,
    estimatedCostUsd: 0,
  };

  appendAuditEntry(input.projectDir, {
    tool: "locate_site_material",
    projectId: store.bundle.meta.projectId,
    deviceId,
    status,
    confidence: confidence.overall,
    requiresHumanReview: status !== "located",
    summary: `Query "${input.query ?? "*"}" -> ${matches.length} match(es), ${allRisks.length} risk flag(s)`,
    citations: allCitations,
    telemetry,
  });

  return {
    tool: "locate_site_material",
    status,
    requiresHumanReview: status !== "located",
    matches,
    discrepancies: allRisks,
    confidence,
    citations: allCitations,
    nextActions,
    telemetry,
  };
}
