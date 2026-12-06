import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import type { DrawingSheet, DrawingZone, ProjectMeta, Submittal } from "./types.js";

export interface ProjectSummary {
  slug: string;
  dir: string;
  projectId: string;
  name: string;
  location: string;
  isSample: boolean;
}

export function listProjects(workspaceRoot: string): ProjectSummary[] {
  const results: ProjectSummary[] = [];
  const sampleDir = path.join(workspaceRoot, "sample-project");
  if (fs.existsSync(path.join(sampleDir, "meta.json"))) {
    const meta = JSON.parse(fs.readFileSync(path.join(sampleDir, "meta.json"), "utf8")) as ProjectMeta;
    results.push({
      slug: "sample-project",
      dir: sampleDir,
      projectId: meta.projectId,
      name: meta.name,
      location: meta.location,
      isSample: true,
    });
  }

  const projectsRoot = path.join(workspaceRoot, "projects");
  if (fs.existsSync(projectsRoot)) {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(projectsRoot, entry.name);
      const metaPath = path.join(dir, "meta.json");
      if (!fs.existsSync(metaPath)) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ProjectMeta;
      results.push({
        slug: entry.name,
        dir,
        projectId: meta.projectId,
        name: meta.name,
        location: meta.location,
        isSample: false,
      });
    }
  }
  return results;
}

export function createProject(
  workspaceRoot: string,
  input: {
    name: string;
    projectId?: string;
    siteCode?: string;
    location?: string;
    buildingType?: string;
    zones?: Array<{
      zoneId: string;
      floor: string;
      roomName: string;
      zoneType: DrawingZone["zoneType"];
      expectedTags?: string[];
    }>;
  }
): ProjectSummary {
  const slug =
    input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || `project-${Date.now()}`;
  const projectDir = path.join(workspaceRoot, "projects", slug);
  if (fs.existsSync(projectDir)) {
    throw new Error(`Project directory already exists: ${slug}`);
  }
  fs.mkdirSync(path.join(projectDir, "field-media"), { recursive: true });

  const meta: ProjectMeta = {
    projectId: (input.projectId || slug).toUpperCase(),
    name: input.name.trim(),
    siteCode: (input.siteCode || slug.slice(0, 8)).toUpperCase(),
    location: input.location?.trim() || "Job Site",
    buildingType: input.buildingType?.trim() || "Commercial / Data Center",
    referenceDate: new Date().toISOString().slice(0, 10),
  };

  const rawZones = input.zones?.length
    ? input.zones
    : [
        { zoneId: "L1-ELEC", floor: "Level 1", roomName: "Main Electrical Room", zoneType: "electrical_room" as const, expectedTags: [] },
        { zoneId: "L1-PLANT", floor: "Level 1", roomName: "Mechanical Plant Room", zoneType: "plant_room" as const, expectedTags: [] },
        { zoneId: "YARD-INDOOR-A1", floor: "Ground", roomName: "Covered Warehouse Bay A1", zoneType: "laydown_yard" as const, expectedTags: [] },
        { zoneId: "YARD-OUTDOOR-B1", floor: "Ground", roomName: "Outdoor Laydown Bay B1", zoneType: "laydown_yard" as const, expectedTags: [] },
      ];

  const mappedZones: DrawingZone[] = rawZones.map((z, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    return {
      zoneId: z.zoneId.trim().toUpperCase(),
      floor: z.floor || "Level 1",
      roomName: z.roomName || z.zoneId,
      gridRef: `${String.fromCharCode(65 + col)}${row + 1}`,
      zoneType: z.zoneType || "electrical_room",
      svgRect: { x: 24 + col * 258, y: 24 + row * 145, w: 236, h: 122 },
      expectedTags: z.expectedTags ?? [],
    };
  });

  const drawings: DrawingSheet[] = [
    {
      drawingId: "A-101",
      sheetTitle: `${meta.name} Site & Equipment Plan`,
      discipline: "Site",
      revision: "1",
      zones: mappedZones,
    },
  ];

  const write = (name: string, val: unknown) =>
    fs.writeFileSync(path.join(projectDir, name), JSON.stringify(val, null, 2), "utf8");

  write("meta.json", meta);
  write("drawings.json", drawings);
  write("purchase_orders.json", []);
  write("submittals.json", []);
  write("schedule.json", []);
  write("yard_inventory.json", []);
  write("open_rfis.json", []);

  return {
    slug,
    dir: projectDir,
    projectId: meta.projectId,
    name: meta.name,
    location: meta.location,
    isSample: false,
  };
}

