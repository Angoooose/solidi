/*
 * The Identify page's worker: everything slow happens here, off the page's thread. It crops each
 * photo to the coin (lib/sema/crop.ts), downloads the Sema release once, runs the model on the
 * crops and searches the index (lib/sema/search.ts). Photos never leave the browser.
 *
 * The model runs on WebAssembly, one thread: WebGPU gives wrong vectors for the small model, and
 * threads need cross-origin isolation the site doesn't have.
 */
import * as ort from "onnxruntime-web/wasm"
import { findCoin, square } from "./crop"
import { identify, readIndex, type Index, type Layout } from "./search"
import type { Manifest } from "./release"
import type { FromWorker, ToWorker } from "./client"

const MEAN = [0.485, 0.456, 0.406]
const STD = [0.229, 0.224, 0.225]
/* The crop the page shows, larger than the model's input. */
const SHOWN = 640

ort.env.wasm.numThreads = 1

let session: ort.InferenceSession | null = null
let index: Index | null = null
let loading: Promise<void> | null = null

/* Each photo's crop at the model's size, and its vector once the model has run on it. */
const photos = new Map<string, { pixels: Float32Array; size: number; vector?: Float32Array }>()

const post = (message: FromWorker) => self.postMessage(message)

/* A file's bytes, reporting each chunk as it arrives. */
async function download(url: string, onChunk: (bytes: number) => void): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok || !response.body) throw new Error(`${url}: ${response.status}`)
  const chunks: Uint8Array[] = []
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    onChunk(value.byteLength)
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

async function load(base: string, manifest: Manifest) {
  const names = [manifest.model.file, manifest.index.data, manifest.index.layout]
  const total = names.reduce((n, name) => n + (manifest.files[name]?.bytes ?? 0), 0)
  let loaded = 0
  const tick = (bytes: number) => {
    loaded += bytes
    post({ kind: "progress", loaded, total })
  }
  const [model, data, layout] = await Promise.all(names.map((name) => download(base + name, tick)))
  index = readIndex(JSON.parse(new TextDecoder().decode(layout)) as Layout, data.buffer as ArrayBuffer)
  session = await ort.InferenceSession.create(model, { executionProviders: [manifest.model.backend] })
}

function pixels(square: OffscreenCanvas, size: number): Float32Array {
  const rgba = square.getContext("2d")!.getImageData(0, 0, size, size).data
  const out = new Float32Array(3 * size * size)
  for (let i = 0; i < size * size; i++)
    for (let c = 0; c < 3; c++) out[c * size * size + i] = (rgba[4 * i + c] / 255 - MEAN[c]) / STD[c]
  return out
}

/* `size`: the model's input (manifest.model.resolution). */
async function addPhoto(id: string, file: Blob, size: number) {
  let picture: ImageBitmap
  try {
    picture = await createImageBitmap(file, { imageOrientation: "from-image" })
  } catch {
    const heic = /hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test((file as File).name ?? "")
    return post({ kind: "photo-error", id, reason: heic ? "heic" : "unreadable" })
  }
  const found = findCoin(picture)
  photos.set(id, { pixels: pixels(square(picture, found, size), size), size })
  const shown = await square(picture, found, SHOWN).convertToBlob({ type: "image/jpeg", quality: 0.9 })
  picture.close()
  post({ kind: "photo", id, crop: shown, found: !!found.box })
}

async function vector(id: string): Promise<Float32Array> {
  const photo = photos.get(id)
  if (!photo) throw new Error(`no photo ${id}`)
  if (!photo.vector) {
    const out = await session!.run({ pixels: new ort.Tensor("float32", photo.pixels, [1, 3, photo.size, photo.size]) })
    photo.vector = out.vector.data as Float32Array
  }
  return photo.vector
}

self.onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  try {
    if (data.kind === "load") {
      loading ??= load(data.base, data.manifest).catch((error) => {
        loading = null
        throw error
      })
      await loading
      post({ kind: "ready" })
    } else if (data.kind === "photo") {
      await addPhoto(data.id, data.file, data.size)
    } else if (data.kind === "forget") {
      photos.delete(data.id)
    } else if (data.kind === "identify") {
      if (!loading) throw new Error("not loaded")
      await loading
      const vectors = []
      for (const id of data.ids) vectors.push(await vector(id))
      post({ kind: "result", ...identify(index!, vectors, data.n) })
    }
  } catch (error) {
    post({ kind: "error", during: data.kind, message: error instanceof Error ? error.message : String(error) })
  }
}
