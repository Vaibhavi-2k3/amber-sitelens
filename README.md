# Amber SiteLens

**Contextual Intelligence Agent for Construction & Data Center Job Sites**  
*Kaya AI Grand Challenge (Edition 2) — Track 02: Contextual Intelligence*

**Amber SiteLens** bridges the gap between **what the physical job site shows** (equipment nameplates, room QR stickers, paper packing slips, cargo damage, and site walk notes/audio) and **what Amber's project systems know** (Purchase Orders, Approved Submittals & Vendor PDFs, Drawings/Zones, Construction Schedule, Yard Inventory, and Open RFIs).

Built as an **MCP-native agent** (`@modelcontextprotocol/sdk`) with a **daylight-readable Multi-Project Field Verification Console** and **CLI**, SiteLens runs a pixel-level image quality gate, deterministic cross-system entity linking, calibrated confidence scoring, and strict human handoffs—**100% offline by default**, with optional pluggable Gemini/OpenAI multimodal vision & PDF extraction.

---

## Why This Exists

On data center and industrial builds, crews rarely have time to cross-check half a dozen systems before bolting down equipment or signing a delivery slip:
- A 400-ton chiller (`CH-04`) meant for the **4th-floor roof plant (`L4-PLANT`)** gets staged on the **3rd floor (`L3-PLANT`)**.
- A main switchboard (`SWGR-M1`) arrives built to superseded **Rev A (`400A`)** instead of approved **Rev B (`600A`)**, while an upstream torque task and open RFI remain unresolved.
- A packing slip shows **2 of 4 feeder breakers** and a forklift-punctured crate at the gate.
- A verbal walk decision (*"shift PDU-3A 450mm north"* or *"pull 2 spare breakers"*) violates **NEC 110.26** working clearance or steals critical-path stock.
- An indoor-rated **CRAH unit (`CRAH-2A`)** sits uncovered in an outdoor laydown bay four days before install.

SiteLens catches every one of those mismatches with **exact document/photo/row/timestamp citations**—and refuses to guess when evidence is blurred, glared, or ambiguous.

---

## Architecture

```
Site Evidence (Phone JPG/PNG, Live Camera, QR Sticker, Packing Slip, Walk Audio/Text)
        │
        ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ 1. Perception & Quality Gate (src/perception/)                            │
│  • image-decoder.ts   : PNG & JPEG decoding, high-res downscale, stretch  │
│  • image-quality.ts   : Laplacian sharpness variance, glare & dark checks │
│  • qr-reader.ts       : Full-frame & quadrant jsQR decoding               │
│  • vision-adapter.ts  : Offline Tesseract OCR (+ contrast/invert retry)   │
│                         or Gemini/OpenAI VLM + Audio transcription        │
│  • field-parser.ts    : Tag, model, part#, rev, voltage/amps/kVA & slip   │
└───────────────────────────────────────────────────────────────────────────┘
        │
        ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ 2. Cross-System Resolver, Ingestion & Rule Engine (src/core/ + workflows/)│
│  • project-manager.ts : Multi-project workspaces, floorplan upload, QR PNGs │
│  • project-store.ts   : Loads JSON or Procore/Excel/P6 CSV exports        │
│  • pdf-submittal.ts   : Extracts specs & pages from raw datasheet PDFs    │
│  • entity-resolver.ts : Normalized/fuzzy/token matching + margin check    │
│  • privacy.ts         : Synthetic actor IDs + email/phone/GPS redaction   │
│  • audit-log.ts       : Immutable JSONL trail (.sitelens/audit.jsonl)     │
└───────────────────────────────────────────────────────────────────────────┘
        │
        ├──▶ MCP Server (src/mcp/server.ts) — 6 tools callable by Amber
        ├──▶ Field Console UI (src/ui/)     — CAD PDF/PNG map, drag-zones, QR
        └──▶ CLI (src/cli/index.ts)         — Terminal automation & CI checks
```

---

## MCP Tools (Callable by Amber)

