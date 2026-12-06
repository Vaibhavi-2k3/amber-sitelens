# Amber SiteLens — Pitch Deck & 5-Minute Demo Script

## Part 1: 9-Slide Pitch Deck Outline

### Slide 1 — Title
- **Title:** Amber SiteLens: Contextual Intelligence for Construction & Data Center Sites
- **Subtitle:** Track 02 · Kaya AI Grand Challenge (Edition 2)
- **Team:** `<Your Names, College/Company, Student or Professional Division>`
- **Repo:** `https://github.com/Vaibhavi-2k3/amber-sitelens`

### Slide 2 — The Problem on Site
- Amber already knows every PO, submittal, drawing, and schedule—but cannot see what is physically happening on the floor or at the receiving gate.
- Real cost of missing context:
  - A 400T chiller (`CH-04`) bolted onto Floor 3 instead of Floor 4.
  - A switchboard (`SWGR-M1`) built to superseded Rev A (`400A`) installed instead of Rev B (`600A`).
  - Short deliveries signed off before the driver leaves; indoor CRAH units left exposed in rain; verbal walk changes violating NEC working clearances.

### Slide 3 — Solution: Amber SiteLens
- An **MCP-native Contextual Intelligence Agent** that turns phone/camera captures, QR tags, packing slips, and walk transcripts into **verified, source-cited JSON decisions** for Amber and immediate **GO / HOLD / ESCALATE** actions for field crews.
- Key principle: **Zero hallucination.** If a photo is blurred, glared, or matches multiple units ambiguously, SiteLens refuses to guess and requests a targeted recapture.

### Slide 4 — How It Works (Architecture)
- **Perception & Quality Gate:** PNG/JPEG decoding, Laplacian sharpness variance + glare washout check, quadrant `jsQR` scanning, offline `tesseract.js` OCR (with contrast-stretch & inverted-plate retries) or optional Gemini/OpenAI VLM.
- **Cross-System Entity Resolver:** Fuzzy + token + exact-code resolution across POs, Submittals (CSV/PDF/JSON), Drawings, Schedule Predecessors, Yard Inventory, and Open RFIs.
- **Closed-Loop Execution:** Emits `citations[]`, 4-factor `confidence`, immutable `.sitelens/audit.jsonl`, Markdown Field Reports, and human-approved state commits (`commit_site_action`).

### Slide 5 — Four Field Workflows + MCP Surface
- `verify_site_placement` — Pre-installation "Right thing, right spot?" gatekeeper.
- `verify_delivery_receipt` — Gatehouse OS&D reconciliation & smart staging bay assignment.
- `capture_field_decision` — Synthetic-voice walk transcript -> NEC clearance & spares conflict detection.
- `locate_site_material` — Yard bay tracking, weather-exposure alerts, and 14-day critical-path lookahead.
- `commit_site_action` & `get_project_context` — Closed-loop RFIs, yard relocations, and audit inspection.

### Slide 6 — Going Deeper Than an API Wrapper
- Pixel-level quality gating (`blurVariance < 95`) *before* trusting OCR/VLM output.
- Top-1 vs. Top-2 match-margin ambiguity detection (`PDU-3A` vs `PDU-3B` when tag is occluded).
- Raw vendor datasheet PDF extraction (`unpdf` + optional multimodal fallback) & Procore/Excel/P6 CSV ingestion.
- Printable physical `SITELENS:ZONE=...` QR stickers closing the physical-to-digital loop.
- Strict Track 02 privacy guard: synthetic actor/device IDs only, automatic email/phone/GPS redaction.

### Slide 7 — Live Demo Snapshot & Sample Dataset
- *Project Atlas (2-MW Edge Data Center)*: deterministic synthetic bundle + real PNG/JPEG plates, scannable QR stickers, and physically blurred/glared test image.
- Verified across **14 automated tests**, including unseen external project bundles and a live stdio MCP integration test.

### Slide 8 — Models, Latency & Economics
- **Default Offline Mode (`$0.000/run`, ~350–950ms):** `tesseract.js` + `jsQR` + `unpdf` + deterministic rule engine (works in zero-connectivity basements/vaults & private deployments).
- **Cloud VLM Mode (`~$0.0004–$0.0008/run`, ~1.2–2.5s):** `gemini-2.5-flash` or `gpt-4.1-mini` for angled photos, scanned PDFs, and walk audio.

### Slide 9 — Round 2 Roadmap (Mumbai Live Demo)
- Direct integration with Amber's Task Conductor (Track 01) & Bid/Compliance Specialists (Track 03).
- Multi-frame walkthrough video keyframe sampling & hands-free smart-glasses / mobile PWA capture.
- Live CAD/BIM bounding-box overlay for multi-floor data center halls.

---

## Part 2: 5-Minute Demo Video Script

- **0:00 – 0:45 | Hook & Architecture:** Open the **Field Verification Console** (`http://127.0.0.1:4310`), introduce *Project Atlas (2-MW Edge Data Center)*, and briefly explain the 6-tool MCP server connecting physical captures to POs, submittals, drawings, and schedules.
- **0:45 – 1:45 | Placement Verification (GO -> HOLD -> ESCALATE):**
  1. Click **PDU-3B · Valid** → show `GO_INSTALL` (`96%` confidence), green highlight on `L3-ELEC`, and exact PO/Submittal/Drawing/Schedule citations.
  2. Click **CH-04 · Wrong Floor** → show `HOLD_DO_NOT_INSTALL`, red-to-green relocation arrow from `L3-PLANT` to `L4-PLANT` before bolting down.
  3. Click **Glared Capture** → show Laplacian `blurVariance` failure and `RECAPTURE_OR_ESCALATE` (refusing to guess).
- **1:45 – 2:45 | Real-World Physical Loop (Printable QR + Live Photo + Datasheet PDF):**
  1. Click **Print QR Stickers** to show physical `SITELENS:ZONE=...` room tags.
  2. Open **Project Records**, import a raw **Vendor Datasheet PDF** (`Import Datasheet PDF`), and show parsed specs & page citations.
- **2:45 – 3:55 | Gatehouse Delivery, Walk Conflicts & Yard Weather Risk:**
  1. Run **PO-104 · Gate Check** → catches `2 vs 4` breaker shortage + `FORKLIFT PUNCTURE` (`HOLD_AT_GATE`).
  2. Run **Site Walk Audio** → catches `NEC 110.26` clearance encroachment + `T-306` spares conflict.
  3. Run **Yard Lookahead** → catches `CRAH-2A` indoor unit outdoors; click **Move CRAH-2A Indoors** to resolve the weather risk live!
- **3:55 – 4:45 | Amber MCP Integration & Unseen Generalization:**
  1. Show the **MCP JSON Output** tab & `src/mcp/server.ts` test/call in terminal (`npx tsx --test tests/sitelens.test.ts` — 14/14 passing, including unseen project test).
- **4:45 – 5:00 | Close:** Summary of privacy compliance, `$0` offline reliability, and Round 2 readiness.
