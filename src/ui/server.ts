import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAuditEntries } from "../core/audit-log.js";
import { purchaseOrdersFromCsv, scheduleFromCsv } from "../core/csv-parser.js";
import { ProjectStore, resolveDefaultProjectDir } from "../core/project-store.js";
import { captureFieldDecision } from "../workflows/capture-decision.js";
import { locateSiteMaterial } from "../workflows/locate-material.js";
import { commitSiteAction, generateMarkdownReport } from "../workflows/site-actions.js";
import { verifyDeliveryReceipt } from "../workflows/verify-delivery.js";
import { verifySitePlacement } from "../workflows/verify-placement.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, "public"))
  ? path.join(__dirname, "public")
  : path.resolve(__dirname, "../../src/ui/public");
const PORT = Number(process.env.PORT ?? 4310);

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export function startWorkbenchServer(projectDir = resolveDefaultProjectDir(), port = PORT): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/") {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/project") {
        const store = ProjectStore.loadFromDirectory(projectDir);
        const mediaDir = path.join(projectDir, "field-media");
        const mediaFiles = fs.existsSync(mediaDir)
          ? fs.readdirSync(mediaDir).filter((f) => f.endsWith(".png"))
          : [];
        const scenariosPath = path.join(projectDir, "demo_scenarios.json");
        const scenarios = fs.existsSync(scenariosPath)
          ? JSON.parse(fs.readFileSync(scenariosPath, "utf8"))
          : [];
        const audits = readAuditEntries(projectDir, 25);
        sendJson(res, 200, {
          projectDir,
          bundle: store.bundle,
          mediaFiles,
          scenarios,
          audits,
        });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/media/")) {
        const fileName = path.basename(pathname.replace("/api/media/", ""));
        const filePath = path.join(projectDir, "field-media", fileName);
        if (!fs.existsSync(filePath)) {
          sendJson(res, 404, { error: "Media file not found" });
          return;
        }
        res.writeHead(200, { "Content-Type": "image/png" });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/api/verify-placement") {
        const body = await readBody(req);
        const mediaFile = typeof body.mediaFile === "string" ? path.join(projectDir, "field-media", path.basename(body.mediaFile)) : undefined;
        const result = await verifySitePlacement({
          projectDir,
          declaredZoneId: typeof body.declaredZoneId === "string" ? body.declaredZoneId : undefined,
          imagePath: mediaFile,
          imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
          observedTextHint: typeof body.observedTextHint === "string" ? body.observedTextHint : undefined,
          deviceId: typeof body.deviceId === "string" ? body.deviceId : "CAM-WEB-01",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/verify-delivery") {
        const body = await readBody(req);
        const slipFile = typeof body.slipFile === "string" ? path.join(projectDir, "field-media", path.basename(body.slipFile)) : undefined;
        const cargoFile = typeof body.cargoFile === "string" ? path.join(projectDir, "field-media", path.basename(body.cargoFile)) : undefined;
        const result = await verifyDeliveryReceipt({
          projectDir,
          poId: typeof body.poId === "string" ? body.poId : undefined,
          packingSlipImagePath: slipFile,
          packingSlipImageBase64: typeof body.packingSlipImageBase64 === "string" ? body.packingSlipImageBase64 : undefined,
          packingSlipText: typeof body.packingSlipText === "string" ? body.packingSlipText : undefined,
          cargoImagePath: cargoFile,
          cargoImageBase64: typeof body.cargoImageBase64 === "string" ? body.cargoImageBase64 : undefined,
          cargoTextHint: typeof body.cargoTextHint === "string" ? body.cargoTextHint : undefined,
          audioNoteText: typeof body.audioNoteText === "string" ? body.audioNoteText : undefined,
          driverId: typeof body.driverId === "string" ? body.driverId : "DRIVER-04",
          gateDeviceId: typeof body.gateDeviceId === "string" ? body.gateDeviceId : "GATE-CAM-01",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/capture-decision") {
        const body = await readBody(req);
        const photoFile = typeof body.photoFile === "string" ? path.join(projectDir, "field-media", path.basename(body.photoFile)) : undefined;
        const result = await captureFieldDecision({
          projectDir,
          transcript: typeof body.transcript === "string" ? body.transcript : "",
          zoneId: typeof body.zoneId === "string" ? body.zoneId : undefined,
          recordingRef: typeof body.recordingRef === "string" ? body.recordingRef : "synthetic_walk.wav",
          photoPath: photoFile,
          photoBase64: typeof body.photoBase64 === "string" ? body.photoBase64 : undefined,
          deviceId: typeof body.deviceId === "string" ? body.deviceId : "MIC-WALK-01",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/locate-material") {
        const body = await readBody(req);
        const result = locateSiteMaterial({
          projectDir,
          query: typeof body.query === "string" ? body.query : undefined,
          lookaheadDays: typeof body.lookaheadDays === "number" ? body.lookaheadDays : 14,
          deviceId: typeof body.deviceId === "string" ? body.deviceId : "HANDHELD-YARD-01",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/commit-action") {
        const body = await readBody(req);
        const action = body.action as "relocate_yard_material" | "receive_delivery_lines" | "create_field_rfi";
        if (action === "relocate_yard_material") {
          sendJson(
            res,
            200,
            commitSiteAction({
              projectDir,
              action,
              itemTag: String(body.itemTag ?? ""),
              newZoneId: String(body.newZoneId ?? "YARD-INDOOR-A1"),
              newBayCode: String(body.newBayCode ?? "BAY-A1-01"),
              isWeatherProtected: typeof body.isWeatherProtected === "boolean" ? body.isWeatherProtected : undefined,
              approvedByRole: typeof body.approvedByRole === "string" ? body.approvedByRole : "YARD-LEAD-01",
            })
          );
          return;
        }
        if (action === "receive_delivery_lines") {
          sendJson(
            res,
            200,
            commitSiteAction({
              projectDir,
              action,
              poId: String(body.poId ?? ""),
              lines: Array.isArray(body.lines) ? (body.lines as Array<{ itemTag: string; quantityAccepted: number; zoneId: string; bayCode: string }>) : [],
              approvedByRole: typeof body.approvedByRole === "string" ? body.approvedByRole : "GATE-LEAD-01",
            })
          );
          return;
        }
        sendJson(
          res,
          200,
          commitSiteAction({
            projectDir,
            action: "create_field_rfi",
            subject: String(body.subject ?? "Field Discrepancy RFI"),
            zoneId: String(body.zoneId ?? "L3-ELEC"),
            relatedTags: Array.isArray(body.relatedTags) ? (body.relatedTags as string[]) : [],
            details: String(body.details ?? ""),
            approvedByRole: typeof body.approvedByRole === "string" ? body.approvedByRole : "SUPT-01",
          })
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/export-report") {
        const body = await readBody(req);
        const report = generateMarkdownReport(projectDir, body);
        sendJson(res, 200, report);
        return;
      }

      if (req.method === "POST" && pathname === "/api/import-csv") {
        const body = await readBody(req);
        const kind = body.kind === "schedule" ? "schedule" : "purchase_orders";
        const csvText = typeof body.csvText === "string" ? body.csvText : "";
        if (!csvText.trim()) {
          sendJson(res, 400, { error: "CSV text is empty." });
          return;
        }
        if (kind === "purchase_orders") {
          const parsed = purchaseOrdersFromCsv(csvText);
          if (parsed.length === 0) {
            sendJson(res, 400, { error: "No valid PO lines found in CSV. Expected columns: po_id, item_tag, manufacturer, part_number, target_zone_id, submittal_id, quantity_ordered." });
            return;
          }
          const poPath = path.join(projectDir, "purchase_orders.json");
          const existing = JSON.parse(fs.readFileSync(poPath, "utf8")) as Array<{ poId: string }>;
          const merged = [...existing.filter((e) => !parsed.some((p) => p.poId === e.poId)), ...parsed];
          fs.writeFileSync(poPath, JSON.stringify(merged, null, 2), "utf8");
          sendJson(res, 200, { imported: parsed.length, kind, totalPos: merged.length });
          return;
        }
        const parsed = scheduleFromCsv(csvText);
        if (parsed.length === 0) {
          sendJson(res, 400, { error: "No valid schedule tasks found in CSV. Expected columns: task_id, name, zone_id, item_tag, planned_start, status." });
          return;
        }
        const schedPath = path.join(projectDir, "schedule.json");
        const existing = JSON.parse(fs.readFileSync(schedPath, "utf8")) as Array<{ taskId: string }>;
        const merged = [...existing.filter((e) => !parsed.some((p) => p.taskId === e.taskId)), ...parsed];
        fs.writeFileSync(schedPath, JSON.stringify(merged, null, 2), "utf8");
        sendJson(res, 200, { imported: parsed.length, kind, totalTasks: merged.length });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.listen(port, "127.0.0.1");
  return server;
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "");

if (isMain) {
  const dir = resolveDefaultProjectDir();
  startWorkbenchServer(dir, PORT);
  console.log(`SiteLens Field Workbench running at http://127.0.0.1:${PORT} (project: ${dir})`);
}
