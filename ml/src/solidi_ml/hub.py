"""Share a Sema release on Hugging Face, where anyone can download and use it.

Two steps, so the folder can be made and checked before anything is shared, and made and sent
from different places:

- `release` calls `stage`, which writes `hub/` into the export folder: the release exactly as the
  site serves it, both models' weights as safetensors, and a model card. It needs the weights,
  and no login.
- `upload` sends `hub/` to the repo as one commit, tags it v<release>, and checks every file on
  Hugging Face against the local copy. It needs a Hugging Face login, and not the weights.

The repo's layout:

    README.md          the model card
    LICENSE            CC BY-NC-SA 4.0, crediting the collections trained on
    browser/           the release as the site serves it (assets.solidi.org/sema/<release>/):
                       the small model in ONNX, the search index, manifest.json and LICENSE
    small/, base/      each model's weights (model.safetensors) and how to load them (config.json)

A release never changes: `upload` refuses a tag that already exists, as `sema:publish` refuses a
release number already on the site.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from pathlib import Path

from .embed import MEAN, STD

FOLDER = "hub"
BROWSER = "browser"
REPO_PLACEHOLDER = "<repo>"     # in the model card until `upload` knows the repo


def _clean(name: str) -> str:
    return " ".join(re.sub(r"<br\s*/?>", " ", name).split())


def weights_file(best: Path, out: Path, metadata: dict[str, str]) -> dict:
    """A best.pt written by `train` as safetensors: the network's own weights under their timm
    names, so they load straight into timm, and a distilled student's layer into its teacher's
    space as projection.weight and projection.bias. Returns what config.json says about it."""
    import torch
    from safetensors.torch import save_file
    saved = torch.load(best, map_location="cpu", weights_only=True)
    told = saved["settings"]
    tensors = {k: v.contiguous() for k, v in saved["backbone"].items()}
    projection = None
    if "head" in saved:
        tensors.update({f"projection.{k}": v.contiguous() for k, v in saved["head"].items()})
        projection = list(reversed(saved["head"]["weight"].shape))
    out.parent.mkdir(parents=True, exist_ok=True)
    save_file(tensors, str(out), metadata={"format": "pt", "timm_model": told["model"],
                                            "resolution": str(told["resolution"]), **metadata})
    return {"timm_model": told["model"], "img_size": told["resolution"], "num_classes": 0,
            "projection": projection, "mean": MEAN.tolist(), "std": STD.tolist(),
            "weights": "model.safetensors"}


def stage(export_dir: Path, manifest: dict, report: dict, collections: list[dict],
          small: Path, base: Path | None) -> Path:
    """Write export_dir/hub/ for `upload`. `manifest` is the release's, already written with its
    files; `small` and `base` are the best.pt files of the query and gallery models (`base` is
    None when one model made both)."""
    hub = export_dir / FOLDER
    if hub.exists():
        shutil.rmtree(hub)
    (hub / BROWSER).mkdir(parents=True)
    for name in (*manifest["files"], "manifest.json"):
        shutil.copy2(export_dir / name, hub / BROWSER / name)
    shutil.copy2(export_dir / "LICENSE", hub / "LICENSE")

    release, major = manifest["release"], manifest["release"].split(".")[0]
    configs = {}
    for size, best in (("small", small), ("base", base)):
        if best is None:
            continue
        name = f"{manifest['name']} {major} {size.title()}"
        configs[size] = {"name": name, **weights_file(best, hub / size / "model.safetensors",
                                                      {"name": name, "release": release})}
        (hub / size / "config.json").write_text(json.dumps(configs[size], indent=2) + "\n", encoding="utf-8", newline="\n")
    (hub / "README.md").write_text(model_card(manifest, report, collections, configs), encoding="utf-8", newline="\n")
    return hub


def model_card(manifest: dict, report: dict, collections: list[dict], configs: dict) -> str:
    release, model, graded = manifest["release"], manifest["model"], manifest["graded"]
    index_by = manifest["index"]["built_by"]
    pct = lambda x: f"{100 * x:.1f}%"
    trained = [c for c in collections if c["role"] == "gallery"]
    tested = [c for c in collections if c["role"] == "held out"]
    bases = sorted({f"timm/{c['timm_model']}" for c in configs.values()})
    small = configs["small"]
    shown = "base" if "base" in configs else "small"
    lines = [
        "---",
        "license: cc-by-nc-sa-4.0",
        "pipeline_tag: image-feature-extraction",
        "tags: [numismatics, coins, ancient-coins, image-retrieval, dinov2, onnx]",
        "base_model:", *[f"  - {b}" for b in bases],
        "---",
        "",
        f"# {manifest['name']} {release}",
        "",
        "Sema identifies the type of an ancient coin from a photograph of one side. It was made for",
        "[Solidi](https://github.com/Angoooose/solidi), a catalogue of ancient coin types built from",
        "Nomisma.org and the museum collections linked to it.",
        "",
        f"It is two models fine-tuned from DINOv2. **{model['name']}** turns a photograph into a vector,",
        f"and is small enough to run in a web browser. The **search index** holds one vector for each",
        f"side of {manifest['index']['types']:,} coin types, made with the larger **{index_by}** from the",
        "photographs of every coin of that type. Identifying a coin is finding the nearest vectors.",
        "",
        "## Files",
        "",
        "| Path | What it is |",
        "|---|---|",
        f"| `{BROWSER}/{model['file']}` | {model['name']} in ONNX, weights stored as one byte each, "
        f"with the index's turn built in: {model['resolution']}px pixels in, a unit vector out |",
        f"| `{BROWSER}/{manifest['index']['data']}`, `{BROWSER}/{manifest['index']['layout']}` | "
        "the search index, product-quantised, and how to read it |",
        f"| `{BROWSER}/manifest.json` | the release: every file's size and sha256 |",
    ]
    for size, c in configs.items():
        what = f"{c['name']}: `{c['timm_model']}` at {c['img_size']}px"
        if c["projection"]:
            what += f", with a layer into {index_by}'s space ({c['projection'][0]} to {c['projection'][1]} numbers)"
        lines.append(f"| `{size}/model.safetensors`, `{size}/config.json` | {what} |")
    lines += [
        "",
        f"The `{BROWSER}/` folder is the release exactly as Solidi's site serves it. Its index can",
        f"only be searched with the ONNX model next to it, which ends with the same turn. The",
        "safetensors weights give the models' raw vectors, for further training or other uses.",
        "",
        "## How well it works",
        "",
        f"Graded on {graded['queries']:,} coins from {len(tested)} collections that were never trained on or",
        f"indexed, so no test coin shares a photographer, background or lighting with the index. Each",
        f"was searched among all {manifest['index']['types']:,} types using both of its sides, with the",
        f"browser's model ({model['file']}) through ONNX Runtime:",
        "",
        "| Measure | Score |",
        "|---|---|",
        f"| Right type first | {pct(graded['type_top1'])} |",
        f"| Right type in the first 10 | {pct(graded['type_top10'])} |",
        f"| Right design in the first 10 | {pct(graded['design_top10'])} |",
        "",
        "A design groups types with the same denomination, portrait and reverse description; many",
        "types differ only in a mint mark or an officina letter, which a photograph may not show.",
        "Sema knows only the types with photographed coins in the collections below, mostly Roman",
        "and Greek. It expects one side of one coin, cropped close.",
        "",
        "## Use",
        "",
        "```python",
        "import json",
        "import numpy as np",
        "import onnxruntime",
        "from huggingface_hub import snapshot_download",
        "from PIL import Image",
        "",
        f'folder = snapshot_download("{REPO_PLACEHOLDER}", revision="v{release}", allow_patterns="{BROWSER}/*")',
        f'model = onnxruntime.InferenceSession(f"{{folder}}/{BROWSER}/{model["file"]}")',
        f'layout = json.load(open(f"{{folder}}/{BROWSER}/{manifest["index"]["layout"]}"))',
        f'raw = open(f"{{folder}}/{BROWSER}/{manifest["index"]["data"]}", "rb").read()',
        "",
        "# The index: patterns [parts, patterns, width] as 32-bit numbers, then one byte per part for",
        "# every type's obverse, then every type's reverse.",
        'parts, count = layout["parts"], layout["patterns"]',
        'width = layout["dims"] // parts',
        "cut = parts * count * width * 4",
        'patterns = np.frombuffer(raw[:cut], "<f4").reshape(parts, count, width)',
        "codes = np.frombuffer(raw[cut:], np.uint8).reshape(-1, parts)",
        "index = np.concatenate([patterns[p][codes[:, p]] for p in range(parts)], axis=1)",
        "",
        f"mean, std = np.array({small['mean']}), np.array({small['std']})",
        f'photo = Image.open("coin.jpg").convert("RGB").resize(({small["img_size"]}, {small["img_size"]}), Image.BICUBIC)',
        "pixels = ((np.asarray(photo, np.float32) / 255 - mean) / std).transpose(2, 0, 1)[None].astype(np.float32)",
        'vector = model.run(None, {"pixels": pixels})[0][0]',
        "",
        "scores = (index @ vector).reshape(2, -1).max(axis=0)   # the better of obverse and reverse",
        "for i in np.argsort(-scores)[:10]:",
        '    print(layout["types"][i], round(float(scores[i]), 3))',
        "```",
        "",
        "Types are named by corpus and id: `ocre/ric.1(2).aug.1` is",
        "https://numismatics.org/ocre/id/ric.1(2).aug.1. To load the weights in PyTorch:",
        "",
        "```python",
        "import timm",
        "from huggingface_hub import snapshot_download",
        "from safetensors.torch import load_file",
        "",
        f'folder = snapshot_download("{REPO_PLACEHOLDER}", revision="v{release}", allow_patterns="{shown}/*")',
        f'weights = load_file(f"{{folder}}/{shown}/model.safetensors")',
        f'model = timm.create_model("{configs[shown]["timm_model"]}", pretrained=False, '
        f'num_classes=0, img_size={configs[shown]["img_size"]})',
        'model.load_state_dict({k: v for k, v in weights.items() if not k.startswith("projection.")})',
        "```",
        "",
        "## Training data",
        "",
        f"Trained and indexed on {sum(c['coins'] for c in trained):,} photographed coins from {len(trained)} collections,",
        "each used on the licence or legal ground shown. Some allow only non-commercial use; the",
        "SITNAM photographs, clippings from auction catalogues gathered by the American Numismatic",
        "Society, carry no licence and are used under US fair use and the EU text and data mining",
        "exception. No photograph is included in this repository; each stays under its collection's",
        "own terms. A rights holder who wants their photographs left out of future releases can email",
        "contact@solidi.org.",
        "",
        "| Collection | Coins | Used on |",
        "|---|---|---|",
        *[f"| [{_clean(c['name'])}]({c['uri']}) | {c['coins']:,} | {c['basis']} |" for c in trained],
        "",
        "Graded on, never trained on, indexed or released:",
        "",
        "| Collection | Coins | Used on |",
        "|---|---|---|",
        *[f"| [{_clean(c['name'])}]({c['uri']}) | {c['coins']:,} | {c['basis']} |" for c in tested],
        "",
        "## Licence",
        "",
        "The weights and index are licensed under",
        "[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/): they may not be used",
        "commercially, and anything made from them must be shared under the same licence, crediting",
        "the collections above. See `LICENSE`.",
        "",
        "Both models are fine-tuned from [DINOv2](https://github.com/facebookresearch/dinov2) with",
        "registers, by Meta Platforms, Inc., loaded through timm. DINOv2's code and weights are",
        "licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0), whose",
        "terms still apply to the parts of these weights that come from it; we changed them by",
        "fine-tuning on the photographs above.",
        "",
    ]
    return "\n".join(lines)


def git_blob_id(path: Path) -> str:
    """The id git gives a file, which Hugging Face reports for files not stored with LFS."""
    data = path.read_bytes()
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def upload(export_dir: Path, repo: str, api=None, log=print) -> dict:
    """Send export_dir/hub/ to the Hugging Face model repo `repo` as one commit, tag it
    v<release>, and check every file there against the local copy. Files from an earlier release
    that this one doesn't have are removed from the main branch; earlier tags keep them."""
    hub = export_dir / FOLDER
    if not (hub / BROWSER / "manifest.json").exists():
        raise SystemExit(f"{hub} not found: run `solidi-ml release` on this export first.")
    manifest = json.loads((hub / BROWSER / "manifest.json").read_text(encoding="utf-8"))
    card = hub / "README.md"
    card.write_text(card.read_text(encoding="utf-8").replace(REPO_PLACEHOLDER, repo), encoding="utf-8", newline="\n")
    tag = f"v{manifest['release']}"
    local = {p.relative_to(hub).as_posix(): p for p in sorted(hub.rglob("*")) if p.is_file()}
    for name, told in manifest["files"].items():
        if _sha256(hub / BROWSER / name) != told["sha256"]:
            raise SystemExit(f"{BROWSER}/{name} doesn't match its manifest: run `release` again.")

    if api is None:
        from huggingface_hub import HfApi
        api = HfApi()
    who = api.whoami()["name"]           # fails clearly when not logged in
    api.create_repo(repo, repo_type="model", exist_ok=True)
    if tag in {t.name for t in api.list_repo_refs(repo).tags}:
        raise SystemExit(f"{repo} already has {tag}: a release never changes. Make a new release number.")
    log(f"uploading {len(local)} files ({sum(p.stat().st_size for p in local.values()) / 1e6:.0f} MB) "
        f"to {repo} as {who}")
    commit = api.upload_folder(repo_id=repo, folder_path=str(hub), repo_type="model",
                               commit_message=f"{manifest['name']} {manifest['release']}",
                               delete_patterns="*")
    api.create_tag(repo, tag=tag, revision=commit.oid, tag_message=f"{manifest['name']} {manifest['release']}")

    remote = {s.rfilename: s for s in api.model_info(repo, revision=tag, files_metadata=True).siblings
              if s.rfilename != ".gitattributes"}
    problems = sorted(f"{name}: not on Hugging Face" for name in set(local) - set(remote))
    problems += sorted(f"{name}: on Hugging Face but not in this release" for name in set(remote) - set(local))
    for name in set(local) & set(remote):
        theirs = remote[name]
        same = (theirs.lfs.sha256 == _sha256(local[name])) if theirs.lfs else (theirs.blob_id == git_blob_id(local[name]))
        if not same:
            problems.append(f"{name}: differs from the local copy")
    if problems:
        raise SystemExit(f"{repo} {tag} doesn't match {hub}:\n  " + "\n  ".join(problems))
    return {"repo": repo, "tag": tag, "commit": commit.oid, "files": len(local),
            "url": f"https://huggingface.co/{repo}/tree/{tag}"}
