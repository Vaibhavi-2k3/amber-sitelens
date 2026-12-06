import type { PurchaseOrder, PurchaseOrderLine, ScheduleTask, Submittal } from "./types.js";

export function parseCsvRows(csvText: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, "_"));
  return rows.slice(1).map((r) => {
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      rec[headers[c]] = r[c] ?? "";
    }
    return rec;
  });
}

export function purchaseOrdersFromCsv(csvText: string): PurchaseOrder[] {
  const records = parseCsvRows(csvText);
  const byPo = new Map<string, PurchaseOrder>();

  for (const r of records) {
    const poId = (r.po_id || r.po_number || r.po || "").trim();
    const itemTag = (r.item_tag || r.tag || r.equipment_tag || "").trim();
    if (!poId || !itemTag) continue;

    let po = byPo.get(poId);
    if (!po) {
      po = {
        poId,
        vendor: r.vendor || r.supplier || "Unknown Vendor",
        status: (r.po_status as PurchaseOrder["status"]) || "open",
        expectedDeliveryDate: r.expected_delivery_date || r.delivery_date || "",
        lines: [],
      };
      byPo.set(poId, po);
    }

    const line: PurchaseOrderLine = {
      lineNumber: Number(r.line_number || r.line || po.lines.length + 1),
      itemTag,
      manufacturer: r.manufacturer || r.mfr || "",
      partNumber: r.part_number || r.model || r.part_no || "",
      description: r.description || itemTag,
      quantityOrdered: Number(r.quantity_ordered || r.qty_ordered || r.qty || 1),
      quantityReceived: Number(r.quantity_received || r.qty_received || 0),
      unit: r.unit || r.uom || "EA",
      targetZoneId: (r.target_zone_id || r.zone_id || r.location || "").toUpperCase(),
      submittalId: r.submittal_id || r.submittal || "",
      unitPriceUsd: Number(r.unit_price_usd || r.unit_price || 0),
      indoorOnly: /^(true|yes|1)$/i.test(r.indoor_only || "true"),
    };
    po.lines.push(line);
  }

  return Array.from(byPo.values());
}

export function scheduleFromCsv(csvText: string): ScheduleTask[] {
  const records = parseCsvRows(csvText);
  const tasks: ScheduleTask[] = [];
  for (const r of records) {
    const taskId = (r.task_id || r.activity_id || r.id || "").trim();
    const name = (r.name || r.task_name || r.activity_name || "").trim();
    if (!taskId || !name) continue;
    const rawStatus = (r.status || "not_started").toLowerCase().replace(/\s+/g, "_");
    const status: ScheduleTask["status"] =
      rawStatus === "completed" ||
      rawStatus === "in_progress" ||
      rawStatus === "delayed"
        ? rawStatus
        : "not_started";
    tasks.push({
      taskId,
      name,
      zoneId: (r.zone_id || r.location || "").toUpperCase(),
      itemTag: r.item_tag || r.tag || undefined,
      plannedStart: r.planned_start || r.start_date || "",
      plannedEnd: r.planned_end || r.finish_date || "",
      status,
      predecessors: (r.predecessors || "")
        .split(/[;|,]/)
        .map((s) => s.trim())
        .filter(Boolean),
      criticalPath: /^(true|yes|1)$/i.test(r.critical_path || r.critical || "false"),
    });
  }
  return tasks;
}

export function submittalsFromCsv(csvText: string): Submittal[] {
  const records = parseCsvRows(csvText);
  const submittals: Submittal[] = [];
  for (const r of records) {
    const submittalId = (r.submittal_id || r.id || "").trim();
    const modelNumber = (r.model_number || r.model || r.part_number || "").trim();
    if (!submittalId || !modelNumber) continue;

    const rawStatus = (r.status || "approved").toLowerCase().replace(/\s+/g, "_");
    const status: Submittal["status"] =
      rawStatus === "approved_as_noted" ||
      rawStatus === "superseded" ||
      rawStatus === "rejected"
        ? rawStatus
        : "approved";

    submittals.push({
      submittalId,
      title: r.title || modelNumber,
      revision: (r.revision || r.rev || "A").toUpperCase(),
      status,
      manufacturer: (r.manufacturer || r.mfr || "").toUpperCase(),
      modelNumber,
      catalogCode: r.catalog_code || modelNumber,
      specs: {
        voltage: r.voltage || undefined,
        amperage: r.amperage || undefined,
        capacity: r.capacity || undefined,
        phase: r.phase || undefined,
        frequency: r.frequency || undefined,
        enclosureRating: r.enclosure_rating || undefined,
        frontClearanceMm: r.front_clearance_mm ? Number(r.front_clearance_mm) : undefined,
      },
      documentRef: r.document_ref || `${submittalId}.pdf`,
      page: Number(r.page || 1),
    });
  }
  return submittals;
}
