import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import type {
  DrawingSheet,
  OpenRfi,
  ProjectMeta,
  PurchaseOrder,
  ScheduleTask,
  Submittal,
  YardInventoryRecord,
} from "../core/types.js";

// Clean 5x7 uppercase bitmap font for readable OCR-friendly PNG nameplates & slips
const FONT_5X7: Record<string, string[]> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ",": ["00000", "00000", "00000", "00000", "00000", "01100", "01000"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  "/": ["00001", "00010", "00100", "00100", "01000", "10000", "00000"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  "0": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11100", "10010", "10010", "11100", "10010", "10010", "11100"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

function setPixel(png: PNG, x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const idx = (y * png.width + x) * 4;
  png.data[idx] = r;
  png.data[idx + 1] = g;
  png.data[idx + 2] = b;
  png.data[idx + 3] = 255;
}

function fillRect(
  png: PNG,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number
): void {
  for (let py = y; py < y + h; py++) {
    for (let px = x; px < x + w; px++) {
      setPixel(png, px, py, r, g, b);
    }
  }
}

function drawText(
  png: PNG,
  text: string,
  startX: number,
  startY: number,
  scale: number,
  r: number,
  g: number,
  b: number
): void {
  let cursorX = startX;
  for (const ch of text.toUpperCase()) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[" "];
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] === "1") {
          fillRect(png, cursorX + col * scale, startY + row * scale, scale, scale, r, g, b);
        }
      }
    }
    cursorX += 7 * scale;
  }
}

function drawQrSticker(png: PNG, payload: string, x: number, y: number, moduleSize: number): void {
  const qr = QRCode.create(payload, { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  const pad = 3;
  fillRect(
    png,
    x - pad * moduleSize,
    y - pad * moduleSize,
    (size + pad * 2) * moduleSize,
    (size + pad * 2) * moduleSize,
    255,
    255,
    255
  );
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.modules.get(row, col)) {
        fillRect(
          png,
          x + col * moduleSize,
          y + row * moduleSize,
          moduleSize,
          moduleSize,
          10,
          12,
          16
        );
      }
    }
  }
}

function applyBoxBlurAndGlare(png: PNG, passes = 8): void {
  const { width, height } = png;
  let src = new Uint8ClampedArray(png.data);
  let dst = new Uint8ClampedArray(png.data.length);

  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sr = 0,
          sg = 0,
          sb = 0,
          cnt = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const ny = Math.min(height - 1, Math.max(0, y + dy));
          for (let dx = -2; dx <= 2; dx++) {
            const nx = Math.min(width - 1, Math.max(0, x + dx));
            const idx = (ny * width + nx) * 4;
            sr += src[idx];
            sg += src[idx + 1];
            sb += src[idx + 2];
            cnt++;
          }
        }
        const o = (y * width + x) * 4;
        dst[o] = Math.round(sr / cnt);
        dst[o + 1] = Math.round(sg / cnt);
        dst[o + 2] = Math.round(sb / cnt);
        dst[o + 3] = 255;
      }
    }
    src = new Uint8ClampedArray(dst);
  }

  // Add simulated harsh LED flash washout in center
  const cx = width * 0.45;
  const cy = height * 0.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dist = Math.hypot((x - cx) / 260, (y - cy) / 140);
      const boost = Math.max(0, 1 - dist) * 185;
      const o = (y * width + x) * 4;
      png.data[o] = Math.min(255, Math.round(src[o] + boost));
      png.data[o + 1] = Math.min(255, Math.round(src[o + 1] + boost));
      png.data[o + 2] = Math.min(255, Math.round(src[o + 2] + boost));
    }
  }
}

