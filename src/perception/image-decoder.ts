import jpeg from "jpeg-js";
import { PNG } from "pngjs";

export interface DecodedImage {
  width: number;
  height: number;
  data: Uint8Array;
  mimeType: "image/png" | "image/jpeg";
}

function downscaleIfNeeded(img: DecodedImage, maxDim = 1600): DecodedImage {
  const longest = Math.max(img.width, img.height);
  if (longest <= maxDim) return img;

  const scale = maxDim / longest;
  const newW = Math.max(1, Math.round(img.width * scale));
  const newH = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(newW * newH * 4);

  for (let y = 0; y < newH; y++) {
    const sy = Math.min(img.height - 1, Math.floor(y / scale));
    for (let x = 0; x < newW; x++) {
      const sx = Math.min(img.width - 1, Math.floor(x / scale));
      const srcIdx = (sy * img.width + sx) * 4;
      const dstIdx = (y * newW + x) * 4;
      out[dstIdx] = img.data[srcIdx];
      out[dstIdx + 1] = img.data[srcIdx + 1];
      out[dstIdx + 2] = img.data[srcIdx + 2];
      out[dstIdx + 3] = img.data[srcIdx + 3];
    }
  }
  return { width: newW, height: newH, data: out, mimeType: img.mimeType };
}

export function decodeImageBuffer(buf: Buffer): DecodedImage {
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;

  if (isPng) {
    const png = PNG.sync.read(buf);
    return downscaleIfNeeded({
      width: png.width,
      height: png.height,
      data: new Uint8Array(png.data),
      mimeType: "image/png",
    });
  }

  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8;
  if (isJpeg) {
    const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
    return downscaleIfNeeded({
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
      mimeType: "image/jpeg",
    });
  }

  throw new Error("Unsupported image format. Provide a PNG or JPEG image.");
}

export function encodePng(img: DecodedImage): Buffer {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.from(img.data);
  return PNG.sync.write(png);
}

/**
 * Produces a contrast-stretched grayscale PNG (and optional inverted pass for
 * etched dark metal nameplates with light lettering) for secondary OCR passes.
 */
export function encodeContrastStretchedPng(img: DecodedImage, invert = false): Buffer {
  const { width, height, data } = img;
  const total = width * height;
  const luma = new Uint8Array(total);
  const hist = new Uint32Array(256);

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const y = Math.round(0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]);
    luma[i] = y;
    hist[y]++;
  }

  const lowTarget = total * 0.02;
  const highTarget = total * 0.98;
  let acc = 0;
  let minY = 0;
  let maxY = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowTarget) {
      minY = v;
      break;
    }
  }
  acc = 0;
  for (let v = 255; v >= 0; v--) {
    acc += hist[v];
    if (acc >= total - highTarget) {
      maxY = v;
      break;
    }
  }
  const span = Math.max(16, maxY - minY);

  const png = new PNG({ width, height });
  for (let i = 0; i < total; i++) {
    let val = Math.max(0, Math.min(255, Math.round(((luma[i] - minY) / span) * 255)));
    if (invert) val = 255 - val;
    const o = i * 4;
    png.data[o] = val;
    png.data[o + 1] = val;
    png.data[o + 2] = val;
    png.data[o + 3] = 255;
  }
  return PNG.sync.write(png);
}
