import path from "node:path";
import { appendAuditEntry, computeConfidence } from "../core/audit-log.js";
import { normalizeCode, resolveProjectEntity } from "../core/entity-resolver.js";
import { normalizeSyntheticActorId, sanitizeFieldText } from "../core/privacy.js";
import { ProjectStore } from "../core/project-store.js";
import type {
  Citation,
  ConfidenceBreakdown,
  Discrepancy,
  Telemetry,
} from "../core/types.js";
import { perceiveFieldImage } from "../perception/vision-adapter.js";

export interface CaptureDecisionInput {
  projectDir: string;
  transcript: string;
  recordingRef?: string;
  zoneId?: string;
  photoPath?: string;
  photoBase64?: string;
  deviceId?: string;
}

export interface ExtractedFieldDecision {
  decisionId: string;
  timestampRange: string;
  speakerRole: string;
  category:
    | "relocation_or_clearance"
    | "spares_reallocation"
    | "substitution_or_spec_change"
    | "hold_or_rework"
    | "general_action";
  statement: string;
  linkedTags: string[];
  linkedZones: string[];
  conflicts: Discrepancy[];
  proposedAction: string;
  requiresHumanApproval: boolean;
  citations: Citation[];
}

export interface CaptureDecisionResult {
  tool: "capture_field_decision";
  status: "conflicts_detected" | "ready_for_approval" | "needs_human_review";
  requiresHumanApproval: true;
  privacyGuard: {
    piiRedactions: string[];
    syntheticSpeakersOnly: boolean;
  };
  decisions: ExtractedFieldDecision[];
  discrepancies: Discrepancy[];
  confidence: ConfidenceBreakdown;
  citations: Citation[];
  amberPayload: {
    actionType: "PROPOSE_FIELD_CHANGES_AND_RFIS";
    items: Array<{
      decisionId: string;
      category: string;
      proposedAction: string;
      blockingConflicts: number;
    }>;
  };
  telemetry: Telemetry;
}

