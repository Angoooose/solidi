/*
 * The Sema release the Identify page uses: the browser model and index, published to R2 by
 * `npm run sema:publish` (scripts/sema.ts). Files under a release never change, so pointing the
 * site at a new release is a change to this line.
 */
export const SEMA_RELEASE = "1.0"
export const SEMA_ORIGIN = "https://assets.solidi.org/sema/"
export const SEMA_BASE = `${SEMA_ORIGIN}${SEMA_RELEASE}/`

/*
 * Below this top score the page says it is not sure. Not yet tuned: a correct match has scored
 * 0.28, so it needs the score spread of right and wrong answers on held-out coins.
 */
export const NOT_SURE = 0.3

/* What release.py writes as manifest.json, the parts the page reads. */
export type Manifest = {
  name: string
  release: string
  model: { name: string; file: string; backend: string; resolution: number; input: string; output: string }
  index: { types: number; data: string; layout: string }
  licence: { name: string; url: string; file: string }
  files: Record<string, { bytes: number; sha256: string }>
}
