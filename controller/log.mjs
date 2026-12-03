// Public workflow logs are readable by anyone. Everything printed goes through here:
// an allowlist of keys, short values, and redaction of paths and token-like strings.
const KEYS = new Set(['event', 'phase', 'sha', 'ok', 'reason', 'dryRun', 'host', 'check']);
export function sanitize(value, max = 160) {
  return String(value ?? '')
    .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/[A-Za-z]:\\[^\s"']*/g, '<path>')
    .replace(/(?:\/[\w.@-]+){2,}/g, '<path>')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '<redacted>')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, max);
}
export function logLine(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!KEYS.has(key)) continue; // unknown keys are dropped, never printed
    out[key] = typeof value === 'boolean' || typeof value === 'number' ? value
      : key === 'sha' && /^[a-f0-9]{40}$/.test(value) ? value : sanitize(value);
  }
  return JSON.stringify(out);
}
export const log = (fields, write = line => console.log(line)) => write(logLine(fields));
// Only these lines of Wrangler output may reach a public log.
export const WRANGLER_ALLOWED = /^(Total Upload:|Uploaded |Deployed |Current Version ID:)/;
export function wranglerSummary(text) {
  return String(text || '').split(/\r?\n/).map(line => line.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(line => WRANGLER_ALLOWED.test(line)).map(line => sanitize(line, 120));
}
// Messages thrown by the source's own policy code are shown only when they start with a known, value-free
// phrase, and only up to the first colon (some append a file name). Anything else, such as a parser
// message that may quote input, becomes a fixed code.
export const SAFE_PREFIXES = ['Financial deployment hold', 'First staging pilot', 'Single-maintainer staging exception', 'Protected environment', 'Protected deployment',
  'Fresh migration', 'Fresh staging acceptance', 'Candidate must', 'Only verified', 'Explicit release', 'Missing ', 'Cross-environment ', 'Release checksum mismatch',
  'Release source mismatch', 'Release file inventory mismatch', 'Release evidence mismatch', 'Fixture or credential in release artifact', 'Placeholder infrastructure',
  'Every operational release flag', 'Reviewed integrated financial fix', 'Choose an explicit environment', 'Unknown explicit Workers', 'The internal password KDF', 'The password KDF'];
export function publicReason(error) {
  const message = String(error?.message ?? '');
  if (error instanceof SyntaxError) return 'input.invalid_json';
  const prefix = SAFE_PREFIXES.find(p => message.startsWith(p));
  return prefix ? sanitize(message.split(':')[0], 120) : 'policy.error.' + String(error?.name || 'Error').replace(/[^A-Za-z]/g, '').slice(0, 24);
}
// Reasons that come back from the sandbox are never printed as received: private code could encode data in
// them. They are mapped to this fixed vocabulary; anything else becomes 'child.reason'.
export const CHILD_CODES = Object.freeze(['sandbox.uid', 'sandbox.network', 'sandbox.environment', 'sandbox.unreadable', 'release.flags', 'pilot.required', 'financial.ancestry',
  'infra.placeholder', 'exception.json', 'input.invalid_json', 'policy.error.TypeError', 'policy.error.Error', 'policy.error.RangeError', 'policy.error.ReferenceError']);
export function canonicalReason(reason) {
  const text = String(reason ?? '');
  if (CHILD_CODES.includes(text)) return text;
  return SAFE_PREFIXES.find(prefix => text.startsWith(prefix)) ?? 'child.reason';
}
