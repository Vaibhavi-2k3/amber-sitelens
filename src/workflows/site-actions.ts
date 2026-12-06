import fs from "node:fs";
import path from "node:path";
import { appendAuditEntry } from "../core/audit-log.js";
import { normalizeCode } from "../core/entity-resolver.js";
import { normalizeSyntheticActorId, sanitizeFieldText } from "../core/privacy.js";
import { ProjectStore } from "../core/project-store.js";
import type {
  Citation,
  OpenRfi,
  PurchaseOrder,
  Telemetry,
  YardInventoryRecord,
} from "../core/types.js";

export type CommitActionInput =
  | {
      projectDir: string;
      action: "relocate_yard_material";
      itemTag: string;
      newZoneId: string;
      newBayCode: string;
      isWeatherProtected?: boolean;
      evidenceRef?: string;
      approvedByRole?: string;
    }
  | {
      projectDir: string;
      action: "receive_delivery_lines";
      poId: string;
      lines: Array<{
        itemTag: string;
        quantityAccepted: number;
        zoneId: string;
        bayCode: string;
      }>;
      approvedByRole?: string;
    }
  | {
      projectDir: string;
      action: "create_field_rfi";
      subject: string;
      zoneId: string;
      relatedTags: string[];
      details: string;
      approvedByRole?: string;
    }
  | {
      projectDir: string;
      action: "resolve_rfi";
      rfiId: string;
      resolutionStatus: "answered" | "closed";
      resolutionNote?: string;
      approvedByRole?: string;
    };

export interface CommitActionResult {
  tool: "commit_site_action";
  action: CommitActionInput["action"];
  committed: boolean;
  approvedByRole: string;
  summary: string;
  reportPath?: string;
  createdId?: string;
  citations: Citation[];
  telemetry: Telemetry;
}

