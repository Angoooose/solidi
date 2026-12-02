/*
 * An identification as a link: /identify/<release>/<key>. The key holds the ranked matches, not
 * the photos (those stay in the browser, lib/sema/saved.ts), so the link opens without the model.
 *
 * Bytes: a format version, then per match its position in that release's index (2 bytes, so up
 * to 65,536 types) and its score in 1/255ths (1 byte). Twelve matches make 37 bytes, 50 characters
 * of base64url. Positions only mean something within one release, which the path names; a
 * release's files never change, so an old link keeps its meaning.
 */
export type KeyMatch = { at: number; score: number }

const VERSION = 1
/* Matches a key holds; the Identify page asks the model for this many. */
export const MAX_MATCHES = 12

export const RELEASE_PATTERN = /^\d{1,3}\.\d{1,3}$/

export function encodeKey(matches: KeyMatch[]): string {
  const list = matches.slice(0, MAX_MATCHES)
  const bytes = new Uint8Array(1 + 3 * list.length)
  bytes[0] = VERSION
  list.forEach((m, i) => {
    bytes[1 + 3 * i] = m.at >> 8
    bytes[2 + 3 * i] = m.at & 255
    bytes[3 + 3 * i] = Math.round(Math.min(1, Math.max(0, m.score)) * 255)
  })
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** The matches in a key, or null for a key this site didn't make. */
export function decodeKey(key: string): KeyMatch[] | null {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(key)) return null
  let raw: string
  try {
    raw = atob(key.replace(/-/g, "+").replace(/_/g, "/"))
  } catch {
    return null
  }
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0))
  const n = (bytes.length - 1) / 3
  if (bytes[0] !== VERSION || !Number.isInteger(n) || n < 1 || n > MAX_MATCHES) return null
  return Array.from({ length: n }, (_, i) => ({
    at: (bytes[1 + 3 * i] << 8) | bytes[2 + 3 * i],
    score: bytes[3 + 3 * i] / 255,
  }))
}
