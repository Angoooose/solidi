/*
 * Publish a release of Sema, the coin-identification model, to R2, where the identify page loads it:
 *
 *   npm run sema:publish -- <export folder> [--dry-run]
 *
 * The folder is one `solidi-ml export` wrote and `solidi-ml release` marked (ml/README.md). Its
 * manifest.json lists the files to upload; everything else in the folder stays local. They land at
 * https://assets.solidi.org/sema/<release>/, marked immutable: a release is uploaded once and
 * never changed, so this refuses a release number that is already published. manifest.json goes
 * up last, so a release whose upload broke off has no manifest and can simply be published again.
 *
 * The bucket is set up once, by hand: `wrangler r2 bucket create solidi-assets`, connect
 * assets.solidi.org to it, then `wrangler r2 bucket cors set solidi-assets --file r2-cors.json`.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const BUCKET = "solidi-assets"
const ORIGIN = "https://assets.solidi.org"
const CACHE = "public, max-age=31536000, immutable"
const TYPES: Record<string, string> = {
	".onnx": "application/octet-stream",
	".bin": "application/octet-stream",
	".json": "application/json",
	"": "text/plain; charset=utf-8", // LICENSE
}

type Manifest = { name: string; release: string; files: Record<string, { bytes: number; sha256: string }> }

const SITE = join(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const folder = args.find((a) => !a.startsWith("--"))
if (!folder) throw new Error("usage: npm run sema:publish -- <export folder> [--dry-run]")
const dir = resolve(folder)

const manifest: Manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))
if (!/^[1-9]\d*\.\d+$/.test(manifest.release)) throw new Error(`bad release number ${manifest.release}`)

for (const [name, want] of Object.entries(manifest.files)) {
	if (name.includes("/") || name === "manifest.json") throw new Error(`manifest lists ${name}`)
	if (!(extname(name) in TYPES)) throw new Error(`no content type for ${name}`)
	const path = join(dir, name)
	const bytes = statSync(path).size
	const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex")
	if (bytes !== want.bytes || sha256 !== want.sha256)
		throw new Error(`${name} has changed since \`solidi-ml release\`: run it again`)
}
console.log(`${manifest.name} ${manifest.release}: ${Object.keys(manifest.files).length} files checked`)

const prefix = `sema/${manifest.release}`
const existing = await fetch(`${ORIGIN}/${prefix}/manifest.json`, { method: "HEAD" }).then(
	(r) => (r.ok ? `${ORIGIN}/${prefix}/ is already published; releases never change`
		: r.status === 404 ? "" : `${ORIGIN} answered ${r.status}; can't tell whether ${prefix} exists`),
	(e: Error) => `can't reach ${ORIGIN} to check the release is new: ${e.message}`)
if (existing && !dryRun) throw new Error(existing)
if (existing) console.log(`(would stop here: ${existing})`)

for (const name of [...Object.keys(manifest.files), "manifest.json"]) {
	const command = ["wrangler", "r2", "object", "put", `${BUCKET}/${prefix}/${name}`, "--remote",
		"--file", join(dir, name), "--content-type", TYPES[extname(name)], "--cache-control", CACHE]
	console.log(`${dryRun ? "would run" : "running"}: npx ${command.join(" ")}`)
	if (!dryRun) execFileSync("npx", command, { cwd: SITE, stdio: "inherit" })
}

console.log(`\n${dryRun ? "Dry run: nothing uploaded." : `Published ${ORIGIN}/${prefix}/`}
Point the site at it: SEMA_RELEASE = "${manifest.release}"`)
