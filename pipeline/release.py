"""`solidi release`: the downloadable copy of the database, published as a GitHub release and as a
Hugging Face dataset.

The built database is shared under the ODbL (OCRE's licence requires it), so the download may
only hold data whose own licence lets it be shared that way: ODbL, public domain, CC0 and CC BY.
Data under share-alike licences other than the ODbL (CC BY-SA, GFDL), non-commercial or
no-derivatives terms, or a collection's own terms stays on the site but out of the download:
types and specimens from those datasets, and the Wikipedia introductions (CC BY-SA). Which
licences qualify is `release_licences` in data/sources.yaml.

Tables that only serve the site (search indexes, page summaries, photo scores) are left out
too; the pipeline rebuilds them from what remains.

Output, in build/release/:
  solidi.sqlite.gz         the database, gzipped (the asset name stays the same every release, so
                           .../releases/latest/download/solidi.sqlite.gz always gets the newest)
  solidi.sqlite.gz.sha256  its checksum
  NOTES.md                 the release notes: licence, sources, what was left out
  data/<table>.parquet     each table as Parquet, for Hugging Face: its viewer, `load_dataset` and
                           pandas, Polars or DuckDB reading straight from the Hub
  README.md                written by `publish_hub`: the dataset card, with this build's tables,
                           counts and sources

`--publish` makes the GitHub release from the gzip and its checksum; `--hub <repo>` sends those,
the Parquet tables and the card to a Hugging Face dataset repo as one commit, tags it with the GitHub release's name, and checks every
file there against the local copy. Each needs its own login (`gh auth login`, `hf auth login`).
A release never changes: both refuse a date already released.
"""

from __future__ import annotations

import gzip
import hashlib
import re
import shutil
import sqlite3
import subprocess
from pathlib import Path

ASSET = "solidi.sqlite.gz"
SITE_URL = "https://solidi.org"

# Built for the site's pages and search; derived from the tables that stay.
SITE_ONLY = [
    "search_entity", "type_search_doc", "image_score",
    "category_stat", "category_bin", "category_facet", "category_person", "category_mint",
    "category_denomination", "category_subject", "denomination_stat", "denomination_size",
    "subject_stat", "subject_legend", "holder_stat", "catalogue_stat", "photo_source",
    "page_summary",  # written by site/scripts/summaries.ts; holds Wikipedia text (CC BY-SA) too
]
# Text under CC BY-SA: its own terms, not the ODbL's.
NOT_ODBL = ["article"]

# Tables keyed by a coin type, emptied of the types that leave.
TYPE_TABLES = [
    "legend", "type_reference", "type_match", "type_category", "type_region", "type_symbol",
    "type_denomination", "type_material", "type_person", "type_organization", "type_subject",
]


def releasable(licence: str | None, allowed: list[str]) -> bool:
    """Whether data under this licence can go into the ODbL download. Unstated never can."""
    if not licence:
        return False
    lowered = licence.lower()
    return any(a.lower() in lowered for a in allowed)


