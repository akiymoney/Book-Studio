"""One-time copy of Book Studio's tables to its own database.

Runs at startup only when OLD_DATABASE_URL is set and the new database
has no books yet. Remove this file (and its call in main.py) once the
move is checked and OLD_DATABASE_URL is deleted in Render.
"""
import psycopg

FINGERPRINT = """
SELECT 'book_books' AS t, count(*) AS n, coalesce(md5(string_agg(md5(concat_ws('|', id::text, title, subtitle, author, coalesce(md5(cover),'-'), coalesce(cover_type,'-'), extract(epoch from created_at)::text, extract(epoch from updated_at)::text)), '' ORDER BY id)),'empty') AS fp FROM book_books
UNION ALL
SELECT 'book_chapters', count(*), coalesce(md5(string_agg(md5(concat_ws('|', id::text, book_id::text, title, position::text, content, version::text, extract(epoch from updated_at)::text)), '' ORDER BY id)),'empty') FROM book_chapters
UNION ALL
SELECT 'book_revisions', count(*), coalesce(md5(string_agg(md5(concat_ws('|', id::text, chapter_id::text, version::text, title, content, extract(epoch from created_at)::text)), '' ORDER BY id)),'empty') FROM book_revisions
UNION ALL
SELECT 'book_tts_cache', count(*), coalesce(md5(string_agg(md5(concat_ws('|', h, voice, md5(audio), extract(epoch from created_at)::text)), '' ORDER BY h COLLATE "C")),'empty') FROM book_tts_cache;
"""

TABLES = [
    ("book_books", "id,title,subtitle,author,cover,cover_type,created_at,updated_at"),
    ("book_chapters", "id,book_id,title,position,content,version,updated_at"),
    ("book_revisions", "id,chapter_id,version,title,content,created_at"),
    ("book_tts_cache", "h,voice,audio,created_at"),
]


class BookCopyError(RuntimeError):
    pass


def _fingerprints(conn):
    return conn.execute(FINGERPRINT).fetchall()


def copy_books(old_url, new_url, schema, _fail_after=None):
    """Copy the 4 book tables old -> new. Returns True if copied.

    Does nothing (False) when old_url is unset or the new database
    already has books. On any failure rolls the new database back,
    logs without addresses or book text, and raises BookCopyError so
    the app does not start.
    """
    if not old_url:
        return False
    step = "open new database"
    new = None
    try:
        new = psycopg.connect(new_url)
        step = "check new database"
        exists = new.execute("select to_regclass('book_books')").fetchone()[0]
        if exists and new.execute("select count(*) from book_books").fetchone()[0]:
            new.rollback()
            return False
        step = "open old database"
        with psycopg.connect(old_url) as old:
            # first statement: one fixed, read-only moment
            old.execute("set transaction isolation level repeatable read read only")
            step = "make tables"
            new.execute(schema)
            step = "count old books"
            if not old.execute("select count(*) from book_books").fetchone()[0]:
                raise BookCopyError("old book_books is empty")
            for table, cols in TABLES:
                step = "copy " + table
                rows = old.execute(f"select {cols} from {table}").fetchall()
                marks = ",".join(["%s"] * len(cols.split(",")))
                with new.cursor() as cur:
                    cur.executemany(f"insert into {table}({cols}) values({marks})", rows)
                if _fail_after == table:  # tests only: break halfway
                    raise BookCopyError("test break after " + table)
            step = "set revision sequence"
            top = new.execute("select max(id) from book_revisions").fetchone()[0]
            if top is None:
                new.execute("select setval('book_revisions_id_seq', 1, false)")
            else:
                new.execute("select setval('book_revisions_id_seq', %s)", (top,))
            step = "compare fingerprints"
            before, after = _fingerprints(old), _fingerprints(new)
            if before != after:
                raise BookCopyError("fingerprints differ")
        step = "commit"
        new.commit()
    except Exception as e:
        if new is not None:
            try:
                new.rollback()
            except Exception:
                pass
        # step and error type only: messages can carry the address
        print(f"BOOK COPY FAILED, nothing was saved: {step}: {type(e).__name__}", flush=True)
        raise BookCopyError(step) from None
    finally:
        if new is not None:
            new.close()
    print("BOOK COPY OK", flush=True)
    for table, n, fp in after:
        print(f"{table} {n} {fp}", flush=True)
    return True
