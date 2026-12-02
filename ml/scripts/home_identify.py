"""The picture behind the home page's Identify a coin section, and the facts it shows.

    cd ml && uv run python scripts/home_identify.py      # after `solidi-ml download`

Run it again after a new Sema release, so the ranks and scores the section shows are that release's.

The section plays a search: a photo of a coin arrives, a field of museum coins narrows, and the
closest type is named. Nothing in it is staged except the choice of coins to show. The query is a
real photo of a held-out coin, searched with the published release exactly as the browser does;
the coins left standing are its real nearest types, at their real ranks and scores; the rest of
the field is chosen for looking good, not for anything Sema said about them.

Every photo comes from a collection whose photos are CC0, so the picture can be Solidi's own
(a museum photo shown with credit on a type page is a different case from one baked into an
image). Each coin is cut out by its measured outline, the same crop the model sees, and masked
to a circle just inside its rim, so no background or neighbouring side shows.

Writes one WebP holding every coin as a tile, and a JSON file saying which tile is which.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sqlite3
from pathlib import Path

import httpx
import numpy as np
from PIL import Image, ImageDraw

from solidi_ml.crop import _background, crop_coin, find_coin, views_of
from solidi_ml.download import image_path
from solidi_ml.records import Specimen, _collection, load

ORIGIN = "https://assets.solidi.org/sema"
QUERY_TYPE = "ocre/ric.1(2).tib.30"            # Tiberius's "tribute penny" denarius
QUERY_SPECIMEN = "5ed68a9504e2fa64"
SOURCES = ("Gallo-Roman Museum Tongeren", "Art Institute of Chicago")   # CC0, and photos that crop cleanly
COLUMNS, ROWS = 9, 4                           # the field as the page lays it out
WINNER_AT = 13                                 # second row, level with the photo beside the field
RANKED_AT = [2, 7, 22, 30]                     # where the runners-up stand, nearest first
NEAR_AT = [0, 5, 10, 17, 19, 25, 27, 33, 34]   # fillers that survive the first cut
RUNNERS_UP = 4                                 # nearest types after the winner to keep, if photographed
TILE = 200                                     # px per coin in the picture (shown at about 100)
SHEET_COLUMNS = 10
INSIDE = 0.97                                  # the mask's radius as a share of the coin's own
MIN_BRIGHTNESS = 120                           # fillers darker than this read as holes in the field
MIN_ROUND = 0.9                                # fillers must fill this share of a circle: no broken coins
FILLER_DENOMINATIONS = {"denarius", "antoninianus", "aureus", "quinarius", "solidus", "siliqua"}  # silver and gold


def _release(data_dir: Path, release: str) -> Path:
    """The browser's model and index for a release, fetched once and checked against its manifest."""
    folder = data_dir / f"sema-{release}"
    folder.mkdir(parents=True, exist_ok=True)
    with httpx.Client(timeout=60, follow_redirects=True) as client:
        manifest_path = folder / "manifest.json"
        if not manifest_path.exists():
            manifest_path.write_bytes(client.get(f"{ORIGIN}/{release}/manifest.json").raise_for_status().content)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for name in (manifest["model"]["file"], manifest["index"]["data"], manifest["index"]["layout"]):
            path = folder / name
            if not path.exists():
                path.write_bytes(client.get(f"{ORIGIN}/{release}/{name}").raise_for_status().content)
            if hashlib.sha256(path.read_bytes()).hexdigest() != manifest["files"][name]["sha256"]:
                raise SystemExit(f"{path} doesn't match the release's manifest; delete it and run again")
    return folder


class _Search:
    """The release's index and the browser's model, searched as lib/sema/search.ts does."""

    def __init__(self, folder: Path):
        import onnxruntime
        manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
        layout = json.loads((folder / manifest["index"]["layout"]).read_text(encoding="utf-8"))
        raw = (folder / manifest["index"]["data"]).read_bytes()
        self.parts, count = layout["parts"], layout["patterns"]
        self.width = layout["dims"] // self.parts
        cut = self.parts * count * self.width * 4
        self.book = np.frombuffer(raw[:cut], "<f4").reshape(self.parts, count, self.width)
        self.codes = np.frombuffer(raw[cut:], np.uint8).reshape(2, -1, self.parts)
        self.types: list[str] = layout["types"]
        self.resolution = manifest["model"]["resolution"]
        self.session = onnxruntime.InferenceSession(str(folder / manifest["model"]["file"]),
                                                    providers=["CPUExecutionProvider"])

    def vector(self, coin: Image.Image) -> np.ndarray:
        from solidi_ml.embed import to_tensor
        pixels = to_tensor(coin.convert("RGB"), self.resolution).numpy()[None]
        return self.session.run(None, {"pixels": pixels})[0][0]

    def _side(self, vector: np.ndarray, side: int) -> np.ndarray:
        table = np.einsum("pk,pck->pc", vector.reshape(self.parts, self.width), self.book)
        return table[np.arange(self.parts)[None, :], self.codes[side]].sum(axis=1)

    def nearest(self, obverse: np.ndarray, reverse: np.ndarray, n: int) -> list[tuple[str, float]]:
        # Which photo is which side isn't known to the page, so both ways round are tried.
        ways = [(self._side(obverse, 0) + self._side(reverse, 1)) / 2,
                (self._side(reverse, 0) + self._side(obverse, 1)) / 2]
        total = max(ways, key=lambda s: s.max())
        return [(self.types[t], float(total[t])) for t in np.argsort(-total)[:n]]


