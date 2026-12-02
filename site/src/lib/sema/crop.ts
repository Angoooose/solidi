/*
 * Finding the coin in a photo: the same steps as the training pipeline's crop (ml crop.py), so a
 * photo reaches the model looking like the pictures it was trained on. The coin is the largest
 * roundish thing that stands out from the background colour around the picture's edge.
 *
 * Ported from the export's test page, whose answers were checked against Python's. It runs in the
 * worker (lib/sema/worker.ts), so it draws on OffscreenCanvas.
 */
const WORK = 256
const MIN_DIFFERENCE = 24
const MIN_AREA = 0.015
const MIN_ROUND = 0.5
const MARGIN = 0.04

type Source = ImageBitmap | OffscreenCanvas

function canvas(w: number, h: number) {
  const c = new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)))
  const ctx = c.getContext("2d", { willReadFrequently: true })!
  ctx.imageSmoothingQuality = "high"
  return { c, ctx }
}

/*
 * Part of a picture on a canvas no more than twice `target` on its longer side, halved in steps
 * so that fine detail is averaged away and not skipped over.
 */
function reduce(source: Source, x: number, y: number, w: number, h: number, target: number): OffscreenCanvas {
  for (;;) {
    const halve = Math.max(w, h) > 2 * target
    const { c, ctx } = canvas(halve ? w / 2 : w, halve ? h / 2 : h)
    ctx.drawImage(source, x, y, w, h, 0, 0, c.width, c.height)
    if (!halve) return c
    ;[source, x, y, w, h] = [c, 0, 0, c.width, c.height]
  }
}

function median(values: number[]) {
  const sorted = Float32Array.from(values).sort()
  const n = sorted.length
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2
}

/* The colour around the edge of a picture held as three planes of w x h numbers. */
function edgeColour(planes: Float32Array[], w: number, h: number) {
  const band = Math.max(2, Math.floor(Math.min(w, h) / 50))
  return planes.map((plane) => {
    const edge: number[] = []
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) if (y < band || y >= h - band || x < band || x >= w - band) edge.push(plane[y * w + x])
    return median(edge)
  })
}

function blur(plane: Float32Array, w: number, h: number, sigma: number) {
  const radius = Math.ceil(3 * sigma)
  const kernel: number[] = []
  for (let i = -radius; i <= radius; i++) kernel.push(Math.exp((-i * i) / (2 * sigma * sigma)))
  const total = kernel.reduce((a, b) => a + b)
  const pass = (from: Float32Array, to: Float32Array, step: number, length: number, lines: number, across: number) => {
    for (let line = 0; line < lines; line++)
      for (let i = 0; i < length; i++) {
        let sum = 0
        for (let k = -radius; k <= radius; k++)
          sum += kernel[k + radius] * from[line * across + Math.min(length - 1, Math.max(0, i + k)) * step]
        to[line * across + i * step] = sum / total
      }
  }
  const half = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  pass(plane, half, 1, w, h, w) // along rows
  pass(half, out, w, h, w, 1) // along columns
  return out
}

/* Grow (or shrink) the marked area by a round brush, as cv2.dilate and cv2.erode do. */
function brush(mask: Uint8Array, w: number, h: number, size: number, grow: boolean) {
  const offsets: [number, number][] = []
  const half = size / 2
  for (let dy = -Math.floor(half); dy < half; dy++)
    for (let dx = -Math.floor(half); dx < half; dx++) if ((dx + 0.5) ** 2 + (dy + 0.5) ** 2 <= half * half) offsets.push([dx, dy])
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let value = grow ? 0 : 1
      for (const [dx, dy] of offsets) {
        const px = x + dx
        const py = y + dy
        if (px < 0 || py < 0 || px >= w || py >= h) continue
        if (mask[py * w + px] === (grow ? 1 : 0)) {
          value = grow ? 1 : 0
          break
        }
      }
      out[y * w + x] = value
    }
  return out
}

function otsu(values: Uint8Array) {
  const counts = new Float64Array(256)
  for (const v of values) counts[v]++
  let all = 0
  for (let i = 0; i < 256; i++) all += i * counts[i]
  let below = 0
  let sumBelow = 0
  let best = 0
  let threshold = 0
  for (let i = 0; i < 256; i++) {
    below += counts[i]
    sumBelow += i * counts[i]
    const above = values.length - below
    if (!below || !above) continue
    const gap = sumBelow / below - (all - sumBelow) / above
    if (below * above * gap * gap > best) {
      best = below * above * gap * gap
      threshold = i
    }
  }
  return threshold
}

