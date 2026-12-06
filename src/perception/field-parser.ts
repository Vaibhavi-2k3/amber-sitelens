import type { EquipmentSpecs } from "../core/types.js";
import { parseKeyValuePayload } from "./qr-reader.js";

export interface ExtractedPackingSlipLine {
  itemTag?: string;
  partNumber?: string;
  description: string;
  quantityShipped: number;
  unit?: string;
}

export interface ExtractedPackingSlip {
  poId?: string;
  slipNumber?: string;
  carrierId?: string;
  lines: ExtractedPackingSlipLine[];
}

export interface StructuredFieldExtraction {
  detectedTag?: string;
  detectedModel?: string;
  detectedPartNumber?: string;
  detectedSerial?: string;
  detectedRevision?: string;
  detectedZoneHint?: string;
  detectedSpecs: Partial<EquipmentSpecs>;
  damageSignals: string[];
}

const DAMAGE_KEYWORDS = [
  "CRUSHED",
  "DENTED",
  "DAMAGED",
  "BROKEN",
  "WET",
  "MOISTURE",
  "CORRODED",
  "FORKLIFT PUNCTURE",
  "CRACKED",
  "TORN",
];

export function extractStructuredFields(
  rawText: string,
  qrPayloads: string[] = []
): StructuredFieldExtraction {
  const upper = rawText.toUpperCase();
  let detectedTag: string | undefined;
  let detectedModel: string | undefined;
  let detectedPartNumber: string | undefined;
  let detectedSerial: string | undefined;
  let detectedRevision: string | undefined;
  let detectedZoneHint: string | undefined;
  const detectedSpecs: Partial<EquipmentSpecs> = {};

  for (const qr of qrPayloads) {
    const kv = parseKeyValuePayload(qr);
    if (kv.ZONE && !detectedZoneHint) detectedZoneHint = kv.ZONE;
    if (kv.TAG && !detectedTag) detectedTag = kv.TAG;
    if (kv.MODEL && !detectedModel) detectedModel = kv.MODEL;
    if ((kv.PART || kv.PN || kv.CAT) && !detectedPartNumber) {
      detectedPartNumber = kv.PART ?? kv.PN ?? kv.CAT;
    }
    if (kv.REV && !detectedRevision) detectedRevision = kv.REV;
  }

  // Tag patterns like TAG: CH-04, UNIT: PDU-3B, SWGR-M1, CRAH-2A, UPS-01
  const explicitTag = upper.match(
    /(?:TAG|EQUIP(?:MENT)?\s*ID|UNIT\s*ID)\s*[:=#-]?\s*([A-Z]{2,6}-[A-Z0-9-]{1,12})/
  );
  if (explicitTag?.[1] && !detectedTag) {
    detectedTag = explicitTag[1];
  } else if (!detectedTag) {
    const inlineTag = upper.match(
      /\b((?:CH|PDU|SWGR|UPS|CRAH|AHU|ATS|GEN|XFMR|BATT)-[A-Z0-9]{1,5}(?:-[A-Z0-9]{1,4})?)\b/
    );
    if (inlineTag?.[1]) detectedTag = inlineTag[1];
  }

  const modelMatch = upper.match(
    /(?:MODEL(?:\s*NO\.?)?|MOD)\s*[:=#]?\s*([A-Z0-9][A-Z0-9._-]{3,24})/
  );
  if (modelMatch?.[1] && !detectedModel) detectedModel = modelMatch[1];

  const partMatch = upper.match(
    /(?:PART(?:\s*NO\.?)?|P\/N|CAT(?:\s*NO\.?)?)\s*[:=#]?\s*([A-Z0-9][A-Z0-9._-]{3,24})/
  );
  if (partMatch?.[1] && !detectedPartNumber) detectedPartNumber = partMatch[1];

  const serialMatch = upper.match(
    /(?:SERIAL(?:\s*NO\.?)?|S\/N)\s*[:=#]?\s*([A-Z0-9][A-Z0-9-]{4,24})/
  );
  if (serialMatch?.[1]) detectedSerial = serialMatch[1];

  const revMatch = upper.match(/\bREV(?:ISION)?\.?\s*[:=#-]?\s*([A-Z]\d?|\d{1,2})(?=\s|$|[|,;])/);
  if (revMatch?.[1] && !detectedRevision) detectedRevision = revMatch[1];

  const zoneMatch = upper.match(
    /(?:ZONE|ROOM|LOC(?:ATION)?|BAY)\s*[:=#]?\s*([A-Z0-9]{1,6}-[A-Z0-9-]{2,16})/
  );
  if (zoneMatch?.[1] && !detectedZoneHint) detectedZoneHint = zoneMatch[1];

  const voltMatch = upper.match(/\b(120|208|240|277|380|400|415|480|600|13800)\s*V(?:AC|DC)?\b/);
  if (voltMatch) detectedSpecs.voltage = `${voltMatch[1]}V`;

  const ampMatch = upper.match(/\b(\d{2,4})\s*A(?:MP|MPS)?\b/);
  if (ampMatch) detectedSpecs.amperage = `${ampMatch[1]}A`;

  const capMatch = upper.match(/\b(\d{2,5})\s*(KVA|KW|TON|TONS|TR)\b/);
  if (capMatch) {
    const unit = capMatch[2].startsWith("TON") || capMatch[2] === "TR" ? "T" : capMatch[2];
    detectedSpecs.capacity = `${capMatch[1]}${unit}`;
  }

  const phaseMatch = upper.match(/\b(1|3)\s*[-\s]?(?:PHASE|PH)\b|\b(3P|1P)\b/);
  if (phaseMatch) {
    const ph = phaseMatch[1] ?? phaseMatch[2]?.[0];
    if (ph) detectedSpecs.phase = `${ph}-Phase`;
  }

  const freqMatch = upper.match(/\b(50|60)\s*HZ\b/);
  if (freqMatch) detectedSpecs.frequency = `${freqMatch[1]}Hz`;

  const nemaMatch = upper.match(/\b(NEMA\s*\d+[A-Z]?|IP\d{2})\b/);
  if (nemaMatch) detectedSpecs.enclosureRating = nemaMatch[1].replace(/\s+/g, " ");

  const damageSignals = DAMAGE_KEYWORDS.filter((kw) => upper.includes(kw));

  return {
    detectedTag,
    detectedModel,
    detectedPartNumber,
    detectedSerial,
    detectedRevision,
    detectedZoneHint,
    detectedSpecs,
    damageSignals,
  };
}

export function extractPackingSlipData(rawText: string): ExtractedPackingSlip {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const fullUpper = rawText.toUpperCase();

  const poMatch = fullUpper.match(/\b(PO-\d{4}-\d{2,5}|PO-\d{3,6})\b/);
  const slipMatch = fullUpper.match(/(?:SLIP|BOL|DN)\s*[:=#-]?\s*([A-Z0-9-]{4,20})/);
  const driverMatch = fullUpper.match(/\b(DRIVER-[A-Z0-9_-]{1,16})\b/);

  const parsedLines: ExtractedPackingSlipLine[] = [];

  for (const line of lines) {
    // Pattern 1: "TAG | PART | DESCRIPTION | QTY: 4" or "1. PART-123  400A Breaker (TAG: BRK-01)  QTY 2"
    const qtyMatch = line.match(
      /(?:QTY(?:\s*SHIPPED)?|SHIPPED|RCVD)\s*[:=#]?\s*(\d+)\b|\b(\d+)\s*(?:EA|PCS|UNITS|REELS|SETS)\b/i
    );
    if (!qtyMatch) continue;
    const qty = Number(qtyMatch[1] ?? qtyMatch[2]);
    if (!Number.isFinite(qty) || qty < 0) continue;

    const tagMatch = line
      .toUpperCase()
      .match(/\b([A-Z]{2,6}-[A-Z0-9]{1,6}(?:-[A-Z0-9]{1,8})?)\b/);
    const pnMatch = line
      .toUpperCase()
      .match(/(?:P\/N|PART|CAT)\s*[:=#]?\s*([A-Z0-9][A-Z0-9-]{3,22})|\b([A-Z]{2,5}\d[A-Z0-9-]{3,16})\b/);

    parsedLines.push({
      itemTag: tagMatch?.[1],
      partNumber: pnMatch?.[1] ?? pnMatch?.[2],
      description: line.replace(/\s+/g, " ").trim(),
      quantityShipped: qty,
    });
  }

  return {
    poId: poMatch?.[1],
    slipNumber: slipMatch?.[1],
    carrierId: driverMatch?.[1],
    lines: parsedLines,
  };
}
