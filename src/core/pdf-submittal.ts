import path from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { extractStructuredFields } from "../perception/field-parser.js";
import type { Submittal } from "./types.js";

const KNOWN_MANUFACTURERS = [
  "SCHNEIDER",
  "VERTIV",
  "EATON",
  "YORK",
  "TRANE",
  "CARRIER",
  "STULZ",
  "ABB",
  "SIEMENS",
  "CATERPILLAR",
  "CUMMINS",
  "LIEBERT",
];

async function extractWithGeminiPdf(
  pdfBuffer: Buffer,
  filename: string,
  apiKey: string
): Promise<string | null> {
  const model = process.env.SITELENS_GEMINI_MODEL ?? "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const prompt =
    `Extract the key submittal metadata and ratings from this vendor datasheet PDF (${filename}) as plain labeled lines:\n` +
    "SUBMITTAL_ID, TITLE, MANUFACTURER, MODEL, CATALOG_NO, REV, VOLTAGE, AMPERAGE, CAPACITY, PHASE, FREQUENCY, ENCLOSURE, FRONT_CLEARANCE_MM.\n" +
    "Only report values explicitly present in the PDF.";

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            { inline_data: { mime_type: "application/pdf", data: pdfBuffer.toString("base64") } },
          ],
        },
      ],
      generationConfig: { temperature: 0 },
    }),
  });
  if (!response.ok) return null;
  const json = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("\n") ?? null;
}

export async function extractSubmittalFromPdfBuffer(
  pdfBuffer: Buffer,
  opts: {
    filename: string;
    submittalIdOverride?: string;
    revisionOverride?: string;
    statusOverride?: Submittal["status"];
  }
): Promise<{ submittal: Submittal; extractedPageCount: number; mode: string }> {
  const pdf = await getDocumentProxy(new Uint8Array(pdfBuffer));
  const { totalPages, text } = await extractText(pdf, { mergePages: false });
  const pages = Array.isArray(text) ? text : [String(text ?? "")];
  let combinedText = pages.join("\n");
  let mode = "local_unpdf_deterministic";

  const preferred = process.env.SITELENS_VISION_PROVIDER?.toLowerCase();
  const geminiKey = process.env.GEMINI_API_KEY;
  if (
    preferred !== "local" &&
    geminiKey &&
    (preferred === "gemini" || combinedText.replace(/\s+/g, "").length < 40)
  ) {
    try {
      const vlmText = await extractWithGeminiPdf(pdfBuffer, opts.filename, geminiKey);
      if (vlmText) {
        combinedText = `${combinedText}\n${vlmText}`.trim();
        mode = "gemini_pdf_multimodal";
      }
    } catch {
      // keep local extracted text
    }
  }

  const parsed = extractStructuredFields(combinedText);
  const upper = combinedText.toUpperCase();

  const subIdMatch = upper.match(/\b(SUB-[A-Z0-9-]{2,14})\b/);
  const baseName = path.basename(opts.filename, path.extname(opts.filename));
  const submittalId = (
    opts.submittalIdOverride ||
    subIdMatch?.[1] ||
    `SUB-${baseName.toUpperCase().replace(/[^A-Z0-9]+/g, "-").slice(0, 12)}`
  ).toUpperCase();

  const manufacturer =
    KNOWN_MANUFACTURERS.find((m) => upper.includes(m)) ??
    (upper.match(/MANUFACTURER\s*[:=#]?\s*([A-Z0-9_-]{2,20})/)?.[1] || "UNKNOWN");

  const modelNumber =
    parsed.detectedModel ||
    parsed.detectedPartNumber ||
    upper.match(/\bMODEL\s*[:=#]?\s*([A-Z0-9._-]{3,24})/)?.[1] ||
    baseName.toUpperCase();

  const clearanceMatch = upper.match(
    /(?:FRONT\s*CLEARANCE|WORKING\s*CLEARANCE|MIN(?:IMUM)?\s*CLEARANCE)\s*[:=#]?\s*(\d{3,4})\s*MM/
  );
  if (clearanceMatch?.[1]) {
    parsed.detectedSpecs.frontClearanceMm = Number(clearanceMatch[1]);
  }

  // Locate best page containing electrical/mechanical specs or model number
  let bestPage = 1;
  for (let i = 0; i < pages.length; i++) {
    const pUp = pages[i].toUpperCase();
    if (
      pUp.includes(modelNumber.toUpperCase()) ||
      /\b\d{3,4}\s*V\b/.test(pUp) ||
      /\b\d{2,4}\s*A\b/.test(pUp)
    ) {
      bestPage = i + 1;
      break;
    }
  }

  const firstMeaningfulLine = combinedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 6 && l.length <= 90);

  const submittal: Submittal = {
    submittalId,
    title: firstMeaningfulLine || `${manufacturer} ${modelNumber} Datasheet`,
    revision: (opts.revisionOverride || parsed.detectedRevision || "A").toUpperCase(),
    status: opts.statusOverride || "approved",
    manufacturer,
    modelNumber,
    catalogCode: parsed.detectedPartNumber || modelNumber,
    specs: parsed.detectedSpecs,
    documentRef: opts.filename,
    page: bestPage,
  };

  return {
    submittal,
    extractedPageCount: totalPages,
    mode,
  };
}
