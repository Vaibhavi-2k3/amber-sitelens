import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createWorker, type Worker } from "tesseract.js";
import type { ParsedFieldEvidence } from "../core/types.js";
import { extractStructuredFields } from "./field-parser.js";
import { encodeContrastStretchedPng, encodePng } from "./image-decoder.js";
import { analyzeImageQuality } from "./image-quality.js";
import { extractQrCodesFromImage } from "./qr-reader.js";

const require = createRequire(import.meta.url);
const engData = require("@tesseract.js-data/eng") as { langPath: string; gzip: boolean };

let ocrWorkerPromise: Promise<Worker> | null = null;

async function getOcrWorker(): Promise<Worker> {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = createWorker("eng", 1, {
      langPath: engData.langPath,
      gzip: engData.gzip,
      cacheMethod: "none",
    });
  }
  return ocrWorkerPromise;
}

export async function shutdownOcrWorker(): Promise<void> {
  if (ocrWorkerPromise) {
    const worker = await ocrWorkerPromise;
    await worker.terminate();
    ocrWorkerPromise = null;
  }
}

export interface PerceptionInput {
  imagePath?: string;
  imageBase64?: string;
  observedTextHint?: string;
  declaredZoneHint?: string;
}

function loadImageBuffer(input: PerceptionInput): Buffer | null {
  if (input.imageBase64) {
    const clean = input.imageBase64.replace(/^data:image\/[\w+.-]+;base64,/i, "");
    return Buffer.from(clean, "base64");
  }
  if (input.imagePath) {
    const resolved = path.resolve(input.imagePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Site evidence image not found: ${resolved}`);
    }
    return fs.readFileSync(resolved);
  }
  return null;
}

async function runGeminiVision(
  imageBuffer: Buffer,
  mimeType: "image/png" | "image/jpeg",
  apiKey: string
): Promise<{ text: string; model: string; costUsd: number }> {
  const model = process.env.SITELENS_GEMINI_MODEL ?? "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const prompt =
    "You are reading a real construction site equipment nameplate, crate label, or packing slip. " +
    "Transcribe ALL visible text verbatim including TAG, MODEL, PART/CAT NO, SERIAL NO, REV, VOLTAGE, AMPERAGE, CAPACITY, PHASE, FREQUENCY, ZONE, and any visible physical damage. " +
    "Do not guess obscured characters; mark unreadable text as [UNREADABLE]. Return plain text lines.";

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: mimeType,
                data: imageBuffer.toString("base64"),
              },
            },
          ],
        },
      ],
      generationConfig: { temperature: 0 },
    }),
  });

  if (!response.ok) {
    throw new Error(`Gemini Vision API error: ${response.status} ${response.statusText}`);
  }
  const json = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text =
    json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("\n") ?? "";
  return { text, model, costUsd: 0.0004 };
}

async function runOpenAiVision(
  imageBuffer: Buffer,
  mimeType: "image/png" | "image/jpeg",
  apiKey: string
): Promise<{ text: string; model: string; costUsd: number }> {
  const model = process.env.SITELENS_OPENAI_MODEL ?? "gpt-4.1-mini";
  const baseUrl = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Transcribe ALL visible text on this construction site nameplate, crate, or packing slip verbatim (TAG, MODEL, PART NO, SERIAL, REV, electrical/mechanical ratings, zone, and any visible crate damage). Mark unreadable text as [UNREADABLE].",
            },
            {
              type: "image_url",
              image_url: { url: `data:${mimeType};base64,${imageBuffer.toString("base64")}` },
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`OpenAI Vision API error: ${response.status} ${response.statusText}`);
  }
  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content ?? "";
  return { text, model, costUsd: 0.0008 };
}

async function runLocalOcrWithContrastRetry(
  qcImage: ReturnType<typeof analyzeImageQuality>["image"],
  originalBuffer: Buffer
): Promise<string> {
  const worker = await getOcrWorker();
  // Always feed PNG to tesseract (normalized/downscaled if huge JPEG)
  const primaryBuf =
    qcImage.mimeType === "image/png" ? originalBuffer : encodePng(qcImage);
  const ocr1 = await worker.recognize(primaryBuf);
  const text1 = ocr1.data.text.trim();

  // If sparse output on real low-contrast nameplate, retry with contrast-stretched grayscale
  const compactLen = text1.replace(/\s+/g, "").length;
  if (compactLen < 18) {
    const stretchedBuf = encodeContrastStretchedPng(qcImage);
    const ocr2 = await worker.recognize(stretchedBuf);
    const text2 = ocr2.data.text.trim();
    if (text2.replace(/\s+/g, "").length > compactLen) {
      return [text1, text2].filter(Boolean).join("\n");
    }
  }
  return text1;
}

/**
 * Unified perception runner:
 * 1) Decodes PNG or JPEG, runs pixel quality gate + QR decoder
 * 2) Runs Gemini VLM / OpenAI VLM if configured, otherwise local Tesseract OCR (+ contrast retry)
 * 3) Extracts structured engineering fields (never fabricating missing values)
 */
export async function perceiveFieldImage(
  input: PerceptionInput
): Promise<ParsedFieldEvidence> {
  const started = Date.now();
  const rawBuffer = loadImageBuffer(input);

  const rawTextParts: string[] = [];
  let qrPayloads: string[] = [];
  let imageQuality;
  let providerUsed: ParsedFieldEvidence["providerUsed"] = "local_ocr_deterministic";
  let visionModel = "tesseract.js-v6 (eng) + jsQR + Laplacian-QC";
  let estimatedCostUsd = 0;

  if (rawBuffer) {
    const qc = analyzeImageQuality(rawBuffer);
    imageQuality = qc.metrics;
    qrPayloads = extractQrCodesFromImage(qc.image);

    const preferred = process.env.SITELENS_VISION_PROVIDER?.toLowerCase();
    const geminiKey = process.env.GEMINI_API_KEY;
    const openaiKey = process.env.OPENAI_API_KEY;

    if (preferred !== "local" && geminiKey && (preferred === "gemini" || !preferred)) {
      try {
        const res = await runGeminiVision(rawBuffer, qc.image.mimeType, geminiKey);
        rawTextParts.push(res.text);
        providerUsed = "gemini_vlm";
        visionModel = `${res.model} + jsQR + Laplacian-QC`;
        estimatedCostUsd = res.costUsd;
      } catch {
        rawTextParts.push(await runLocalOcrWithContrastRetry(qc.image, rawBuffer));
      }
    } else if (preferred !== "local" && openaiKey && (preferred === "openai" || !preferred)) {
      try {
        const res = await runOpenAiVision(rawBuffer, qc.image.mimeType, openaiKey);
        rawTextParts.push(res.text);
        providerUsed = "openai_vlm";
        visionModel = `${res.model} + jsQR + Laplacian-QC`;
        estimatedCostUsd = res.costUsd;
      } catch {
        rawTextParts.push(await runLocalOcrWithContrastRetry(qc.image, rawBuffer));
      }
    } else {
      rawTextParts.push(await runLocalOcrWithContrastRetry(qc.image, rawBuffer));
    }
  }

  if (input.observedTextHint?.trim()) {
    rawTextParts.push(input.observedTextHint.trim());
  }

  const rawText = rawTextParts.join("\n").trim();
  const extracted = extractStructuredFields(rawText, qrPayloads);

  if (!extracted.detectedZoneHint && input.declaredZoneHint) {
    extracted.detectedZoneHint = input.declaredZoneHint.trim().toUpperCase();
  }

  return {
    rawText,
    qrPayloads,
    ...extracted,
    imageQuality,
    providerUsed,
    visionModel,
    estimatedCostUsd,
    perceptionLatencyMs: Date.now() - started,
  };
}