def _sides(specimen: Specimen, images_dir: Path) -> dict[str, tuple[Image.Image | None, Image.Image]]:
    """A specimen's photographed sides as (what the model sees, or None if the coin finder missed
    the coin; what the page shows, whose outline _tile measures for itself)."""
    sides: dict[str, tuple[Image.Image | None, Image.Image]] = {}
    for photo in specimen.photos:
        path = image_path(images_dir, photo.key)
        if not path.exists():
            continue
        for side, picture in views_of(Image.open(path), photo.side):
            coin, found = crop_coin(picture)
            sides[side] = (coin if found else None, _roomy(picture))
    return sides


def _roomy(picture: Image.Image) -> Image.Image:
    """The coin with more background round it than the model's crop leaves, so a coin the finder
    caught only part of still shows whole, and its outline can be measured from the background."""
    picture = picture.convert("RGB")
    background = tuple(int(c) for c in _background(np.asarray(picture, dtype=np.int16)))
    x0, y0, x1, y1 = find_coin(picture) or (0, 0, *picture.size)
    side = round(max(x1 - x0, y1 - y0) * 1.3)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    square = Image.new("RGB", (side, side), background)
    square.paste(picture, (round(side / 2 - cx), round(side / 2 - cy)))
    return square


def _outline(coin: Image.Image) -> tuple[float, float, float, float]:
    """The coin's centre (x, y) and radius as shares of its square picture, and how fully it fills
    that circle. Whatever differs from the corners' colour is coin."""
    pixels = np.asarray(coin.convert("RGB").resize((128, 128)), dtype=np.int16)
    corners = np.concatenate([pixels[:6, :6], pixels[:6, -6:], pixels[-6:, :6], pixels[-6:, -6:]]).reshape(-1, 3)
    ink = np.abs(pixels - np.median(corners, axis=0)).sum(axis=2) > 30
    y, x = np.nonzero(ink)
    if not len(x):
        return 0.5, 0.5, 0.0, 0.0
    radius = max(np.ptp(x), np.ptp(y)) / 2 / 128
    return (x.min() + x.max()) / 2 / 128, (y.min() + y.max()) / 2 / 128, radius, ink.mean() / (np.pi * radius ** 2)


def _tile(coin: Image.Image) -> Image.Image:
    """A coin on white, centred, filling the tile, masked to a circle just inside its own rim."""
    cx, cy, radius, _ = _outline(coin)
    side = coin.width
    half = radius * side
    box = (round(cx * side - half), round(cy * side - half), round(cx * side + half), round(cy * side + half))
    coin = coin.convert("RGB").crop(box).resize((TILE, TILE), Image.LANCZOS)
    big = TILE * 4   # drawn large and shrunk, for a smooth edge
    mask = Image.new("L", (big, big), 0)
    r = big / 2 * INSIDE * 0.96
    ImageDraw.Draw(mask).ellipse((big / 2 - r, big / 2 - r, big / 2 + r, big / 2 + r), fill=255)
    tile = Image.new("RGB", (TILE, TILE), (255, 255, 255))
    tile.paste(coin, (0, 0), mask.resize((TILE, TILE), Image.LANCZOS))
    return tile


def _looks(coin: Image.Image) -> tuple[float, float, float, float]:
    """Brightness and detail inside the rim (mean and spread of luminance), roundness, and the
    radius, which is near 0.5 when the coin runs off its picture."""
    cx, cy, radius, roundness = _outline(coin)
    grey = np.asarray(coin.convert("L").resize((96, 96)), dtype=np.float32)
    y, x = np.mgrid[:96, :96]
    inside = (x - cx * 96) ** 2 + (y - cy * 96) ** 2 < (radius * 0.9 * 96) ** 2
    return float(grey[inside].mean()), float(grey[inside].std()), roundness, radius


