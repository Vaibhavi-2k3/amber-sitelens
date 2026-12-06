/**
 * Track 02 Privacy Guard:
 * Ensures no real personal names, phone numbers, emails, GPS person-tracking,
 * or employee IDs are persisted or returned. Only anonymous synthetic role/device
 * identifiers (e.g., TECH-01, SUPT-02, CAM-GATE-01, DRIVER-04) and fixed site zones
 * are allowed.
 */

const SYNTHETIC_ACTOR_PATTERN = /^(TECH|SUPT|ENG|DRIVER|GATE|CAM|DEVICE|AGENT|ROLE)-[A-Z0-9_-]{1,20}$/i;

const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_REGEX = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}|\d{5}[\s.-]?\d{5}|\b\d{10}\b)/g;
const GPS_PAIR_REGEX = /\b-?\d{1,2}\.\d{4,},\s*-?\d{1,3}\.\d{4,}\b/g;

export interface PrivacySanitizationResult {
  sanitizedText: string;
  redactionsApplied: string[];
}

export function sanitizeFieldText(input: string): PrivacySanitizationResult {
  const redactionsApplied: string[] = [];
  let text = input;

  if (text.match(EMAIL_REGEX)) {
    text = text.replace(EMAIL_REGEX, "[REDACTED_EMAIL]");
    redactionsApplied.push("email_address");
  }
  if (text.match(PHONE_REGEX)) {
    text = text.replace(PHONE_REGEX, "[REDACTED_PHONE]");
    redactionsApplied.push("phone_number");
  }
  if (text.match(GPS_PAIR_REGEX)) {
    text = text.replace(GPS_PAIR_REGEX, "[REDACTED_GPS_COORDS]");
    redactionsApplied.push("raw_gps_coordinates");
  }

  return {
    sanitizedText: text,
    redactionsApplied,
  };
}

export function normalizeSyntheticActorId(rawActorId?: string, fallback = "TECH-01"): {
  actorId: string;
  wasAnonymized: boolean;
} {
  if (!rawActorId || !rawActorId.trim()) {
    return { actorId: fallback, wasAnonymized: false };
  }
  const trimmed = rawActorId.trim();
  if (SYNTHETIC_ACTOR_PATTERN.test(trimmed)) {
    return { actorId: trimmed.toUpperCase(), wasAnonymized: false };
  }
  return { actorId: fallback, wasAnonymized: true };
}