/* The coin's box in the picture [left, top, right, bottom], or null, and the background colour. */
export function findCoin(picture: ImageBitmap): { box: [number, number, number, number] | null; background: number[] } {
  const small = reduce(picture, 0, 0, picture.width, picture.height, WORK / 2)
  const w = small.width
  const h = small.height
  const scale = w / picture.width
  const rgba = small.getContext("2d")!.getImageData(0, 0, w, h).data
  const raw = [0, 1, 2].map((c) => Float32Array.from({ length: w * h }, (_, i) => rgba[4 * i + c]))
  const planes = raw.map((plane) => blur(plane, w, h, Math.max(w, h) / 100).map(Math.round))
  const background = edgeColour(planes, w, h)
  const distance = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++)
    distance[i] = Math.min(255, planes.reduce((sum, plane, c) => sum + Math.abs(plane[i] - background[c]), 0))
  const cut = Math.max(otsu(distance), MIN_DIFFERENCE)
  let mask = distance.map((d) => (d > cut ? 1 : 0))
  const size = Math.floor(Math.max(w, h) / 24)
  mask = brush(brush(mask, w, h, size, false), w, h, size, true) // rub out lines and specks
  mask = brush(brush(mask, w, h, size, true), w, h, size, false) // fill small holes
  const seen = new Uint8Array(w * h)
  let best: [number, number, number, number] | null = null
  let bestScore = 0
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) continue
    const xs: number[] = []
    const ys: number[] = []
    const queue = [start]
    seen[start] = 1
    while (queue.length) {
      const at = queue.pop()!
      const x = at % w
      const y = (at - x) / w
      xs.push(x)
      ys.push(y)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const px = x + dx
          const py = y + dy
          const to = py * w + px
          if (px >= 0 && py >= 0 && px < w && py < h && mask[to] && !seen[to]) {
            seen[to] = 1
            queue.push(to)
          }
        }
    }
    const area = xs.length
    if (area < MIN_AREA * w * h) continue
    // The smallest circle around it: start at the middle and keep stepping towards the farthest point.
    let cx = xs.reduce((a, b) => a + b) / area
    let cy = ys.reduce((a, b) => a + b) / area
    let radius = 0
    for (let round = 1; round <= 60; round++) {
      let far = 0
      radius = 0
      for (let i = 0; i < area; i++) {
        const d = (xs[i] - cx) ** 2 + (ys[i] - cy) ** 2
        if (d > radius) {
          radius = d
          far = i
        }
      }
      cx += (xs[far] - cx) / (round + 1)
      cy += (ys[far] - cy) / (round + 1)
    }
    const roundness = area / (Math.PI * (Math.sqrt(radius) + 0.5) ** 2)
    if (roundness >= MIN_ROUND && area * roundness > bestScore) {
      bestScore = area * roundness
      let left = w
      let top = h
      let right = 0
      let bottom = 0
      for (let i = 0; i < area; i++) {
        left = Math.min(left, xs[i])
        right = Math.max(right, xs[i] + 1)
        top = Math.min(top, ys[i])
        bottom = Math.max(bottom, ys[i] + 1)
      }
      best = [
        Math.floor(left / scale),
        Math.floor(top / scale),
        Math.min(picture.width, Math.round(right / scale)),
        Math.min(picture.height, Math.round(bottom / scale)),
      ]
    }
  }
  return { box: best, background: edgeColour(raw, w, h) }
}

/*
 * The coin cut out (or the whole photo, when none is found), centred on a square of the
 * background colour with a little margin, at `size` pixels: what the model is shown.
 */
export function square(picture: ImageBitmap, found: ReturnType<typeof findCoin>, size: number): OffscreenCanvas {
  const { box, background } = found
  const [left, top, right, bottom] = box ?? [0, 0, picture.width, picture.height]
  const part = reduce(picture, left, top, right - left, bottom - top, size)
  const scale = size / (Math.max(part.width, part.height) * (1 + 2 * MARGIN))
  const { c, ctx } = canvas(size, size)
  ctx.fillStyle = `rgb(${background.map(Math.round).join(",")})`
  ctx.fillRect(0, 0, size, size)
  ctx.drawImage(part, (size - part.width * scale) / 2, (size - part.height * scale) / 2, part.width * scale, part.height * scale)
  return c
}