export function addZoneToProject(
  projectDir: string,
  input: {
    zoneId: string;
    floor: string;
    roomName: string;
    zoneType: DrawingZone["zoneType"];
    expectedTags?: string[];
  }
): DrawingZone {
  const drawingsPath = path.join(projectDir, "drawings.json");
  const sheets = JSON.parse(fs.readFileSync(drawingsPath, "utf8")) as DrawingSheet[];
  const normId = input.zoneId.trim().toUpperCase();
  for (const s of sheets) {
    if (s.zones.some((z) => z.zoneId.toUpperCase() === normId)) {
      throw new Error(`Zone ${normId} already exists in drawings.json.`);
    }
  }
  const targetSheet = sheets[0] ?? {
    drawingId: "A-101",
    sheetTitle: "Site Plan",
    discipline: "Site",
    revision: "1",
    zones: [],
  };
  if (sheets.length === 0) sheets.push(targetSheet);

  const totalExisting = sheets.reduce((acc, s) => acc + s.zones.length, 0);
  const col = totalExisting % 3;
  const row = Math.floor(totalExisting / 3);
  const newZone: DrawingZone = {
    zoneId: normId,
    floor: input.floor || "Level 1",
    roomName: input.roomName || normId,
    gridRef: `${String.fromCharCode(65 + col)}${row + 1}`,
    zoneType: input.zoneType || "electrical_room",
    svgRect: { x: 24 + col * 258, y: 24 + row * 145, w: 236, h: 122 },
    expectedTags: (input.expectedTags ?? []).map((t) => t.trim().toUpperCase()).filter(Boolean),
  };
  targetSheet.zones.push(newZone);
  fs.writeFileSync(drawingsPath, JSON.stringify(sheets, null, 2), "utf8");
  return newZone;
}

export function addSubmittalToProject(projectDir: string, sub: Submittal): Submittal {
  const subPath = path.join(projectDir, "submittals.json");
  const list = fs.existsSync(subPath)
    ? (JSON.parse(fs.readFileSync(subPath, "utf8")) as Submittal[])
    : [];
  const filtered = list.filter((s) => s.submittalId.toUpperCase() !== sub.submittalId.toUpperCase());
  filtered.push(sub);
  fs.writeFileSync(subPath, JSON.stringify(filtered, null, 2), "utf8");
  return sub;
}

export function generateQrStickerPng(payload: string): Buffer {
  const qr = QRCode.create(payload, { errorCorrectionLevel: "M" });
  const mod = qr.modules.size;
  const scale = 10;
  const margin = 4;
  const size = (mod + margin * 2) * scale;
  const png = new PNG({ width: size, height: size });

  // White background
  for (let i = 0; i < size * size * 4; i += 4) {
    png.data[i] = 255;
    png.data[i + 1] = 255;
    png.data[i + 2] = 255;
    png.data[i + 3] = 255;
  }

  for (let r = 0; r < mod; r++) {
    for (let c = 0; c < mod; c++) {
      if (!qr.modules.get(r, c)) continue;
      const sx = (c + margin) * scale;
      const sy = (r + margin) * scale;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const idx = ((sy + dy) * size + (sx + dx)) * 4;
          png.data[idx] = 15;
          png.data[idx + 1] = 23;
          png.data[idx + 2] = 42;
        }
      }
    }
  }
  return PNG.sync.write(png);
}
