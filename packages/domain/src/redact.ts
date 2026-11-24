import { redactForAudit } from './audit';

/**
 * Evidence scrubbing for the agent report path.
 *
 * The audit trail has its own redaction (`redactForAudit`) and it is a *key-name* filter: it
 * replaces the value sitting under `token`, `secret`, `authorization` and so on. That is enough
 * for the audit rows it was written for, and it stays exactly as it is — but it is not enough for
 * evidence, because evidence is raw text. An agent pastes the tool input and the platform's answer
 * verbatim, so credentials arrive where no key name gives them away: inside a `detail` string,
 * inside an upstream error message, inside a URL. A key-name filter walks straight past all of it.
 *
 * So this module composes a second, stricter layer on top of it, in that order:
 *
 *   1. `redactForAudit`  — keys that name a credential (`token`, `password`, …).
 *   2. value scanning    — the *shapes* credentials have, wherever they appear in any string.
 *
 * Order matters for a second reason too: `prepareEvidence` redacts *before* it truncates. Doing it
 * the other way round would let a secret land in the kept prefix by accident.
 */

const REDACTED = '[redacted]';

/**
 * Shapes a credential actually has in free text. Deliberately narrow: a false positive costs an
 * agent's evidence, and a rule loose enough to hit ordinary prose ("这个 token 的 scope 里…") makes
 * every report useless.
 */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  // "Authorization: Bearer <token>" — the most common way a credential is quoted back at us.
  /Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  // A JWT on its own, outside any Bearer header.
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // A PEM private key block, newlines and all.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Provider-prefixed keys: sk-ant-…, ghp_…, glpat-…, xoxb-… and friends.
  /\b(?:sk|pk|rk|ghp|glpat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/g,
  // This platform's own MCP token.
  /\blh_mcp_[A-Za-z0-9]{16,}/g,
  // A bare long hex run — 32 hex characters or more, the shape a raw key or digest takes.
  /\b[0-9a-f]{32,}\b/gi,
];

/** Apply every shape rule to one string. Returns the same string when nothing matched. */
function redactSecretShapes(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/**
 * Walk the structure and run every string through the shape rules.
 *
 * `redacted` means "something was replaced", not "this was scanned" — the caller decides whether
 * to tell a human about it, and "we looked at it" is not worth saying.
 */
function scanValue(value: unknown, state: { redacted: boolean }): unknown {
  if (typeof value === 'string') {
    const scanned = redactSecretShapes(value);
    if (scanned !== value) state.redacted = true;
    return scanned;
  }
  if (Array.isArray(value)) return value.map((item) => scanValue(item, state));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scanValue(child, state);
    }
    return out;
  }
  return value;
}

/**
 * Scrub a value that is about to be stored as evidence: key-name redaction first, then the shape
 * rules on every surviving string.
 */
export function scanForSecrets(value: unknown): { value: unknown; redacted: boolean } {
  const state = { redacted: false };
  const scanned = scanValue(redactForAudit(value), state);
  return { value: scanned, redacted: state.redacted };
}

/**
 * Scrub evidence and keep it inside a byte budget.
 *
 * Evidence has to be able to describe a 20 000-byte payload without the report itself becoming
 * 20 000 bytes, and the MCP transport has its own 4 MB ceiling behind this. Over-sized evidence is
 * therefore not dropped — dropping it would leave a report saying "it failed" with nothing to
 * reproduce it — but replaced by a marker that keeps the size and a prefix.
 *
 * The prefix is cut on a byte boundary, so it can land mid-character; decoding the bytes as UTF-8
 * turns a split multi-byte character into a replacement character instead of corrupting the JSON.
 */
export function prepareEvidence(
  value: unknown,
  maxBytes = 4096,
): { value: unknown; redacted: boolean; truncated: boolean } {
  const scanned = scanForSecrets(value);
  const serialized = JSON.stringify(scanned.value) ?? '';
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= maxBytes) {
    return { value: scanned.value, redacted: scanned.redacted, truncated: false };
  }
  return {
    value: truncatedMarker(serialized, bytes, maxBytes),
    redacted: scanned.redacted,
    truncated: true,
  };
}

/** The first `bytes` bytes of `text`, decoded as UTF-8. */
function takeBytes(text: string, bytes: number): string {
  return Buffer.from(text, 'utf8').subarray(0, bytes).toString('utf8');
}

/**
 * The marker that stands in for over-sized evidence, sized so it still fits once it is serialized.
 *
 * A preview is a piece of JSON text, so the caller serializing the marker escapes it a *second*
 * time: quotes and backslashes double, and a payload dense in either one comes out at nearly twice
 * the budget. Slicing `maxBytes` off the front and trusting that number was therefore wrong — the
 * budget has to cover the escaped form, which is what whoever stores the report will actually write.
 *
 * So the cut is measured rather than assumed: start at the budget, serialize the marker, and shrink
 * by the overflow ratio until it fits. Chosen over a flat worst-case cut (a sixth of the budget,
 * say) because a preview is the part that makes a report reproducible, and the flat cut would throw
 * away most of it even for payloads that escape to nothing. Re-measuring every round also means the
 * bound holds for inputs nobody pictured, instead of for the shapes with a known escape ratio.
 *
 * The loop always shrinks by at least a byte, so it terminates; it only gives up at an empty
 * preview, below which the marker's own ~40 bytes of keys are what a caller asked for by passing a
 * `maxBytes` that small.
 */
function truncatedMarker(serialized: string, bytes: number, maxBytes: number): Record<string, unknown> {
  let keep = maxBytes;
  for (;;) {
    const marker = { truncated: true, bytes, preview: takeBytes(serialized, keep) };
    const size = Buffer.byteLength(JSON.stringify(marker), 'utf8');
    if (size <= maxBytes || keep === 0) return marker;
    const scaled = Math.floor((keep * maxBytes) / size);
    keep = Math.max(0, Math.min(scaled, keep - 1));
  }
}
