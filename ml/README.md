# Sema

Sema identifies an ancient coin's type from a photograph. It is two fine-tuned DINOv2 models:
Sema Small runs in the browser and turns a photo into a vector, and Sema Base builds the search
index it is matched against. Releases are on [Hugging Face](https://huggingface.co/solidiorg/sema).

This folder is its own Python project. It reads one file from the pipeline and nothing else.

## Data

In the repo root, after a pipeline build:

```sh
uv run solidi training-data      # build/training/dataset.sqlite.gz, about 22 MB
```

Put the file in `ml/data/`. Which collections it includes, and how each is used (trained on,
tested against, or left out), is set by `model_photos` in `data/sources.yaml`.

The file includes non-commercial and fair-use photos. Don't publish it, and share anything
trained on it only under CC BY-NC-SA 4.0.

## Making a release

Requires [uv](https://docs.astral.sh/uv/). Uses an NVIDIA GPU or Apple Metal if there is one.

```sh
cd ml && uv sync
uv run solidi-ml download        # the photos; safe to stop and rerun

uv run solidi-ml train --name sema1-base --model vit_base_patch14_reg4_dinov2.lvd142m --resolution 336
uv run solidi-ml train --name sema1-small-start
uv run solidi-ml train --name sema1-small --teacher runs/sema1-base/best.pt --init runs/sema1-small-start/best.pt

uv run solidi-ml export --weights runs/sema1-small/best.pt --teacher runs/sema1-base/best.pt
uv run solidi-ml release runs/<time>-export --release 1.0
uv run solidi-ml upload runs/<time>-export                         # needs `hf auth login`
cd ../site && npm run sema:publish -- ../ml/runs/<time>-export
```

Training resumes if you run the same command again. Each run's `report.md` grades every pass on
the test collections, which are never trained on or indexed. The major release number changes
with new weights, and the minor number with a new index from the same weights.

`collections`, `baseline`, `diagnose` and `index` are for looking at the data and models. Add
`--sample-types 25` to any command for a quick trial run. How each step works is described at
the top of its module in `src/solidi_ml/`.
