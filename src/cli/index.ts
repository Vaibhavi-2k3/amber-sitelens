import { resolveDefaultProjectDir } from "../core/project-store.js";
import { shutdownOcrWorker } from "../perception/vision-adapter.js";
import { captureFieldDecision } from "../workflows/capture-decision.js";
import { locateSiteMaterial } from "../workflows/locate-material.js";
import { verifyDeliveryReceipt } from "../workflows/verify-delivery.js";
import { verifySitePlacement } from "../workflows/verify-placement.js";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : "true";
      flags[key] = val;
    }
  }
  return { cmd, flags };
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const projectDir = resolveDefaultProjectDir(flags.project);

  try {
    if (cmd === "placement") {
      const res = await verifySitePlacement({
        projectDir,
        declaredZoneId: flags.zone,
        imagePath: flags.image,
        observedTextHint: flags.text,
        deviceId: flags.device,
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "delivery") {
      const res = await verifyDeliveryReceipt({
        projectDir,
        poId: flags.po,
        packingSlipImagePath: flags.slip,
        packingSlipText: flags["slip-text"],
        cargoImagePath: flags.cargo,
        cargoTextHint: flags["cargo-text"],
        audioNoteText: flags.audio,
        driverId: flags.driver,
        gateDeviceId: flags.device,
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "decision") {
      const res = await captureFieldDecision({
        projectDir,
        transcript: flags.transcript ?? "",
        zoneId: flags.zone,
        photoPath: flags.photo,
        recordingRef: flags.recording,
        deviceId: flags.device,
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "locate") {
      const res = locateSiteMaterial({
        projectDir,
        query: flags.query,
        lookaheadDays: flags.days ? Number(flags.days) : undefined,
        deviceId: flags.device,
      });
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        [
          "amber-sitelens CLI",
          "Usage:",
          "  tsx src/cli/index.ts placement --zone L3-PLANT --image sample-project/field-media/chiller_wrong_floor.png",
          "  tsx src/cli/index.ts delivery --po PO-2026-104 --slip sample-project/field-media/packing_slip_short.png",
          '  tsx src/cli/index.ts decision --zone L3-ELEC --transcript "[00:12] SUPT-01: Shift PDU-3A 450mm north"',
          "  tsx src/cli/index.ts locate --query PDU-3B --days 14",
        ].join("\n")
      );
    }
  } finally {
    await shutdownOcrWorker();
  }
}

await main();
