import path from "node:path";
import { appendAuditEntry, computeConfidence } from "../core/audit-log.js";
import { normalizeCode } from "../core/entity-resolver.js";
import { normalizeSyntheticActorId, sanitizeFieldText } from "../core/privacy.js";
import { ProjectStore } from "../core/project-store.js";
import type {
  Citation,
  ConfidenceBreakdown,
  Discrepancy,
  PurchaseOrder,
  PurchaseOrderLine,
  Telemetry,
} from "../core/types.js";
import { extractPackingSlipData } from "../perception/field-parser.js";
import { perceiveFieldImage } from "../perception/vision-adapter.js";

export interface VerifyDeliveryInput {
  projectDir: string;
  poId?: string;
  packingSlipImagePath?: string;
  packingSlipImageBase64?: string;
  packingSlipText?: string;
  cargoImagePath?: string;
  cargoImageBase64?: string;
  cargoTextHint?: string;
  audioNoteText?: string;
  driverId?: string;
  gateDeviceId?: string;
}

export interface ReconciledDeliveryLine {
  itemTag?: string;
  partNumber?: string;
  description: string;
  quantityOrdered: number;
  previouslyReceived: number;
  quantityShippedNow: number;
  remainingAfterReceipt: number;
  status: "matched_full" | "short_shipment" | "over_shipment" | "unordered_item";
  recommendedStagingBay: string;
  citations: Citation[];
}

export interface VerifyDeliveryResult {
  tool: "verify_delivery_receipt";
  status: "accepted" | "discrepancy_hold" | "needs_human_review";
  gateDecision: "SIGN_AND_STAGE" | "ACCEPT_PARTIAL_WITH_OSD" | "HOLD_AT_GATE";
  requiresHumanReview: boolean;
  humanHandoffReason?: string;
  poId?: string;
  vendor?: string;
  driverId: string;
  gateDeviceId: string;
  reconciledLines: ReconciledDeliveryLine[];
  discrepancies: Discrepancy[];
  confidence: ConfidenceBreakdown;
  citations: Citation[];
  nextActions: string[];
  telemetry: Telemetry;
}

function chooseStagingBay(store: ProjectStore, line: PurchaseOrderLine): {
  bay: string;
  reason: string;
} {
  const refDate = new Date(store.bundle.meta.referenceDate).getTime();
  const tasks = store.getTasksForTagOrZone(line.itemTag, line.targetZoneId);
  const soonTask = tasks.find((t) => {
    const start = new Date(t.plannedStart).getTime();
    const diffDays = (start - refDate) / (1000 * 60 * 60 * 24);
    return diffDays <= 5 && t.status !== "completed";
  });

  if (soonTask) {
    return {
      bay: `${line.targetZoneId} (Direct Stage)`,
      reason: `Needed on schedule ${soonTask.taskId} (${soonTask.plannedStart}) within 5 days`,
    };
  }
  if (line.indoorOnly) {
    return {
      bay: "YARD-INDOOR-A1",
      reason: "Indoor-rated equipment; requires covered climate-protected storage",
    };
  }
  return {
    bay: "YARD-OUTDOOR-B1",
    reason: "Weather-rated unit; stage in outdoor laydown until install window",
  };
}

