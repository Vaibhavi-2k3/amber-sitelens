import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAuditEntries } from "../core/audit-log.js";
import { purchaseOrdersFromCsv, scheduleFromCsv, submittalsFromCsv } from "../core/csv-parser.js";
import { extractSubmittalFromPdfBuffer } from "../core/pdf-submittal.js";
import {
  addSubmittalToProject,
  addZoneToProject,
  clearProjectFloorplan,
  createProject,
  generateQrStickerPng,
  listProjects,
  setProjectFloorplan,
} from "../core/project-manager.js";
import { ProjectStore, resolveDefaultProjectDir } from "../core/project-store.js";
import type { DrawingZone, Submittal } from "../core/types.js";
import { transcribeFieldAudio } from "../perception/vision-adapter.js";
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

function persistCapturedPhoto(projectDir: string, dataUrl: string, prefix: string): string {
  const isJpeg = /^data:image\/jpe?g;base64,/i.test(dataUrl);
  const ext = isJpeg ? "jpg" : "png";
  const clean = dataUrl.replace(/^data:image\/[\w+.-]+;base64,/i, "");
  const mediaDir = path.join(projectDir, "field-media");
  fs.mkdirSync(mediaDir, { recursive: true });
  const filename = `${prefix}_${Date.now()}.${ext}`;
  const outPath = path.join(mediaDir, filename);
  fs.writeFileSync(outPath, Buffer.from(clean, "base64"));
  return outPath;
}