function renderLabelPng(opts: {
  outPath: string;
  header: string;
  lines: string[];
  qrPayload?: string;
  blurAndGlare?: boolean;
  bgColor?: [number, number, number];
  width?: number;
}): void {
  const width = opts.width ?? 1220;
  const height = 540;
  const scale = 4;
  const png = new PNG({ width, height });
  const bg = opts.bgColor ?? [238, 241, 245];
  fillRect(png, 0, 0, width, height, bg[0], bg[1], bg[2]);

  // Outer metal nameplate border
  fillRect(png, 16, 16, width - 32, height - 32, 30, 41, 59);
  fillRect(png, 24, 24, width - 48, height - 48, 248, 250, 252);

  // Header strip
  fillRect(png, 24, 24, width - 48, 70, 15, 23, 42);
  drawText(png, opts.header, 42, 42, 4, 245, 158, 11);

  let y = 122;
  for (const line of opts.lines) {
    drawText(png, line, 42, y, scale, 15, 23, 42);
    y += 52;
  }

  // Slight 1-pass gentle smoothing on sharp text-only area helps LSTM OCR recognize stair-step edges
  if (!opts.blurAndGlare) {
    const rightBound = opts.qrPayload ? width - 250 : width - 32;
    const copy = new Uint8ClampedArray(png.data);
    for (let py = 105; py < height - 40; py++) {
      for (let px = 30; px < rightBound; px++) {
        let sr = 0, sg = 0, sb = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const o = ((py + dy) * width + (px + dx)) * 4;
            const w = dx === 0 && dy === 0 ? 4 : 1;
            sr += copy[o] * w;
            sg += copy[o + 1] * w;
            sb += copy[o + 2] * w;
          }
        }
        const dst = (py * width + px) * 4;
        png.data[dst] = Math.round(sr / 12);
        png.data[dst + 1] = Math.round(sg / 12);
        png.data[dst + 2] = Math.round(sb / 12);
      }
    }
  }

  if (opts.qrPayload) {
    drawQrSticker(png, opts.qrPayload, width - 230, 140, 5);
    drawText(png, "SITE QR", width - 220, 340, 3, 51, 65, 85);
  }

  if (opts.blurAndGlare) {
    applyBoxBlurAndGlare(png, 9);
  }

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  fs.writeFileSync(opts.outPath, PNG.sync.write(png));
}

