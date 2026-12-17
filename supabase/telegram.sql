-- Form messages in Telegram (server/telegram.js). Run once in the Supabase SQL editor.
-- One linked chat per account; only the worker (service role) reads and writes this table.
create table if not exists public.telegram_links (
  owner uuid primary key references auth.users (id) on delete cascade,
  chat_id bigint not null unique,
  created_at timestamptz not null default now()
);
alter table public.telegram_links enable row level security;
revoke all on public.telegram_links from anon, authenticated;
