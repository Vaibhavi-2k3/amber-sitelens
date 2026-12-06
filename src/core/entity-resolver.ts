import type { IndexedDrawingTarget, IndexedPoLine, ProjectStore } from "./project-store.js";
import type { Citation, EquipmentSpecs, Submittal } from "./types.js";

export interface ResolutionQuery {
  tag?: string;
  model?: string;
  partNumber?: string;
  rawText?: string;
  specs?: Partial<EquipmentSpecs>;
}

export interface EntityCandidate {
  itemTag: string;
  score: number;
  reasons: string[];
  poLine?: IndexedPoLine;
  submittal?: Submittal;
  drawingTarget?: IndexedDrawingTarget;
  citations: Citation[];
}

export interface EntityResolutionResult {
  status: "matched" | "ambiguous" | "unmatched";
  best?: EntityCandidate;
  candidates: EntityCandidate[];
  matchMargin: number;
}

export function normalizeCode(value?: string): string {
  if (!value) return "";
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function tokenize(value?: string): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .filter((t) => t.length >= 2)
  );
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr.push(Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost));
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function stringSimilarity(a: string, b: string): number {
  const na = normalizeCode(a);
  const nb = normalizeCode(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const maxLen = Math.max(na.length, nb.length);
  return Math.max(0, 1 - levenshtein(na, nb) / maxLen);
}

export function resolveProjectEntity(
  store: ProjectStore,
  query: ResolutionQuery
): EntityResolutionResult {
  const qTagNorm = normalizeCode(query.tag);
  const qModelNorm = normalizeCode(query.model);
  const qPartNorm = normalizeCode(query.partNumber);
  const qTokens = tokenize(
    [query.tag, query.model, query.partNumber, query.rawText, query.specs?.voltage, query.specs?.capacity]
      .filter(Boolean)
      .join(" ")
  );
  const qRawNorm = normalizeCode(query.rawText);

  const candidatesByTag = new Map<string, EntityCandidate>();

  const ensureCandidate = (tag: string): EntityCandidate => {
    const key = tag.toUpperCase();
    let existing = candidatesByTag.get(key);
    if (!existing) {
      existing = {
        itemTag: tag,
        score: 0,
        reasons: [],
        citations: [],
      };
      candidatesByTag.set(key, existing);
    }
    return existing;
  };

  for (const indexedPo of store.poLines) {
    const tag = indexedPo.line.itemTag;
    const sub = store.getSubmittal(indexedPo.line.submittalId);
    const drawTarget = store.drawingTargets.find(
      (d) => normalizeCode(d.tag) === normalizeCode(tag)
    );
    const cand = ensureCandidate(tag);
    cand.poLine = indexedPo;
    cand.submittal = sub;
    cand.drawingTarget = drawTarget;
    cand.citations.push({
      sourceType: "po",
      document: indexedPo.document,
      locator: indexedPo.locator,
      snippet: `${indexedPo.line.manufacturer} ${indexedPo.line.partNumber} (${indexedPo.line.description}) -> ${indexedPo.line.targetZoneId}`,
    });
    if (sub) {
      cand.citations.push({
        sourceType: "submittal",
        document: sub.documentRef,
        locator: `${sub.submittalId} Rev ${sub.revision}, p.${sub.page}`,
        snippet: `${sub.manufacturer} ${sub.modelNumber} (${sub.status})`,
      });
    }
    if (drawTarget) {
      cand.citations.push({
        sourceType: "drawing",
        document: drawTarget.document,
        locator: drawTarget.locator,
        snippet: `Expected tag ${drawTarget.tag} in ${drawTarget.zone.roomName}`,
      });
    }
  }

  for (const drawTarget of store.drawingTargets) {
    const cand = ensureCandidate(drawTarget.tag);
    if (!cand.drawingTarget) {
      cand.drawingTarget = drawTarget;
      cand.citations.push({
        sourceType: "drawing",
        document: drawTarget.document,
        locator: drawTarget.locator,
        snippet: `Expected tag ${drawTarget.tag} in ${drawTarget.zone.roomName}`,
      });
    }
  }

  const scored: EntityCandidate[] = [];

  for (const cand of candidatesByTag.values()) {
    let score = 0;
    const reasons: string[] = [];
    const tagNorm = normalizeCode(cand.itemTag);
    const partNorm = normalizeCode(cand.poLine?.line.partNumber);
    const modelNorm = normalizeCode(cand.submittal?.modelNumber);
    const catalogNorm = normalizeCode(cand.submittal?.catalogCode);

    // 1. Direct or fuzzy tag matching
    if (qTagNorm) {
      if (qTagNorm === tagNorm) {
        score += 0.62;
        reasons.push(`Exact item tag match (${cand.itemTag})`);
      } else {
        const sim = stringSimilarity(qTagNorm, tagNorm);
        if (sim >= 0.68) {
          const pts = 0.45 * sim;
          score += pts;
          reasons.push(`Fuzzy item tag match (${cand.itemTag}, sim=${sim.toFixed(2)})`);
        }
      }
    } else if (qRawNorm && tagNorm && qRawNorm.includes(tagNorm)) {
      score += 0.52;
      reasons.push(`Tag ${cand.itemTag} found in extracted field text`);
    }

    // 2. Part number / catalog / model matching (multiple units can share the same model!)
    const modelMatchesQuery =
      (qPartNorm && (qPartNorm === partNorm || qPartNorm === catalogNorm)) ||
      (qModelNorm && (qModelNorm === modelNorm || qModelNorm === partNorm || qModelNorm === catalogNorm));

    if (modelMatchesQuery) {
      score += 0.34;
      reasons.push(
        `Exact part/model match (${cand.poLine?.line.partNumber ?? cand.submittal?.modelNumber})`
      );
    } else {
      const candCodes = [partNorm, modelNorm, catalogNorm].filter(Boolean);
      const qCodes = [qPartNorm, qModelNorm].filter(Boolean);
      let bestCodeSim = 0;
      for (const qc of qCodes) {
        for (const cc of candCodes) {
          bestCodeSim = Math.max(bestCodeSim, stringSimilarity(qc, cc));
        }
      }
      if (bestCodeSim >= 0.72) {
        score += 0.24 * bestCodeSim;
        reasons.push(`Partial part/model match (sim=${bestCodeSim.toFixed(2)})`);
      } else if (qRawNorm) {
        for (const cc of candCodes) {
          if (cc.length >= 5 && qRawNorm.includes(cc)) {
            score += 0.3;
            reasons.push(`Part/model code ${cc} found in text`);
            break;
          }
        }
      }
    }

    // 3. Token overlap across description, manufacturer, and ratings
    const candCorpus = [
      cand.itemTag,
      cand.poLine?.line.manufacturer,
      cand.poLine?.line.description,
      cand.poLine?.line.partNumber,
      cand.submittal?.modelNumber,
      cand.submittal?.specs.voltage,
      cand.submittal?.specs.amperage,
      cand.submittal?.specs.capacity,
    ]
      .filter(Boolean)
      .join(" ");
    const candTokens = tokenize(candCorpus);
    let overlap = 0;
    for (const t of qTokens) {
      if (candTokens.has(t)) overlap++;
    }
    if (qTokens.size > 0 && overlap > 0) {
      const tokenScore = Math.min(0.2, (overlap / Math.max(4, candTokens.size * 0.5)) * 0.2);
      score += tokenScore;
      reasons.push(`Token overlap (${overlap} matching domain tokens)`);
    }

    cand.score = Number(Math.min(1, score).toFixed(4));
    cand.reasons = reasons;
    if (cand.score > 0.1) {
      scored.push(cand);
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const top1 = scored[0];
  const top2 = scored[1];
  const matchMargin = top1 ? Number((top1.score - (top2?.score ?? 0)).toFixed(4)) : 0;

  if (!top1 || top1.score < 0.48) {
    return {
      status: "unmatched",
      candidates: scored.slice(0, 5),
      matchMargin,
    };
  }

  // Flag ambiguity if top-2 are close (e.g., two identical models on floors 3 and 4 without a readable tag)
  if (top2 && matchMargin < 0.12 && top2.score >= 0.35) {
    return {
      status: "ambiguous",
      best: top1,
      candidates: scored.slice(0, 5),
      matchMargin,
    };
  }

  return {
    status: "matched",
    best: top1,
    candidates: scored.slice(0, 5),
    matchMargin,
  };
}
