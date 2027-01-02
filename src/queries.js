// GET /api/books -> send column j as it is
export const LIST = `
select coalesce(json_agg(json_build_object(
  'id', b.id, 'title', b.title, 'subtitle', b.subtitle, 'author', b.author,
  'updated_at', b.updated_at, 'has_cover', b.cover is not null,
  'chapters', (select count(*) from book_chapters where book_id = b.id)
) order by b.updated_at desc), '[]'::json)::text as j
from book_books b`;

// POST /api/books: title, subtitle, author
export const CREATE = `
with b as (
  insert into book_books(title, subtitle, author) values ($1, $2, $3) returning id
), c as (
  insert into book_chapters(book_id, title, position) select id, 'Chapter One', 1 from b
)
select id::text from b`;

// GET /api/books/:id -> send column j as it is; no row = 404
export const BOOK = `
select json_build_object(
  'id', b.id, 'title', b.title, 'subtitle', b.subtitle, 'author', b.author,
  'has_cover', b.cover is not null,
  'chapters', coalesce((select json_agg(json_build_object(
      'id', c.id, 'title', c.title, 'position', c.position,
      'content', c.content, 'version', c.version) order by c.position)
    from book_chapters c where c.book_id = b.id), '[]'::json)
)::text as j
from book_books b where b.id = $1::uuid`;

// GET /api/books/:id/export?fmt=json -> send column j as it is; no row = 404
export const BACKUP = `
select json_build_object(
  'id', b.id, 'title', b.title, 'subtitle', b.subtitle, 'author', b.author,
  'has_cover', b.cover is not null,
  'chapters', coalesce((select json_agg(json_build_object(
      'id', c.id, 'title', c.title, 'position', c.position,
      'content', c.content, 'version', c.version) order by c.position)
    from book_chapters c where c.book_id = b.id), '[]'::json),
  'cover_b64', translate(encode(b.cover, 'base64'), E'\\n', ''),
  'cover_type', b.cover_type
)::text as j
from book_books b where b.id = $1::uuid`;

// POST /api/books/:id/chapters
export const ADD_CHAPTER = `
insert into book_chapters(book_id, title, position)
select $1::uuid, 'New chapter', coalesce(max(position), 0) + 1
from book_chapters where book_id = $1::uuid
returning id::text, title, position, content, version`;

// PUT /api/chapters/:id: title, cleaned content, chapter id, version, keep; no row = 409
// Before the text is overwritten, the text that was there is kept as an old version (rules in the spec).
// Kept per chapter: the newest 30, plus the last one of every day.
// 29 is right: the query does not see the version it is adding, so 29 old + 1 new = 30
export const SAVE = `
with old as (
  select * from book_chapters where id = $3::uuid and version = $4::int for update
), k as (
  insert into book_revisions(chapter_id, version, title, content)
  select o.id, o.version, o.title, o.content from old o
  where o.content <> ''
    and (o.title <> $1::text or o.content <> $2::text)
    and ($5::boolean
      or o.updated_at < now() - interval '10 minutes'
      or length($2::text) < length(o.content) * 0.8
      or not exists (select 1 from book_revisions
        where chapter_id = o.id and created_at > now() - interval '10 minutes'))
    and not exists (select 1 from (
        select title, content from book_revisions where chapter_id = o.id order by id desc limit 1
      ) last where last.title = o.title and last.content = o.content)
  returning chapter_id
), d as (
  delete from book_revisions where chapter_id in (select chapter_id from k)
    and id not in (select id from book_revisions where chapter_id = $3::uuid order by id desc limit 29)
    and id not in (select max(id) from book_revisions where chapter_id = $3::uuid
      group by (created_at at time zone 'America/Chicago')::date)
), u as (
  update book_chapters c set title = $1::text, content = $2::text, version = c.version + 1, updated_at = now()
  from old where c.id = old.id
  returning c.version, c.book_id
), b as (
  update book_books set updated_at = now() where id in (select book_id from u)
)
select version from u`;

// GET /api/chapters/:id/versions -> send column j as it is
export const VERSIONS = `
select coalesce(json_agg(json_build_object(
  'id', id, 'at', created_at, 'title', title,
  'words', (select count(*) from regexp_matches(
      replace(regexp_replace(content, '<[^>]+>', ' ', 'g'), '&nbsp;', ' '), '\\S+', 'g'))
) order by id desc), '[]'::json)::text as j
from book_revisions where chapter_id = $1::uuid`;

// GET /api/versions/:id -> send column j as it is; no row = 404
export const VERSION = `
select json_build_object('id', id, 'at', created_at, 'title', title, 'content', content)::text as j
from book_revisions where id = $1::bigint`;

// POST /api/chapters/:id/versions: chapter id, title, cleaned content; no row = 404
export const ADD_VERSION = `
insert into book_revisions(chapter_id, version, title, content)
select id, version, $2::text, $3::text from book_chapters where id = $1::uuid
returning id::text`;

// PUT /api/books/:id/order: array of chapter ids, book id
export const ORDER = `
update book_chapters c set position = o.n
from unnest($1::uuid[]) with ordinality as o(id, n)
where c.id = o.id and c.book_id = $2::uuid`;

// POST /api/import: title, subtitle, author, cover as base64 or null, cover type or null,
// JSON text of [{title, content}] with cleaned content
export const IMPORT = `
with b as (
  insert into book_books(title, subtitle, author, cover, cover_type)
  values ($1, $2, $3, decode($4, 'base64'), $5) returning id
), c as (
  insert into book_chapters(book_id, title, position, content)
  select b.id, x.v->>'title', x.n, x.v->>'content'
  from b, jsonb_array_elements($6::text::jsonb) with ordinality as x(v, n)
)
select id::text from b`;

// POST /api/books/:id/import: book id, JSON text of the next [{title, content}]
export const IMPORT_MORE = `
insert into book_chapters(book_id, title, position, content)
select $1::uuid, x.v->>'title',
  (select coalesce(max(position), 0) from book_chapters where book_id = $1::uuid) + x.n,
  x.v->>'content'
from jsonb_array_elements($2::text::jsonb) with ordinality as x(v, n)`;

// PUT /api/books/:id/cover: cover as base64, type, book id
export const SET_COVER = `
update book_books set cover = decode($1, 'base64'), cover_type = $2, updated_at = now()
where id = $3::uuid`;

// GET /cover/:id: no row or no cover = 404
export const GET_COVER = `
select encode(cover, 'base64') as cover, cover_type from book_books where id = $1::uuid`;