def _tables(db: sqlite3.Connection) -> set[str]:
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def slim(src: Path, out: Path, allowed: list[str]) -> dict:
    """Copy `src` to `out` without site-only tables or data the ODbL can't carry. Returns counts."""
    out.unlink(missing_ok=True)
    with sqlite3.connect(src) as s:
        s.execute("VACUUM INTO ?", (str(out),))
    db = sqlite3.connect(out)
    db.execute("PRAGMA foreign_keys = OFF")
    before = {t: db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in ("coin_type", "specimen", "image")}

    # Search indexes (FTS5 virtual tables: dropping one drops its shadow tables).
    for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL%'").fetchall():
        db.execute(f'DROP TABLE "{name}"')
    present = _tables(db)
    for t in SITE_ONLY + NOT_ODBL:
        if t in present:
            db.execute(f'DROP TABLE "{t}"')

    datasets = db.execute("SELECT id, name, data_licence FROM dataset").fetchall()
    kept = {d for d, _, lic in datasets if releasable(lic, allowed)}
    left_out = [(name or d, lic) for d, name, lic in datasets if d not in kept]
    db.execute("CREATE TEMP TABLE kept_dataset (id TEXT PRIMARY KEY)")
    db.executemany("INSERT INTO kept_dataset VALUES (?)", [(d,) for d in kept])
    db.executescript("""
        CREATE TEMP TABLE gone_type AS SELECT id FROM coin_type WHERE dataset_id NOT IN (SELECT id FROM kept_dataset);
        CREATE TEMP TABLE gone_specimen AS
          SELECT id FROM specimen WHERE dataset_id IS NULL OR dataset_id NOT IN (SELECT id FROM kept_dataset);
        -- A specimen whose every type leaves goes with them.
        INSERT INTO gone_specimen
          SELECT specimen_id FROM specimen_type GROUP BY specimen_id
          HAVING sum(type_id NOT IN (SELECT id FROM gone_type)) = 0
          EXCEPT SELECT id FROM gone_specimen;
    """)
    present = _tables(db)
    for t in TYPE_TABLES:
        if t in present:
            db.execute(f"DELETE FROM {t} WHERE type_id IN (SELECT id FROM gone_type)")
    if "type_match" in present:
        db.execute("UPDATE type_match SET target_type_id = NULL WHERE target_type_id IN (SELECT id FROM gone_type)")
    db.executescript("""
        DELETE FROM specimen_type WHERE type_id IN (SELECT id FROM gone_type) OR specimen_id IN (SELECT id FROM gone_specimen);
        DELETE FROM image WHERE specimen_id IN (SELECT id FROM gone_specimen);
        DELETE FROM specimen WHERE id IN (SELECT id FROM gone_specimen);
        UPDATE coin_type SET parent_id = NULL WHERE parent_id IN (SELECT id FROM gone_type);
        DELETE FROM coin_type WHERE id IN (SELECT id FROM gone_type);
        DELETE FROM dataset WHERE id NOT IN (SELECT id FROM kept_dataset);
    """)

    after = {t: db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in ("coin_type", "specimen", "image")}
    built_at = dict(db.execute("SELECT key, value FROM build_info").fetchall()).get("built_at", "")
    sources = db.execute("SELECT coalesce(name, id), data_licence FROM dataset ORDER BY name").fetchall()
    db.executescript("""
        CREATE TABLE readme (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    db.executemany("INSERT INTO readme VALUES (?, ?)", [
        ("licence", "Open Database License (ODbL) 1.0: https://opendatacommons.org/licenses/odbl/1-0/"),
        ("attribution", f"Solidi ({SITE_URL}), built on OCRE and the American Numismatic Society's Numishare "
                        "corpora, Nomisma.org and the datasets listed in the dataset table."),
        ("photographs", "The image table lists photographs by URL only. The photographs are not covered by "
                        "this licence: each stays under the terms of the collection that holds the coin."),
        ("left out", "Types and specimens whose source licence can't be shared under the ODbL (share-alike "
                     "other than the ODbL, non-commercial, no-derivatives or a collection's own terms), and "
                     "the Wikipedia introductions (CC BY-SA). The website shows them under their own terms."),
        ("built_at", built_at),
    ])
    db.commit()
    db.execute("VACUUM")
    tables = {t: db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0]
              for t in sorted(_tables(db)) if not t.startswith("sqlite_")}
    facts = {"first_year": _value(db, "SELECT min(start_year) FROM coin_type"),
             "last_year": _value(db, "SELECT max(end_year) FROM coin_type")}
    db.close()
    return {"before": before, "after": after, "left_out": left_out, "sources": sources, "built_at": built_at,
            "tables": tables, "facts": facts}


def _value(db: sqlite3.Connection, sql: str):
    """One value, or None when the build has no such column (a slice, or the tests' small database)."""
    try:
        return db.execute(sql).fetchone()[0]
    except sqlite3.OperationalError:
        return None


def _gzip(path: Path, out: Path) -> None:
    with path.open("rb") as f, open(out, "wb") as raw, gzip.GzipFile(filename=path.name, mode="wb", fileobj=raw, compresslevel=9, mtime=0) as g:
        shutil.copyfileobj(f, g, 1 << 20)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def licence_label(licence: str | None) -> str:
    """'http://creativecommons.org/licenses/by-nc-sa/3.0/de/deed.en' -> 'CC BY-NC-SA 3.0'."""
    if not licence:
        return "not stated"
    low = licence.lower()
    if "odbl" in low:
        return "ODbL"
    if "cc0" in low or "publicdomain/zero" in low:
        return "CC0"
    if "publicdomain" in low or "noc-us" in low:
        return "Public domain"
    if m := re.search(r"creativecommons\.org/licenses/([a-z-]+)/(\d\.\d)", low):
        return f"CC {m[1].upper()} {m[2]}"
    if "gnu.org/licenses/fdl" in low:
        return "GNU FDL"
    return "Collection's own terms"


def _listing(rows: list[tuple[str, str]]) -> list[str]:
    """Bullets of 'name: licence', names cleaned and each pair once."""
    seen = sorted({(" ".join(name.replace("<br>", " ").split()), licence_label(lic)) for name, lic in rows})
    return [f"- {name}: {lic}" for name, lic in seen]


def notes(info: dict, size_mb: float) -> str:
    b, a = info["before"], info["after"]
    lines = [
        f"The Solidi database as SQLite, gzipped ({size_mb:.0f} MB). Built {info['built_at'][:10]}.",
        "",
        "Shared under the [Open Database License](https://opendatacommons.org/licenses/odbl/1-0/). "
        f"Credit Solidi ({SITE_URL}) and the sources below. The `readme` table inside says the same.",
        "",
        f"- {a['coin_type']:,} coin types, {a['specimen']:,} specimens and {a['image']:,} photographs (by URL)",
        "- Photographs stay under the terms of the collection that holds each coin.",
        "",
        "## Sources",
        "",
        *_listing(info["sources"]),
        "",
        "## Left out",
        "",
        f"Data whose licence can't be shared under the ODbL is on the website but not in this file: "
        f"{b['coin_type'] - a['coin_type']:,} types, {b['specimen'] - a['specimen']:,} specimens and the Wikipedia "
        "introductions. Sources left out:",
        "",
        *_listing(info["left_out"]),
        "",
    ]
    return "\n".join(lines)


PARQUET_DIR = "data"


def _arrow_type(declared: str):
    import pyarrow as pa
    declared = declared.upper()
    if "INT" in declared:
        return pa.int64()
    if any(t in declared for t in ("REAL", "FLOA", "DOUB")):
        return pa.float64()
    return pa.string()


def to_parquet(db_path: Path, out: Path) -> dict[str, Path]:
    """Write every table of the released database to out/<table>.parquet, typed by the columns'
    declared types. Replaces what was there, so a table that's gone leaves no file behind."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    db = sqlite3.connect(db_path)
    written = {}
    for table in sorted(_tables(db)):
        if table.startswith("sqlite_"):
            continue
        columns = db.execute(f'PRAGMA table_info("{table}")').fetchall()      # (cid, name, type, ...)
        schema = pa.schema([(name, _arrow_type(declared)) for _, name, declared, *_ in columns])
        rows = db.execute(f'SELECT * FROM "{table}" ORDER BY rowid' if _has_rowid(db, table) else f'SELECT * FROM "{table}"')
        values = list(zip(*rows.fetchall())) or [()] * len(columns)
        arrays = [pa.array([None if v is None else str(v) for v in col] if field.type == pa.string() else col,
                           type=field.type) for col, field in zip(values, schema)]
        written[table] = out / f"{table}.parquet"
        pq.write_table(pa.Table.from_arrays(arrays, schema=schema), written[table], compression="zstd")
    db.close()
    return written


def _has_rowid(db: sqlite3.Connection, table: str) -> bool:
    sql = db.execute("SELECT sql FROM sqlite_master WHERE name = ?", (table,)).fetchone()[0] or ""
    return "WITHOUT ROWID" not in sql.upper()


def build_release(build_dir: Path, allowed: list[str]) -> tuple[Path, dict]:
    out_dir = build_dir / "release"
    out_dir.mkdir(parents=True, exist_ok=True)
    db_path = out_dir / "solidi.sqlite"
    info = slim(build_dir / "solidi.sqlite", db_path, allowed)
    to_parquet(db_path, out_dir / PARQUET_DIR)
    gz = out_dir / ASSET
    _gzip(db_path, gz)
    db_path.unlink()
    (out_dir / f"{ASSET}.sha256").write_text(f"{_sha256(gz)}  {ASSET}\n")
    (out_dir / "NOTES.md").write_text(notes(info, gz.stat().st_size / 1e6))
    return out_dir, info


def release_tag(built_at: str) -> str:
    return f"data-{built_at[:10]}"


def publish(out_dir: Path, built_at: str) -> str:
    """Create the GitHub release `data-YYYY-MM-DD` with the file and its checksum. Returns the tag."""
    visibility = subprocess.run(["gh", "repo", "view", "--json", "visibility", "-q", ".visibility"],
                                capture_output=True, text=True, check=True).stdout.strip()
    if visibility != "PUBLIC":
        raise SystemExit(f"The repository is {visibility.lower()}: nobody else could download the release. "
                         "Make it public first.")
    tag = release_tag(built_at)
    subprocess.run(["gh", "release", "create", tag, str(out_dir / ASSET), str(out_dir / f"{ASSET}.sha256"),
                    "--title", f"Data, {built_at[:10]}", "--notes-file", str(out_dir / "NOTES.md"), "--latest"],
                   check=True)
    return tag


HUB_FILES = [ASSET, f"{ASSET}.sha256", "README.md"]
GITHUB = "https://github.com/Angoooose/solidi"

# What each released table holds, for the dataset card. Every table pipeline/schema.sql makes and
# the release keeps needs a line (a test checks).
TABLE_NOTES = {
    "coin_type": "The centre: one row per coin type, with its catalogue title, dates (negative = BC), mint, and each side's legend and description",
    "legend": "Each legend as the source writes it, normalised, expanded into Latin and glossed in English",
    "type_reference": "The catalogue number each type is cited by (RIC II Trajan 147)",
    "type_match": "Types a source says are the same as another (case variants, a later edition's number)",
    "type_person": "Rulers and others on a type: who issued it, whose portrait is on each side",
    "type_organization": "Peoples and states that issued a type",
    "type_denomination": "A type's denomination(s)",
    "type_material": "A type's metal(s)",
    "type_region": "The region a type comes from",
    "type_subject": "Deities and other subjects shown on each side",
    "type_symbol": "Monograms, control marks and symbols in the field",
    "type_category": "Where a type sits in the collector categories (Roman > Imperial)",
    "specimen": "Surviving coins in collections, finds records and auction catalogues, with weight, diameter and die axis",
    "specimen_type": "Which type(s) each specimen is attributed to",
    "image": "Photographs of specimens, by URL only, with IIIF services where the collection has one",
    "institution": "The museums and collections that hold specimens (finds and auction records have none)",
    "dataset": "The source catalogues and collections, with their licences",
    "person": "Rulers, magistrates and other people, with dates of office and life",
    "person_relation": "Family links between people (from Wikidata)",
    "organization": "Peoples and states that issued coins",
    "mint": "Mints and their workshops, with coordinates",
    "region": "Geographic regions, nested, with coordinates",
    "region_group": "Headings for browsing city coinage by region",
    "denomination": "Denominations (denarius, tetradrachm)",
    "material": "Metals and alloys",
    "subject": "Deities and other subjects",
    "symbol": "Monograms and symbols, with SVG drawings where the source has one",
    "category": "Collector categories, nested",
    "reference_work": "Published catalogues (Roman Imperial Coinage, Roman Republican Coinage)",
    "external_id": "Links from people, mints, regions and other entities to Wikidata, Pleiades, GeoNames, VIAF, Getty and DBpedia",
    "wikipedia_link": "English Wikipedia articles for people, mints, regions and other entities (links only)",
    "readme": "The licence, attribution and what was left out, inside the file itself",
    "build_info": "When and from what the database was built",
}

SIZE_BUCKETS = [(1_000, "n<1K"), (10_000, "1K<n<10K"), (100_000, "10K<n<100K"), (1_000_000, "100K<n<1M"),
                (10_000_000, "1M<n<10M"), (100_000_000, "10M<n<100M")]


def size_category(n: int) -> str:
    return next((label for limit, label in SIZE_BUCKETS if n < limit), "n>100M")


def year(y: int) -> str:
    return f"{-y} BC" if y < 0 else f"AD {y}"


def dataset_card(info: dict, repo: str, size_mb: float) -> str:
    """The dataset's README.md on Hugging Face: its metadata, then what's in the file, its licence,
    how it was made and where it came from. Counts and sources come from this build. Each table's
    Parquet file is a config (a subset), which the viewer and `load_dataset` read; the SQLite file
    is for download."""
    b, a, tag = info["before"], info["after"], release_tag(info["built_at"])
    facts, tables = info.get("facts", {}), info.get("tables", {})
    span = f" from {year(facts['first_year'])} to {year(facts['last_year'])}" if facts.get("first_year") is not None else ""
    return "\n".join([
        "---",
        "license: odbl",
        "pretty_name: Solidi",
        "language: [en, la]",
        f"size_categories: [{size_category(a['coin_type'])}]",
        "tags: [tabular, numismatics, coins, ancient-coins, archaeology, history, sqlite]",
        "configs:",
        *[line for t in tables for line in (
            f"- config_name: {t}", f"  data_files: {PARQUET_DIR}/{t}.parquet",
            *(["  default: true"] if t == "coin_type" else []))],
        "---",
        "",
        "# Solidi",
        "",
        f"{a['coin_type']:,} ancient coin types{span}, with their rulers, mints, dates, denominations and legends,",
        f"and {a['specimen']:,} surviving coins from museum collections, finds records and auction catalogues.",
        f"One SQLite file, the database behind [Solidi]({SITE_URL}). Built {info['built_at'][:10]}.",
        "",
        "The whole database, as SQLite:",
        "",
        "```sh",
        f"curl -LO https://huggingface.co/datasets/{repo}/resolve/main/{ASSET}",
        f"gunzip {ASSET} && uvx datasette solidi.sqlite",
        "```",
        "",
        "Or one table at a time, as Parquet (each table is a subset of this dataset):",
        "",
        "```python",
        "import pandas as pd",
        f'types = pd.read_parquet("hf://datasets/{repo}/{PARQUET_DIR}/coin_type.parquet")',
        "",
        "from datasets import load_dataset",
        f'specimens = load_dataset("{repo}", "specimen", split="train")',
        "```",
        "",
        "## Licence",
        "",
        "[Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Credit Solidi and the",
        "sources below. The `image` table holds photographs by URL only: each photograph stays under the",
        "terms of the collection that holds the coin.",
        "",
        "## Tables",
        "",
        f"`{ASSET}` ({size_mb:.0f} MB) is one SQLite database, and `{PARQUET_DIR}/` holds each of its tables",
        "as Parquet. Everything joins to `coin_type` by `type_id`. Years are integers, negative for BC.",
        "",
        "| Table | Rows | What it holds |",
        "|---|---|---|",
        *[f"| `{t}` | {n:,} | {TABLE_NOTES.get(t, '')} |" for t, n in tables.items()],
        "",
        "## How it's made",
        "",
        f"The [pipeline]({GITHUB}) reads each catalogue and the specimens linked to it from Nomisma.org,",
        "adds links and life dates from Wikidata, and maps it all to one schema. The legends' Latin",
        "expansions and English glosses are made word by word from hand-kept dictionaries. Data whose",
        "licence the ODbL can't carry is left out:",
        f"{b['coin_type'] - a['coin_type']:,} types, {b['specimen'] - a['specimen']:,} specimens and the Wikipedia introductions,",
        "which the website shows under their own terms.",
        "",
        "## Sources",
        "",
        *_listing(info["sources"]),
        "",
        "Left out, for their licences:",
        "",
        *_listing(info["left_out"]),
        "",
        "## Citation",
        "",
        "```bibtex",
        "@misc{solidi,",
        "  title  = {Solidi: an open encyclopedia of ancient coinage},",
        f"  year   = {{{info['built_at'][:4]}}},",
        f"  url    = {{https://huggingface.co/datasets/{repo}}},",
        f"  note   = {{Release {tag}}}",
        "}",
        "```",
        "",
        f"Questions and corrections: contact@solidi.org or {GITHUB}/issues.",
        "",
    ])


def git_blob_id(path: Path) -> str:
    """The id git gives a file, which Hugging Face reports for files not stored with LFS."""
    data = path.read_bytes()
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def publish_hub(out_dir: Path, info: dict, repo: str, api=None, log=print) -> dict:
    """Send the release to the Hugging Face dataset repo `repo` as one commit, tag it like the
    GitHub release, and check every file there against the local copy."""
    if not (out_dir / ASSET).exists():
        raise SystemExit(f"{out_dir / ASSET} not found: run `solidi release` first.")
    built_at = info["built_at"]
    (out_dir / "README.md").write_text(dataset_card(info, repo, (out_dir / ASSET).stat().st_size / 1e6))
    tag = release_tag(built_at)
    parquet = {p.relative_to(out_dir).as_posix(): p for p in sorted((out_dir / PARQUET_DIR).glob("*.parquet"))}
    if {p.stem for p in parquet.values()} != set(info["tables"]):
        raise SystemExit(f"{out_dir / PARQUET_DIR} doesn't hold this build's tables: run `solidi release` again.")
    local = {name: out_dir / name for name in HUB_FILES} | parquet

    if api is None:
        from huggingface_hub import HfApi
        api = HfApi()
    who = api.whoami()["name"]           # fails clearly when not logged in
    api.create_repo(repo, repo_type="dataset", exist_ok=True)
    if api.repo_info(repo, repo_type="dataset").private:
        raise SystemExit(f"{repo} is private: nobody else could download the release. Make it public first.")
    if tag in {t.name for t in api.list_repo_refs(repo, repo_type="dataset").tags}:
        raise SystemExit(f"{repo} already has {tag}: a release never changes.")
    log(f"uploading {len(local)} files ({sum(p.stat().st_size for p in local.values()) / 1e6:.0f} MB) "
        f"to {repo} as {who}")
    commit = api.upload_folder(repo_id=repo, folder_path=str(out_dir), repo_type="dataset",
                               allow_patterns=[*HUB_FILES, f"{PARQUET_DIR}/*.parquet"],
                               delete_patterns=f"{PARQUET_DIR}/*.parquet",    # tables a release no longer has
                               commit_message=f"Data, {built_at[:10]}")
    api.create_tag(repo, tag=tag, revision=commit.oid, repo_type="dataset", tag_message=f"Data, {built_at[:10]}")

    remote = {s.rfilename: s for s in api.dataset_info(repo, revision=tag, files_metadata=True).siblings}
    problems = sorted(f"{name}: not on Hugging Face" for name in set(local) - set(remote))
    problems += sorted(f"{name}: on Hugging Face but not in this release" for name in set(remote) - set(local)
                       if name.startswith(f"{PARQUET_DIR}/"))
    for name in set(local) & set(remote):
        theirs = remote[name]
        same = (theirs.lfs.sha256 == _sha256(local[name])) if theirs.lfs else (theirs.blob_id == git_blob_id(local[name]))
        if not same:
            problems.append(f"{name}: differs from the local copy")
    if problems:
        raise SystemExit(f"{repo} {tag} doesn't match {out_dir}:\n  " + "\n  ".join(problems))
    return {"repo": repo, "tag": tag, "commit": commit.oid,
            "url": f"https://huggingface.co/datasets/{repo}/tree/{tag}"}