All tools validate inputs with `zod`, return structured JSON (`structuredContent` + JSON text), attach `citations[]`, compute a 4-factor `confidence` breakdown, and emit live `telemetry`:

| Tool | Purpose | Key Checks & Safeguards |
|---|---|---|
| `verify_site_placement` | "Right thing, right spot?" | Quality gate (`blurVariance`, glare), QR/OCR tag & rating extraction, zone/floor check, submittal revision & spec match, schedule predecessor check, open RFI check, ambiguity refusal (`AMBIGUOUS_MATCH`). |
| `verify_delivery_receipt` | Gatehouse receiving & OS&D | Auto-detects PO, reconciles packing slip lines (tolerating 1-char OCR noise while catching unordered items), flags shortages/overages/cargo damage, recommends staging bay by schedule urgency & `indoorOnly`. |
| `capture_field_decision` | Site walk voice -> records | Redacts PII, parses timestamped synthetic-role decisions, checks NEC front-clearance conflicts & critical-path spares reservations, requires human approval (`requiresHumanApproval: true`). |
| `locate_site_material` | Yard & laydown tracking | Locates staged stock with last-seen bay/device/photo, flags indoor gear exposed outdoors (`WEATHER_EXPOSURE`) and critical-path lookahead staging gaps. |
| `commit_site_action` | Closed-loop human sign-off | Commits yard relocations, posts accepted PO/inventory receipts, raises tracked Field RFIs (`.sitelens/reports/*.md`), and resolves/closes RFIs (`resolve_rfi`). |
| `get_project_context` | Project & audit inspector | Returns loaded project counts, zones, and recent `.sitelens/audit.jsonl` entries. |

---

## AI Models, Cost & Response Time

