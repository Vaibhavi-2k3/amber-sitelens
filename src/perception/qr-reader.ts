import jsQRImport, { type Options, type QRCode } from "jsqr";
import type { DecodedImage } from "./image-decoder.js";

type JsQrFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  providedOptions?: Options
) => QRCode | null;

const decodeQr: JsQrFn =
  typeof jsQRImport === "function"
    ? (jsQRImport as unknown as JsQrFn)
    : (jsQRImport as unknown as { default: JsQrFn }).default;

function scanRegion(
  img: DecodedImage,
  startX: number,
  startY: number,
  regionW: number,
  regionH: number
): string | null {
  const buf = new Uint8ClampedArray(regionW * regionH * 4);
  for (let y = 0; y < regionH; y++) {
    const srcRow = (startY + y) * img.width * 4;
    const dstRow = y * regionW * 4;
    for (let x = 0; x < regionW; x++) {
      const s = srcRow + (startX + x) * 4;
      const d = dstRow + x * 4;
      buf[d] = img.data[s];
      buf[d + 1] = img.data[s + 1];
      buf[d + 2] = img.data[s + 2];
      buf[d + 3] = img.data[s + 3];
    }
  }
  const code = decodeQr(buf, regionW, regionH, { inversionAttempts: "attemptBoth" });
  return code?.data ?? null;
}

/**
 * Decodes QR tags from the full image (PNG or JPEG) and sub-regions
 * so room/bay QR markers inside larger site photos are still captured.
 */
export function extractQrCodesFromImage(img: DecodedImage): string[] {
  const found = new Set<string>();

  const full = decodeQr(
    new Uint8ClampedArray(img.data),
    img.width,
    img.height,
    { inversionAttempts: "attemptBoth" }
  );
  if (full?.data) {
    found.add(full.data.trim());
  }

  if (img.width >= 240 && img.height >= 160) {
    const halfW = Math.floor(img.width / 2);
    const halfH = Math.floor(img.height / 2);
    const regions: Array<[number, number, number, number]> = [
      [halfW, 0, img.width - halfW, img.height],
      [0, 0, halfW, img.height],
      [halfW, 0, img.width - halfW, halfH],
      [halfW, halfH, img.width - halfW, img.height - halfH],
      [0, 0, halfW, halfH],
    ];
    for (const [rx, ry, rw, rh] of regions) {
      const payload = scanRegion(img, rx, ry, rw, rh);
      if (payload) found.add(payload.trim());
    }
  }

  return Array.from(found);
}

export function parseKeyValuePayload(payload: string): Record<string, string> {
  const result: Record<string, string> = {};
  const cleaned = payload.replace(/^(?:SITELENS|FIELDCHECK):/i, "");
  for (const part of cleaned.split(/[;|,\n]/)) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = part.slice(0, eq).trim().toUpperCase();
      const v = part.slice(eq + 1).trim();
      if (k && v) result[k] = v;
    }
  }
  return result;
}
