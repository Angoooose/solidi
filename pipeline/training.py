"""`solidi training-data`: the data the coin-identification model (ml/) is trained and tested on.

One small SQLite file, gzipped, holding every photographed coin from the collections the model may
use, with the type each coin belongs to and the descriptions and labels of those types. How each
collection may be used is `model_photos` in data/sources.yaml, decided on the photos' own terms:

- train: trained on and put in the search index, so the released weights and index carry it;
- test: downloaded only to grade the model, never trained on, indexed or released;
- exclude, or not listed: left out of this file.

Each collection's use and basis go into the file's dataset table (model_use, model_basis), so ml/
knows the gallery from the test collections, and the release credits each collection with the
ground it was used on, without needing this repository's sources.yaml.

The file includes collections under non-commercial licences and photos used under fair use, so it
is not for publishing: copy it to the machine that trains. Weights trained on it must be shared
under CC BY-NC-SA 4.0, crediting the collections in its dataset table.

Output: build/training/dataset.sqlite.gz
"""

from __future__ import annotations

import gzip
import shutil
import sqlite3
from pathlib import Path

NAME = "dataset.sqlite"
USES = ("train", "test", "exclude")

# The tables and columns ml/ reads.
COLUMNS = {
    "dataset": "id, slug, name, data_licence, image_licence",
    "coin_type": "id, dataset_id, mint_id, obv_description, rev_description, obv_legend, rev_legend",
    "type_person": "type_id, person_id, role",
    "type_denomination": "type_id, denomination_id",
    "specimen": "id, dataset_id",
    "specimen_type": "specimen_id, type_id",
    "image": "specimen_id, side, url, iiif_service",
}


def check_policy(policy: dict) -> dict[str, dict]:
    """`model_photos` from sources.yaml, checked: every entry has a known use, and the fields that
    use requires. A mistake stops the build rather than quietly using or dropping a collection."""
    problems = []
    for uri, entry in (policy or {}).items():
        use = (entry or {}).get("use")
        if use not in USES:
            problems.append(f"{uri}: use should be one of {', '.join(USES)}, not {use!r}")
            continue
        wanted = ("reason",) if use == "exclude" else ("photos", "basis", "checked")
        problems += [f"{uri}: use {use} needs {field}" for field in wanted if not entry.get(field)]
    if problems:
        raise SystemExit("data/sources.yaml model_photos:\n  " + "\n  ".join(problems))
    return policy


def usable(dataset_id: str, policy: dict[str, dict]) -> tuple[str | None, str]:
    """How the model may use a collection's photos ('train' or 'test'), or None and why not."""
    entry = policy.get(dataset_id)
    if entry is None:
        return None, "not reviewed: no entry in model_photos"
    if entry["use"] == "exclude":
        return None, entry["reason"]
    return entry["use"], str(entry["basis"])


def build_training(build_dir: Path, policy: dict) -> tuple[Path, dict]:
    """Write build/training/dataset.sqlite.gz. Returns its path and what went in and stayed out."""
    policy = check_policy(policy)
    src = build_dir / "solidi.sqlite"
    if not src.exists():
        raise SystemExit(f"{src} not found: run `solidi build` first")
    out_dir = build_dir / "training"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / NAME
    out.unlink(missing_ok=True)
    db = sqlite3.connect(out)
    db.execute("ATTACH DATABASE ? AS full", (str(src.resolve()),))   # only read from

    # Only collections with photographed coins need a decision; the catalogues the types come from
    # are kept for their slugs whatever their entry says.
    photographed = {d for (d,) in db.execute(
        "SELECT DISTINCT dataset_id FROM full.specimen WHERE id IN (SELECT specimen_id FROM full.image)")}
    names = dict(db.execute("SELECT id, name FROM full.dataset"))
    verdicts = {d: usable(d, policy) for d in photographed}
    db.execute("CREATE TEMP TABLE kept (id TEXT PRIMARY KEY, use TEXT, basis TEXT)")
    db.executemany("INSERT INTO kept VALUES (?, ?, ?)",
                   [(d, use, basis) for d, (use, basis) in verdicts.items() if use])
    # Photographed coins of the kept collections, and only the types those coins belong to.
    db.executescript(f"""
        CREATE TABLE specimen AS SELECT {COLUMNS['specimen']} FROM full.specimen
          WHERE dataset_id IN (SELECT id FROM kept) AND id IN (SELECT specimen_id FROM full.image);
        CREATE TABLE specimen_type AS SELECT {COLUMNS['specimen_type']} FROM full.specimen_type
          WHERE specimen_id IN (SELECT id FROM specimen);
        CREATE TABLE image AS SELECT {COLUMNS['image']} FROM full.image
          WHERE specimen_id IN (SELECT id FROM specimen);
        CREATE TABLE coin_type AS SELECT {COLUMNS['coin_type']} FROM full.coin_type
          WHERE id IN (SELECT type_id FROM specimen_type);
        CREATE TABLE type_person AS SELECT {COLUMNS['type_person']} FROM full.type_person
          WHERE type_id IN (SELECT id FROM coin_type);
        CREATE TABLE type_denomination AS SELECT {COLUMNS['type_denomination']} FROM full.type_denomination
          WHERE type_id IN (SELECT id FROM coin_type);
        -- Collections with coins here (with how the model uses them), and the catalogues their
        -- types come from (for the slug; no model_use).
        CREATE TABLE dataset AS SELECT {', '.join('d.' + c.strip() for c in COLUMNS['dataset'].split(','))},
               k.use AS model_use, k.basis AS model_basis
          FROM full.dataset d LEFT JOIN kept k ON k.id = d.id
          WHERE d.id IN (SELECT dataset_id FROM specimen) OR d.id IN (SELECT dataset_id FROM coin_type);
        CREATE INDEX image_specimen ON image(specimen_id);
        CREATE INDEX specimen_type_specimen ON specimen_type(specimen_id);
        CREATE TABLE readme (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    built_at = dict(db.execute("SELECT key, value FROM full.build_info")).get("built_at", "")
    coins = dict(db.execute("SELECT dataset_id, count(*) FROM specimen GROUP BY 1"))
    db.executemany("INSERT INTO readme VALUES (?, ?)", [
        ("built_at", built_at),
        ("use", "Training data for the Solidi coin-identification model. Includes collections under "
                "non-commercial licences and photos used under fair use: do not publish this file."),
        ("model_use", "dataset.model_use: 'train' collections are trained on and indexed; 'test' "
                      "collections only grade the model and must never be trained on or released. "
                      "dataset.model_basis is the licence or legal ground each is used on."),
        ("weights", "Weights trained on this data must be shared under CC BY-NC-SA 4.0, crediting the "
                    "train collections in the dataset table, and may not be used commercially."),
        ("photographs", "The image table lists photographs by URL only; each stays under its "
                        "collection's terms."),
    ])
    db.commit()
    db.execute("DETACH DATABASE full")
    db.execute("VACUUM")
    db.close()

    packed = out_dir / (NAME + ".gz")
    with out.open("rb") as raw, gzip.open(packed, "wb", compresslevel=6) as gz:
        shutil.copyfileobj(raw, gz, 1 << 20)
    out.unlink()
    info = {
        "built_at": built_at,
        "used": sorted(((names.get(d) or d, verdicts[d][0], n) for d, n in coins.items()),
                       key=lambda r: (r[1], -r[2])),
        "left_out": sorted((names.get(d) or d, why) for d, (use, why) in verdicts.items() if not use),
    }
    return packed, info
