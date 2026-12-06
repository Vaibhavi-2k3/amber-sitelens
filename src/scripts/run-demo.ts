import path from "node:path";
import { resolveDefaultProjectDir } from "../core/project-store.js";
import { shutdownOcrWorker } from "../perception/vision-adapter.js";
import { captureFieldDecision } from "../workflows/capture-decision.js";
import { locateSiteMaterial } from "../workflows/locate-material.js";
import { verifyDeliveryReceipt } from "../workflows/verify-delivery.js";
import { verifySitePlacement } from "../workflows/verify-placement.js";

async function run(): Promise<void> {
  const projectDir = resolveDefaultProjectDir();
  const media = (name: string) => path.join(projectDir, "field-media", name);

  console.log("=== 1. Valid Placement (PDU-3B in L3-ELEC) ===");
  const r1 = await verifySitePlacement({
    projectDir,
    imagePath: media("pdu_3b_valid.png"),
    deviceId: "CAM-TECH-01",
  });
  console.log({ status: r1.status, decision: r1.decision, confidence: r1.confidence.overall, item: r1.matchedItem?.itemTag });

  console.log("\n=== 2. Wrong Floor Chiller (CH-04 scanned in L3-PLANT) ===");
  const r2 = await verifySitePlacement({
    projectDir,
    imagePath: media("chiller_wrong_floor.png"),
    deviceId: "CAM-TECH-02",
  });
  console.log({ status: r2.status, decision: r2.decision, discrepancies: r2.discrepancies.map((d) => d.summary) });

  console.log("\n=== 3. Switchgear Spec/Rev Mismatch (SWGR-M1 400A Rev A vs 600A Rev B) ===");
  const r3 = await verifySitePlacement({
    projectDir,
    declaredZoneId: "L3-ELEC",
    imagePath: media("swgr_spec_mismatch.png"),
    deviceId: "CAM-TECH-03",
  });
  console.log({ status: r3.status, decision: r3.decision, discrepancies: r3.discrepancies.map((d) => d.summary) });

  console.log("\n=== 4. Blurry/Glared Photo Refusal ===");
  const r4 = await verifySitePlacement({
    projectDir,
    declaredZoneId: "L4-PLANT",
    imagePath: media("chiller_blurry_glare.png"),
    deviceId: "CAM-TECH-04",
  });
  console.log({ status: r4.status, decision: r4.decision, handoff: r4.humanHandoffReason, blur: r4.extractedEvidence.imageQuality?.blurVariance });

  console.log("\n=== 5. Gatehouse Short & Damaged Delivery (PO-2026-104) ===");
  const r5 = await verifyDeliveryReceipt({
    projectDir,
    packingSlipImagePath: media("packing_slip_short.png"),
    cargoTextHint: "FORKLIFT PUNCTURE ON CRATE 2",
    audioNoteText: "DRIVER-04 unloaded at Gate 2, pallet short 2 breakers.",
  });
  console.log({ status: r5.status, gateDecision: r5.gateDecision, discrepancies: r5.discrepancies.map((d) => d.summary) });

  console.log("\n=== 6. Verbal Walk Decision Conflicts ===");
  const r6 = await captureFieldDecision({
    projectDir,
    zoneId: "L3-ELEC",
    transcript:
      "[00:14-00:29] SUPT-01: Shift PDU-3A 450mm north to clear the busway drop in L3-ELEC.\n[00:35-00:51] ENG-02: Pull 2 BRK-400A-FEEDER breakers from BAY-A1-R2 for temporary test load.",
  });
  console.log({ status: r6.status, conflicts: r6.discrepancies.map((d) => d.summary) });

  console.log("\n=== 7. Yard Material Weather & Schedule Lookahead ===");
  const r7 = locateSiteMaterial({ projectDir, lookaheadDays: 14 });
  console.log({ status: r7.status, risks: r7.discrepancies.map((d) => d.summary) });

  await shutdownOcrWorker();
}

await run();
