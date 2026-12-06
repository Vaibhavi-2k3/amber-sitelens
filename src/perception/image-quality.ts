import type { ImageQualityMetrics } from "../core/types.js";
import { decodeImageBuffer, type DecodedImage } from "./image-decoder.js";

/**
 * Evaluates real pixel-level image quality on a PNG or JPEG buffer:
 * - Resolution adequacy
 * - Laplacian sharpness variance (catches motion blur / out-of-focus)
 * - Dark / underexposed ratio
 * - Saturated glare washout (regions blown out without local edge contrast)
 */
export function analyzeImageQuality(imageBuffer: Buffer): {
  image: DecodedImage;
  metrics: ImageQualityMetrics;
} {
  const image = decodeImageBuffer(imageBuffer);
  const { width, height, data } = image;

  const luma = new Float32Array(width * height);
  let sumLuma = 0;
  let darkCount = 0;
  let brightCount = 0;

  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    const y = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    luma[i] = y;
    sumLuma += y;
    if (y < 28) darkCount++;
    if (y > 248) brightCount++;
  }

  const totalPixels = width * height;
  const meanLuminance = sumLuma / totalPixels;
  const darkRatio = darkCount / totalPixels;

  const step = Math.max(1, Math.floor(Math.min(width, height) / 360));
  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  let washedOutBright = 0;

  for (let y = 1; y < height - 1; y += step) {
    for (let x = 1; x < width - 1; x += step) {
      const c = y * width + x;
      const lap =
        4 * luma[c] -
        luma[c - 1] -
        luma[c + 1] -
        luma[c - width] -
        luma[c + width];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount++;

      if (luma[c] > 246 && Math.abs(lap) < 8) {
        washedOutBright++;
      }
    }
  }

  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const blurVariance =
    lapCount > 0 ? Math.max(0, lapSqSum / lapCount - lapMean * lapMean) : 0;
  const glareRatio = lapCount > 0 ? washedOutBright / lapCount : brightCount / totalPixels;

  const issues: string[] = [];
  if (width < 320 || height < 200) {
    issues.push(`Low resolution (${width}x${height}px); move closer to tag.`);
  }
  if (blurVariance < 95) {
    issues.push(
      `Image appears blurred or low-detail (sharpness variance=${blurVariance.toFixed(1)}).`
    );
  }
  if (darkRatio > 0.68 && meanLuminance < 48) {
    issues.push(
      `Underexposed/dark frame (mean luminance=${meanLuminance.toFixed(1)}).`
    );
  }
  if (glareRatio > 0.88 && blurVariance < 220) {
    issues.push(
      `Heavy glare/washout obscuring text details (washed-out ratio=${(glareRatio * 100).toFixed(0)}%).`
    );
  }

  const sharpnessScore = Math.min(1, blurVariance / 420);
  const exposureScore =
    darkRatio > 0.68 && meanLuminance < 48
      ? Math.max(0.1, meanLuminance / 70)
      : glareRatio > 0.88 && blurVariance < 220
        ? Math.max(0.15, 1 - (glareRatio - 0.6))
        : 1.0;
  const resScore = width >= 320 && height >= 200 ? 1.0 : 0.45;

  const qualityScore = Number(
    Math.min(1, Math.max(0.05, 0.55 * sharpnessScore + 0.35 * exposureScore + 0.1 * resScore)).toFixed(3)
  );
  const passed = issues.length === 0 && qualityScore >= 0.45;

  return {
    image,
    metrics: {
      width,
      height,
      blurVariance: Number(blurVariance.toFixed(2)),
      glareRatio: Number(glareRatio.toFixed(3)),
      darkRatio: Number(darkRatio.toFixed(3)),
      meanLuminance: Number(meanLuminance.toFixed(2)),
      qualityScore,
      passed,
      issues,
    },
  };
}
