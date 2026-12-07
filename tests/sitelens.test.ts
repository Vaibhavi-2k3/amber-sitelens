import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { purchaseOrdersFromCsv, scheduleFromCsv, submittalsFromCsv } from "../src/core/csv-parser.js";
import { extractSubmittalFromPdfBuffer } from "../src/core/pdf-submittal.js";
import { normalizeSyntheticActorId, sanitizeFieldText } from "../src/core/privacy.js";
import {
  addZoneToProject,
  clearProjectFloorplan,
  createProject,
  generateQrStickerPng,
  listProjects,
  setProjectFloorplan,
} from "../src/core/project-manager.js";
import { ProjectStore } from "../src/core/project-store.js";
import { shutdownOcrWorker } from "../src/perception/vision-adapter.js";
import { captureFieldDecision } from "../src/workflows/capture-decision.js";
import { locateSiteMaterial } from "../src/workflows/locate-material.js";
import { commitSiteAction, generateMarkdownReport } from "../src/workflows/site-actions.js";
import { verifyDeliveryReceipt } from "../src/workflows/verify-delivery.js";
import { verifySitePlacement } from "../src/workflows/verify-placement.js";

const SAMPLE_DIR = path.resolve(process.cwd(), "sample-project");
const media = (name: string) => path.join(SAMPLE_DIR, "field-media", name);