export function generateSampleProject(targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  const mediaDir = path.join(targetDir, "field-media");
  fs.mkdirSync(mediaDir, { recursive: true });

  const meta: ProjectMeta = {
    projectId: "ATLAS-DC-01",
    name: "Project Atlas 2-MW Edge Data Center",
    siteCode: "NM-DC-ATLAS",
    location: "Navi Mumbai, India (Synthetic Sample Project)",
    buildingType: "Tier-III Modular Data Center",
    referenceDate: "2026-12-06",
  };

  const submittals: Submittal[] = [
    {
      submittalId: "SUB-M-04",
      title: "400-Ton Air-Cooled Magnetic-Bearing Chiller",
      revision: "B",
      status: "approved",
      manufacturer: "YORK",
      modelNumber: "YVAA0400",
      catalogCode: "YVAA-400T-480V",
      specs: {
        voltage: "480V",
        amperage: "520A",
        capacity: "400T",
        phase: "3-Phase",
        frequency: "60Hz",
        enclosureRating: "NEMA 3R",
      },
      documentRef: "SUB-M-04_YORK_Chiller_RevB.pdf",
      page: 4,
    },
    {
      submittalId: "SUB-E-02",
      title: "150kVA Modular Power Distribution Unit (PDU)",
      revision: "C",
      status: "approved",
      manufacturer: "VERTIV",
      modelNumber: "PDU-150KVA-480",
      catalogCode: "VRT-PDU-150C",
      specs: {
        voltage: "480V",
        amperage: "200A",
        capacity: "150KVA",
        phase: "3-Phase",
        frequency: "60Hz",
        frontClearanceMm: 1067,
        sideClearanceMm: 762,
      },
      documentRef: "SUB-E-02_Vertiv_PDU_RevC.pdf",
      page: 7,
    },
    {
      submittalId: "SUB-E-01-R1",
      title: "Main 480V Distribution Switchboard",
      revision: "A",
      status: "superseded",
      manufacturer: "SCHNEIDER",
      modelNumber: "QED2-400A-480",
      catalogCode: "QED2-400A",
      specs: {
        voltage: "480V",
        amperage: "400A",
        phase: "3-Phase",
        frequency: "60Hz",
      },
      documentRef: "SUB-E-01_MainSwgr_RevA.pdf",
      page: 2,
    },
    {
      submittalId: "SUB-E-01-R2",
      title: "Main 480V Distribution Switchboard (Upgraded 600A Bus)",
      revision: "B",
      status: "approved",
      manufacturer: "SCHNEIDER",
      modelNumber: "QED2-600A-480",
      catalogCode: "QED2-600A",
      specs: {
        voltage: "480V",
        amperage: "600A",
        phase: "3-Phase",
        frequency: "60Hz",
        frontClearanceMm: 1219,
      },
      documentRef: "SUB-E-01_MainSwgr_RevB.pdf",
      page: 3,
    },
    {
      submittalId: "SUB-M-07",
      title: "100kW Downflow CRAH Cooling Unit",
      revision: "A",
      status: "approved",
      manufacturer: "STULZ",
      modelNumber: "ASD-100-CW",
      catalogCode: "STZ-CRAH-100",
      specs: {
        voltage: "480V",
        amperage: "95A",
        capacity: "100KW",
        phase: "3-Phase",
        frequency: "60Hz",
        enclosureRating: "NEMA 1",
      },
      documentRef: "SUB-M-07_Stulz_CRAH_RevA.pdf",
      page: 5,
    },
  ];

  const purchaseOrders: PurchaseOrder[] = [
    {
      poId: "PO-2026-101",
      vendor: "Atlas MEP Supply Pvt Ltd",
      status: "open",
      expectedDeliveryDate: "2026-12-03",
      lines: [
        {
          lineNumber: 1,
          itemTag: "CH-04",
          manufacturer: "YORK",
          partNumber: "YVAA0400",
          description: "400-Ton Air-Cooled Chiller (4th Floor Roof Plant)",
          quantityOrdered: 1,
          quantityReceived: 1,
          unit: "EA",
          targetZoneId: "L4-PLANT",
          submittalId: "SUB-M-04",
          unitPriceUsd: 185000,
          indoorOnly: false,
        },
        {
          lineNumber: 2,
          itemTag: "CH-03",
          manufacturer: "YORK",
          partNumber: "YVAA0400",
          description: "400-Ton Air-Cooled Chiller (3rd Floor Plant)",
          quantityOrdered: 1,
          quantityReceived: 1,
          unit: "EA",
          targetZoneId: "L3-PLANT",
          submittalId: "SUB-M-04",
          unitPriceUsd: 185000,
          indoorOnly: false,
        },
      ],
    },
    {
      poId: "PO-2026-102",
      vendor: "VoltGrid Critical Power",
      status: "open",
      expectedDeliveryDate: "2026-12-04",
      lines: [
        {
          lineNumber: 1,
          itemTag: "PDU-3A",
          manufacturer: "VERTIV",
          partNumber: "PDU-150KVA-480",
          description: "150kVA Modular PDU (West Aisle)",
          quantityOrdered: 1,
          quantityReceived: 1,
          unit: "EA",
          targetZoneId: "L3-ELEC",
          submittalId: "SUB-E-02",
          unitPriceUsd: 42000,
          indoorOnly: true,
        },
        {
          lineNumber: 2,
          itemTag: "PDU-3B",
          manufacturer: "VERTIV",
          partNumber: "PDU-150KVA-480",
          description: "150kVA Modular PDU (East Aisle)",
          quantityOrdered: 1,
          quantityReceived: 1,
          unit: "EA",
          targetZoneId: "L3-ELEC",
          submittalId: "SUB-E-02",
          unitPriceUsd: 42000,
          indoorOnly: true,
        },
        {
          lineNumber: 3,
          itemTag: "SWGR-M1",
          manufacturer: "SCHNEIDER",
          partNumber: "QED2-600A-480",
          description: "Main 480V 600A Switchboard (Rev B)",
          quantityOrdered: 1,
          quantityReceived: 1,
          unit: "EA",
          targetZoneId: "L3-ELEC",
          submittalId: "SUB-E-01-R2",
          unitPriceUsd: 96000,
          indoorOnly: true,
        },
      ],
    },
    {
      poId: "PO-2026-104",
      vendor: "VoltGrid Critical Power",
      status: "open",
      expectedDeliveryDate: "2026-12-06",
      lines: [
        {
          lineNumber: 1,
          itemTag: "BRK-400A-FEEDER",
          manufacturer: "SCHNEIDER",
          partNumber: "PJL36040U31A",
          description: "400A 480V Feeder Circuit Breaker Module",
          quantityOrdered: 4,
          quantityReceived: 0,
          unit: "EA",
          targetZoneId: "L3-ELEC",
          submittalId: "SUB-E-01-R2",
          unitPriceUsd: 3800,
          indoorOnly: true,
        },
        {
          lineNumber: 2,
          itemTag: "CRAH-2A",
          manufacturer: "STULZ",
          partNumber: "ASD-100-CW",
          description: "100kW Downflow CRAH Unit (Data Hall 1)",
          quantityOrdered: 1,
          quantityReceived: 0,
          unit: "EA",
          targetZoneId: "DH-01",
          submittalId: "SUB-M-07",
          unitPriceUsd: 31500,
          indoorOnly: true,
        },
      ],
    },
  ];

  const drawings: DrawingSheet[] = [
    {
      drawingId: "M-401",
      sheetTitle: "Mechanical Plant Rooms L3 & L4",
      discipline: "Mechanical",
      revision: "3",
      zones: [
        {
          zoneId: "L3-PLANT",
          floor: "Level 3",
          roomName: "L3 Chiller Plant Room",
          gridRef: "B2-C4",
          zoneType: "plant_room",
          svgRect: { x: 24, y: 24, w: 230, h: 120 },
          expectedTags: ["CH-03"],
        },
        {
          zoneId: "L4-PLANT",
          floor: "Level 4 (Roof)",
          roomName: "L4 Roof Chiller Deck",
          gridRef: "B2-C4",
          zoneType: "plant_room",
          svgRect: { x: 24, y: 170, w: 230, h: 120 },
          expectedTags: ["CH-04"],
        },
      ],
    },
    {
      drawingId: "E-301",
      sheetTitle: "Level 3 Electrical & Data Hall 1",
      discipline: "Electrical",
      revision: "4",
      zones: [
        {
          zoneId: "L3-ELEC",
          floor: "Level 3",
          roomName: "L3 Main Electrical Room",
          gridRef: "D1-E3",
          zoneType: "electrical_room",
          svgRect: { x: 280, y: 24, w: 240, h: 120 },
          expectedTags: ["PDU-3A", "PDU-3B", "SWGR-M1", "BRK-400A-FEEDER"],
          requiredSpecs: { voltage: "480V" },
        },
        {
          zoneId: "DH-01",
          floor: "Level 2",
          roomName: "Data Hall 01 (White Space)",
          gridRef: "D4-F6",
          zoneType: "data_hall",
          svgRect: { x: 280, y: 170, w: 240, h: 120 },
          expectedTags: ["CRAH-2A"],
        },
      ],
    },
    {
      drawingId: "S-101",
      sheetTitle: "Site Logistics & Laydown Bays",
      discipline: "Site",
      revision: "2",
      zones: [
        {
          zoneId: "YARD-INDOOR-A1",
          floor: "Ground",
          roomName: "Covered Warehouse Bay A1",
          gridRef: "Y-A1",
          zoneType: "laydown_yard",
          svgRect: { x: 550, y: 24, w: 225, h: 120 },
          expectedTags: [],
        },
        {
          zoneId: "YARD-OUTDOOR-B1",
          floor: "Ground",
          roomName: "Uncovered Laydown Yard B1",
          gridRef: "Y-B1",
          zoneType: "laydown_yard",
          svgRect: { x: 550, y: 170, w: 225, h: 120 },
          expectedTags: [],
        },
      ],
    },
  ];

  const schedule: ScheduleTask[] = [
    {
      taskId: "T-301",
      name: "Pour & Cure L3 Electrical Equipment Pads",
      zoneId: "L3-ELEC",
      plannedStart: "2026-12-01",
      plannedEnd: "2026-12-05",
      status: "completed",
      predecessors: [],
      criticalPath: true,
    },
    {
      taskId: "T-302",
      name: "Stage & Anchor PDU-3B in L3-ELEC",
      zoneId: "L3-ELEC",
      itemTag: "PDU-3B",
      plannedStart: "2026-12-06",
      plannedEnd: "2026-12-07",
      status: "in_progress",
      predecessors: ["T-301"],
      criticalPath: true,
    },
    {
      taskId: "T-303",
      name: "L3-ELEC Busway Torque & Clearance Sign-off",
      zoneId: "L3-ELEC",
      plannedStart: "2026-12-06",
      plannedEnd: "2026-12-09",
      status: "in_progress",
      predecessors: ["T-301"],
      criticalPath: true,
    },
    {
      taskId: "T-304",
      name: "Install & Energize SWGR-M1 (600A Main Switchboard)",
      zoneId: "L3-ELEC",
      itemTag: "SWGR-M1",
      plannedStart: "2026-12-08",
      plannedEnd: "2026-12-11",
      status: "not_started",
      predecessors: ["T-303"],
      criticalPath: true,
    },
    {
      taskId: "T-306",
      name: "Terminate 400A Feeder Breakers (BRK-400A-FEEDER)",
      zoneId: "L3-ELEC",
      itemTag: "BRK-400A-FEEDER",
      plannedStart: "2026-12-10",
      plannedEnd: "2026-12-12",
      status: "not_started",
      predecessors: ["T-304"],
      criticalPath: true,
    },
    {
      taskId: "T-401",
      name: "Crane Rigging CH-04 to L4-PLANT Roof Deck",
      zoneId: "L4-PLANT",
      itemTag: "CH-04",
      plannedStart: "2026-12-07",
      plannedEnd: "2026-12-08",
      status: "not_started",
      predecessors: [],
      criticalPath: true,
    },
    {
      taskId: "T-205",
      name: "Set & Pipe CRAH-2A in Data Hall 01",
      zoneId: "DH-01",
      itemTag: "CRAH-2A",
      plannedStart: "2026-12-10",
      plannedEnd: "2026-12-13",
      status: "not_started",
      predecessors: [],
      criticalPath: true,
    },
  ];

  const yardInventory: YardInventoryRecord[] = [
    {
      recordId: "INV-001",
      itemTag: "BRK-400A-FEEDER",
      partNumber: "PJL36040U31A",
      description: "400A 480V Feeder Circuit Breaker Module",
      currentZoneId: "YARD-INDOOR-A1",
      bayCode: "BAY-A1-R2",
      quantity: 2,
      condition: "good",
      isIndoorOnly: true,
      isWeatherProtected: true,
      lastSeenAt: "2026-12-05T16:40:00Z",
      lastSeenByDevice: "HANDHELD-YARD-02",
      evidenceRef: "yard_scan_breakers_a1.png",
    },
    {
      recordId: "INV-002",
      itemTag: "CRAH-2A",
      partNumber: "ASD-100-CW",
      description: "100kW Downflow CRAH Cooling Unit (NEMA 1 Indoor)",
      currentZoneId: "YARD-OUTDOOR-B1",
      bayCode: "BAY-B1-04",
      quantity: 1,
      condition: "good",
      isIndoorOnly: true,
      isWeatherProtected: false,
      lastSeenAt: "2026-12-06T07:15:00Z",
      lastSeenByDevice: "HANDHELD-YARD-01",
      evidenceRef: "yard_scan_crah_b1.png",
    },
    {
      recordId: "INV-003",
      itemTag: "PDU-3A",
      partNumber: "PDU-150KVA-480",
      description: "150kVA Modular PDU (West Aisle)",
      currentZoneId: "L3-ELEC",
      bayCode: "L3-ELEC-WEST",
      quantity: 1,
      condition: "good",
      isIndoorOnly: true,
      isWeatherProtected: true,
      lastSeenAt: "2026-12-06T08:10:00Z",
      lastSeenByDevice: "CAM-L3-01",
      evidenceRef: "pdu_3a_staged.png",
    },
  ];

  const openRfis: OpenRfi[] = [
    {
      rfiId: "RFI-042",
      subject: "Confirm seismic anchor bolt torque for L3-ELEC switchboard pad",
      zoneId: "L3-ELEC",
      relatedTags: ["SWGR-M1"],
      status: "open",
    },
  ];

  const writeJson = (name: string, data: unknown) => {
    fs.writeFileSync(path.join(targetDir, name), JSON.stringify(data, null, 2), "utf8");
  };

  writeJson("meta.json", meta);
  writeJson("submittals.json", submittals);
  writeJson("purchase_orders.json", purchaseOrders);
  writeJson("drawings.json", drawings);
  writeJson("schedule.json", schedule);
  writeJson("yard_inventory.json", yardInventory);
  writeJson("open_rfis.json", openRfis);

  // Generate real, OCR-readable PNG field photos + a blurry/glared PNG
  renderLabelPng({
    outPath: path.join(mediaDir, "pdu_3b_valid.png"),
    header: "VERTIV CRITICAL POWER",
    lines: [
      "TAG: PDU-3B",
      "MODEL: PDU-150KVA-480",
      "PART NO: VRT-PDU-150C",
      "REV: C",
      "SERIAL: VRT2609184",
      "480V 200A 150KVA 3-PHASE 60HZ",
    ],
    qrPayload: "SITELENS:ZONE=L3-ELEC;TAG=PDU-3B",
  });

  renderLabelPng({
    outPath: path.join(mediaDir, "chiller_wrong_floor.png"),
    header: "YORK HVAC CHILLER",
    lines: [
      "TAG: CH-04",
      "MODEL: YVAA0400",
      "PART NO: YVAA0400",
      "REV: B",
      "SERIAL: YRK2611044",
      "480V 520A 400T 3-PHASE 60HZ",
    ],
    qrPayload: "SITELENS:ZONE=L3-PLANT",
  });

  renderLabelPng({
    outPath: path.join(mediaDir, "swgr_spec_mismatch.png"),
    header: "SCHNEIDER ELECTRIC",
    lines: [
      "TAG: SWGR-M1",
      "MODEL: QED2-400A-480",
      "PART NO: QED2-400A-480",
      "REV: A",
      "SERIAL: SCH2604011",
      "480V 400A 3-PHASE 60HZ",
    ],
    qrPayload: "SITELENS:ZONE=L3-ELEC;TAG=SWGR-M1",
  });

  renderLabelPng({
    outPath: path.join(mediaDir, "chiller_blurry_glare.png"),
    header: "YORK HVAC CHILLER",
    lines: [
      "TAG: CH-04",
      "MODEL: YVAA0400",
      "480V 520A 400T 3-PHASE",
    ],
    blurAndGlare: true,
  });

  renderLabelPng({
    outPath: path.join(mediaDir, "packing_slip_short.png"),
    header: "GATEHOUSE PACKING SLIP",
    width: 1480,
    lines: [
      "PO: PO-2026-104",
      "SLIP: BOL-88412",
      "CARRIER: DRIVER-04",
      "1. BRK-400A-FEEDER P/N PJL36040U31A QTY 2",
      "2. CRAH-2A P/N ASD-100-CW QTY 1",
    ],
  });

  const demoScenarios = [
    {
      id: "sc-go",
      title: "1. Valid PDU (GO)",
      tool: "placement",
      params: {
        declaredZoneId: "",
        mediaFile: "pdu_3b_valid.png",
        observedTextHint: "",
      },
    },
    {
      id: "sc-wrong-floor",
      title: "2. Chiller Wrong Floor (HOLD)",
      tool: "placement",
      params: {
        declaredZoneId: "",
        mediaFile: "chiller_wrong_floor.png",
        observedTextHint: "",
      },
    },
    {
      id: "sc-spec-rev",
      title: "3. Switchgear 400A vs 600A Rev (HOLD)",
      tool: "placement",
      params: {
        declaredZoneId: "L3-ELEC",
        mediaFile: "swgr_spec_mismatch.png",
        observedTextHint: "",
      },
    },
    {
      id: "sc-blur",
      title: "4. Blurry/Glared Photo (ESCALATE)",
      tool: "placement",
      params: {
        declaredZoneId: "L4-PLANT",
        mediaFile: "chiller_blurry_glare.png",
        observedTextHint: "",
      },
    },
    {
      id: "sc-delivery",
      title: "5. Short & Damaged Gate Delivery",
      tool: "delivery",
      params: {
        poId: "",
        slipFile: "packing_slip_short.png",
        cargoTextHint: "FORKLIFT PUNCTURE ON CRATE 2",
        audioNoteText: "DRIVER-04 unloaded at Gate 2, only 2 breaker boxes on pallet.",
      },
    },
    {
      id: "sc-walk",
      title: "6. Site Walk Decision Conflicts",
      tool: "decision",
      params: {
        zoneId: "L3-ELEC",
        transcript:
          "[00:14-00:29] SUPT-01: Shift PDU-3A 450mm north to clear the busway drop in L3-ELEC.\n[00:35-00:51] ENG-02: Pull 2 BRK-400A-FEEDER breakers from BAY-A1-R2 for temporary test load.",
      },
    },
    {
      id: "sc-locate",
      title: "7. Yard Material Weather Risk",
      tool: "locate",
      params: {
        query: "",
        lookaheadDays: 14,
      },
    },
  ];

  writeJson("demo_scenarios.json", demoScenarios);
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "");

if (isMain) {
  const outDir = path.resolve(process.cwd(), "sample-project");
  generateSampleProject(outDir);
  console.log(`Generated sample data center project & PNGs at: ${outDir}`);
}
