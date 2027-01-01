-- The 3 tables Book Studio uses, for a fresh database. Never run by the app.
create table if not exists book_books(
 id uuid primary key default gen_random_uuid(),
 title text not null, subtitle text not null default '', author text not null default '',
 cover bytea, cover_type text,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table if not exists book_chapters(
 id uuid primary key default gen_random_uuid(),
 book_id uuid not null references book_books(id) on delete cascade,
 title text not null default 'Untitled', position int not null,
 content text not null default '', version int not null default 1,
 updated_at timestamptz not null default now(),
 unique(book_id, position) deferrable initially deferred);
create table if not exists book_revisions(
 id bigserial primary key,
 chapter_id uuid not null references book_chapters(id) on delete cascade,
 version int not null, title text not null, content text not null,
 created_at timestamptz not null default now());