export async function captureFieldDecision(
  input: CaptureDecisionInput
): Promise<CaptureDecisionResult> {
  const started = Date.now();
  const store = ProjectStore.loadFromDirectory(input.projectDir);
  const { actorId: deviceId } = normalizeSyntheticActorId(input.deviceId, "MIC-WALK-01");
  const recRef = input.recordingRef ?? "synthetic_site_walk.wav";

  const sanitized = sanitizeFieldText(input.transcript);
  const citations: Citation[] = [];
  let cost = 0;
  let visionModel = "sitelens-transcript-linker-v1 (synthetic-voice)";
  let mode: Telemetry["mode"] = "local_ocr_deterministic";

  if (input.photoPath || input.photoBase64) {
    const photo = await perceiveFieldImage({
      imagePath: input.photoPath,
      imageBase64: input.photoBase64,
      declaredZoneHint: input.zoneId,
    });
    cost += photo.estimatedCostUsd;
    visionModel = photo.visionModel;
    mode = photo.providerUsed;
    citations.push({
      sourceType: "photo",
      document: input.photoPath ? path.basename(input.photoPath) : "walk_photo.png",
      locator: input.zoneId ?? photo.detectedZoneHint ?? "site_walk_frame",
      snippet: photo.rawText.slice(0, 120),
    });
  }

  const lines = sanitized.sanitizedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const decisions: ExtractedFieldDecision[] = [];
  const allConflicts: Discrepancy[] = [];
  let idx = 1;

  for (const line of lines) {
    // Expect format like "[00:12-00:24] SUPT-01: Move cable tray..." or plain lines
    const tsMatch = line.match(/\[(\d{2}:\d{2}(?:-\d{2}:\d{2})?)\]/);
    const timestampRange = tsMatch?.[1] ?? "00:00";

    const speakerMatch = line.match(/(?:\]\s*)?([A-Z0-9_-]{3,24})\s*:/i);
    const { actorId: speakerRole } = normalizeSyntheticActorId(speakerMatch?.[1], "SUPT-01");

    const statement = line
      .replace(/\[\d{2}:\d{2}(?:-\d{2}:\d{2})?\]/, "")
      .replace(/^[A-Z0-9_-]{3,24}\s*:/i, "")
      .trim();

    if (!statement) continue;

    // Detect action intent keywords
    const upper = statement.toUpperCase();
    const isDecision =
      /\b(MOVE|SHIFT|RELOCATE|PULL|USE|SUBSTITUTE|SWAP|HOLD|REROUTE|INSTALL|CHANGE|OFFSET)\b/.test(
        upper
      );
    if (!isDecision) continue;

    const decisionId = `FDEC-${String(idx++).padStart(2, "0")}`;
    const audioCite: Citation = {
      sourceType: "audio",
      document: recRef,
      locator: `@${timestampRange} (${speakerRole})`,
      snippet: statement.slice(0, 140),
    };
    const decCitations: Citation[] = [audioCite];
    const conflicts: Discrepancy[] = [];

    // Link tags & zones mentioned in statement
    const linkedTags = Array.from(
      new Set(
        upper.match(/\b(?:CH|PDU|SWGR|UPS|CRAH|AHU|ATS|BRK|TRAY|GEN)-[A-Z0-9-]{1,10}\b/g) ?? []
      )
    );
    const linkedZones = Array.from(
      new Set([
        ...(input.zoneId ? [input.zoneId.toUpperCase()] : []),
        ...(upper.match(/\b(?:L\d-[A-Z0-9-]+|DH-\d+[A-Z0-9-]*|YARD-[A-Z0-9-]+)\b/g) ?? []),
      ])
    );

    // Check entity links for each mentioned tag or product phrase
    for (const tag of linkedTags) {
      const res = resolveProjectEntity(store, { tag, rawText: statement });
      if (res.best) {
        decCitations.push(...res.best.citations.slice(0, 3));
      }
    }

    let category: ExtractedFieldDecision["category"] = "general_action";
    let proposedAction = `Log field note for PM review: ${statement}`;

    // 1) Clearance / relocation check
    if (/\b(MOVE|SHIFT|RELOCATE|OFFSET|REROUTE|CLEARANCE)\b/.test(upper)) {
      category = "relocation_or_clearance";
      proposedAction = `Draft Drawing Revision / RFI for ${linkedZones.join(", ") || "target zone"}: ${statement}`;

      // Check shift distance in mm or inches against submittal front/side clearances
      const mmMatch = upper.match(/(\d{2,4})\s*MM/);
      const shiftMm = mmMatch ? Number(mmMatch[1]) : 0;

      for (const zId of linkedZones) {
        const zInfo = store.getZone(zId);
        if (zInfo) {
          decCitations.push({
            sourceType: "drawing",
            document: zInfo.sheet.drawingId,
            locator: `Grid ${zInfo.zone.gridRef}, Zone ${zInfo.zone.zoneId}`,
          });
          // Check submittals for equipment expected in that zone
          for (const expTag of zInfo.zone.expectedTags) {
            const poMatch = store.poLines.find(
              (p) => normalizeCode(p.line.itemTag) === normalizeCode(expTag)
            );
            const sub = poMatch ? store.getSubmittal(poMatch.line.submittalId) : undefined;
            if (sub?.specs.frontClearanceMm && shiftMm > 0) {
              conflicts.push({
                code: "CLEARANCE_OR_SPEC_CONFLICT",
                severity: "critical",
                summary: `Shifting equipment by ${shiftMm}mm in ${zId} may encroach on ${expTag} required front/working clearance (${sub.specs.frontClearanceMm}mm per ${sub.submittalId}, NEC 110.26). Requires engineer sign-off before field move.`,
                expected: `>= ${sub.specs.frontClearanceMm}mm clearance`,
                observed: `Requested ${shiftMm}mm shift in ${zId}`,
                citations: [
                  audioCite,
                  {
                    sourceType: "submittal",
                    document: sub.documentRef,
                    locator: `${sub.submittalId} Rev ${sub.revision}, p.${sub.page}`,
                    snippet: `frontClearanceMm=${sub.specs.frontClearanceMm}`,
                  },
                ],
              });
            }
          }
        }
      }
    }

    // 2) Spares / warehouse reallocation check
    if (/\b(PULL|BORROW|SPARE|SPARES|TAKE|REALLOCATE)\b/.test(upper)) {
      category = "spares_reallocation";
      proposedAction = `Verify stock reservation before pulling spares: ${statement}`;

      const qtyMatch = upper.match(/\b(\d+)\b/);
      const reqQty = qtyMatch ? Number(qtyMatch[1]) : 1;

      // Match yard inventory items mentioned
      for (const inv of store.bundle.yardInventory) {
        const invTokens = [inv.itemTag, inv.partNumber, ...inv.description.split(/\s+/)]
          .map((t) => t.toUpperCase())
          .filter((t) => t.length >= 4);
        const hits = invTokens.filter((t) => upper.includes(t)).length;
        if (hits >= 2 || linkedTags.some((t) => normalizeCode(t) === normalizeCode(inv.itemTag))) {
          decCitations.push({
            sourceType: "inventory",
            document: "yard_inventory.json",
            locator: `${inv.recordId} (${inv.bayCode})`,
            snippet: `${inv.description}, qty=${inv.quantity}`,
          });

          // Check if item is scheduled for another task soon!
          const reservedTasks = store.bundle.schedule.filter(
            (t) =>
              t.itemTag &&
              normalizeCode(t.itemTag) === normalizeCode(inv.itemTag) &&
              t.status !== "completed"
          );
          if (reservedTasks.length > 0 || reqQty >= inv.quantity) {
            conflicts.push({
              code: "SPARES_ALLOCATION_CONFLICT",
              severity: "critical",
              summary: `Stock ${inv.itemTag} (${inv.quantity} on hand in ${inv.bayCode}) is allocated to upcoming schedule task(s): ${reservedTasks
                .map((t) => `${t.taskId} [${t.plannedStart}]`)
                .join(", ") || "project reserve"}. Pulling ${reqQty} creates a shortage risk.`,
              expected: "Unallocated spare stock",
              observed: `Requested ${reqQty} from ${inv.bayCode} (qty=${inv.quantity})`,
              citations: [
                audioCite,
                {
                  sourceType: "inventory",
                  document: "yard_inventory.json",
                  locator: `${inv.recordId} (${inv.bayCode})`,
                },
                ...reservedTasks.map((t) => ({
                  sourceType: "schedule" as const,
                  document: "schedule.json",
                  locator: `Task ${t.taskId} (${t.plannedStart})`,
                  snippet: t.name,
                })),
              ],
            });
          }
        }
      }
    }

    // 3) Substitution check
    if (/\b(SUBSTITUTE|SWAP|REPLACE WITH|ALTERNATE)\b/.test(upper)) {
      category = "substitution_or_spec_change";
      proposedAction = `Initiate Formal Submittal Substitution Review before purchase/install: ${statement}`;
      conflicts.push({
        code: "CLEARANCE_OR_SPEC_CONFLICT",
        severity: "warning",
        summary: "Verbal equipment substitution cannot bypass approved submittal review.",
        citations: [audioCite],
      });
    }

    allConflicts.push(...conflicts);
    citations.push(...decCitations);
    decisions.push({
      decisionId,
      timestampRange,
      speakerRole,
      category,
      statement,
      linkedTags,
      linkedZones,
      conflicts,
      proposedAction,
      requiresHumanApproval: true,
      citations: decCitations,
    });
  }

  const status: CaptureDecisionResult["status"] =
    allConflicts.some((c) => c.severity === "critical")
      ? "conflicts_detected"
      : decisions.length === 0
        ? "needs_human_review"
        : "ready_for_approval";

  const confidence = computeConfidence({
    perceptionQuality: decisions.length > 0 ? 0.92 : 0.45,
    entityMatchScore: decisions.some((d) => d.linkedTags.length > 0 || d.linkedZones.length > 0)
      ? 0.9
      : 0.55,
    matchMargin: 0.35,
    specCompleteness: decisions.length > 0 ? 0.88 : 0.3,
    notes: [
      `Parsed ${decisions.length} actionable field decision(s) with ${allConflicts.length} system conflict(s).`,
    ],
  });

  const telemetry: Telemetry = {
    mode,
    visionModel,
    reasoningEngine: "sitelens-decision-conflict-checker-v1",
    latencyMs: Date.now() - started,
    estimatedCostUsd: cost,
  };

  appendAuditEntry(input.projectDir, {
    tool: "capture_field_decision",
    projectId: store.bundle.meta.projectId,
    deviceId,
    status,
    confidence: confidence.overall,
    requiresHumanReview: true,
    summary: `Extracted ${decisions.length} walk decision(s), ${allConflicts.length} conflict(s)`,
    citations,
    telemetry,
  });

  return {
    tool: "capture_field_decision",
    status,
    requiresHumanApproval: true,
    privacyGuard: {
      piiRedactions: sanitized.redactionsApplied,
      syntheticSpeakersOnly: true,
    },
    decisions,
    discrepancies: allConflicts,
    confidence,
    citations,
    amberPayload: {
      actionType: "PROPOSE_FIELD_CHANGES_AND_RFIS",
      items: decisions.map((d) => ({
        decisionId: d.decisionId,
        category: d.category,
        proposedAction: d.proposedAction,
        blockingConflicts: d.conflicts.filter((c) => c.severity === "critical").length,
      })),
    },
    telemetry,
  };
}
