/*
 * A release's type ids, in index order, for opening an identify link on the server
 * (pages/identify/[release]/[key].astro). Read from the release's index.json on R2, which never
 * changes: kept per Worker instance, and in Cloudflare's cache between them.
 */
import { SEMA_ORIGIN } from "./release"

const cache = new Map<string, Promise<string[] | null>>()

export function releaseTypes(release: string): Promise<string[] | null> {
  let got = cache.get(release)
  if (!got) {
    got = fetch(`${SEMA_ORIGIN}${release}/index.json`, { cf: { cacheTtl: 60 * 60 * 24 * 365, cacheEverything: true } } as RequestInit)
      .then(async (r) => (r.ok ? ((await r.json()) as { types: string[] }).types : null))
      .catch(() => null)
    got.then((types) => types ?? cache.delete(release))
    cache.set(release, got)
  }
  return got
}
