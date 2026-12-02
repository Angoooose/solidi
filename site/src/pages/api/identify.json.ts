/*
 * The Identify page's cards for the types the model ranked, in the order given:
 * /api/identify.json?ids=ocre/ric.4.crl.95,ocre/ric.4.crl.117A (lib/identify.ts).
 * Only ids travel here; the photos stay in the browser.
 */
import type { APIRoute } from "astro"
import { env } from "cloudflare:workers"
import { identifyTypes, MAX_IDS } from "@/lib/identify"

export const GET: APIRoute = async ({ url }) => {
  const ids = (url.searchParams.get("ids") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id && id.length <= 200)
    .slice(0, MAX_IDS)
  return Response.json(
    { types: await identifyTypes(env.DB, ids) },
    { headers: { "Cache-Control": import.meta.env.DEV ? "no-store" : "public, max-age=3600, stale-while-revalidate=86400" } }
  )
}
