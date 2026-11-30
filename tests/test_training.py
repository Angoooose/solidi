import gzip
import sqlite3
from pathlib import Path

import pytest
import yaml

from pipeline import training

POLICY = {
    "ans": {"use": "train", "photos": "public domain before 1925", "basis": "public domain", "checked": "2026-11-29"},
    "vienna": {"use": "train", "photos": "coin pages", "basis": "CC BY-NC-SA 3.0 AT", "checked": "2026-11-29"},
    "princeton": {"use": "test", "photos": "personal and scholarly use", "basis": "scholarly use", "checked": "2026-11-29"},
    "pas": {"use": "exclude", "reason": "terms forbid AI training"},
}


def test_usable_follows_each_collections_entry_and_leaves_out_unlisted_ones():
    assert training.usable("ans", POLICY) == ("train", "public domain")
    assert training.usable("princeton", POLICY) == ("test", "scholarly use")
    assert training.usable("pas", POLICY) == (None, "terms forbid AI training")
    assert training.usable("new-museum", POLICY) == (None, "not reviewed: no entry in model_photos")


def test_policy_mistakes_stop_the_build():
    with pytest.raises(SystemExit, match="use should be one of"):
        training.check_policy({"x": {"use": "maybe"}})
    with pytest.raises(SystemExit, match="use train needs basis"):
        training.check_policy({"x": {"use": "train", "photos": "p", "checked": "2026-11-29"}})
    with pytest.raises(SystemExit, match="use exclude needs reason"):
        training.check_policy({"x": {"use": "exclude"}})


def test_sources_yaml_model_photos_is_valid():
    config = yaml.safe_load((Path(__file__).parent.parent / "data" / "sources.yaml").read_text())
    policy = training.check_policy(config["model_photos"])
    assert policy["https://finds.org.uk/"]["use"] == "exclude"            # its terms forbid it, even for grading
    assert policy["https://numismatics.org/sitnam/"]["use"] == "train"
    assert policy["https://catalog.princeton.edu/numismatics"]["use"] == "test"


def test_training_file_holds_only_train_and_test_coins_and_says_which(tmp_path):
    db = sqlite3.connect(tmp_path / "solidi.sqlite")
    db.executescript("""
        CREATE TABLE dataset (id TEXT PRIMARY KEY, slug TEXT, name TEXT, data_licence TEXT, image_licence TEXT);
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE coin_type (id TEXT PRIMARY KEY, dataset_id TEXT, mint_id TEXT, obv_description TEXT,
                                rev_description TEXT, obv_legend TEXT, rev_legend TEXT, title TEXT);
        CREATE TABLE type_person (type_id TEXT, person_id TEXT, role TEXT);
        CREATE TABLE type_denomination (type_id TEXT, denomination_id TEXT);
        CREATE TABLE specimen (id TEXT PRIMARY KEY, dataset_id TEXT, weight_g REAL);
        CREATE TABLE specimen_type (specimen_id TEXT, type_id TEXT);
        CREATE TABLE image (id INTEGER PRIMARY KEY, specimen_id TEXT, side TEXT, url TEXT, iiif_service TEXT);
        INSERT INTO build_info VALUES ('built_at', '2026-11-22T04:48:25+00:00');
        INSERT INTO dataset VALUES
          ('ocre', 'ocre', 'OCRE', 'http://opendatacommons.org/licenses/odbl/', NULL),
          ('ans', NULL, 'ANS', 'http://opendatacommons.org/licenses/odbl/', NULL),
          ('princeton', NULL, 'Princeton', 'http://opendatacommons.org/licenses/odbl/', NULL),
          ('pas', NULL, 'PAS', 'http://creativecommons.org/licenses/by/3.0/', NULL),
          ('new-museum', NULL, 'New Museum', 'https://creativecommons.org/publicdomain/zero/1.0/', NULL);
        INSERT INTO coin_type VALUES ('ocre/1', 'ocre', 'rome', 'Head', 'Victory', 'IMP', 'COS', 'RIC 1'),
                                     ('ocre/2', 'ocre', 'rome', 'Head', 'Pax', 'IMP', 'COS', 'RIC 2');
        INSERT INTO type_person VALUES ('ocre/1', 'trajan', 'portrait_obverse'), ('ocre/2', 'trajan', 'portrait_obverse');
        INSERT INTO type_denomination VALUES ('ocre/1', 'denarius'), ('ocre/2', 'denarius');
        INSERT INTO specimen VALUES ('a', 'ans', 3.1), ('p', 'princeton', 3.0), ('x', 'pas', 3.2),
                                    ('n', 'new-museum', 3.3), ('nophoto', 'ans', 3.0);
        INSERT INTO specimen_type VALUES ('a', 'ocre/1'), ('p', 'ocre/1'), ('x', 'ocre/2'), ('n', 'ocre/2'), ('nophoto', 'ocre/2');
        INSERT INTO image (specimen_id, side, url) VALUES ('a', 'obverse', 'u1'), ('p', 'obverse', 'u2'),
                                                          ('x', 'obverse', 'u3'), ('n', 'obverse', 'u4');
    """)
    db.commit()
    db.close()
    out, info = training.build_training(tmp_path, POLICY)

    assert out.name == "dataset.sqlite.gz"
    (tmp_path / "check.sqlite").write_bytes(gzip.decompress(out.read_bytes()))
    db = sqlite3.connect(tmp_path / "check.sqlite")
    assert [r[0] for r in db.execute("SELECT id FROM specimen ORDER BY id")] == ["a", "p"]
    assert [r[0] for r in db.execute("SELECT url FROM image ORDER BY url")] == ["u1", "u2"]
    # Only the type the kept coins belong to, and its labels; the catalogue stays for its slug.
    assert [r[0] for r in db.execute("SELECT id FROM coin_type")] == ["ocre/1"]
    assert db.execute("SELECT count(*) FROM type_person").fetchone()[0] == 1
    assert list(db.execute("SELECT id, model_use, model_basis FROM dataset ORDER BY id")) == [
        ("ans", "train", "public domain"), ("ocre", None, None), ("princeton", "test", "scholarly use")]
    assert "do not publish" in dict(db.execute("SELECT key, value FROM readme"))["use"]
    assert info["used"] == [("Princeton", "test", 1), ("ANS", "train", 1)]
    assert info["left_out"] == [("New Museum", "not reviewed: no entry in model_photos"),
                                ("PAS", "terms forbid AI training")]
