/*
 * Every published Sema release, newest first, for the Models page. A release never changes once
 * published, so its facts are copied here rather than fetched: the numbers are from its
 * manifest.json on R2 (graded, index.types, files) and the rest from its model card on Hugging Face.
 */
import { SEMA_RELEASE } from "@/lib/sema/release"

export const SEMA_HUB = "https://huggingface.co/solidiorg/sema"

export type SemaRelease = {
  release: string
  /** When it was published to R2, ISO date in Pacific time (1.0: 30 Nov, 22:27 PST). */
  date: string
  /** What changed, for the releases table. */
  notes: string
  /** Types in the search index. */
  types: number
  graded: { queries: number; collections: number; typeTop1: number; typeTop10: number; designTop10: number }
  training: { coins: number; collections: number }
  /** Bytes the browser downloads once: the model, index.bin and index.json. */
  download: number
  small: { backbone: string; resolution: number; bytes: number }
  /** Small's bytes are its browser file (int8 ONNX); Base's its safetensors weights, as released. */
  base: { backbone: string; resolution: number; bytes: number }
  licence: { name: string; url: string }
}

export const SEMA_RELEASES: SemaRelease[] = [
  {
    release: "1.0",
    date: "2026-11-30",
    notes: "First release",
    types: 28137,
    graded: { queries: 5770, collections: 9, typeTop1: 0.5285961871750433, typeTop10: 0.8365684575389948, designTop10: 0.9253032928942808 },
    training: { coins: 150900, collections: 31 },
    download: 22723903 + 3863680 + 639116,
    small: { backbone: "vit_small_patch14_reg4_dinov2", resolution: 224, bytes: 22723903 },
    base: { backbone: "vit_base_patch14_reg4_dinov2", resolution: 336, bytes: 343908216 },
    licence: { name: "CC BY-NC-SA 4.0", url: "https://creativecommons.org/licenses/by-nc-sa/4.0/" },
  },
]

/** The release the Identify page runs. */
export const currentSema = (): SemaRelease => {
  const r = SEMA_RELEASES.find((s) => s.release === SEMA_RELEASE)
  if (!r) throw new Error(`Sema ${SEMA_RELEASE} isn't listed in SEMA_RELEASES`)
  return r
}
