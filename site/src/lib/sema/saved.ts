/*
 * Your coin's photos for a saved identification, kept in this browser only (IndexedDB), under
 * the link's path. Opening the link here shows them again; anywhere else the link shows the
 * matches alone. The newest KEEP are kept. Every call fails quietly: private windows and
 * blocked storage just mean no photos.
 */
const DB = "solidi-identify"
const STORE = "coins"
const KEEP = 30

/** `first`: the side the first crop shows, which matters when there is only one. */
type Saved = { path: string; crops: Blob[]; first: "obverse" | "reverse"; at: number }

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "path" }).createIndex("at", "at")
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Keep the crops (obverse first) for `path`, and drop the oldest beyond KEEP. */
export async function saveCrops(path: string, crops: Blob[], first: Saved["first"]): Promise<void> {
  try {
    const db = await open()
    const store = db.transaction(STORE, "readwrite").objectStore(STORE)
    await done(store.put({ path, crops, first, at: Date.now() } satisfies Saved))
    const paths = (await done(store.index("at").getAllKeys())) as IDBValidKey[]
    for (const old of paths.slice(0, Math.max(0, paths.length - KEEP))) store.delete(old)
    db.close()
  } catch {
    // No storage: the link still works, without your photos.
  }
}

export async function loadCrops(path: string): Promise<Pick<Saved, "crops" | "first"> | null> {
  try {
    const db = await open()
    const saved = (await done(db.transaction(STORE).objectStore(STORE).get(path))) as Saved | undefined
    db.close()
    return saved ? { crops: saved.crops, first: saved.first ?? "obverse" } : null
  } catch {
    return null
  }
}
