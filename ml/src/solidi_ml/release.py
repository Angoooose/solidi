"""Mark an export as a release of Sema, the model family, so the site can publish it.

A release is a folder of files the browser downloads: the small model that embeds a photo, and
the search index made with the larger model. `release` writes two more files into the export:

- manifest.json: the release number, the model names, the input size, which ONNX Runtime backend
  to use, and every file's size and sha256. The publish script uploads exactly the files it lists.
- LICENSE: CC BY-NC-SA 4.0, crediting every collection the models were trained on, with the
  licence or legal ground each one's photos were used on (`model_photos` in data/sources.yaml).

It also writes hub/, the release as shared on Hugging Face (see hub.py): those files, both
models' weights as safetensors and a model card, so it needs the weights the export was made from.

Release numbers: the major number changes with new weights (every retrain moves the vectors, so
an index only works with the model it was made for); the minor number with a new index from the
same weights. A minor release needs `export` to reuse the earlier release's turn and patterns,
which it does not do yet, so for now every release is a new major one or a re-export.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from . import dataset, hub, records
from .export import MODELS

FAMILY = "Sema"
SHIPPED = MODELS[2][0]          # the browser loads the one-byte copy...
BACKEND = "wasm"                # ...on the processor: on WebGPU it gives wrong vectors
INDEX = ("index.bin", "index.json")
LICENCE = "CC BY-NC-SA 4.0"
LICENCE_URL = "https://creativecommons.org/licenses/by-nc-sa/4.0/"
APACHE_URL = "https://www.apache.org/licenses/LICENSE-2.0"
REPO = "https://github.com/Angoooose/solidi"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def licence_text(release: str, model: str, index_by: str, built: str, collections: list[dict]) -> str:
    lines = [f"{FAMILY} {release}: {model}, and a search index made with {index_by}.",
             f"Made for Solidi ({REPO}) to identify coin types from photographs.",
             "",
             f"The model weights and search index in this folder are licensed under {LICENCE}:",
             f"Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International, {LICENCE_URL}",
             "",
             "They were trained on photographs from the collections below, some of which allow only",
             "non-commercial use, and some of which are used under US fair use rather than a",
             "licence. They may not be used commercially, and",
             "anything made from them must be shared under the same licence, crediting these",
             "collections. No photograph is included in them; each stays under its collection's own",
             "terms. A rights holder who wants their photographs left out of future releases can ask",
             f"at {REPO}/issues.",
             "",
             "Both models are fine-tuned from DINOv2 with registers (ViT-S/14 and ViT-B/14), by Meta",
             "Platforms, Inc., loaded through timm. DINOv2's code and weights are licensed under the",
             f"Apache License 2.0 ({APACHE_URL}); its terms still apply to",
             "the parts of these weights that come from it. We changed them by fine-tuning on the",
             "photographs below. DINOv2: https://github.com/facebookresearch/dinov2",
             "",
             f"Collections (training data built {built}), each with the ground its photos were used on:"]
    for c in collections:
        name = " ".join(re.sub(r"<br\s*/?>", " ", c["name"]).split())
        lines += [f"  {name} ({c['uri']})", f"    {c['basis']}"]
    return "\n".join(lines) + "\n"


def weights(report: dict, small: Path | None, base: Path | None) -> tuple[Path, Path | None]:
    """The best.pt files the export was made from: as its report names them, unless given."""
    small = small or Path(report["query_model"])
    if base is None and report["gallery_model"] != report["query_model"]:
        base = Path(report["gallery_model"])
    for path, flag in ((small, "--weights"), (base, "--teacher")):
        if path is not None and not path.exists():
            raise SystemExit(f"{path} not found: the export was made from it, and its weights go to "
                             f"Hugging Face. Give its path with {flag}.")
    return small, base


def write(export_dir: Path, release: str, data_dir: Path, small: Path | None = None,
          base: Path | None = None, model_size: str = "Small", index_size: str = "Base") -> dict:
    """Write manifest.json, LICENSE and hub/ into an export folder, and return the manifest.
    `small` and `base` are the query and gallery models' best.pt, if not where the report says."""
    if not re.fullmatch(r"[1-9]\d*\.\d+", release):
        raise SystemExit(f"--release should look like 1.0, not {release!r}")
    report = json.loads((export_dir / "report.json").read_text(encoding="utf-8"))
    db = dataset.locate(data_dir)
    if dataset.describe(db) != report["dataset"]:
        raise SystemExit(f"{export_dir} was made from the dataset {report['dataset']!r}, but {db} is "
                         f"{dataset.describe(db)!r}: the licence would credit the wrong collections.")
    small, base = weights(report, small, base)
    built = re.search(r"\d{4}-\d{2}-\d{2}", report["dataset"]).group()
    major = release.split(".")[0]
    model = f"{FAMILY} {major} {model_size}"
    index_by = model if report["gallery_model"] == report["query_model"] else f"{FAMILY} {major} {index_size}"
    collections = records.census(db)
    trained_on = [c for c in collections if c["role"] == "gallery"]
    (export_dir / "LICENSE").write_text(licence_text(release, model, index_by, built, trained_on), encoding="utf-8", newline="\n")

    graded = next(row for row in report["models"] if row["file"] == SHIPPED)
    files = {name: {"bytes": (export_dir / name).stat().st_size, "sha256": sha256(export_dir / name)}
             for name in (SHIPPED, *INDEX, "LICENSE")}
    manifest = {
        "name": FAMILY, "release": release, "dataset": built,
        "export": export_dir.name.removesuffix("-export"),
        "model": {"name": model, "file": SHIPPED, "backend": BACKEND, "resolution": report["resolution"],
                  "input": "pixels", "output": "vector"},
        "index": {"built_by": index_by, "types": report["index"]["types"], "data": INDEX[0], "layout": INDEX[1]},
        "graded": {"queries": report["queries"], **{k: graded[k] for k in ("type_top1", "type_top10", "design_top10")}},
        "licence": {"name": LICENCE, "url": LICENCE_URL, "file": "LICENSE"},
        "files": files,
    }
    (export_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    hub.stage(export_dir, manifest, report, collections, small, base)
    return manifest
