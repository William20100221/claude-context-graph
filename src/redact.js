/**
 * Secret masking, applied before any conversation text is stored or sent to the indexer.
 * Pattern-based, so it can miss things: that is why `/context-graph:off`, `:private` and `:forget`
 * exist too. Shared with universal-ai-memory (same author).
 */

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]'],
  [/\bsk-(?:proj-|ant-(?:api\d+-|oat\d+-)?)?[A-Za-z0-9_-]{16,}/g, '[redacted api key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted github token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted github token]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, '[redacted gitlab token]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted slack token]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted aws key]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[redacted google key]'],
  [/\bnpm_[A-Za-z0-9]{30,}/g, '[redacted npm token]'],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, '[redacted stripe key]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted jwt]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, 'Bearer [redacted]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{3,})@/gi, '$1[redacted]@'],
  [/\b((?:api[_-]?key|secret|token|passw(?:or)?d|pwd|access[_-]?key|client[_-]?secret|auth)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, '$1[redacted]']
]

export function redactSecrets(text) {
  let out = String(text ?? '')
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}