def showcase(data_dir: Path, site_dir: Path, release: str, seed: int = 1, log=print) -> dict:
    db = sqlite3.connect(f"file:{data_dir / 'dataset.sqlite'}?mode=ro", uri=True)
    names = dict(db.execute("SELECT id, name FROM dataset"))
    db.close()
    sources = {_collection(d) for d, name in names.items() if name in SOURCES}
    holder = {_collection(d): name for d, name in names.items()}
    specimens = [s for s in load(data_dir / "dataset.sqlite") if s.collection in sources]
    images_dir = data_dir / "images"

    query = next((s for s in specimens if s.id == QUERY_SPECIMEN), None)
    if query is None or query.type_id != QUERY_TYPE:
        raise SystemExit(f"No coin {QUERY_SPECIMEN} of {QUERY_TYPE} in the dataset")
    query_sides = _sides(query, images_dir)
    if set(query_sides) != {"obverse", "reverse"} or any(model is None for model, _ in query_sides.values()):
        raise SystemExit(f"Couldn't find both sides of the coin in {query.id}'s photo; run `download` first")

    search = _Search(_release(data_dir, release))
    nearest = search.nearest(search.vector(query_sides["obverse"][0]), search.vector(query_sides["reverse"][0]), 10)
    log("Nearest types to the query photo:\n" + "\n".join(f"  {i + 1:>2} {t} {s:.3f}" for i, (t, s) in enumerate(nearest)))
    if nearest[0][0] != QUERY_TYPE:
        raise SystemExit(f"Sema's first answer is {nearest[0][0]}, not {QUERY_TYPE}: the section would be wrong")

    def photographed(type_id: str) -> tuple[Specimen, Image.Image] | None:
        # The best-kept coin of the type other than the query: whole, then the most detail.
        best = None
        for s in specimens:
            if s.type_id != type_id or s.id == query.id or "obverse" not in (sides := _sides(s, images_dir)):
                continue
            brightness, detail, roundness, radius = _looks(sides["obverse"][1])
            score = (radius < 0.46, detail + brightness)
            if best is None or score > best[0]:
                best = (score, s, sides["obverse"][1])
        return best and best[1:]

    ranked = []   # (rank, type, score, specimen, coin), the winner first
    for rank, (type_id, score) in enumerate(nearest, start=1):
        found = photographed(type_id)
        if found:
            ranked.append((rank, type_id, score, *found))
        elif rank == 1:
            raise SystemExit(f"No CC0 photo of {type_id} besides the query's own")
        if len(ranked) == 1 + RUNNERS_UP:
            break

    # The rest of the field: bright, detailed coins of other types, one per type.
    shown = {t for _, t, *_ in ranked}
    pool = []
    for s in random.Random(seed).sample(specimens, len(specimens)):
        if s.type_id in shown or s.id == query.id or s.denomination not in FILLER_DENOMINATIONS:
            continue
        obverse = _sides(s, images_dir).get("obverse")
        if obverse is None or obverse[0] is None:
            continue
        obverse = obverse[1]
        brightness, detail, roundness, radius = _looks(obverse)
        if brightness >= MIN_BRIGHTNESS and roundness >= MIN_ROUND and radius < 0.46:
            pool.append((detail, s, obverse))
            shown.add(s.type_id)
        if len(pool) >= 6 * COLUMNS * ROWS:
            break
    pool.sort(key=lambda p: -p[0])
    fillers = random.Random(seed).sample(pool[: COLUMNS * ROWS + 8], COLUMNS * ROWS - len(ranked))

    # Lay out the field, then draw every tile into one sheet: the query first, then the field in order.
    slots: list[dict | None] = [None] * (COLUMNS * ROWS)
    for (rank, type_id, score, s, coin), at in zip(ranked, [WINNER_AT] + RANKED_AT):
        slots[at] = {"stage": "match" if rank == 1 else "close", "rank": rank, "score": round(score, 3),
                     "type": type_id, "specimen": s.id, "collection": holder[s.collection], "coin": coin}
    free = iter(fillers)
    for at in range(len(slots)):
        if slots[at] is None:
            _, s, coin = next(free)
            slots[at] = {"stage": "near" if at in NEAR_AT else "far", "type": s.type_id, "specimen": s.id,
                         "collection": holder[s.collection], "coin": coin}

    tiles = [query_sides["obverse"][1]] + [slot.pop("coin") for slot in slots]
    sheet = Image.new("RGB", (SHEET_COLUMNS * TILE, -(-len(tiles) // SHEET_COLUMNS) * TILE), (255, 255, 255))
    for i, coin in enumerate(tiles):
        sheet.paste(_tile(coin), ((i % SHEET_COLUMNS) * TILE, (i // SHEET_COLUMNS) * TILE))

    image = site_dir / "public" / "home" / "identify.webp"
    image.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(image, "WEBP", quality=74, method=6)
    data = {
        "release": release,
        "image": "/home/identify.webp",
        "tile": TILE,
        "sheet": {"columns": SHEET_COLUMNS, "rows": sheet.height // TILE},
        "field": {"columns": COLUMNS, "rows": ROWS},
        "query": {"tile": 0, "type": QUERY_TYPE, "specimen": query.id, "collection": holder[query.collection]},
        "tiles": [{"tile": i + 1, **slot} for i, slot in enumerate(slots)],
        "credits": sorted({holder[query.collection], *(slot["collection"] for slot in slots)}),
    }
    out = site_dir / "src" / "lib" / "home-identify.generated.json"
    out.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    log(f"Wrote {image} ({image.stat().st_size // 1024} KB) and {out}")
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Draw the home page's Identify a coin picture from a Sema release.")
    parser.add_argument("--data", default="data", help="the ML data folder, with dataset.sqlite and images/ (default %(default)s)")
    parser.add_argument("--site", default="../site", help="the site to write into (default %(default)s)")
    parser.add_argument("--release", default="1.0", help="the published release to search with (default %(default)s)")
    args = parser.parse_args()
    showcase(Path(args.data), Path(args.site), args.release)
