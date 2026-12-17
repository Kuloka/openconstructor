-- openconstructor Pro: Patreon (or GitHub Sponsors), the Pro AI allowance and page analytics.
-- Run in the Supabase SQL editor AFTER publish.sql and manage.sql. Safe to run more than once.
--
-- How someone becomes Pro through Patreon (the main way):
--   1. They join the Pro tier on Patreon and press "connect Patreon" in the Pro window.
--   2. The worker (/api/patreon/callback, /api/patreon/webhook) keeps public.patrons up to date.
-- Through GitHub Sponsors (if it is ever approved):
--   1. They sponsor github.com/sponsors/<you> on a tier of at least PRO_MIN_USD (worker var, default 5).
--   2. GitHub calls the worker (/api/sponsors/webhook), which writes a row in public.sponsors.
--   3. Their openconstructor account has GitHub linked (signed in with GitHub, or "link GitHub" in the Pro window).
--   is_pro() matches the two through auth.identities. Nothing to copy by hand.
-- ---------------------------------------------------------------- Patreon members (written by the worker only)
create table if not exists public.patrons (
  patreon_id text primary key,
  user_id    uuid unique references auth.users (id) on delete cascade,   -- null until they press "connect Patreon"
  active     boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.patrons enable row level security;

-- Manual grants (a crypto payment, a gift, yourself): insert into public.pro_grants (user_id, until).

-- ---------------------------------------------------------------- sponsors (written by the worker only)
create table if not exists public.sponsors (
  github_id  bigint primary key,
  login      text not null,
  monthly    integer not null default 0,     -- tier price in dollars a month (one-time: the amount paid)
  one_time   boolean not null default false,
  active     boolean not null default true,
  until      timestamptz,                    -- one-time sponsorships: Pro for 31 days; null = while active
  updated_at timestamptz not null default now()
);
alter table public.sponsors enable row level security;   -- no policies: only the service role sees it

create table if not exists public.pro_grants (
  user_id uuid primary key references auth.users (id) on delete cascade,
  until   timestamptz,                       -- null = forever
  note    text
);
alter table public.pro_grants enable row level security;

-- Is this account Pro right now? min_usd = the smallest monthly tier that counts.
create or replace function public.is_pro(uid uuid, min_usd integer default 5)
returns boolean language sql stable security definer set search_path = '' as $$
  select uid is not null and (
    exists (select 1 from public.pro_grants g where g.user_id = uid and (g.until is null or g.until > now()))
    or exists (select 1 from public.patrons p where p.user_id = uid and p.active)
    or exists (
      select 1 from auth.identities i
      join public.sponsors s on s.github_id::text = i.provider_id
      where i.user_id = uid and i.provider = 'github'
        and s.active and s.monthly >= min_usd and (s.until is null or s.until > now())
    )
  );
$$;
-- authenticated needs it for the page_stats policy below (account ids are random, so this tells nobody anything)
revoke all on function public.is_pro(uuid, integer) from public, anon;
grant execute on function public.is_pro(uuid, integer) to authenticated, service_role;

-- The signed-in user's own status, for the Pro window (only ever about the caller)
create or replace function public.my_pro()
returns json language sql stable security definer set search_path = '' as $$
  select json_build_object(
    'pro', public.is_pro(auth.uid()),
    'github', (select i.identity_data->>'user_name' from auth.identities i where i.user_id = auth.uid() and i.provider = 'github' limit 1),
    'patreon', exists (select 1 from public.patrons p where p.user_id = auth.uid())
  );
$$;
revoke all on function public.my_pro() from public, anon;
grant execute on function public.my_pro() to authenticated;

-- Is the author of this published page Pro? (the worker leaves the "Made with" badge off their pages)
create or replace function public.page_owner_pro(p_slug text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select public.is_pro(p.owner) from public.pages p where p.slug = p_slug), false);
$$;
revoke all on function public.page_owner_pro(text) from public, anon, authenticated;
grant execute on function public.page_owner_pro(text) to service_role;

-- ---------------------------------------------------------------- Pro AI allowance (server only)
-- who = 'u:<user id>' or '*' (everyone). micro = millionths of a dollar. Same shape as Kyvon.
create table if not exists public.spend (
  who   text not null,
  day   date not null default (now() at time zone 'utc')::date,
  micro bigint not null default 0,
  primary key (who, day)
);
alter table public.spend enable row level security;

drop function if exists public.spend_today(text);
create function public.spend_today(p_who text) returns table (mine bigint, everyone bigint, week bigint)
language sql security definer set search_path = '' as $$
  select
    coalesce((select micro from public.spend where who = p_who and day = (now() at time zone 'utc')::date), 0),
    coalesce((select micro from public.spend where who = '*'   and day = (now() at time zone 'utc')::date), 0),
    coalesce((select sum(micro) from public.spend where who = p_who
              and day >= date_trunc('week', (now() at time zone 'utc'))::date), 0)::bigint;
$$;

create or replace function public.spend_add(p_who text, p_micro bigint) returns bigint
language plpgsql security definer set search_path = '' as $$
declare total bigint;
begin
  insert into public.spend (who, micro) values ('*', p_micro)
    on conflict (who, day) do update set micro = public.spend.micro + excluded.micro;
  insert into public.spend (who, micro) values (p_who, p_micro)
    on conflict (who, day) do update set micro = public.spend.micro + excluded.micro
    returning micro into total;
  if random() < 0.01 then
    delete from public.spend where day < (now() at time zone 'utc')::date - 30;
  end if;
  return total;
end $$;

revoke all on function public.spend_today(text) from public, anon, authenticated;
revoke all on function public.spend_add(text, bigint) from public, anon, authenticated;
grant execute on function public.spend_today(text) to service_role;
grant execute on function public.spend_add(text, bigint) to service_role;

-- ---------------------------------------------------------------- page analytics
-- One row per page, day, country and source site. No IPs, no cookies, no personal data.
-- Collected for every page (so a new Pro sees their history); only Pro authors can read it.
create table if not exists public.page_stats (
  slug    text not null references public.pages (slug) on delete cascade on update cascade,
  day     date not null default (now() at time zone 'utc')::date,
  country text not null default '',          -- two letters from Cloudflare, '' if unknown
  source  text not null default '',          -- the referring site's host, '' = direct
  views   bigint not null default 0,
  primary key (slug, day, country, source)
);
alter table public.page_stats enable row level security;

drop policy if exists "pro owners read stats" on public.page_stats;
create policy "pro owners read stats" on public.page_stats for select to authenticated using (
  exists (select 1 from public.pages p where p.slug = page_stats.slug and p.owner = (select auth.uid()))
  and public.is_pro((select auth.uid()))
);
grant select on public.page_stats to authenticated;

create or replace function public.page_hit(p_slug text, p_country text, p_source text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.pages where slug = p_slug and not hidden and not paused) then return; end if;
  update public.pages set views = views + 1 where slug = p_slug;
  insert into public.page_stats as s (slug, country, source, views)
    values (p_slug, upper(left(coalesce(p_country, ''), 2)), left(lower(coalesce(p_source, '')), 80), 1)
    on conflict (slug, day, country, source) do update set views = s.views + 1;
  if random() < 0.001 then
    delete from public.page_stats where day < (now() at time zone 'utc')::date - 400;
  end if;
end $$;
revoke all on function public.page_hit(text, text, text) from public;
grant execute on function public.page_hit(text, text, text) to anon, authenticated;
