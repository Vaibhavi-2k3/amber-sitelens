import fs from "node:fs";
import path from "node:path";
import { purchaseOrdersFromCsv, scheduleFromCsv, submittalsFromCsv } from "./csv-parser.js";
import type {
  DrawingSheet,
  DrawingZone,
  OpenRfi,
  ProjectBundle,
  ProjectMeta,
  PurchaseOrder,
  PurchaseOrderLine,
  ScheduleTask,
  Submittal,
  YardInventoryRecord,
} from "./types.js";

export interface IndexedPoLine {
  po: PurchaseOrder;
  line: PurchaseOrderLine;
  document: string;
  locator: string;
}

export interface IndexedDrawingTarget {
  sheet: DrawingSheet;
  zone: DrawingZone;
  tag: string;
  document: string;
  locator: string;
}

export class ProjectStore {
  public readonly rootDir: string;
  public readonly bundle: ProjectBundle;
  public readonly zonesById: Map<string, { sheet: DrawingSheet; zone: DrawingZone }>;
  public readonly submittalsById: Map<string, Submittal>;
  public readonly poLines: IndexedPoLine[];
  public readonly drawingTargets: IndexedDrawingTarget[];
  public readonly tasksById: Map<string, ScheduleTask>;

  constructor(rootDir: string, bundle: ProjectBundle) {
    this.rootDir = rootDir;
    this.bundle = bundle;
    this.zonesById = new Map();
    this.submittalsById = new Map();
    this.poLines = [];
    this.drawingTargets = [];
    this.tasksById = new Map();

    for (const sheet of bundle.drawings) {
      for (const zone of sheet.zones) {
        this.zonesById.set(zone.zoneId.toUpperCase(), { sheet, zone });
        for (const tag of zone.expectedTags) {
          this.drawingTargets.push({
            sheet,
            zone,
            tag,
            document: `${sheet.drawingId} (${sheet.sheetTitle})`,
            locator: `Rev ${sheet.revision}, Grid ${zone.gridRef}, Zone ${zone.zoneId}`,
          });
        }
      }
    }

    for (const sub of bundle.submittals) {
      this.submittalsById.set(sub.submittalId.toUpperCase(), sub);
    }

    for (const po of bundle.purchaseOrders) {
      for (const line of po.lines) {
        this.poLines.push({
          po,
          line,
          document: po.poId,
          locator: `Line ${line.lineNumber} (${line.itemTag})`,
        });
      }
    }

    for (const task of bundle.schedule) {
      this.tasksById.set(task.taskId.toUpperCase(), task);
    }
  }

  static loadFromDirectory(projectDir: string): ProjectStore {
    const resolved = path.resolve(projectDir);
    const readJson = <T>(filename: string): T => {
      const filePath = path.join(resolved, filename);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Missing required project file: ${filePath}`);
      }
      return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
    };

    const meta = readJson<ProjectMeta>("meta.json");
    const purchaseOrders = fs.existsSync(path.join(resolved, "purchase_orders.json"))
      ? readJson<PurchaseOrder[]>("purchase_orders.json")
      : fs.existsSync(path.join(resolved, "purchase_orders.csv"))
        ? purchaseOrdersFromCsv(
            fs.readFileSync(path.join(resolved, "purchase_orders.csv"), "utf8")
          )
        : (() => {
            throw new Error(`Missing purchase_orders.json or purchase_orders.csv in ${resolved}`);
          })();
    const submittals = fs.existsSync(path.join(resolved, "submittals.json"))
      ? readJson<Submittal[]>("submittals.json")
      : fs.existsSync(path.join(resolved, "submittals.csv"))
        ? submittalsFromCsv(fs.readFileSync(path.join(resolved, "submittals.csv"), "utf8"))
        : (() => {
            throw new Error(`Missing submittals.json or submittals.csv in ${resolved}`);
          })();
    const drawings = readJson<DrawingSheet[]>("drawings.json");
    const schedule = fs.existsSync(path.join(resolved, "schedule.json"))
      ? readJson<ScheduleTask[]>("schedule.json")
      : fs.existsSync(path.join(resolved, "schedule.csv"))
        ? scheduleFromCsv(fs.readFileSync(path.join(resolved, "schedule.csv"), "utf8"))
        : (() => {
            throw new Error(`Missing schedule.json or schedule.csv in ${resolved}`);
          })();
    const yardInventory = readJson<YardInventoryRecord[]>("yard_inventory.json");
    const openRfis = fs.existsSync(path.join(resolved, "open_rfis.json"))
      ? readJson<OpenRfi[]>("open_rfis.json")
      : [];

    return new ProjectStore(resolved, {
      meta,
      purchaseOrders,
      submittals,
      drawings,
      schedule,
      yardInventory,
      openRfis,
    });
  }

  getZone(zoneId: string): { sheet: DrawingSheet; zone: DrawingZone } | undefined {
    return this.zonesById.get(zoneId.trim().toUpperCase());
  }

  getSubmittal(submittalId: string): Submittal | undefined {
    return this.submittalsById.get(submittalId.trim().toUpperCase());
  }

  getLatestApprovedSubmittalByModelOrTitle(submittalId: string): Submittal | undefined {
    const current = this.getSubmittal(submittalId);
    if (!current) return undefined;
    if (current.status === "approved" || current.status === "approved_as_noted") {
      return current;
    }
    const basePrefix = current.submittalId.replace(/-R\d+$/i, "").toUpperCase();
    return this.bundle.submittals.find(
      (s) =>
        s.submittalId.toUpperCase().startsWith(basePrefix) &&
        (s.status === "approved" || s.status === "approved_as_noted")
    );
  }

  getTasksForTagOrZone(tag?: string, zoneId?: string): ScheduleTask[] {
    const normTag = tag?.trim().toUpperCase();
    const normZone = zoneId?.trim().toUpperCase();
    return this.bundle.schedule.filter((t) => {
      const tagMatch = normTag && t.itemTag?.toUpperCase() === normTag;
      const zoneMatch = normZone && t.zoneId.toUpperCase() === normZone;
      return Boolean(tagMatch || zoneMatch);
    });
  }
}

export function resolveDefaultProjectDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim().length > 0) {
    return path.resolve(explicitDir);
  }
  if (process.env.SITELENS_PROJECT_DIR) {
    return path.resolve(process.env.SITELENS_PROJECT_DIR);
  }
  return path.resolve(process.cwd(), "sample-project");
}