export function commitSiteAction(input: CommitActionInput): CommitActionResult {
  const started = Date.now();
  const store = ProjectStore.loadFromDirectory(input.projectDir);
  const { actorId: approvedByRole } = normalizeSyntheticActorId(
    input.approvedByRole,
    "SUPT-01"
  );
  const nowIso = new Date().toISOString();

  const telemetry: Telemetry = {
    mode: "local_ocr_deterministic",
    visionModel: "none",
    reasoningEngine: "sitelens-state-commit-v1",
    latencyMs: 0,
    estimatedCostUsd: 0,
  };

  if (input.action === "relocate_yard_material") {
    const invPath = path.join(input.projectDir, "yard_inventory.json");
    const records = JSON.parse(fs.readFileSync(invPath, "utf8")) as YardInventoryRecord[];
    const rec = records.find(
      (r) => normalizeCode(r.itemTag) === normalizeCode(input.itemTag)
    );
    if (!rec) {
      throw new Error(`Yard inventory item ${input.itemTag} not found.`);
    }
    const prev = `${rec.currentZoneId} / ${rec.bayCode}`;
    rec.currentZoneId = input.newZoneId.trim().toUpperCase();
    rec.bayCode = input.newBayCode.trim().toUpperCase();
    if (typeof input.isWeatherProtected === "boolean") {
      rec.isWeatherProtected = input.isWeatherProtected;
    } else if (rec.currentZoneId.includes("INDOOR") || !rec.currentZoneId.startsWith("YARD")) {
      rec.isWeatherProtected = true;
    }
    rec.lastSeenAt = nowIso;
    rec.lastSeenByDevice = approvedByRole;
    if (input.evidenceRef) rec.evidenceRef = input.evidenceRef;

    fs.writeFileSync(invPath, JSON.stringify(records, null, 2), "utf8");

    const cite: Citation = {
      sourceType: "inventory",
      document: "yard_inventory.json",
      locator: `${rec.recordId} (${rec.bayCode})`,
      snippet: `Relocated from ${prev} to ${rec.currentZoneId} / ${rec.bayCode}`,
    };
    const summary = `Updated ${rec.itemTag} location from ${prev} to ${rec.currentZoneId} (${rec.bayCode}), weatherProtected=${rec.isWeatherProtected}.`;
    telemetry.latencyMs = Date.now() - started;

    appendAuditEntry(input.projectDir, {
      tool: "commit_site_action",
      projectId: store.bundle.meta.projectId,
      deviceId: approvedByRole,
      status: "committed",
      confidence: 1,
      requiresHumanReview: false,
      summary,
      citations: [cite],
      telemetry,
    });

    return {
      tool: "commit_site_action",
      action: input.action,
      committed: true,
      approvedByRole,
      summary,
      citations: [cite],
      telemetry,
    };
  }

  if (input.action === "receive_delivery_lines") {
    const poPath = path.join(input.projectDir, "purchase_orders.json");
    const invPath = path.join(input.projectDir, "yard_inventory.json");
    const pos = JSON.parse(fs.readFileSync(poPath, "utf8")) as PurchaseOrder[];
    const inv = JSON.parse(fs.readFileSync(invPath, "utf8")) as YardInventoryRecord[];

    const po = pos.find((p) => p.poId.toUpperCase() === input.poId.trim().toUpperCase());
    if (!po) throw new Error(`PO ${input.poId} not found.`);

    const citations: Citation[] = [];
    for (const item of input.lines) {
      const poLine = po.lines.find(
        (l) => normalizeCode(l.itemTag) === normalizeCode(item.itemTag)
      );
      if (!poLine) continue;
      poLine.quantityReceived = Math.min(
        poLine.quantityOrdered,
        poLine.quantityReceived + Math.max(0, item.quantityAccepted)
      );

      const existingInv = inv.find(
        (r) => normalizeCode(r.itemTag) === normalizeCode(poLine.itemTag)
      );
      if (existingInv) {
        existingInv.quantity += Math.max(0, item.quantityAccepted);
        existingInv.currentZoneId = item.zoneId.toUpperCase();
        existingInv.bayCode = item.bayCode.toUpperCase();
        existingInv.lastSeenAt = nowIso;
        existingInv.lastSeenByDevice = approvedByRole;
      } else {
        inv.push({
          recordId: `INV-${String(inv.length + 1).padStart(3, "0")}`,
          itemTag: poLine.itemTag,
          partNumber: poLine.partNumber,
          description: poLine.description,
          currentZoneId: item.zoneId.toUpperCase(),
          bayCode: item.bayCode.toUpperCase(),
          quantity: item.quantityAccepted,
          condition: "good",
          isIndoorOnly: poLine.indoorOnly,
          isWeatherProtected:
            item.zoneId.toUpperCase().includes("INDOOR") ||
            !item.zoneId.toUpperCase().startsWith("YARD"),
          lastSeenAt: nowIso,
          lastSeenByDevice: approvedByRole,
          evidenceRef: `gate_receipt_${po.poId}.json`,
        });
      }

      citations.push({
        sourceType: "po",
        document: po.poId,
        locator: `Line ${poLine.lineNumber} (${poLine.itemTag})`,
        snippet: `Received +${item.quantityAccepted} -> ${poLine.quantityReceived}/${poLine.quantityOrdered}`,
      });
    }

    const allReceived = po.lines.every((l) => l.quantityReceived >= l.quantityOrdered);
    const anyReceived = po.lines.some((l) => l.quantityReceived > 0);
    po.status = allReceived ? "received" : anyReceived ? "partial" : po.status;

    fs.writeFileSync(poPath, JSON.stringify(pos, null, 2), "utf8");
    fs.writeFileSync(invPath, JSON.stringify(inv, null, 2), "utf8");

    const summary = `Committed receipt on ${po.poId} (status=${po.status}) for ${input.lines.length} line(s).`;
    telemetry.latencyMs = Date.now() - started;

    appendAuditEntry(input.projectDir, {
      tool: "commit_site_action",
      projectId: store.bundle.meta.projectId,
      deviceId: approvedByRole,
      status: "committed",
      confidence: 1,
      requiresHumanReview: false,
      summary,
      citations,
      telemetry,
    });

    return {
      tool: "commit_site_action",
      action: input.action,
      committed: true,
      approvedByRole,
      summary,
      citations,
      telemetry,
    };
  }

  if (input.action === "resolve_rfi") {
    const rfiPath = path.join(input.projectDir, "open_rfis.json");
    const rfis: OpenRfi[] = fs.existsSync(rfiPath)
      ? (JSON.parse(fs.readFileSync(rfiPath, "utf8")) as OpenRfi[])
      : [];
    const target = rfis.find(
      (r) => r.rfiId.toUpperCase() === input.rfiId.trim().toUpperCase()
    );
    if (!target) {
      throw new Error(`RFI ${input.rfiId} not found.`);
    }
    target.status = input.resolutionStatus;
    fs.writeFileSync(rfiPath, JSON.stringify(rfis, null, 2), "utf8");

    const cite: Citation = {
      sourceType: "drawing",
      document: "open_rfis.json",
      locator: target.rfiId,
      snippet: `${target.subject} -> ${target.status}`,
    };
    const cleanNote = input.resolutionNote
      ? sanitizeFieldText(input.resolutionNote).sanitizedText
      : "";
    const summary = `Marked ${target.rfiId} as "${target.status}"${cleanNote ? `: ${cleanNote}` : "."}`;
    telemetry.latencyMs = Date.now() - started;

    appendAuditEntry(input.projectDir, {
      tool: "commit_site_action",
      projectId: store.bundle.meta.projectId,
      deviceId: approvedByRole,
      status: "committed",
      confidence: 1,
      requiresHumanReview: false,
      summary,
      citations: [cite],
      telemetry,
    });

    return {
      tool: "commit_site_action",
      action: input.action,
      committed: true,
      approvedByRole,
      summary,
      createdId: target.rfiId,
      citations: [cite],
      telemetry,
    };
  }

  // create_field_rfi
  const rfiPath = path.join(input.projectDir, "open_rfis.json");
  const rfis: OpenRfi[] = fs.existsSync(rfiPath)
    ? (JSON.parse(fs.readFileSync(rfiPath, "utf8")) as OpenRfi[])
    : [];
  const nextNum = rfis.length + 43;
  const rfiId = `RFI-${String(nextNum).padStart(3, "0")}`;
  const cleanSubject = sanitizeFieldText(input.subject).sanitizedText;
  const cleanDetails = sanitizeFieldText(input.details).sanitizedText;

  rfis.push({
    rfiId,
    subject: cleanSubject,
    zoneId: input.zoneId.toUpperCase(),
    relatedTags: input.relatedTags.map((t) => t.toUpperCase()),
    status: "open",
  });
  fs.writeFileSync(rfiPath, JSON.stringify(rfis, null, 2), "utf8");

  const reportsDir = path.join(input.projectDir, ".sitelens", "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportPath = path.join(reportsDir, `${rfiId}.md`);
  fs.writeFileSync(
    reportPath,
    [
      `# ${rfiId}: ${cleanSubject}`,
      ``,
      `- **Project:** ${store.bundle.meta.projectId} (${store.bundle.meta.name})`,
      `- **Zone:** ${input.zoneId.toUpperCase()}`,
      `- **Related Tags:** ${input.relatedTags.join(", ") || "None"}`,
      `- **Raised By (Synthetic ID):** ${approvedByRole}`,
      `- **Timestamp:** ${nowIso}`,
      ``,
      `## Field Details`,
      cleanDetails,
      ``,
    ].join("\n"),
    "utf8"
  );

  const cite: Citation = {
    sourceType: "drawing",
    document: "open_rfis.json",
    locator: rfiId,
    snippet: cleanSubject,
  };
  const summary = `Created ${rfiId} in ${input.zoneId.toUpperCase()} and saved report ${path.basename(reportPath)}.`;
  telemetry.latencyMs = Date.now() - started;

  appendAuditEntry(input.projectDir, {
    tool: "commit_site_action",
    projectId: store.bundle.meta.projectId,
    deviceId: approvedByRole,
    status: "committed",
    confidence: 1,
    requiresHumanReview: false,
    summary,
    citations: [cite],
    telemetry,
  });

  return {
    tool: "commit_site_action",
    action: input.action,
    committed: true,
    approvedByRole,
    summary,
    reportPath,
    createdId: rfiId,
    citations: [cite],
    telemetry,
  };
}

export function generateMarkdownReport(
  projectDir: string,
  payload: Record<string, unknown>
): { filename: string; path: string; markdown: string } {
  const store = ProjectStore.loadFromDirectory(projectDir);
  const reportsDir = path.join(projectDir, ".sitelens", "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const tool = String(payload.tool ?? "inspection");
  const status = String(payload.decision ?? payload.gateDecision ?? payload.status ?? "RECORDED");
  const filename = `${tool}_${stamp}.md`;
  const outPath = path.join(reportsDir, filename);

  const discrepancies = Array.isArray(payload.discrepancies)
    ? (payload.discrepancies as Array<{ code?: string; severity?: string; summary?: string }>)
    : [];
  const citations = Array.isArray(payload.citations)
    ? (payload.citations as Array<{ sourceType?: string; document?: string; locator?: string }>)
    : [];
  const nextActions = Array.isArray(payload.nextActions)
    ? (payload.nextActions as string[])
    : [];

  const md = [
    `# Amber SiteLens Field Report — ${status}`,
    ``,
    `- **Project:** ${store.bundle.meta.projectId} — ${store.bundle.meta.name}`,
    `- **Workflow:** ${tool}`,
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Confidence:** ${Math.round(Number((payload.confidence as { overall?: number })?.overall ?? 0) * 100)}%`,
    ``,
    `## Findings & Discrepancies`,
    ...(discrepancies.length
      ? discrepancies.map((d) => `- **[${d.severity?.toUpperCase()}] ${d.code}**: ${d.summary}`)
      : ["- None — all checks passed."]),
    ``,
    `## Required Actions`,
    ...(nextActions.length ? nextActions.map((a, i) => `${i + 1}. ${a}`) : ["- Proceed per standard work plan."]),
    ``,
    `## Evidence Citations`,
    ...(citations.length
      ? citations.map((c) => `- \`[${c.sourceType}]\` **${c.document}** (${c.locator})`)
      : ["- None"]),
    ``,
  ].join("\n");

  fs.writeFileSync(outPath, md, "utf8");
  return { filename, path: outPath, markdown: md };
}
