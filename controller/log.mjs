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