export async function verifyDeliveryReceipt(
  input: VerifyDeliveryInput
): Promise<VerifyDeliveryResult> {
  const started = Date.now();
  const store = ProjectStore.loadFromDirectory(input.projectDir);
  const { actorId: gateDeviceId } = normalizeSyntheticActorId(input.gateDeviceId, "GATE-CAM-01");
  const { actorId: driverId } = normalizeSyntheticActorId(input.driverId, "DRIVER-01");

  const citations: Citation[] = [];
  let totalCost = 0;
  let visionModel = "deterministic-slip-parser-v1";
  let mode: Telemetry["mode"] = "local_ocr_deterministic";
  let qualityScore = 0.95;

  const slipEvidence =
    input.packingSlipImagePath || input.packingSlipImageBase64 || input.packingSlipText
      ? await perceiveFieldImage({
          imagePath: input.packingSlipImagePath,
          imageBase64: input.packingSlipImageBase64,
          observedTextHint: input.packingSlipText,
        })
      : undefined;

  if (slipEvidence) {
    totalCost += slipEvidence.estimatedCostUsd;
    visionModel = slipEvidence.visionModel;
    mode = slipEvidence.providerUsed;
    if (slipEvidence.imageQuality) {
      qualityScore = Math.min(qualityScore, slipEvidence.imageQuality.qualityScore);
      citations.push({
        sourceType: "packing_slip",
        document: input.packingSlipImagePath
          ? path.basename(input.packingSlipImagePath)
          : "packing_slip.png",
        locator: `blurVar=${slipEvidence.imageQuality.blurVariance}`,
        snippet: slipEvidence.rawText.slice(0, 140),
      });
    } else if (input.packingSlipText) {
      citations.push({
        sourceType: "packing_slip",
        document: "gatehouse_packing_slip",
        locator: "submitted_text",
        snippet: input.packingSlipText.slice(0, 140),
      });
    }
  }

  const cargoEvidence =
    input.cargoImagePath || input.cargoImageBase64 || input.cargoTextHint
      ? await perceiveFieldImage({
          imagePath: input.cargoImagePath,
          imageBase64: input.cargoImageBase64,
          observedTextHint: input.cargoTextHint,
        })
      : undefined;

  if (cargoEvidence) {
    totalCost += cargoEvidence.estimatedCostUsd;
    if (cargoEvidence.imageQuality) {
      qualityScore = Math.min(qualityScore, cargoEvidence.imageQuality.qualityScore);
      citations.push({
        sourceType: "photo",
        document: input.cargoImagePath ? path.basename(input.cargoImagePath) : "cargo_photo.png",
        locator: `cargo_frame`,
        snippet: cargoEvidence.rawText.slice(0, 120),
      });
    }
  }

  const sanitizedAudio = input.audioNoteText
    ? sanitizeFieldText(input.audioNoteText)
    : undefined;
  if (sanitizedAudio?.sanitizedText) {
    citations.push({
      sourceType: "audio",
      document: "gatehouse_voice_note",
      locator: `${gateDeviceId} (${driverId})`,
      snippet: sanitizedAudio.sanitizedText.slice(0, 140),
    });
  }

  const parsedSlip = extractPackingSlipData(
    [slipEvidence?.rawText, input.packingSlipText].filter(Boolean).join("\n")
  );
  const resolvedDriverId = parsedSlip.carrierId ?? driverId;
  const targetPoId = (input.poId ?? parsedSlip.poId)?.trim().toUpperCase();

  const po: PurchaseOrder | undefined = targetPoId
    ? store.bundle.purchaseOrders.find((p) => p.poId.toUpperCase() === targetPoId)
    : undefined;

  const discrepancies: Discrepancy[] = [];

  if (slipEvidence?.imageQuality && !slipEvidence.imageQuality.passed) {
    discrepancies.push({
      code: "LOW_PERCEPTION_QUALITY",
      severity: "critical",
      summary: `Packing slip photo failed quality check: ${slipEvidence.imageQuality.issues.join(" ")}`,
      citations: citations.filter((c) => c.sourceType === "packing_slip"),
    });
  }

  if (!po) {
    discrepancies.push({
      code: "UNMATCHED_ENTITY",
      severity: "critical",
      summary: targetPoId
        ? `PO ${targetPoId} was not found in project purchase orders.`
        : "No valid Purchase Order number found on packing slip or request.",
      observed: targetPoId ?? "missing",
      citations: [...citations],
    });

    const confidence = computeConfidence({
      perceptionQuality: qualityScore,
      entityMatchScore: 0,
      matchMargin: 0,
      specCompleteness: 0.2,
      notes: ["Purchase Order could not be matched; holding truck at gate."],
    });

    const telemetry: Telemetry = {
      mode,
      visionModel,
      reasoningEngine: "sitelens-delivery-reconciler-v1",
      latencyMs: Date.now() - started,
      estimatedCostUsd: totalCost,
    };

    appendAuditEntry(input.projectDir, {
      tool: "verify_delivery_receipt",
      projectId: store.bundle.meta.projectId,
      deviceId: gateDeviceId,
      status: "needs_human_review",
      confidence: confidence.overall,
      requiresHumanReview: true,
      summary: `Gate delivery ${targetPoId ?? "NO_PO"} -> HOLD_AT_GATE`,
      citations,
      telemetry,
    });

    return {
      tool: "verify_delivery_receipt",
      status: "needs_human_review",
      gateDecision: "HOLD_AT_GATE",
      requiresHumanReview: true,
      humanHandoffReason: discrepancies[0].summary,
      poId: targetPoId,
      driverId: resolvedDriverId,
      gateDeviceId,
      reconciledLines: [],
      discrepancies,
      confidence,
      citations,
      nextActions: [
        "HOLD unloading and do not sign clean BOL.",
        "Confirm valid PO number with Procurement before accepting cargo.",
      ],
      telemetry,
    };
  }

  // Reconcile packing slip lines + cargo observations against PO lines
  const reconciledLines: ReconciledDeliveryLine[] = [];
  const matchedPoLines = new Set<number>();

  const similarity = (a?: string, b?: string): number => {
    const na = normalizeCode(a);
    const nb = normalizeCode(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const prev = Array.from({ length: nb.length + 1 }, (_, i) => i);
    for (let i = 1; i <= na.length; i++) {
      const curr = [i];
      for (let j = 1; j <= nb.length; j++) {
        const cost = na[i - 1] === nb[j - 1] ? 0 : 1;
        curr.push(Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost));
      }
      for (let j = 0; j <= nb.length; j++) prev[j] = curr[j];
    }
    return 1 - prev[nb.length] / Math.max(na.length, nb.length);
  };

  for (const slipLine of parsedSlip.lines) {
    let poLine = po.lines.find(
      (pl) =>
        (slipLine.itemTag && normalizeCode(pl.itemTag) === normalizeCode(slipLine.itemTag)) ||
        (slipLine.partNumber &&
          normalizeCode(pl.partNumber) === normalizeCode(slipLine.partNumber))
    );

    // Tolerate minor single-char OCR noise against lines of this specific PO
    if (!poLine) {
      let bestScore = 0;
      let bestCandidate: PurchaseOrderLine | undefined;
      for (const pl of po.lines) {
        const sTag = similarity(pl.itemTag, slipLine.itemTag);
        const sPart = similarity(pl.partNumber, slipLine.partNumber);
        const s = Math.max(sTag, sPart);
        if (s > bestScore) {
          bestScore = s;
          bestCandidate = pl;
        }
      }
      if (bestScore >= 0.78) {
        poLine = bestCandidate;
      }
    }

    if (!poLine) {
      reconciledLines.push({
        itemTag: slipLine.itemTag,
        partNumber: slipLine.partNumber,
        description: slipLine.description,
        quantityOrdered: 0,
        previouslyReceived: 0,
        quantityShippedNow: slipLine.quantityShipped,
        remainingAfterReceipt: 0,
        status: "unordered_item",
        recommendedStagingBay: "QUARANTINE-HOLD",
        citations: citations.filter((c) => c.sourceType === "packing_slip"),
      });
      discrepancies.push({
        code: "UNORDERED_ITEM",
        severity: "critical",
        summary: `Item "${slipLine.description}" (qty=${slipLine.quantityShipped}) is on the packing slip but does not match any line on ${po.poId}.`,
        expected: `Valid ${po.poId} line item`,
        observed: slipLine.partNumber ?? slipLine.itemTag ?? slipLine.description,
        citations: [
          ...citations.filter((c) => c.sourceType === "packing_slip"),
          { sourceType: "po", document: po.poId, locator: "All lines" },
        ],
      });
      continue;
    }

    matchedPoLines.add(poLine.lineNumber);
    const poCite: Citation = {
      sourceType: "po",
      document: po.poId,
      locator: `Line ${poLine.lineNumber} (${poLine.itemTag})`,
      snippet: `Ordered ${poLine.quantityOrdered} ${poLine.unit}, previously received ${poLine.quantityReceived}`,
    };
    citations.push(poCite);

    const openQty = Math.max(0, poLine.quantityOrdered - poLine.quantityReceived);
    const remaining = openQty - slipLine.quantityShipped;
    const staging = chooseStagingBay(store, poLine);

    let lineStatus: ReconciledDeliveryLine["status"] = "matched_full";
    if (remaining > 0) {
      lineStatus = "short_shipment";
      discrepancies.push({
        code: "SHORT_DELIVERY",
        severity: "critical",
        summary: `${po.poId} Line ${poLine.lineNumber} (${poLine.itemTag} / ${poLine.partNumber}) is SHORT by ${remaining} ${poLine.unit} (expected ${openQty}, received ${slipLine.quantityShipped}).`,
        expected: `${openQty} ${poLine.unit}`,
        observed: `${slipLine.quantityShipped} ${poLine.unit}`,
        citations: [poCite, ...citations.filter((c) => c.sourceType === "packing_slip")],
      });
    } else if (remaining < 0) {
      lineStatus = "over_shipment";
      discrepancies.push({
        code: "OVER_DELIVERY",
        severity: "warning",
        summary: `${po.poId} Line ${poLine.lineNumber} (${poLine.itemTag}) has ${Math.abs(remaining)} extra ${poLine.unit} beyond open PO quantity.`,
        expected: `${openQty} ${poLine.unit}`,
        observed: `${slipLine.quantityShipped} ${poLine.unit}`,
        citations: [poCite],
      });
    }

    reconciledLines.push({
      itemTag: poLine.itemTag,
      partNumber: poLine.partNumber,
      description: poLine.description,
      quantityOrdered: poLine.quantityOrdered,
      previouslyReceived: poLine.quantityReceived,
      quantityShippedNow: slipLine.quantityShipped,
      remainingAfterReceipt: remaining,
      status: lineStatus,
      recommendedStagingBay: `${staging.bay} — ${staging.reason}`,
      citations: [poCite],
    });
  }

  // Flag PO lines missing from packing slip entirely
  for (const poLine of po.lines) {
    const openQty = poLine.quantityOrdered - poLine.quantityReceived;
    if (!matchedPoLines.has(poLine.lineNumber) && openQty > 0) {
      const poCite: Citation = {
        sourceType: "po",
        document: po.poId,
        locator: `Line ${poLine.lineNumber} (${poLine.itemTag})`,
        snippet: `Open qty: ${openQty} ${poLine.unit}`,
      };
      citations.push(poCite);
      discrepancies.push({
        code: "SHORT_DELIVERY",
        severity: "critical",
        summary: `Open PO line ${poLine.lineNumber} (${poLine.itemTag}, open qty=${openQty} ${poLine.unit}) is missing from the packing slip.`,
        expected: `${openQty} ${poLine.unit}`,
        observed: "0 (not on packing slip)",
        citations: [poCite],
      });
      reconciledLines.push({
        itemTag: poLine.itemTag,
        partNumber: poLine.partNumber,
        description: poLine.description,
        quantityOrdered: poLine.quantityOrdered,
        previouslyReceived: poLine.quantityReceived,
        quantityShippedNow: 0,
        remainingAfterReceipt: openQty,
        status: "short_shipment",
        recommendedStagingBay: "NOT_RECEIVED",
        citations: [poCite],
      });
    }
  }

  // Check cargo damage signals from photo or audio note
  const allDamageSignals = [
    ...(cargoEvidence?.damageSignals ?? []),
    ...(sanitizedAudio?.sanitizedText.toUpperCase().match(/\b(CRUSHED|DENTED|DAMAGED|BROKEN|WET|FORKLIFT)\b/g) ?? []),
  ];
  if (allDamageSignals.length > 0) {
    discrepancies.push({
      code: "DAMAGED_CARGO",
      severity: "critical",
      summary: `Physical damage indicators detected on delivery (${Array.from(new Set(allDamageSignals)).join(", ")}). Reject or quarantine before driver departs.`,
      observed: Array.from(new Set(allDamageSignals)).join(", "),
      citations: citations.filter((c) => c.sourceType === "photo" || c.sourceType === "audio"),
    });
  }

  const criticalCount = discrepancies.filter((d) => d.severity === "critical").length;
  const status: VerifyDeliveryResult["status"] =
    criticalCount > 0
      ? "discrepancy_hold"
      : discrepancies.length > 0
        ? "needs_human_review"
        : "accepted";

  const gateDecision: VerifyDeliveryResult["gateDecision"] =
    status === "accepted"
      ? "SIGN_AND_STAGE"
      : discrepancies.some((d) => d.code === "DAMAGED_CARGO" || d.code === "UNORDERED_ITEM")
        ? "HOLD_AT_GATE"
        : "ACCEPT_PARTIAL_WITH_OSD";

  const confidence = computeConfidence({
    perceptionQuality: qualityScore,
    entityMatchScore: reconciledLines.length > 0 ? 0.94 : 0.4,
    matchMargin: 0.4,
    specCompleteness: parsedSlip.lines.length > 0 ? 0.92 : 0.4,
    notes: [`Matched PO ${po.poId} (${po.vendor}) with ${reconciledLines.length} lines.`],
  });

  const nextActions: string[] = [];
  if (status === "accepted") {
    nextActions.push(`Sign clean receiving ticket for ${po.poId} (${resolvedDriverId}).`);
    for (const rl of reconciledLines) {
      nextActions.push(`Stage ${rl.itemTag} at ${rl.recommendedStagingBay}.`);
    }
  } else {
    nextActions.push(
      `DO NOT sign clean receipt. Issue Over/Short/Damage (OS&D) note before ${resolvedDriverId} departs.`,
      "Notify Amber Procurement to trigger vendor backorder/replacement chase."
    );
  }

  const telemetry: Telemetry = {
    mode,
    visionModel,
    reasoningEngine: "sitelens-delivery-reconciler-v1",
    latencyMs: Date.now() - started,
    estimatedCostUsd: totalCost,
  };

  appendAuditEntry(input.projectDir, {
    tool: "verify_delivery_receipt",
    projectId: store.bundle.meta.projectId,
    deviceId: gateDeviceId,
    status,
    confidence: confidence.overall,
    requiresHumanReview: status !== "accepted",
    summary: `${po.poId} -> ${gateDecision} (${discrepancies.length} discrepancies)`,
    citations,
    telemetry,
  });

  return {
    tool: "verify_delivery_receipt",
    status,
    gateDecision,
    requiresHumanReview: status !== "accepted",
    humanHandoffReason:
      status !== "accepted"
        ? discrepancies.map((d) => d.summary).join(" ")
        : undefined,
    poId: po.poId,
    vendor: po.vendor,
    driverId: resolvedDriverId,
    gateDeviceId,
    reconciledLines,
    discrepancies,
    confidence,
    citations,
    nextActions,
    telemetry,
  };
}