SiteLens runs **100% offline by default** and optionally upgrades OCR, audio, and scanned PDF ingestion to a multimodal VLM when an API key is provided (`GEMINI_API_KEY` or `OPENAI_API_KEY`, configurable in env or via the UI's **AI Engine** modal):

| Mode | Perception / Vision / PDF | Linking & Verification | Typical Latency | Est. Cost / Run |
|---|---|---|---|---|
| `local_ocr_deterministic` *(Default)* | `tesseract.js` v6 (`@tesseract.js-data/eng`) + `jsQR` + `unpdf` + Laplacian QC | Deterministic Entity Resolver & Rule Engine | ~350–950 ms | **$0.0000** |
| `gemini_vlm` (`GEMINI_API_KEY`) | `gemini-2.5-flash` + `jsQR` + `unpdf` + Laplacian QC | Deterministic Entity Resolver & Rule Engine | ~1.2–2.5 s | **~$0.0004** |
| `openai_vlm` (`OPENAI_API_KEY`) | `gpt-4.1-mini` + `jsQR` + `unpdf` + Laplacian QC | Deterministic Entity Resolver & Rule Engine | ~1.5–3.0 s | **~$0.0008** |

Every tool response reports exact execution telemetry (`mode`, `visionModel`, `reasoningEngine`, `latencyMs`, `estimatedCostUsd`).

---

## Quick Start

### Prerequisites
- Node.js `>= 20` (verified on `v24.18.0`)
- `pnpm` or `npm`

### 1. Install & Build
```bash
pnpm install
pnpm run build
```

### 2. Run the Automated Test Suite (15 tests, offline)
```bash
npx tsx --test tests/sitelens.test.ts
```
Covers real PNG & JPEG captures, wrong-floor detection, spec/revision drift, blurry/glared photo refusal, ambiguous unit refusal, unseen temporary project bundles, CSV PO/Submittal/Schedule imports, raw vendor datasheet PDF extraction, real floorplan upload & custom drag-drawn zone mapping, printable QR PNGs, closed-loop RFI creation/closure & yard commits, and a live stdio MCP client-server integration test.

### 3. Run the 7-Scenario CLI Demo
```bash
npx tsx src/scripts/run-demo.ts
```

### 4. Launch the Multi-Project Field Verification Console UI
```bash
npx tsx src/ui/server.ts
# Open http://127.0.0.1:4310
```
Console highlights:
- **Real Architectural Floorplan Upload (`Upload Floorplan (PDF/PNG)`) & Drag-Draw Zone Mapping (`Draw Zone on Map`):** Rasterize any IFC PDF (`pdfjs-dist`, 100% offline) or PNG/JPG blueprint onto the canvas, click-drag room/bay rectangles directly onto the drawing, and visualize expected vs. mismatched equipment locations with dashed relocation vectors.
- **Multi-Project Switcher & Builder (`+ New Project`, `+ Zone`):** Spin up real job sites and lay out custom zones on the discipline-coded light architectural floorplan.
- **Printable QR Zone Stickers (`Print QR Stickers`):** Generate scannable `SITELENS:ZONE=...` PNG tags to tape on site rooms and yard bays.
- **Live Camera & Universal Photo Capture:** Webcam snapshots (`getUserMedia`) + mobile `capture="environment"` JPG/PNG/WebP uploads (auto-persisted to `field-media/`).
- **Real Document Ingestion:** Import **PO CSV**, **Submittals CSV**, **Schedule CSV**, and raw **Vendor Datasheet PDFs** (`unpdf` + optional Gemini PDF fallback).
- **Walk Audio & Closed-Loop Actions:** Browser voice dictation + audio file upload, one-click **Raise / Close Field RFI**, **Post Shipped Qty**, **Move Indoors**, and **Export Report (.md)**.

> **Demo & Pitch:** See [amber-sitelens-demo.mp4](./amber-sitelens-demo.mp4) for the 2-minute narrated walkthrough and [docs/PITCH_AND_DEMO.md](./docs/PITCH_AND_DEMO.md) for the 9-slide pitch outline and timed demo script.

---

## Connect to Amber / MCP Clients

```json
{
  "mcpServers": {
    "amber-sitelens": {
      "command": "npx",
      "args": ["tsx", "src/mcp/server.ts"],
      "cwd": "/path/to/amber-sitelens",
      "env": {
        "SITELENS_PROJECT_DIR": "/path/to/amber-sitelens/sample-project"
      }
    }
  }
}
```

### CLI Usage

```bash
# Site placement check (PNG or JPG)
npx tsx src/cli/index.ts placement --zone L3-PLANT --image sample-project/field-media/chiller_wrong_floor.png

# Gatehouse delivery check
npx tsx src/cli/index.ts delivery --slip sample-project/field-media/packing_slip_short.png --cargo-text "FORKLIFT PUNCTURE"

# Verbal walk decision extraction & conflict check
npx tsx src/cli/index.ts decision --zone L3-ELEC --transcript "[00:14] SUPT-01: Shift PDU-3A 450mm north"

# Yard locate & lookahead risks
npx tsx src/cli/index.ts locate --query CRAH-2A --days 14
```

---

## Sample Dataset & Privacy Compliance

The included `sample-project/` (*Project Atlas — 2-MW Edge Data Center, Navi Mumbai*) is **100% synthetic** and generated deterministically via `src/scripts/generate-sample-project.ts` (zero built-in answers—all rules evaluate against loaded files at runtime):

- **Structured Project Files:** `meta.json`, `purchase_orders.json`, `submittals.json`, `drawings.json`, `schedule.json`, `yard_inventory.json`, `open_rfis.json` (plus CSV/PDF ingestion for real sites).
- **Field Capture PNGs (`sample-project/field-media/`):** Programmatically rendered metal nameplates and packing slips with scannable `qrcode` stickers, including `chiller_blurry_glare.png` degraded with multi-pass box blur and simulated flash glare so the Laplacian quality gate triggers on real pixel measurements.
- **No PII / Person Tracking:** All actors use synthetic role/device identifiers (`SUPT-01`, `ENG-02`, `DRIVER-04`, `CAM-TECH-01`), and `src/core/privacy.ts` redacts emails, phone numbers, and raw GPS coordinates.
