import { z } from "zod";

export const CitationSchema = z.object({
  sourceType: z.enum([
    "po",
    "submittal",
    "drawing",
    "schedule",
    "inventory",
    "photo",
    "audio",
    "packing_slip",
  ]),
  document: z.string(),
  locator: z.string(),
  snippet: z.string().optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const ConfidenceBreakdownSchema = z.object({
  overall: z.number().min(0).max(1),
  perceptionQuality: z.number().min(0).max(1),
  entityMatchScore: z.number().min(0).max(1),
  matchMargin: z.number().min(0).max(1),
  specCompleteness: z.number().min(0).max(1),
  notes: z.array(z.string()),
});
export type ConfidenceBreakdown = z.infer<typeof ConfidenceBreakdownSchema>;

export const TelemetrySchema = z.object({
  mode: z.enum(["local_ocr_deterministic", "gemini_vlm", "openai_vlm"]),
  visionModel: z.string(),
  reasoningEngine: z.string(),
  latencyMs: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
});
export type Telemetry = z.infer<typeof TelemetrySchema>;

export interface PurchaseOrderLine {
  lineNumber: number;
  itemTag: string;
  manufacturer: string;
  partNumber: string;
  description: string;
  quantityOrdered: number;
  quantityReceived: number;
  unit: string;
  targetZoneId: string;
  submittalId: string;
  unitPriceUsd: number;
  indoorOnly: boolean;
}

export interface PurchaseOrder {
  poId: string;
  vendor: string;
  status: "open" | "partial" | "received" | "closed";
  expectedDeliveryDate: string;
  lines: PurchaseOrderLine[];
}

export interface EquipmentSpecs {
  voltage?: string;
  amperage?: string;
  capacity?: string;
  phase?: string;
  frequency?: string;
  enclosureRating?: string;
  refrigerant?: string;
  frontClearanceMm?: number;
  sideClearanceMm?: number;
}

export interface Submittal {
  submittalId: string;
  title: string;
  revision: string;
  status: "approved" | "approved_as_noted" | "superseded" | "rejected";
  manufacturer: string;
  modelNumber: string;
  catalogCode: string;
  specs: EquipmentSpecs;
  documentRef: string;
  page: number;
}

export interface DrawingZone {
  zoneId: string;
  floor: string;
  roomName: string;
  gridRef: string;
  zoneType: "plant_room" | "data_hall" | "electrical_room" | "laydown_yard" | "gatehouse";
  svgRect: { x: number; y: number; w: number; h: number };
  expectedTags: string[];
  requiredSpecs?: EquipmentSpecs;
}

export interface DrawingSheet {
  drawingId: string;
  sheetTitle: string;
  discipline: "Electrical" | "Mechanical" | "Architectural" | "Site";
  revision: string;
  backgroundImage?: string;
  viewBoxWidth?: number;
  viewBoxHeight?: number;
  zones: DrawingZone[];
}

export interface ScheduleTask {
  taskId: string;
  name: string;
  zoneId: string;
  itemTag?: string;
  plannedStart: string;
  plannedEnd: string;
  status: "not_started" | "in_progress" | "completed" | "delayed";
  predecessors: string[];
  criticalPath: boolean;
}

export interface YardInventoryRecord {
  recordId: string;
  itemTag: string;
  partNumber: string;
  description: string;
  currentZoneId: string;
  bayCode: string;
  quantity: number;
  condition: "good" | "damaged" | "quarantined";
  isIndoorOnly: boolean;
  isWeatherProtected: boolean;
  lastSeenAt: string;
  lastSeenByDevice: string;
  evidenceRef: string;
}

export interface OpenRfi {
  rfiId: string;
  subject: string;
  zoneId: string;
  relatedTags: string[];
  status: "open" | "answered" | "closed";
}

export interface ProjectMeta {
  projectId: string;
  name: string;
  siteCode: string;
  location: string;
  buildingType: string;
  referenceDate: string;
}

export interface ProjectBundle {
  meta: ProjectMeta;
  purchaseOrders: PurchaseOrder[];
  submittals: Submittal[];
  drawings: DrawingSheet[];
  schedule: ScheduleTask[];
  yardInventory: YardInventoryRecord[];
  openRfis: OpenRfi[];
}

export interface ImageQualityMetrics {
  width: number;
  height: number;
  blurVariance: number;
  glareRatio: number;
  darkRatio: number;
  meanLuminance: number;
  qualityScore: number;
  passed: boolean;
  issues: string[];
}

export interface ParsedFieldEvidence {
  rawText: string;
  qrPayloads: string[];
  detectedTag?: string;
  detectedModel?: string;
  detectedPartNumber?: string;
  detectedSerial?: string;
  detectedRevision?: string;
  detectedZoneHint?: string;
  detectedSpecs: Partial<EquipmentSpecs>;
  damageSignals: string[];
  imageQuality?: ImageQualityMetrics;
  providerUsed: Telemetry["mode"];
  visionModel: string;
  estimatedCostUsd: number;
  perceptionLatencyMs: number;
}

export interface Discrepancy {
  code:
    | "WRONG_ZONE"
    | "SPEC_MISMATCH"
    | "SUPERSEDED_REVISION"
    | "PREDECESSOR_INCOMPLETE"
    | "SHORT_DELIVERY"
    | "OVER_DELIVERY"
    | "DAMAGED_CARGO"
    | "WEATHER_EXPOSURE"
    | "UNORDERED_ITEM"
    | "SCHEDULE_CONFLICT"
    | "CLEARANCE_OR_SPEC_CONFLICT"
    | "SPARES_ALLOCATION_CONFLICT"
    | "LOW_PERCEPTION_QUALITY"
    | "AMBIGUOUS_MATCH"
    | "UNMATCHED_ENTITY";
  severity: "critical" | "warning" | "info";
  summary: string;
  expected?: string;
  observed?: string;
  citations: Citation[];
}
