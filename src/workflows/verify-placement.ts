import path from "node:path";
import { appendAuditEntry, computeConfidence } from "../core/audit-log.js";
import { normalizeCode, resolveProjectEntity } from "../core/entity-resolver.js";
import { normalizeSyntheticActorId } from "../core/privacy.js";
import { ProjectStore } from "../core/project-store.js";
import type {
  Citation,
  ConfidenceBreakdown,
  Discrepancy,
  ParsedFieldEvidence,
  Telemetry,
} from "../core/types.js";
import { perceiveFieldImage } from "../perception/vision-adapter.js";

export interface VerifyPlacementInput {
  projectDir: string;
  declaredZoneId?: string;
  imagePath?: string;
  imageBase64?: string;
  observedTextHint?: string;
  deviceId?: string;
}

export interface VerifyPlacementResult {
  tool: "verify_site_placement";
  status: "verified_go" | "hold_mismatch" | "needs_human_review";
  decision: "GO_INSTALL" | "HOLD_DO_NOT_INSTALL" | "RECAPTURE_OR_ESCALATE";
  requiresHumanReview: boolean;
  humanHandoffReason?: string;
  matchedItem?: {
    itemTag: string;
    description: string;
    manufacturer?: string;
    partNumber?: string;
    poId?: string;
    submittalId?: string;
    expectedZoneId?: string;
    observedZoneId?: string;
  };
  extractedEvidence: ParsedFieldEvidence;
  discrepancies: Discrepancy[];
  confidence: ConfidenceBreakdown;
  citations: Citation[];
  nextActions: string[];
  telemetry: Telemetry;
}

