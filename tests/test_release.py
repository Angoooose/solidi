import gzip
import sqlite3

from pipeline import release

ALLOWED = ["odbl", "publicdomain", "cc0", "/by/"]


def _source(path):
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE dataset (id TEXT PRIMARY KEY, slug TEXT, name TEXT, data_licence TEXT, image_licence TEXT, commercial_ok INTEGER NOT NULL);
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE coin_type (id TEXT PRIMARY KEY, dataset_id TEXT, parent_id TEXT);
        CREATE TABLE legend (id INTEGER PRIMARY KEY, type_id TEXT, compact TEXT);
        CREATE VIRTUAL TABLE legend_fts USING fts5(compact, content='legend', content_rowid='id');
        CREATE TABLE type_match (type_id TEXT, uri TEXT, relation TEXT, target_type_id TEXT, PRIMARY KEY (type_id, uri));
        CREATE TABLE specimen (id TEXT PRIMARY KEY, dataset_id TEXT);
        CREATE TABLE specimen_type (specimen_id TEXT, type_id TEXT, PRIMARY KEY (specimen_id, type_id));
        CREATE TABLE image (id INTEGER PRIMARY KEY, specimen_id TEXT, url TEXT);
        CREATE TABLE article (entity_id TEXT, extract TEXT);
        CREATE TABLE holder_stat (institution_id TEXT, photographed INTEGER);
        INSERT INTO build_info VALUES ('built_at', '2026-11-22T04:48:25+00:00');
        INSERT INTO dataset VALUES
          ('ocre', 'ocre', 'OCRE', 'http://opendatacommons.org/licenses/odbl/', NULL, 1),
          ('cn', 'cn', 'Corpus<br> Nummorum', 'http://creativecommons.org/licenses/by-nc-sa/3.0/', NULL, 0),
          ('pas', NULL, 'PAS', 'http://creativecommons.org/licenses/by/3.0/', NULL, 1),
          ('berlin', NULL, 'Berlin', 'https://creativecommons.org/licenses/by-sa/4.0/deed.en', NULL, 0),
          ('ashmolean', NULL, 'Ashmolean', 'https://hcr.ashmus.ox.ac.uk/content/copyright', NULL, 0);
        INSERT INTO coin_type VALUES ('ocre/1', 'ocre', NULL), ('cn/1', 'cn', NULL), ('cn/1a', 'cn', 'cn/1');
        INSERT INTO legend (type_id, compact) VALUES ('ocre/1', 'IMPTRAIANO'), ('cn/1', 'BASILEOS');
        INSERT INTO type_match VALUES ('ocre/1', 'x', 'exact', 'cn/1');
        INSERT INTO specimen VALUES ('s-pas', 'pas'), ('s-berlin', 'berlin'), ('s-ash', 'ashmolean'), ('s-pas-cn', 'pas');
        INSERT INTO specimen_type VALUES ('s-pas', 'ocre/1'), ('s-berlin', 'ocre/1'), ('s-ash', 'ocre/1'), ('s-pas-cn', 'cn/1');
        INSERT INTO image (specimen_id, url) VALUES ('s-pas', 'a'), ('s-berlin', 'b'), ('s-ash', 'c'), ('s-pas-cn', 'd');
        INSERT INTO article VALUES ('trajan', 'Trajan was...');
        INSERT INTO legend_fts (legend_fts) VALUES ('rebuild');
    """)
    db.commit()
    db.close()


def test_releasable():
    assert release.releasable("http://opendatacommons.org/licenses/odbl/", ALLOWED)
    assert release.releasable("http://creativecommons.org/licenses/by/3.0/", ALLOWED)
    assert release.releasable("https://creativecommons.org/publicdomain/zero/1.0/", ALLOWED)
    assert not release.releasable("https://creativecommons.org/licenses/by-sa/4.0/", ALLOWED)
    assert not release.releasable("http://creativecommons.org/licenses/by-nc-sa/3.0/", ALLOWED)
    assert not release.releasable("https://hcr.ashmus.ox.ac.uk/content/copyright", ALLOWED)
    assert not release.releasable(None, ALLOWED)


def test_slim_keeps_only_odbl_compatible_data(tmp_path):
    _source(tmp_path / "solidi.sqlite")
    info = release.slim(tmp_path / "solidi.sqlite", tmp_path / "out.sqlite", ALLOWED)
    db = sqlite3.connect(tmp_path / "out.sqlite")
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert not tables & {"legend_fts", "legend_fts_data", "article", "holder_stat"}
    assert "readme" in tables
    assert [r[0] for r in db.execute("SELECT id FROM coin_type")] == ["ocre/1"]
    assert [r[0] for r in db.execute("SELECT type_id FROM legend")] == ["ocre/1"]
    assert db.execute("SELECT target_type_id FROM type_match").fetchone() == (None,)
    # Berlin (BY-SA) and the Ashmolean (own terms) leave; so does a PAS coin linked only to a CN type.
    assert [r[0] for r in db.execute("SELECT id FROM specimen")] == ["s-pas"]
    assert [r[0] for r in db.execute("SELECT url FROM image")] == ["a"]
    assert sorted(r[0] for r in db.execute("SELECT id FROM dataset")) == ["ocre", "pas"]
    assert info["after"] == {"coin_type": 1, "specimen": 1, "image": 1}


def test_build_release_writes_gzip_checksum_and_notes(tmp_path):
    _source(tmp_path / "solidi.sqlite")
    out_dir, _ = release.build_release(tmp_path, ALLOWED)
    raw = gzip.decompress((out_dir / release.ASSET).read_bytes())
    assert raw.startswith(b"SQLite format 3")
    assert (out_dir / f"{release.ASSET}.sha256").read_text().endswith(f"  {release.ASSET}\n")
    notes = (out_dir / "NOTES.md").read_text()
    assert "- Corpus Nummorum: CC BY-NC-SA 3.0" in notes
    assert "- PAS: CC BY 3.0" in notes
    assert not (out_dir / "solidi.sqlite").exists()


class _FakeHub:
    """Hugging Face as `publish_hub` sees it: a dataset repo, its tags, a commit and the files it reports."""

    def __init__(self, tags=(), private=False, corrupt=None, files=None):
        self.tags, self.private, self.corrupt, self.calls = list(tags), private, corrupt, []
        self.files = dict(files or {".gitattributes": b"*.gz filter=lfs"})

    def whoami(self):
        return {"name": "someone"}

    def create_repo(self, repo, *, repo_type, **kw):
        assert repo_type == "dataset"

    def repo_info(self, repo, *, repo_type):
        from types import SimpleNamespace
        return SimpleNamespace(private=self.private)

    def list_repo_refs(self, repo, *, repo_type):
        from types import SimpleNamespace
        assert repo_type == "dataset"
        return SimpleNamespace(tags=[SimpleNamespace(name=t) for t in self.tags])

    def upload_folder(self, *, repo_id, folder_path, repo_type, allow_patterns, delete_patterns, **kw):
        from fnmatch import fnmatch
        from pathlib import Path
        from types import SimpleNamespace
        assert repo_type == "dataset"
        root = Path(folder_path)
        sent = {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}
        sent = {n: d for n, d in sent.items() if any(fnmatch(n, pat) for pat in allow_patterns)}
        self.files = {n: d for n, d in self.files.items() if not fnmatch(n, delete_patterns)} | sent
        if self.corrupt:
            self.files[self.corrupt] += b"!"
        return SimpleNamespace(oid="abc123")

    def create_tag(self, repo, *, tag, revision, repo_type, **kw):
        assert repo_type == "dataset"
        self.tags.append(tag)
        self.calls.append(f"tag {tag} at {revision}")

    def dataset_info(self, repo, *, revision, files_metadata):
        import hashlib
        from types import SimpleNamespace
        lfs = lambda name, data: SimpleNamespace(sha256=hashlib.sha256(data).hexdigest()) \
            if name.endswith((".gz", ".parquet")) else None
        blob = lambda data: hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()
        return SimpleNamespace(siblings=[SimpleNamespace(rfilename=n, lfs=lfs(n, d), blob_id=blob(d))
                                         for n, d in self.files.items()])


def test_publish_hub_uploads_tags_and_checks_every_file(tmp_path):
    import pytest
    _source(tmp_path / "solidi.sqlite")
    out_dir, info = release.build_release(tmp_path, ALLOWED)
    quiet = lambda *a: None
    fake = _FakeHub()
    done = release.publish_hub(out_dir, info, "solidiorg/solidi", api=fake, log=quiet)
    assert done["tag"] == "data-2026-11-22" and fake.calls == ["tag data-2026-11-22 at abc123"]
    tables = {f"data/{t}.parquet" for t in info["tables"]}
    assert set(fake.files) == {release.ASSET, f"{release.ASSET}.sha256", "README.md", ".gitattributes", *tables}
    assert "NOTES.md" not in fake.files

    # A table an earlier release had and this one doesn't leaves the main branch.
    stale = _FakeHub(files={".gitattributes": b"", "data/article.parquet": b"old"})
    release.publish_hub(out_dir, info, "solidiorg/solidi", api=stale, log=quiet)
    assert "data/article.parquet" not in stale.files
    assert (out_dir / "README.md").read_text().startswith("---\nlicense: odbl\n")

    with pytest.raises(SystemExit, match="already has data-2026-11-22"):    # a release never changes
        release.publish_hub(out_dir, info, "solidiorg/solidi", api=fake, log=quiet)
    with pytest.raises(SystemExit, match="is private"):
        release.publish_hub(out_dir, info, "solidiorg/solidi", api=_FakeHub(private=True), log=quiet)
    with pytest.raises(SystemExit, match=f"{release.ASSET}: differs"):
        release.publish_hub(out_dir, info, "solidiorg/solidi", api=_FakeHub(corrupt=release.ASSET), log=quiet)
    with pytest.raises(SystemExit, match="data/coin_type.parquet: differs"):
        release.publish_hub(out_dir, info, "solidiorg/solidi", api=_FakeHub(corrupt="data/coin_type.parquet"), log=quiet)
    with pytest.raises(SystemExit, match="README.md: differs"):
        release.publish_hub(out_dir, info, "solidiorg/solidi", api=_FakeHub(corrupt="README.md"), log=quiet)
    (out_dir / "data" / "legend.parquet").unlink()
    with pytest.raises(SystemExit, match="doesn't hold this build's tables"):
        release.publish_hub(out_dir, info, "solidiorg/solidi", api=_FakeHub(), log=quiet)
    with pytest.raises(SystemExit, match="run `solidi release` first"):
        release.publish_hub(tmp_path, info, "solidiorg/solidi", api=_FakeHub(), log=quiet)


def test_dataset_card(tmp_path):
    _source(tmp_path / "solidi.sqlite")
    out_dir, info = release.build_release(tmp_path, ALLOWED)
    card = release.dataset_card(info, "solidiorg/solidi", 69.0)
    meta, body = card.split("---\n")[1], card.split("---\n", 2)[2]
    assert "license: odbl\n" in meta and "viewer" not in meta and "size_categories: [n<1K]\n" in meta
    assert "- config_name: coin_type\n  data_files: data/coin_type.parquet\n  default: true\n" in meta
    assert "- config_name: specimen\n  data_files: data/specimen.parquet\n- " in meta
    assert meta.count("config_name:") == len(info["tables"]) and "default: true" not in meta.replace(
        "coin_type.parquet\n  default: true", "")
    assert [line for line in body.splitlines() if line.startswith("#")] == [
        "# Solidi", "## Licence", "## Tables", "## How it's made", "## Sources", "## Citation"]
    assert f"https://huggingface.co/datasets/solidiorg/solidi/resolve/main/{release.ASSET}" in card
    assert "| `coin_type` | 1 | The centre" in card and "| `article`" not in card
    assert "- PAS: CC BY 3.0" in card and "- Berlin: CC BY-SA 4.0" in card     # sources, and what was left out
    assert "2 types, 3 specimens and the Wikipedia introductions" in card
    assert "note   = {Release data-2026-11-22}" in card


def test_size_category():
    assert release.size_category(999) == "n<1K"
    assert release.size_category(93_975) == "10K<n<100K"
    assert release.size_category(100_000) == "100K<n<1M"


def test_every_released_table_is_described():
    import re
    from pathlib import Path
    schema = (Path(release.__file__).parent / "schema.sql").read_text()
    made = set(re.findall(r"^CREATE TABLE (\w+)", schema, re.M)) | {"readme"}
    assert made - set(release.SITE_ONLY + release.NOT_ODBL) == set(release.TABLE_NOTES)


def test_build_release_writes_each_table_as_parquet(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq
    _source(tmp_path / "solidi.sqlite")
    out_dir, info = release.build_release(tmp_path, ALLOWED)
    files = sorted(p.stem for p in (out_dir / "data").glob("*.parquet"))
    assert files == sorted(info["tables"]) and "article" not in files
    for table, rows in info["tables"].items():
        assert pq.read_table(out_dir / "data" / f"{table}.parquet").num_rows == rows
    dataset = pq.read_table(out_dir / "data" / "dataset.parquet")
    assert dataset.schema.field("commercial_ok").type == pa.int64()
    assert dataset.schema.field("name").type == pa.string()
    assert sorted(dataset.column("id").to_pylist()) == ["ocre", "pas"]