describe("Amber SiteLens Track 02 Suite", () => {
  after(async () => {
    await shutdownOcrWorker();
  });

  it("verifies valid PDU placement from real PNG + QR code", async () => {
    const res = await verifySitePlacement({
      projectDir: SAMPLE_DIR,
      imagePath: media("pdu_3b_valid.png"),
      deviceId: "CAM-TEST-01",
    });
    assert.equal(res.status, "verified_go");
    assert.equal(res.decision, "GO_INSTALL");
    assert.equal(res.requiresHumanReview, false);
    assert.equal(res.matchedItem?.itemTag, "PDU-3B");
    assert.ok(res.confidence.overall >= 0.85);
    assert.ok(res.citations.some((c) => c.sourceType === "photo"));
    assert.ok(res.citations.some((c) => c.sourceType === "po"));
    assert.ok(res.citations.some((c) => c.sourceType === "drawing"));
  });

  it("catches wrong-floor chiller staging (L3-PLANT vs L4-PLANT)", async () => {
    const res = await verifySitePlacement({
      projectDir: SAMPLE_DIR,
      imagePath: media("chiller_wrong_floor.png"),
      deviceId: "CAM-TEST-02",
    });
    assert.equal(res.status, "hold_mismatch");
    assert.equal(res.decision, "HOLD_DO_NOT_INSTALL");
    assert.equal(res.requiresHumanReview, true);
    assert.ok(res.discrepancies.some((d) => d.code === "WRONG_ZONE"));
    assert.equal(res.matchedItem?.expectedZoneId, "L4-PLANT");
    assert.equal(res.matchedItem?.observedZoneId, "L3-PLANT");
  });

  it("catches electrical spec/revision drift, incomplete predecessor, and open RFI", async () => {
    const res = await verifySitePlacement({
      projectDir: SAMPLE_DIR,
      declaredZoneId: "L3-ELEC",
      imagePath: media("swgr_spec_mismatch.png"),
    });
    assert.equal(res.status, "hold_mismatch");
    const codes = new Set(res.discrepancies.map((d) => d.code));
    assert.ok(codes.has("SPEC_MISMATCH"));
    assert.ok(codes.has("SUPERSEDED_REVISION"));
    assert.ok(codes.has("PREDECESSOR_INCOMPLETE"));
  });

  it("refuses to guess on blurry/glared photo and requests recapture", async () => {
    const res = await verifySitePlacement({
      projectDir: SAMPLE_DIR,
      declaredZoneId: "L4-PLANT",
      imagePath: media("chiller_blurry_glare.png"),
    });
    assert.equal(res.status, "needs_human_review");
    assert.equal(res.decision, "RECAPTURE_OR_ESCALATE");
    assert.equal(res.requiresHumanReview, true);
    assert.ok(res.discrepancies.some((d) => d.code === "LOW_PERCEPTION_QUALITY"));
    assert.ok((res.extractedEvidence.imageQuality?.blurVariance ?? 999) < 95);
  });

  it("refuses to guess when model matches multiple ambiguous units (PDU-3A vs PDU-3B)", async () => {
    const res = await verifySitePlacement({
      projectDir: SAMPLE_DIR,
      declaredZoneId: "L3-ELEC",
      observedTextHint: "MODEL: PDU-150KVA-480 480V 200A 150KVA",
    });
    assert.equal(res.status, "needs_human_review");
    assert.equal(res.decision, "RECAPTURE_OR_ESCALATE");
    assert.ok(res.discrepancies.some((d) => d.code === "AMBIGUOUS_MATCH"));
  });

  it("flags unmatched unknown equipment instead of inventing records", async () => {
    const res = await verifySitePlacement({
      projectDir: SAMPLE_DIR,
      declaredZoneId: "L3-ELEC",
      observedTextHint: "TAG: MYSTERY-999 MODEL: ZZZ-000",
    });
    assert.equal(res.status, "needs_human_review");
    assert.ok(res.discrepancies.some((d) => d.code === "UNMATCHED_ENTITY"));
    assert.equal(res.matchedItem, undefined);
  });

  it("reconciles packing slip PNG and catches shortage + cargo damage", async () => {
    const res = await verifyDeliveryReceipt({
      projectDir: SAMPLE_DIR,
      packingSlipImagePath: media("packing_slip_short.png"),
      cargoTextHint: "FORKLIFT PUNCTURE ON CRATE 2",
      audioNoteText: "DRIVER-04 arrived at Gate 2",
    });
    assert.equal(res.status, "discrepancy_hold");
    assert.equal(res.gateDecision, "HOLD_AT_GATE");
    const codes = new Set(res.discrepancies.map((d) => d.code));
    assert.ok(codes.has("SHORT_DELIVERY"));
    assert.ok(codes.has("DAMAGED_CARGO"));
  });

  it("extracts verbal walk decisions, detects NEC clearance & spares conflicts, and enforces privacy", async () => {
    const res = await captureFieldDecision({
      projectDir: SAMPLE_DIR,
      zoneId: "L3-ELEC",
      transcript:
        "[00:10-00:25] SUPT-01: Shift PDU-3A 450mm north in L3-ELEC. Email john@vendor.com or call 9876543210 near 19.0760, 72.8777.\n" +
        "[00:30-00:45] ENG-02: Pull 2 BRK-400A-FEEDER breakers from BAY-A1-R2.",
    });
    assert.equal(res.status, "conflicts_detected");
    assert.equal(res.requiresHumanApproval, true);
    assert.ok(res.privacyGuard.piiRedactions.includes("email_address"));
    assert.ok(res.privacyGuard.piiRedactions.includes("phone_number"));
    assert.ok(res.privacyGuard.piiRedactions.includes("raw_gps_coordinates"));
    assert.ok(res.discrepancies.some((d) => d.code === "CLEARANCE_OR_SPEC_CONFLICT"));
    assert.ok(res.discrepancies.some((d) => d.code === "SPARES_ALLOCATION_CONFLICT"));

    const actorCheck = normalizeSyntheticActorId("Rahul Sharma");
    assert.equal(actorCheck.wasAnonymized, true);
    assert.equal(actorCheck.actorId, "TECH-01");
    const rawSan = sanitizeFieldText("Call +91-98765-43210");
    assert.ok(rawSan.redactionsApplied.includes("phone_number"));
  });

  it("works on a completely unseen project bundle with zero built-in answers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sitelens-unseen-"));
    try {
      const write = (f: string, d: unknown) =>
        fs.writeFileSync(path.join(tmpDir, f), JSON.stringify(d, null, 2));

      write("meta.json", {
        projectId: "UNSEEN-FAB-99",
        name: "Unseen Semiconductor Subfab",
        siteCode: "FAB-99",
        location: "Pune",
        buildingType: "Cleanroom Subfab",
        referenceDate: "2027-01-10",
      });
      write("submittals.json", [
        {
          submittalId: "SUB-XF-09",
          title: "2500kVA Dry-Type Transformer",
          revision: "D",
          status: "approved",
          manufacturer: "ABB",
          modelNumber: "RESIBLOC-2500",
          catalogCode: "ABB-2500-13800",
          specs: { voltage: "13800V", capacity: "2500KVA", phase: "3-Phase" },
          documentRef: "SUB-XF-09.pdf",
          page: 1,
        },
      ]);
      write("purchase_orders.json", [
        {
          poId: "PO-999-01",
          vendor: "GridCore India",
          status: "open",
          expectedDeliveryDate: "2027-01-12",
          lines: [
            {
              lineNumber: 1,
              itemTag: "XFMR-901",
              manufacturer: "ABB",
              partNumber: "RESIBLOC-2500",
              description: "2500kVA Dry Transformer",
              quantityOrdered: 1,
              quantityReceived: 0,
              unit: "EA",
              targetZoneId: "SUBFAB-WEST",
              submittalId: "SUB-XF-09",
              unitPriceUsd: 120000,
              indoorOnly: true,
            },
          ],
        },
      ]);
      write("drawings.json", [
        {
          drawingId: "E-901",
          sheetTitle: "Subfab West Vault",
          discipline: "Electrical",
          revision: "1",
          zones: [
            {
              zoneId: "SUBFAB-WEST",
              floor: "B1",
              roomName: "West MV Vault",
              gridRef: "A1",
              zoneType: "electrical_room",
              svgRect: { x: 10, y: 10, w: 100, h: 100 },
              expectedTags: ["XFMR-901"],
            },
            {
              zoneId: "SUBFAB-EAST",
              floor: "B1",
              roomName: "East MV Vault",
              gridRef: "D1",
              zoneType: "electrical_room",
              svgRect: { x: 120, y: 10, w: 100, h: 100 },
              expectedTags: [],
            },
          ],
        },
      ]);
      write("schedule.json", [
        {
          taskId: "T-900",
          name: "Rig XFMR-901 into West Vault",
          zoneId: "SUBFAB-WEST",
          itemTag: "XFMR-901",
          plannedStart: "2027-01-14",
          plannedEnd: "2027-01-15",
          status: "not_started",
          predecessors: [],
          criticalPath: true,
        },
      ]);
      write("yard_inventory.json", []);

      const okRes = await verifySitePlacement({
        projectDir: tmpDir,
        declaredZoneId: "SUBFAB-WEST",
        observedTextHint: "TAG: XFMR-901 MODEL: RESIBLOC-2500 REV: D 13800V 2500KVA 3-PHASE",
      });
      assert.equal(okRes.status, "verified_go");
      assert.equal(okRes.matchedItem?.itemTag, "XFMR-901");

      const badRes = await verifySitePlacement({
        projectDir: tmpDir,
        declaredZoneId: "SUBFAB-EAST",
        observedTextHint: "TAG: XFMR-901 MODEL: RESIBLOC-2500 REV: D 13800V 2500KVA 3-PHASE",
      });
      assert.equal(badRes.status, "hold_mismatch");
      assert.ok(badRes.discrepancies.some((d) => d.code === "WRONG_ZONE"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes all Track 02 tools over live stdio MCP server", async () => {
    const tsxBin = path.resolve(process.cwd(), "node_modules", ".bin", "tsx.cmd");
    const transport = new StdioClientTransport({
      command: process.platform === "win32" ? "cmd.exe" : tsxBin,
      args:
        process.platform === "win32"
          ? ["/c", tsxBin, "src/mcp/server.ts"]
          : ["src/mcp/server.ts"],
      cwd: process.cwd(),
      env: { ...process.env, SITELENS_PROJECT_DIR: SAMPLE_DIR } as Record<string, string>,
    });

    const client = new Client({ name: "sitelens-test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name);
      assert.ok(toolNames.includes("verify_site_placement"));
      assert.ok(toolNames.includes("verify_delivery_receipt"));
      assert.ok(toolNames.includes("capture_field_decision"));
      assert.ok(toolNames.includes("locate_site_material"));
      assert.ok(toolNames.includes("commit_site_action"));
      assert.ok(toolNames.includes("get_project_context"));

      const callRes = await client.callTool({
        name: "locate_site_material",
        arguments: { query: "CRAH-2A", lookaheadDays: 14 },
      });
      const content = callRes.content as Array<{ type: string; text?: string }>;
      const parsed = JSON.parse(content[0]?.text ?? "{}");
      assert.equal(parsed.status, "risks_flagged");
      assert.ok(parsed.discrepancies.some((d: { code: string }) => d.code === "WEATHER_EXPOSURE"));
    } finally {
      await client.close();
    }
  });

  it("handles real JPEG site photos natively", async () => {
    const png = PNG.sync.read(fs.readFileSync(media("pdu_3b_valid.png")));
    const encodedJpeg = jpeg.encode({ width: png.width, height: png.height, data: png.data }, 92);
    const tmpJpg = path.join(os.tmpdir(), `sitelens-test-${Date.now()}.jpg`);
    fs.writeFileSync(tmpJpg, encodedJpeg.data);
    try {
      const res = await verifySitePlacement({
        projectDir: SAMPLE_DIR,
        imagePath: tmpJpg,
        deviceId: "PHONE-CAM-07",
      });
      assert.equal(res.status, "verified_go");
      assert.equal(res.matchedItem?.itemTag, "PDU-3B");
    } finally {
      fs.rmSync(tmpJpg, { force: true });
    }
  });

  it("imports CSV exports (PO & P6/Excel schedule) and commits closed-loop yard & RFI updates", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sitelens-csv-"));
    try {
      const copy = (f: string) =>
        fs.copyFileSync(path.join(SAMPLE_DIR, f), path.join(tmpDir, f));
      copy("meta.json");
      copy("submittals.json");
      copy("drawings.json");
      copy("yard_inventory.json");
      copy("open_rfis.json");

      const poCsv = [
        "po_id,vendor,line_number,item_tag,manufacturer,part_number,description,quantity_ordered,quantity_received,unit,target_zone_id,submittal_id,indoor_only",
        'PO-CSV-77,"Apex MEP, Inc.",1,GEN-01,CAT,CAT-3516C,"2MW Standby Generator",1,0,EA,L4-PLANT,SUB-M-04,false',
      ].join("\n");
      const schedCsv = [
        "task_id,name,zone_id,item_tag,planned_start,planned_end,status,predecessors,critical_path",
        "T-770,Set GEN-01 on Roof,L4-PLANT,GEN-01,2026-12-10,2026-12-12,not_started,,true",
      ].join("\n");

      fs.writeFileSync(path.join(tmpDir, "purchase_orders.csv"), poCsv);
      fs.writeFileSync(path.join(tmpDir, "schedule.csv"), schedCsv);

      assert.equal(purchaseOrdersFromCsv(poCsv)[0]?.vendor, "Apex MEP, Inc.");
      assert.equal(scheduleFromCsv(schedCsv)[0]?.criticalPath, true);

      const store = ProjectStore.loadFromDirectory(tmpDir);
      assert.equal(store.bundle.purchaseOrders[0]?.poId, "PO-CSV-77");
      assert.equal(store.bundle.schedule[0]?.taskId, "T-770");

      // Test closed-loop relocation clearing CRAH-2A weather exposure
      const before = locateSiteMaterial({ projectDir: tmpDir, query: "CRAH-2A" });
      assert.ok(before.discrepancies.some((d) => d.code === "WEATHER_EXPOSURE"));

      const moveRes = commitSiteAction({
        projectDir: tmpDir,
        action: "relocate_yard_material",
        itemTag: "CRAH-2A",
        newZoneId: "YARD-INDOOR-A1",
        newBayCode: "BAY-A1-01",
        isWeatherProtected: true,
        approvedByRole: "YARD-LEAD-01",
      });
      assert.equal(moveRes.committed, true);

      const after = locateSiteMaterial({ projectDir: tmpDir, query: "CRAH-2A" });
      assert.equal(
        after.discrepancies.some((d) => d.code === "WEATHER_EXPOSURE"),
        false
      );

      // Test RFI creation & Markdown report export
      const rfiRes = commitSiteAction({
        projectDir: tmpDir,
        action: "create_field_rfi",
        subject: "Relocate CRAH-2A conduit stub",
        zoneId: "DH-01",
        relatedTags: ["CRAH-2A"],
        details: "Stub-up shifted 150mm east.",
        approvedByRole: "SUPT-01",
      });
      assert.ok(rfiRes.createdId?.startsWith("RFI-"));
      assert.ok(rfiRes.reportPath && fs.existsSync(rfiRes.reportPath));

      const rpt = generateMarkdownReport(tmpDir, after as unknown as Record<string, unknown>);
      assert.ok(fs.existsSync(rpt.path));
      assert.ok(rpt.markdown.includes("Amber SiteLens Field Report"));

      // Test resolving/closing RFI
      const closeRes = commitSiteAction({
        projectDir: tmpDir,
        action: "resolve_rfi",
        rfiId: rfiRes.createdId!,
        resolutionStatus: "closed",
        resolutionNote: "Confirmed on site",
        approvedByRole: "SUPT-01",
      });
      assert.equal(closeRes.committed, true);
      const reloaded = ProjectStore.loadFromDirectory(tmpDir);
      assert.equal(
        reloaded.bundle.openRfis.find((r) => r.rfiId === rfiRes.createdId)?.status,
        "closed"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("creates multi-project workspaces, imports submittals CSV, and generates scannable QR stickers", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sitelens-ws-"));
    try {
      const proj = createProject(tmpRoot, {
        name: "Hyderabad Edge DC",
        projectId: "HYD-DC-02",
        location: "Hyderabad",
      });
      assert.ok(fs.existsSync(path.join(proj.dir, "meta.json")));
      const zone = addZoneToProject(proj.dir, {
        zoneId: "DH-02",
        floor: "Level 2",
        roomName: "Data Hall 02",
        zoneType: "data_hall",
        expectedTags: ["UPS-2A"],
      });
      assert.equal(zone.zoneId, "DH-02");
      assert.equal(listProjects(tmpRoot).length, 1);

      const subCsv = [
        "submittal_id,title,revision,status,manufacturer,model_number,voltage,amperage,capacity",
        "SUB-UPS-02,500kVA UPS,B,approved,EATON,93PM-500,480V,600A,500KVA",
      ].join("\n");
      const subs = submittalsFromCsv(subCsv);
      assert.equal(subs[0]?.submittalId, "SUB-UPS-02");
      assert.equal(subs[0]?.specs.voltage, "480V");

      const qrBuf = generateQrStickerPng("SITELENS:ZONE=DH-02");
      assert.equal(qrBuf[0], 0x89);
      assert.equal(qrBuf[1], 0x50);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("extracts structured equipment specs from raw vendor datasheet PDFs", async () => {
    const buildMinimalPdf = (lines: string[]): Buffer => {
      const content =
        "BT\n/F1 12 Tf\n40 740 Td\n18 TL\n" +
        lines.map((l) => `(${l.replace(/[()\\]/g, "\\$&")}) Tj T*`).join("\n") +
        "\nET";
      const objs = [
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
        `4 0 obj << /Length ${Buffer.byteLength(content)} >> stream\n${content}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
      ];
      let out = "%PDF-1.4\n";
      const offsets = [0];
      for (const o of objs) {
        offsets.push(Buffer.byteLength(out));
        out += o + "\n";
      }
      const xrefStart = Buffer.byteLength(out);
      out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i < offsets.length; i++) {
        out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
      }
      out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
      return Buffer.from(out, "utf8");
    };

    const pdfBuf = buildMinimalPdf([
      "SUBMITTAL SUB-E-88 SCHNEIDER ELECTRIC",
      "MODEL: PM8000-480V REV: C",
      "480V 800A 3-PHASE 60HZ NEMA 3R",
      "FRONT CLEARANCE: 1219MM",
    ]);

    const res = await extractSubmittalFromPdfBuffer(pdfBuf, {
      filename: "Schneider_PM8000_RevC.pdf",
    });
    assert.equal(res.submittal.submittalId, "SUB-E-88");
    assert.equal(res.submittal.manufacturer, "SCHNEIDER");
    assert.equal(res.submittal.modelNumber, "PM8000-480V");
    assert.equal(res.submittal.revision, "C");
    assert.equal(res.submittal.specs.voltage, "480V");
    assert.equal(res.submittal.specs.amperage, "800A");
    assert.equal(res.submittal.specs.frontClearanceMm, 1219);
    assert.equal(res.extractedPageCount, 1);
  });

  it("uploads real floorplan image, computes viewBox aspect, and maps custom drag-drawn zones", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sitelens-fp-"));
    try {
      const proj = createProject(tmpRoot, { name: "Chennai DC Floor 2", projectId: "CHN-02" });
      const png = new PNG({ width: 1600, height: 900 });
      const fpBuf = PNG.sync.write(png);

      const fpRes = setProjectFloorplan(proj.dir, {
        imageBuffer: fpBuf,
        filename: "IFC_E201.png",
        sheetTitle: "Level 2 Electrical Plan",
      });
      assert.equal(fpRes.viewBoxWidth, 800);
      assert.equal(fpRes.viewBoxHeight, 450);
      assert.ok(fs.existsSync(path.join(proj.dir, "drawings", "IFC_E201.png")));

      const mappedZone = addZoneToProject(proj.dir, {
        zoneId: "MDF-2A",
        floor: "Level 2",
        roomName: "Main Distribution Frame 2A",
        zoneType: "electrical_room",
        expectedTags: ["UPS-2A", "PDU-2A"],
        svgRect: { x: 140, y: 80, w: 220, h: 130 },
      });
      assert.deepEqual(mappedZone.svgRect, { x: 140, y: 80, w: 220, h: 130 });

      const reloaded = ProjectStore.loadFromDirectory(proj.dir);
      assert.equal(reloaded.bundle.drawings[0]?.backgroundImage, "IFC_E201.png");
      assert.equal(reloaded.getZone("MDF-2A")?.zone.svgRect.x, 140);

      clearProjectFloorplan(proj.dir);
      const cleared = ProjectStore.loadFromDirectory(proj.dir);
      assert.equal(cleared.bundle.drawings[0]?.backgroundImage, undefined);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