export function startWorkbenchServer(
  initialProjectDir = resolveDefaultProjectDir(),
  port = PORT
): http.Server {
  const workspaceRoot = path.resolve(initialProjectDir, "..");
  let activeProjectDir = path.resolve(initialProjectDir);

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

      if (req.method === "GET" && pathname === "/api/projects") {
        const projects = listProjects(workspaceRoot);
        sendJson(res, 200, { activeProjectDir, projects });
        return;
      }

      if (req.method === "POST" && pathname === "/api/projects") {
        const body = await readBody(req);
        const created = createProject(workspaceRoot, {
          name: String(body.name ?? "New Site Project"),
          projectId: typeof body.projectId === "string" ? body.projectId : undefined,
          location: typeof body.location === "string" ? body.location : undefined,
          buildingType: typeof body.buildingType === "string" ? body.buildingType : undefined,
          zones: Array.isArray(body.zones)
            ? (body.zones as Array<{
                zoneId: string;
                floor: string;
                roomName: string;
                zoneType: DrawingZone["zoneType"];
              }>)
            : undefined,
        });
        activeProjectDir = created.dir;
        sendJson(res, 200, { created, activeProjectDir });
        return;
      }

      if (req.method === "POST" && pathname === "/api/projects/select") {
        const body = await readBody(req);
        const projects = listProjects(workspaceRoot);
        const match = projects.find(
          (p) => p.slug === body.slug || p.dir === body.dir || p.projectId === body.projectId
        );
        if (!match) {
          sendJson(res, 404, { error: "Project not found" });
          return;
        }
        activeProjectDir = match.dir;
        sendJson(res, 200, { activeProjectDir, project: match });
        return;
      }

      if (req.method === "GET" && pathname === "/vendor/pdf.mjs") {
        const pdfJsPath = path.resolve(
          process.cwd(),
          "node_modules/pdfjs-dist/build/pdf.mjs"
        );
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        fs.createReadStream(pdfJsPath).pipe(res);
        return;
      }

      if (req.method === "GET" && pathname === "/vendor/pdf.worker.mjs") {
        const workerPath = path.resolve(
          process.cwd(),
          "node_modules/pdfjs-dist/build/pdf.worker.mjs"
        );
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        fs.createReadStream(workerPath).pipe(res);
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/drawing-image/")) {
        const fileName = path.basename(pathname.replace("/api/drawing-image/", ""));
        const filePath = path.join(activeProjectDir, "drawings", fileName);
        if (!fs.existsSync(filePath)) {
          sendJson(res, 404, { error: "Drawing image not found" });
          return;
        }
        const mime = /\.jpe?g$/i.test(fileName) ? "image/jpeg" : "image/png";
        res.writeHead(200, { "Content-Type": mime });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/api/projects/floorplan") {
        const body = await readBody(req);
        const rawB64 = typeof body.imageBase64 === "string" ? body.imageBase64 : "";
        const clean = rawB64.replace(/^data:image\/[\w+.-]+;base64,/i, "");
        if (!clean) {
          sendJson(res, 400, { error: "Missing floorplan image data." });
          return;
        }
        const out = setProjectFloorplan(activeProjectDir, {
          imageBuffer: Buffer.from(clean, "base64"),
          filename: typeof body.filename === "string" ? body.filename : "floorplan.png",
          sheetTitle: typeof body.sheetTitle === "string" ? body.sheetTitle : undefined,
          drawingId: typeof body.drawingId === "string" ? body.drawingId : undefined,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "DELETE" && pathname === "/api/projects/floorplan") {
        clearProjectFloorplan(activeProjectDir);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/projects/zones") {
        const body = await readBody(req);
        const svgRect =
          body.svgRect && typeof body.svgRect === "object"
            ? (body.svgRect as { x: number; y: number; w: number; h: number })
            : undefined;
        const zone = addZoneToProject(activeProjectDir, {
          zoneId: String(body.zoneId ?? ""),
          floor: String(body.floor ?? "Level 1"),
          roomName: String(body.roomName ?? body.zoneId ?? "Room"),
          zoneType: (body.zoneType as DrawingZone["zoneType"]) || "electrical_room",
          expectedTags: typeof body.expectedTags === "string"
            ? body.expectedTags.split(",").map((s) => s.trim()).filter(Boolean)
            : Array.isArray(body.expectedTags)
              ? (body.expectedTags as string[])
              : [],
          svgRect,
        });
        sendJson(res, 200, zone);
        return;
      }

      if (req.method === "POST" && pathname === "/api/projects/submittals") {
        const body = await readBody(req);
        const sub: Submittal = {
          submittalId: String(body.submittalId ?? "").trim().toUpperCase(),
          title: String(body.title ?? body.modelNumber ?? "Submittal"),
          revision: String(body.revision ?? "A").toUpperCase(),
          status: (body.status as Submittal["status"]) || "approved",
          manufacturer: String(body.manufacturer ?? "").toUpperCase(),
          modelNumber: String(body.modelNumber ?? ""),
          catalogCode: String(body.catalogCode ?? body.modelNumber ?? ""),
          specs: {
            voltage: body.voltage ? String(body.voltage) : undefined,
            amperage: body.amperage ? String(body.amperage) : undefined,
            capacity: body.capacity ? String(body.capacity) : undefined,
            phase: body.phase ? String(body.phase) : undefined,
            frequency: body.frequency ? String(body.frequency) : undefined,
            frontClearanceMm: body.frontClearanceMm ? Number(body.frontClearanceMm) : undefined,
          },
          documentRef: String(body.documentRef ?? `${body.submittalId}.pdf`),
          page: Number(body.page ?? 1),
        };
        sendJson(res, 200, addSubmittalToProject(activeProjectDir, sub));
        return;
      }

      if (req.method === "GET" && pathname === "/api/qr-sticker") {
        const zone = url.searchParams.get("zone") || "";
        const tag = url.searchParams.get("tag") || "";
        const parts = [];
        if (zone) parts.push(`ZONE=${zone.toUpperCase()}`);
        if (tag) parts.push(`TAG=${tag.toUpperCase()}`);
        const payload = `SITELENS:${parts.join(";") || "ZONE=L1-ELEC"}`;
        const pngBuf = generateQrStickerPng(payload);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Disposition": `inline; filename="qr_${(zone || tag || "site").toLowerCase()}.png"`,
        });
        res.end(pngBuf);
        return;
      }

      if (req.method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, {
          visionProvider: process.env.SITELENS_VISION_PROVIDER || "auto",
          geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
          openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
          geminiModel: process.env.SITELENS_GEMINI_MODEL || "gemini-2.5-flash",
          openaiModel: process.env.SITELENS_OPENAI_MODEL || "gpt-4.1-mini",
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/settings") {
        const body = await readBody(req);
        if (typeof body.visionProvider === "string") {
          process.env.SITELENS_VISION_PROVIDER = body.visionProvider;
        }
        if (typeof body.geminiApiKey === "string" && body.geminiApiKey.trim()) {
          process.env.GEMINI_API_KEY = body.geminiApiKey.trim();
        }
        if (typeof body.openaiApiKey === "string" && body.openaiApiKey.trim()) {
          process.env.OPENAI_API_KEY = body.openaiApiKey.trim();
        }
        sendJson(res, 200, {
          ok: true,
          visionProvider: process.env.SITELENS_VISION_PROVIDER || "auto",
          geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
          openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/project") {
        const store = ProjectStore.loadFromDirectory(activeProjectDir);
        const mediaDir = path.join(activeProjectDir, "field-media");
        const mediaFiles = fs.existsSync(mediaDir)
          ? fs.readdirSync(mediaDir).filter((f) => /\.(png|jpe?g)$/i.test(f))
          : [];
        const scenariosPath = path.join(activeProjectDir, "demo_scenarios.json");
        const scenarios = fs.existsSync(scenariosPath)
          ? JSON.parse(fs.readFileSync(scenariosPath, "utf8"))
          : [];
        const audits = readAuditEntries(activeProjectDir, 30);
        const projects = listProjects(workspaceRoot);
        sendJson(res, 200, {
          projectDir: activeProjectDir,
          projects,
          bundle: store.bundle,
          mediaFiles,
          scenarios,
          audits,
        });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/media/")) {
        const fileName = path.basename(pathname.replace("/api/media/", ""));
        const filePath = path.join(activeProjectDir, "field-media", fileName);
        if (!fs.existsSync(filePath)) {
          sendJson(res, 404, { error: "Media file not found" });
          return;
        }
        const mime = /\.jpe?g$/i.test(fileName) ? "image/jpeg" : "image/png";
        res.writeHead(200, { "Content-Type": mime });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/api/verify-placement") {
        const body = await readBody(req);
        let imagePath =
          typeof body.mediaFile === "string"
            ? path.join(activeProjectDir, "field-media", path.basename(body.mediaFile))
            : undefined;
        if (typeof body.imageBase64 === "string" && body.imageBase64.length > 0) {
          imagePath = persistCapturedPhoto(activeProjectDir, body.imageBase64, "capture_placement");
        }
        const result = await verifySitePlacement({
          projectDir: activeProjectDir,
          declaredZoneId: typeof body.declaredZoneId === "string" ? body.declaredZoneId : undefined,
          imagePath,
          observedTextHint: typeof body.observedTextHint === "string" ? body.observedTextHint : undefined,
          deviceId: typeof body.deviceId === "string" ? body.deviceId : "CAM-WEB-01",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/verify-delivery") {
        const body = await readBody(req);
        let slipFile =
          typeof body.slipFile === "string"
            ? path.join(activeProjectDir, "field-media", path.basename(body.slipFile))
            : undefined;
        if (typeof body.packingSlipImageBase64 === "string" && body.packingSlipImageBase64.length > 0) {
          slipFile = persistCapturedPhoto(activeProjectDir, body.packingSlipImageBase64, "capture_slip");
        }
        const cargoFile =
          typeof body.cargoFile === "string"
            ? path.join(activeProjectDir, "field-media", path.basename(body.cargoFile))
            : undefined;
        const result = await verifyDeliveryReceipt({
          projectDir: activeProjectDir,
          poId: typeof body.poId === "string" ? body.poId : undefined,
          packingSlipImagePath: slipFile,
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

      if (req.method === "POST" && pathname === "/api/transcribe-audio") {
        const body = await readBody(req);
        const out = await transcribeFieldAudio({
          audioBase64: String(body.audioBase64 ?? ""),
          mimeType: typeof body.mimeType === "string" ? body.mimeType : "audio/webm",
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && pathname === "/api/capture-decision") {
        const body = await readBody(req);
        const photoFile =
          typeof body.photoFile === "string"
            ? path.join(activeProjectDir, "field-media", path.basename(body.photoFile))
            : undefined;
        const result = await captureFieldDecision({
          projectDir: activeProjectDir,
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
          projectDir: activeProjectDir,
          query: typeof body.query === "string" ? body.query : undefined,
          lookaheadDays: typeof body.lookaheadDays === "number" ? body.lookaheadDays : 14,
          deviceId: typeof body.deviceId === "string" ? body.deviceId : "HANDHELD-YARD-01",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/commit-action") {
        const body = await readBody(req);
        const action = body.action as
          | "relocate_yard_material"
          | "receive_delivery_lines"
          | "create_field_rfi"
          | "resolve_rfi";
        if (action === "relocate_yard_material") {
          sendJson(
            res,
            200,
            commitSiteAction({
              projectDir: activeProjectDir,
              action,
              itemTag: String(body.itemTag ?? ""),
              newZoneId: String(body.newZoneId ?? "YARD-INDOOR-A1"),
              newBayCode: String(body.newBayCode ?? "BAY-A1-01"),
              isWeatherProtected:
                typeof body.isWeatherProtected === "boolean" ? body.isWeatherProtected : undefined,
              approvedByRole:
                typeof body.approvedByRole === "string" ? body.approvedByRole : "YARD-LEAD-01",
            })
          );
          return;
        }
        if (action === "receive_delivery_lines") {
          sendJson(
            res,
            200,
            commitSiteAction({
              projectDir: activeProjectDir,
              action,
              poId: String(body.poId ?? ""),
              lines: Array.isArray(body.lines)
                ? (body.lines as Array<{
                    itemTag: string;
                    quantityAccepted: number;
                    zoneId: string;
                    bayCode: string;
                  }>)
                : [],
              approvedByRole:
                typeof body.approvedByRole === "string" ? body.approvedByRole : "GATE-LEAD-01",
            })
          );
          return;
        }
        if (action === "resolve_rfi") {
          sendJson(
            res,
            200,
            commitSiteAction({
              projectDir: activeProjectDir,
              action,
              rfiId: String(body.rfiId ?? ""),
              resolutionStatus: body.resolutionStatus === "answered" ? "answered" : "closed",
              resolutionNote: typeof body.resolutionNote === "string" ? body.resolutionNote : undefined,
              approvedByRole:
                typeof body.approvedByRole === "string" ? body.approvedByRole : "ENG-01",
            })
          );
          return;
        }
        sendJson(
          res,
          200,
          commitSiteAction({
            projectDir: activeProjectDir,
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
        const report = generateMarkdownReport(activeProjectDir, body);
        sendJson(res, 200, report);
        return;
      }

      if (req.method === "POST" && pathname === "/api/import-pdf-submittal") {
        const body = await readBody(req);
        const rawB64 = typeof body.pdfBase64 === "string" ? body.pdfBase64 : "";
        const clean = rawB64.replace(/^data:application\/pdf;base64,/i, "");
        if (!clean) {
          sendJson(res, 400, { error: "Missing PDF base64 payload." });
          return;
        }
        const pdfBuf = Buffer.from(clean, "base64");
        const filename = path.basename(
          typeof body.filename === "string" ? body.filename : `submittal_${Date.now()}.pdf`
        );
        const docsDir = path.join(activeProjectDir, "submittals");
        fs.mkdirSync(docsDir, { recursive: true });
        fs.writeFileSync(path.join(docsDir, filename), pdfBuf);

        const extracted = await extractSubmittalFromPdfBuffer(pdfBuf, {
          filename,
          submittalIdOverride:
            typeof body.submittalId === "string" && body.submittalId.trim()
              ? body.submittalId.trim()
              : undefined,
          revisionOverride:
            typeof body.revision === "string" && body.revision.trim()
              ? body.revision.trim()
              : undefined,
        });
        const saved = addSubmittalToProject(activeProjectDir, extracted.submittal);
        sendJson(res, 200, {
          submittal: saved,
          extractedPageCount: extracted.extractedPageCount,
          mode: extracted.mode,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/import-csv") {
        const body = await readBody(req);
        const kind =
          body.kind === "schedule"
            ? "schedule"
            : body.kind === "submittals"
              ? "submittals"
              : "purchase_orders";
        const csvText = typeof body.csvText === "string" ? body.csvText : "";
        if (!csvText.trim()) {
          sendJson(res, 400, { error: "CSV text is empty." });
          return;
        }
        if (kind === "purchase_orders") {
          const parsed = purchaseOrdersFromCsv(csvText);
          if (parsed.length === 0) {
            sendJson(res, 400, {
              error:
                "No valid PO lines found. Expected headers: po_id, item_tag, manufacturer, part_number, target_zone_id, submittal_id, quantity_ordered.",
            });
            return;
          }
          const poPath = path.join(activeProjectDir, "purchase_orders.json");
          const existing = JSON.parse(fs.readFileSync(poPath, "utf8")) as Array<{ poId: string }>;
          const merged = [
            ...existing.filter((e) => !parsed.some((p) => p.poId === e.poId)),
            ...parsed,
          ];
          fs.writeFileSync(poPath, JSON.stringify(merged, null, 2), "utf8");
          sendJson(res, 200, { imported: parsed.length, kind, total: merged.length });
          return;
        }
        if (kind === "submittals") {
          const parsed = submittalsFromCsv(csvText);
          if (parsed.length === 0) {
            sendJson(res, 400, {
              error:
                "No valid submittals found. Expected headers: submittal_id, model_number, revision, status, manufacturer, voltage, amperage, capacity.",
            });
            return;
          }
          const subPath = path.join(activeProjectDir, "submittals.json");
          const existing = JSON.parse(fs.readFileSync(subPath, "utf8")) as Array<{
            submittalId: string;
          }>;
          const merged = [
            ...existing.filter((e) => !parsed.some((p) => p.submittalId === e.submittalId)),
            ...parsed,
          ];
          fs.writeFileSync(subPath, JSON.stringify(merged, null, 2), "utf8");
          sendJson(res, 200, { imported: parsed.length, kind, total: merged.length });
          return;
        }
        const parsed = scheduleFromCsv(csvText);
        if (parsed.length === 0) {
          sendJson(res, 400, {
            error:
              "No valid schedule tasks found. Expected headers: task_id, name, zone_id, item_tag, planned_start, status.",
          });
          return;
        }
        const schedPath = path.join(activeProjectDir, "schedule.json");
        const existing = JSON.parse(fs.readFileSync(schedPath, "utf8")) as Array<{
          taskId: string;
        }>;
        const merged = [
          ...existing.filter((e) => !parsed.some((p) => p.taskId === e.taskId)),
          ...parsed,
        ];
        fs.writeFileSync(schedPath, JSON.stringify(merged, null, 2), "utf8");
        sendJson(res, 200, { imported: parsed.length, kind, total: merged.length });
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