function dedupeCitations(citations: Citation[]): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const c of citations) {
    const key = `${c.sourceType}|${c.document}|${c.locator}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

export async function verifySitePlacement(
  input: VerifyPlacementInput
): Promise<VerifyPlacementResult> {
  const started = Date.now();
  const store = ProjectStore.loadFromDirectory(input.projectDir);
  const { actorId: deviceId } = normalizeSyntheticActorId(input.deviceId, "DEVICE-FIELD-01");

  const evidence = await perceiveFieldImage({
    imagePath: input.imagePath,
    imageBase64: input.imageBase64,
    observedTextHint: input.observedTextHint,
    declaredZoneHint: input.declaredZoneId,
  });

  const photoDoc = input.imagePath ? path.basename(input.imagePath) : "inline_field_photo.png";
  const citations: Citation[] = [];
  if (input.imagePath || input.imageBase64) {
    citations.push({
      sourceType: "photo",
      document: photoDoc,
      locator: evidence.imageQuality
        ? `${evidence.imageQuality.width}x${evidence.imageQuality.height}px, blurVar=${evidence.imageQuality.blurVariance}`
        : "image_frame",
      snippet: evidence.rawText.slice(0, 160) || "[No readable OCR text]",
    });
  }

  const discrepancies: Discrepancy[] = [];
  const qualityPassed = evidence.imageQuality ? evidence.imageQuality.passed : true;
  const perceptionQuality = evidence.imageQuality
    ? evidence.imageQuality.qualityScore
    : evidence.rawText.length > 8
      ? 0.9
      : 0.35;

  // 1. Quality gate check first — never trust blurry/glared reads without flagging
  if (evidence.imageQuality && !qualityPassed) {
    discrepancies.push({
      code: "LOW_PERCEPTION_QUALITY",
      severity: "critical",
      summary: `Field image failed quality check: ${evidence.imageQuality.issues.join(" ")}`,
      expected: "Sharp, glare-free nameplate/tag capture (>=320x200px, blurVariance>=95)",
      observed: `qualityScore=${evidence.imageQuality.qualityScore}, blurVar=${evidence.imageQuality.blurVariance}`,
      citations: [...citations],
    });
  }

  // 2. Resolve physical observation against project records
  const resolution = resolveProjectEntity(store, {
    tag: evidence.detectedTag,
    model: evidence.detectedModel,
    partNumber: evidence.detectedPartNumber,
    rawText: evidence.rawText,
    specs: evidence.detectedSpecs,
  });

  const observedZone = (evidence.detectedZoneHint ?? input.declaredZoneId)?.trim().toUpperCase();

  // If low quality OR unmatched/ambiguous -> refuse to guess and hand off cleanly
  if (!qualityPassed || resolution.status !== "matched" || !resolution.best) {
    if (resolution.status === "ambiguous") {
      discrepancies.push({
        code: "AMBIGUOUS_MATCH",
        severity: "critical",
        summary: `Multiple project items match the observed fields (${resolution.candidates
          .slice(0, 3)
          .map((c) => `${c.itemTag}:${c.score.toFixed(2)}`)
          .join(", ")}); margin=${resolution.matchMargin.toFixed(2)} is too narrow to auto-verify.`,
        citations: resolution.candidates.slice(0, 2).flatMap((c) => c.citations.slice(0, 2)),
      });
    } else if (resolution.status === "unmatched") {
      discrepancies.push({
        code: "UNMATCHED_ENTITY",
        severity: "critical",
        summary: "Could not match observed equipment tag/model/part number to any PO, submittal, or drawing record.",
        observed: evidence.detectedTag ?? evidence.detectedModel ?? evidence.detectedPartNumber ?? "unreadable",
        citations: [...citations],
      });
    }

    const confidence = computeConfidence({
      perceptionQuality,
      entityMatchScore: resolution.best?.score ?? 0,
      matchMargin: resolution.matchMargin,
      specCompleteness: Object.keys(evidence.detectedSpecs).length / 4,
      notes: [
        !qualityPassed ? "Image quality gate failed; refusing to guess." : "Entity resolution uncertain.",
      ],
    });

    const allCitations = dedupeCitations([
      ...citations,
      ...discrepancies.flatMap((d) => d.citations),
    ]);

    const handoffReason = !qualityPassed
      ? `Image quality insufficient (${evidence.imageQuality?.issues.join(" ")}). Ask crew to wipe lens, move closer, avoid flash glare, and re-capture nameplate.`
      : resolution.status === "ambiguous"
        ? `Ambiguous equipment match across ${resolution.candidates.slice(0, 2).map((c) => c.itemTag).join(" / ")}. Ask crew to capture the stamped equipment tag clearly.`
        : "No matching PO, submittal, or drawing item found. Confirm whether unit is an unlogged substitution or wrong-site delivery.";

    const telemetry: Telemetry = {
      mode: evidence.providerUsed,
      visionModel: evidence.visionModel,
      reasoningEngine: "sitelens-deterministic-verifier-v1",
      latencyMs: Date.now() - started,
      estimatedCostUsd: evidence.estimatedCostUsd,
    };

    appendAuditEntry(input.projectDir, {
      tool: "verify_site_placement",
      projectId: store.bundle.meta.projectId,
      deviceId,
      status: "needs_human_review",
      confidence: confidence.overall,
      requiresHumanReview: true,
      summary: handoffReason,
      citations: allCitations,
      telemetry,
    });

    return {
      tool: "verify_site_placement",
      status: "needs_human_review",
      decision: "RECAPTURE_OR_ESCALATE",
      requiresHumanReview: true,
      humanHandoffReason: handoffReason,
      extractedEvidence: evidence,
      discrepancies,
      confidence,
      citations: allCitations,
      nextActions: [
        "HOLD installation until tag and nameplate are confirmed.",
        handoffReason,
      ],
      telemetry,
    };
  }

  // Matched cleanly! Now run deterministic cross-system verification checks
  const best = resolution.best;
  citations.push(...best.citations);

  const expectedZoneId =
    best.drawingTarget?.zone.zoneId ?? best.poLine?.line.targetZoneId;

  // Check A: Zone / Floor match
  if (expectedZoneId && observedZone && normalizeCode(expectedZoneId) !== normalizeCode(observedZone)) {
    const expZoneInfo = store.getZone(expectedZoneId);
    const obsZoneInfo = store.getZone(observedZone);
    discrepancies.push({
      code: "WRONG_ZONE",
      severity: "critical",
      summary: `Equipment ${best.itemTag} is staged in ${observedZone}${obsZoneInfo ? ` (${obsZoneInfo.zone.roomName}, ${obsZoneInfo.zone.floor})` : ""}, but is assigned to ${expectedZoneId}${expZoneInfo ? ` (${expZoneInfo.zone.roomName}, ${expZoneInfo.zone.floor})` : ""}.`,
      expected: expectedZoneId,
      observed: observedZone,
      citations: [
        ...citations.filter((c) => c.sourceType === "photo"),
        ...(best.drawingTarget
          ? [
              {
                sourceType: "drawing" as const,
                document: best.drawingTarget.document,
                locator: best.drawingTarget.locator,
              },
            ]
          : []),
        ...(best.poLine
          ? [
              {
                sourceType: "po" as const,
                document: best.poLine.document,
                locator: best.poLine.locator,
              },
            ]
          : []),
      ],
    });
  } else if (!observedZone) {
    discrepancies.push({
      code: "AMBIGUOUS_MATCH",
      severity: "warning",
      summary: "No room/zone QR marker or declared zone provided; physical placement zone could not be verified.",
      expected: expectedZoneId ?? "Assigned zone",
      observed: "missing",
      citations: [...citations.filter((c) => c.sourceType === "photo")],
    });
  }

  // Check B: Submittal status & revision check
  const sub = best.submittal;
  if (sub) {
    if (sub.status === "superseded" || sub.status === "rejected") {
      const replacement = store.getLatestApprovedSubmittalByModelOrTitle(sub.submittalId);
      discrepancies.push({
        code: "SUPERSEDED_REVISION",
        severity: "critical",
        summary: `Linked submittal ${sub.submittalId} (Rev ${sub.revision}) is ${sub.status.toUpperCase()}.${replacement ? ` Approved revision is ${replacement.submittalId} (Rev ${replacement.revision}).` : ""}`,
        expected: replacement ? `${replacement.submittalId} Rev ${replacement.revision} (approved)` : "Approved submittal",
        observed: `${sub.submittalId} Rev ${sub.revision} (${sub.status})`,
        citations: [
          {
            sourceType: "submittal",
            document: sub.documentRef,
            locator: `${sub.submittalId} Rev ${sub.revision}, p.${sub.page}`,
          },
        ],
      });
    }

    if (
      evidence.detectedRevision &&
      normalizeCode(evidence.detectedRevision) !== normalizeCode(sub.revision)
    ) {
      discrepancies.push({
        code: "SUPERSEDED_REVISION",
        severity: "critical",
        summary: `Nameplate revision (${evidence.detectedRevision}) does not match approved submittal revision (${sub.revision}).`,
        expected: `Rev ${sub.revision}`,
        observed: `Rev ${evidence.detectedRevision}`,
        citations: [
          ...citations.filter((c) => c.sourceType === "photo"),
          {
            sourceType: "submittal",
            document: sub.documentRef,
            locator: `${sub.submittalId} Rev ${sub.revision}, p.${sub.page}`,
          },
        ],
      });
    }

    // Check C: Electrical / mechanical spec verification
    const specFields: Array<keyof typeof sub.specs> = [
      "voltage",
      "amperage",
      "capacity",
      "phase",
      "frequency",
    ];
    for (const field of specFields) {
      const obsVal = evidence.detectedSpecs[field];
      const expVal = sub.specs[field];
      if (obsVal && expVal && normalizeCode(String(obsVal)) !== normalizeCode(String(expVal))) {
        discrepancies.push({
          code: "SPEC_MISMATCH",
          severity: "critical",
          summary: `Observed ${field} (${obsVal}) conflicts with approved submittal ${sub.submittalId} (${expVal}).`,
          expected: String(expVal),
          observed: String(obsVal),
          citations: [
            ...citations.filter((c) => c.sourceType === "photo"),
            {
              sourceType: "submittal",
              document: sub.documentRef,
              locator: `${sub.submittalId} Rev ${sub.revision}, p.${sub.page}`,
              snippet: `Spec ${field}: ${expVal}`,
            },
          ],
        });
      }
    }
  }

  // Also check drawing zone requiredSpecs if present
  if (observedZone) {
    const obsZoneObj = store.getZone(observedZone)?.zone;
    if (obsZoneObj?.requiredSpecs) {
      for (const [k, expVal] of Object.entries(obsZoneObj.requiredSpecs)) {
        const obsVal = (evidence.detectedSpecs as Record<string, unknown>)[k];
        if (obsVal && expVal && normalizeCode(String(obsVal)) !== normalizeCode(String(expVal))) {
          discrepancies.push({
            code: "SPEC_MISMATCH",
            severity: "critical",
            summary: `Zone ${observedZone} drawing requires ${k}=${expVal}, but unit nameplate shows ${obsVal}.`,
            expected: String(expVal),
            observed: String(obsVal),
            citations: [
              {
                sourceType: "drawing",
                document: store.getZone(observedZone)!.sheet.drawingId,
                locator: `Grid ${obsZoneObj.gridRef}, Zone ${obsZoneObj.zoneId}`,
              },
            ],
          });
        }
      }
    }
  }

  // Check D: Schedule & prerequisite readiness
  const tasks = store.getTasksForTagOrZone(best.itemTag, expectedZoneId);
  for (const task of tasks) {
    if (task.itemTag && normalizeCode(task.itemTag) === normalizeCode(best.itemTag)) {
      citations.push({
        sourceType: "schedule",
        document: "schedule.json",
        locator: `Task ${task.taskId} (${task.name})`,
        snippet: `Planned ${task.plannedStart}..${task.plannedEnd}, status=${task.status}`,
      });
      for (const predId of task.predecessors) {
        const pred = store.tasksById.get(predId.toUpperCase());
        if (pred && pred.status !== "completed") {
          discrepancies.push({
            code: "PREDECESSOR_INCOMPLETE",
            severity: "warning",
            summary: `Prerequisite schedule task ${pred.taskId} ("${pred.name}") is still "${pred.status}" — rigging/anchoring ${best.itemTag} now risks rework.`,
            expected: "completed",
            observed: pred.status,
            citations: [
              {
                sourceType: "schedule",
                document: "schedule.json",
                locator: `Task ${pred.taskId} -> predecessor of ${task.taskId}`,
                snippet: `${pred.name} (status=${pred.status})`,
              },
            ],
          });
        }
      }
    }
  }

  // Check E: Open RFIs on this tag or zone
  for (const rfi of store.bundle.openRfis) {
    const tagMatched = rfi.relatedTags.some(
      (t) => normalizeCode(t) === normalizeCode(best.itemTag)
    );
    const zoneWideMatch =
      rfi.relatedTags.length === 0 &&
      expectedZoneId &&
      normalizeCode(rfi.zoneId) === normalizeCode(expectedZoneId);
    if (rfi.status === "open" && (tagMatched || zoneWideMatch)) {
      discrepancies.push({
        code: "SCHEDULE_CONFLICT",
        severity: "warning",
        summary: `Open RFI ${rfi.rfiId} affects ${best.itemTag}/${rfi.zoneId}: "${rfi.subject}". Verify resolution before final torque/anchoring.`,
        citations: [
          {
            sourceType: "drawing",
            document: "open_rfis.json",
            locator: rfi.rfiId,
            snippet: rfi.subject,
          },
        ],
      });
    }
  }

  const criticalCount = discrepancies.filter((d) => d.severity === "critical").length;
  const warningCount = discrepancies.filter((d) => d.severity === "warning").length;

  const specFieldsPresent = Object.keys(evidence.detectedSpecs).length;
  const confidence = computeConfidence({
    perceptionQuality,
    entityMatchScore: best.score,
    matchMargin: resolution.matchMargin,
    specCompleteness: Math.min(1, (specFieldsPresent + (observedZone ? 1 : 0)) / 4),
    notes: best.reasons,
  });

  const status: VerifyPlacementResult["status"] =
    criticalCount > 0
      ? "hold_mismatch"
      : warningCount > 0 || confidence.overall < 0.65
        ? "needs_human_review"
        : "verified_go";

  const decision: VerifyPlacementResult["decision"] =
    status === "verified_go"
      ? "GO_INSTALL"
      : status === "hold_mismatch"
        ? "HOLD_DO_NOT_INSTALL"
        : "RECAPTURE_OR_ESCALATE";

  const nextActions: string[] = [];
  if (status === "verified_go") {
    nextActions.push(
      `CLEARED: Proceed with staging/anchoring ${best.itemTag} in ${expectedZoneId}.`,
      "Log installation photo after bolt-down and notify Amber to advance schedule task."
    );
  } else {
    nextActions.push(`DO NOT BOLT IN ${best.itemTag}.`);
    for (const d of discrepancies) {
      if (d.code === "WRONG_ZONE") {
        nextActions.push(`Relocate ${best.itemTag} from ${observedZone} to ${expectedZoneId} before uncrating.`);
      } else if (d.code === "SPEC_MISMATCH" || d.code === "SUPERSEDED_REVISION") {
        nextActions.push(`Escalate to Electrical/MEP Engineer & Amber Procurement: ${d.summary}`);
      } else if (d.code === "PREDECESSOR_INCOMPLETE") {
        nextActions.push(`Hold anchoring until prerequisite completes: ${d.summary}`);
      } else {
        nextActions.push(d.summary);
      }
    }
  }

  const allCitations = dedupeCitations(citations);
  const telemetry: Telemetry = {
    mode: evidence.providerUsed,
    visionModel: evidence.visionModel,
    reasoningEngine: "sitelens-deterministic-verifier-v1",
    latencyMs: Date.now() - started,
    estimatedCostUsd: evidence.estimatedCostUsd,
  };

  const requiresHumanReview = status !== "verified_go";
  appendAuditEntry(input.projectDir, {
    tool: "verify_site_placement",
    projectId: store.bundle.meta.projectId,
    deviceId,
    status,
    confidence: confidence.overall,
    requiresHumanReview,
    summary: `${best.itemTag} in ${observedZone ?? "unknown_zone"} -> ${decision} (${discrepancies.length} findings)`,
    citations: allCitations,
    telemetry,
  });

  return {
    tool: "verify_site_placement",
    status,
    decision,
    requiresHumanReview,
    humanHandoffReason:
      status === "hold_mismatch"
        ? discrepancies.filter((d) => d.severity === "critical").map((d) => d.summary).join(" ")
        : status === "needs_human_review"
          ? discrepancies.map((d) => d.summary).join(" ") || "Confidence below auto-approval threshold."
          : undefined,
    matchedItem: {
      itemTag: best.itemTag,
      description: best.poLine?.line.description ?? best.submittal?.title ?? best.itemTag,
      manufacturer: best.poLine?.line.manufacturer ?? best.submittal?.manufacturer,
      partNumber: best.poLine?.line.partNumber ?? best.submittal?.modelNumber,
      poId: best.poLine?.po.poId,
      submittalId: best.submittal?.submittalId,
      expectedZoneId,
      observedZoneId: observedZone,
    },
    extractedEvidence: evidence,
    discrepancies,
    confidence,
    citations: allCitations,
    nextActions,
    telemetry,
  };
}
