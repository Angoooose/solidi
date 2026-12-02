/*
 * The page's side of the Identify worker (lib/sema/worker.ts): one worker per page, made on first
 * use, with promises for each request and a listener for download progress.
 */
import { SEMA_BASE, type Manifest } from "./release"
import type { Match, Side } from "./search"

export type ToWorker =
  | { kind: "load"; base: string; manifest: Manifest }
  | { kind: "photo"; id: string; file: Blob; size: number }
  | { kind: "forget"; id: string }
  | { kind: "identify"; ids: string[]; n: number }

export type FromWorker =
  | { kind: "progress"; loaded: number; total: number }
  | { kind: "ready" }
  | { kind: "photo"; id: string; crop: Blob; found: boolean }
  | { kind: "photo-error"; id: string; reason: "heic" | "unreadable" }
  | { kind: "result"; found: Match[]; first: Side }
  | { kind: "error"; during: ToWorker["kind"]; message: string }

export type PhotoResult =
  | { ok: true; crop: Blob; found: boolean }
  | { ok: false; reason: "heic" | "unreadable" }

let worker: Worker | null = null
let manifest: Promise<Manifest> | null = null
const listeners = new Set<(m: FromWorker) => void>()

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => listeners.forEach((l) => l(data))
  }
  return worker
}

/* The first message matching `pick`, or the worker's error for this kind of request. */
function request<T>(message: ToWorker, pick: (m: FromWorker) => T | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    const listen = (m: FromWorker) => {
      const got = pick(m)
      if (got !== undefined) resolve(got)
      else if (m.kind === "error" && m.during === message.kind) reject(new Error(m.message))
      else return
      listeners.delete(listen)
    }
    listeners.add(listen)
    getWorker().postMessage(message)
  })
}

export function getManifest(): Promise<Manifest> {
  manifest ??= fetch(`${SEMA_BASE}manifest.json`).then((r) => {
    if (!r.ok) throw new Error(`manifest: ${r.status}`)
    return r.json()
  })
  manifest.catch(() => (manifest = null))
  return manifest
}

/* Download the model and index (the browser keeps them: the files are immutable). */
export async function load(onProgress: (loaded: number, total: number) => void): Promise<void> {
  const m = await getManifest()
  const progress = (msg: FromWorker) => msg.kind === "progress" && onProgress(msg.loaded, msg.total)
  listeners.add(progress)
  try {
    await request({ kind: "load", base: SEMA_BASE, manifest: m }, (msg) => (msg.kind === "ready" ? true : undefined))
  } finally {
    listeners.delete(progress)
  }
}

/* Crop a photo to the coin; the worker keeps it under `id` for identify(). */
export async function addPhoto(id: string, file: Blob): Promise<PhotoResult> {
  const m = await getManifest()
  return request({ kind: "photo", id, file, size: m.model.resolution }, (msg) =>
    msg.kind === "photo" && msg.id === id
      ? { ok: true as const, crop: msg.crop, found: msg.found }
      : msg.kind === "photo-error" && msg.id === id
        ? { ok: false as const, reason: msg.reason }
        : undefined
  )
}

export function forgetPhoto(id: string) {
  worker?.postMessage({ kind: "forget", id } satisfies ToWorker)
}

/* The closest types to the photos kept under `ids` (one or two), either order. */
export function identify(ids: string[], n = 10): Promise<{ found: Match[]; first: Side }> {
  return request({ kind: "identify", ids, n }, (msg) => (msg.kind === "result" ? { found: msg.found, first: msg.first } : undefined))
}
