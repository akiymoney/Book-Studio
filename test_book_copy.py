"""Tests for the one-time book copy, against two throwaway Postgres
databases (never the live ones). Set TEST_OLD_DATABASE_URL and
TEST_NEW_DATABASE_URL to two empty throwaway databases, then run:
    python test_book_copy.py
Remove with book_copy.py once the move is checked.
"""
import os, sys, uuid
from datetime import datetime, timezone

import psycopg

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("DATABASE_URL", "postgresql://unused")
from book_copy import BookCopyError, copy_books, _fingerprints  # noqa: E402
from main import SCHEMA  # noqa: E402

OLD = os.environ.get("TEST_OLD_DATABASE_URL", "")
NEW = os.environ.get("TEST_NEW_DATABASE_URL", "")
if not OLD or not NEW:
    print("skipped: set TEST_OLD_DATABASE_URL and TEST_NEW_DATABASE_URL")
    raise SystemExit(0)

DROP = "drop table if exists book_tts_cache,book_revisions,book_chapters,book_books cascade"
TS = datetime(2026, 12, 20, 10, 11, 12, 123456, tzinfo=timezone.utc)


def reset(url):
    with psycopg.connect(url, autocommit=True) as c:
        c.execute(DROP)


def fill_old():
    reset(OLD)
    b1, b2, ch1, ch2, ch3 = (uuid.uuid4() for _ in range(5))
    with psycopg.connect(OLD) as c:
        c.execute(SCHEMA)
        c.execute("insert into book_books values(%s,%s,%s,%s,%s,%s,%s,%s)",
                  (b1, "Café 📚", "süb", "Åuthør", b"\x89PNGcover", "image/png", TS, TS))
        c.execute("insert into book_books values(%s,'No cover','','',null,null,%s,%s)", (b2, TS, TS))
        c.execute("insert into book_chapters values(%s,%s,'One',1,%s,3,%s)", (ch1, b1, "x" * 80000, TS))
        c.execute("insert into book_chapters values(%s,%s,'Empty',2,'',1,%s)", (ch2, b1, TS))
        c.execute("insert into book_chapters values(%s,%s,'Only',1,'héllo 🌍',1,%s)", (ch3, b2, TS))
        # gaps in revision ids: 1, then 10, then 249
        for rid, ch in ((1, ch1), (10, ch1), (249, ch3)):
            c.execute("insert into book_revisions values(%s,%s,1,'t','cóntent ✨',%s)", (rid, ch, TS))
        c.execute("insert into book_tts_cache values('h1','af_heart',%s,%s)", (b"audio", TS))
    return ch1


def counts(url):
    with psycopg.connect(url) as c:
        if not c.execute("select to_regclass('book_books')").fetchone()[0]:
            return None
        return _fingerprints(c)


# 5. No OLD_DATABASE_URL: nothing happens
reset(NEW)
assert copy_books("", NEW, SCHEMA) is False and counts(NEW) is None
print("5 no OLD_DATABASE_URL: ok")

# 1. Normal copy
ch1 = fill_old()
reset(NEW)
assert copy_books(OLD, NEW, SCHEMA) is True
assert counts(OLD) == counts(NEW), (counts(OLD), counts(NEW))
with psycopg.connect(NEW) as c:
    rid = c.execute("insert into book_revisions(chapter_id,version,title,content) "
                    "values(%s,4,'t','new') returning id", (ch1,)).fetchone()[0]
    assert rid == 250, rid
print("1 normal copy + next revision id 250: ok")

# 2. Second start: nothing copied again
before = counts(NEW)
assert copy_books(OLD, NEW, SCHEMA) is False
assert counts(NEW) == before
print("2 second start: ok")

# 3. Break halfway, after the chapters
old_before = counts(OLD)
reset(NEW)
try:
    copy_books(OLD, NEW, SCHEMA, _fail_after="book_chapters")
    raise AssertionError("should have raised")
except BookCopyError:
    pass
assert counts(NEW) is None, counts(NEW)  # rolled back, no tables/rows
assert counts(OLD) == old_before
print("3 break halfway: ok")

# 4. Old database empty: does not start
reset(OLD)
with psycopg.connect(OLD, autocommit=True) as c:
    c.execute(SCHEMA)
reset(NEW)
try:
    copy_books(OLD, NEW, SCHEMA)
    raise AssertionError("should have raised")
except BookCopyError:
    pass
assert counts(NEW) is None
print("4 old empty: ok")
print("all book copy tests passed")
