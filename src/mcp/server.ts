import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readAuditEntries } from "../core/audit-log.js";
import { ProjectStore, resolveDefaultProjectDir } from "../core/project-store.js";
import { captureFieldDecision } from "../workflows/capture-decision.js";
import { locateSiteMaterial } from "../workflows/locate-material.js";
import { commitSiteAction } from "../workflows/site-actions.js";
import { verifyDeliveryReceipt } from "../workflows/verify-delivery.js";
import { verifySitePlacement } from "../workflows/verify-placement.js";

export function createSiteLensMcpServer(): McpServer {
  const server = new McpServer({
    name: "amber-sitelens",
    version: "1.0.0",
  });

  server.tool(
    "verify_site_placement",
    "Verify whether physical equipment staged on site matches its approved submittal, purchase order, drawing zone/floor, and schedule prerequisites. Refuses to guess on blurry/ambiguous captures.",
    {
      projectDir: z.string().optional().describe("Path to project bundle directory (defaults to sample-project)"),
      declaredZoneId: z.string().optional().describe("Room/zone ID where the crew is staging the unit, e.g. L3-PLANT"),
      imagePath: z.string().optional().describe("Path to PNG photo of equipment nameplate/tag"),
      imageBase64: z.string().optional().describe("Base64-encoded PNG photo"),
      observedTextHint: z.string().optional().describe("Optional supplementary field note or raw OCR text"),
      deviceId: z.string().optional().describe("Synthetic camera/device ID (never a personal name)"),
    },
    async (args) => {
      const result = await verifySitePlacement({
        ...args,
        projectDir: resolveDefaultProjectDir(args.projectDir),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  server.tool(
    "verify_delivery_receipt",
    "Reconcile a gatehouse delivery (packing slip photo/text + cargo photo + synthetic voice note) against project Purchase Orders and schedule staging bays.",
    {
      projectDir: z.string().optional().describe("Path to project bundle directory"),
      poId: z.string().optional().describe("Purchase Order ID (auto-detected from packing slip if omitted)"),
      packingSlipImagePath: z.string().optional().describe("Path to PNG photo of packing slip"),
      packingSlipImageBase64: z.string().optional().describe("Base64 PNG of packing slip"),
      packingSlipText: z.string().optional().describe("Raw packing slip text"),
      cargoImagePath: z.string().optional().describe("Path to PNG photo of unloaded cargo"),
      cargoImageBase64: z.string().optional().describe("Base64 PNG of unloaded cargo"),
      cargoTextHint: z.string().optional().describe("Observed cargo crate markings or damage"),
      audioNoteText: z.string().optional().describe("Synthetic receiver voice note"),
      driverId: z.string().optional().describe("Synthetic driver/carrier ID"),
      gateDeviceId: z.string().optional().describe("Synthetic gatehouse device ID"),
    },
    async (args) => {
      const result = await verifyDeliveryReceipt({
        ...args,
        projectDir: resolveDefaultProjectDir(args.projectDir),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  server.tool(
    "capture_field_decision",
    "Extract structured field decisions from a synthetic-voice site walk transcript and optional site photo, link them to drawings/POs/submittals, detect engineering or spares conflicts, and require human approval.",
    {
      projectDir: z.string().optional().describe("Path to project bundle directory"),
      transcript: z.string().describe("Timestamped synthetic-voice walk transcript"),
      recordingRef: z.string().optional().describe("Audio recording filename or ref"),
      zoneId: z.string().optional().describe("Site zone ID for the walk segment"),
      photoPath: z.string().optional().describe("Optional site walk photo PNG path"),
      photoBase64: z.string().optional().describe("Optional base64 PNG photo"),
      deviceId: z.string().optional().describe("Synthetic mic/device ID"),
    },
    async (args) => {
      const result = await captureFieldDecision({
        ...args,
        projectDir: resolveDefaultProjectDir(args.projectDir),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  server.tool(
    "locate_site_material",
    "Locate staged material or equipment in the laydown yard/site zones, link to upcoming schedule lookahead tasks, and flag weather-exposure or missing-for-install risks.",
    {
      projectDir: z.string().optional().describe("Path to project bundle directory"),
      query: z.string().optional().describe("Equipment tag, part number, bay code, or description"),
      lookaheadDays: z.number().int().positive().optional().describe("Schedule lookahead window in days (default 14)"),
      deviceId: z.string().optional().describe("Synthetic handheld/scanner ID"),
    },
    async (args) => {
      const result = locateSiteMaterial({
        ...args,
        projectDir: resolveDefaultProjectDir(args.projectDir),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  server.tool(
    "commit_site_action",
    "Human-approved state commit: relocate yard material to clear exposure risks, post accepted delivery lines to PO/inventory, or raise a tracked Field RFI with a Markdown report.",
    {
      projectDir: z.string().optional(),
      action: z.enum(["relocate_yard_material", "receive_delivery_lines", "create_field_rfi", "resolve_rfi"]),
      approvedByRole: z.string().optional().describe("Synthetic approver role ID, e.g. SUPT-01"),
      itemTag: z.string().optional(),
      newZoneId: z.string().optional(),
      newBayCode: z.string().optional(),
      isWeatherProtected: z.boolean().optional(),
      evidenceRef: z.string().optional(),
      poId: z.string().optional(),
      lines: z
        .array(
          z.object({
            itemTag: z.string(),
            quantityAccepted: z.number(),
            zoneId: z.string(),
            bayCode: z.string(),
          })
        )
        .optional(),
      subject: z.string().optional(),
      zoneId: z.string().optional(),
      relatedTags: z.array(z.string()).optional(),
      details: z.string().optional(),
      rfiId: z.string().optional(),
      resolutionStatus: z.enum(["answered", "closed"]).optional(),
      resolutionNote: z.string().optional(),
    },
    async (args) => {
      const dir = resolveDefaultProjectDir(args.projectDir);
      let result;
      if (args.action === "relocate_yard_material") {
        result = commitSiteAction({
          projectDir: dir,
          action: "relocate_yard_material",
          itemTag: args.itemTag ?? "",
          newZoneId: args.newZoneId ?? "YARD-INDOOR-A1",
          newBayCode: args.newBayCode ?? "BAY-A1-01",
          isWeatherProtected: args.isWeatherProtected,
          evidenceRef: args.evidenceRef,
          approvedByRole: args.approvedByRole,
        });
      } else if (args.action === "receive_delivery_lines") {
        result = commitSiteAction({
          projectDir: dir,
          action: "receive_delivery_lines",
          poId: args.poId ?? "",
          lines: args.lines ?? [],
          approvedByRole: args.approvedByRole,
        });
      } else if (args.action === "resolve_rfi") {
        result = commitSiteAction({
          projectDir: dir,
          action: "resolve_rfi",
          rfiId: args.rfiId ?? "",
          resolutionStatus: args.resolutionStatus ?? "closed",
          resolutionNote: args.resolutionNote,
          approvedByRole: args.approvedByRole,
        });
      } else {
        result = commitSiteAction({
          projectDir: dir,
          action: "create_field_rfi",
          subject: args.subject ?? "Field Issue",
          zoneId: args.zoneId ?? "L3-ELEC",
          relatedTags: args.relatedTags ?? [],
          details: args.details ?? "",
          approvedByRole: args.approvedByRole,
        });
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  server.tool(
    "get_project_context",
    "Inspect loaded project metadata, drawing zones, PO summary, and recent SiteLens verification audit entries.",
    {
      projectDir: z.string().optional().describe("Path to project bundle directory"),
    },
    async (args) => {
      const dir = resolveDefaultProjectDir(args.projectDir);
      const store = ProjectStore.loadFromDirectory(dir);
      const recentAudits = readAuditEntries(dir, 10);
      const payload = {
        meta: store.bundle.meta,
        counts: {
          purchaseOrders: store.bundle.purchaseOrders.length,
          poLines: store.poLines.length,
          submittals: store.bundle.submittals.length,
          zones: store.zonesById.size,
          scheduleTasks: store.bundle.schedule.length,
          yardInventory: store.bundle.yardInventory.length,
          openRfis: store.bundle.openRfis.length,
        },
        zones: Array.from(store.zonesById.values()).map((z) => ({
          zoneId: z.zone.zoneId,
          floor: z.zone.floor,
          roomName: z.zone.roomName,
          expectedTags: z.zone.expectedTags,
        })),
        recentAudits,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  return server;
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "");

if (isMain) {
  const server = createSiteLensMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
