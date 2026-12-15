-- 109: auto-heal for published passports missing baked renders.
--
-- cover.png / page-<n>.png / cover_thumbnail are produced by the web designer's
-- publish step in a browser canvas, so they cannot be generated in SQL. When a
-- passport is published directly via SQL (bypassing that step) it ends up with
-- null render columns and its graphics do not show in the apps. This trigger
-- ENQUEUES such passports; the render worker (a headless-browser job that runs
-- the real CoverSvg/PageSvg + cover-thumbnail renderers) drains the queue, writes
-- the images back, and the row then no longer matches so it is not re-enqueued.
--
-- Rendering cannot happen in Postgres, so this flags rather than fixes; pair it
-- with the render worker run on a schedule or on demand.

create table if not exists public.passport_render_queue (
  passport_id  uuid        primary key references public.passports(id) on delete cascade,
  reason       text        not null,
  enqueued_at  timestamptz not null default now(),
  processed_at timestamptz
);

alter table public.passport_render_queue enable row level security;
-- No policies on purpose: only the service role (render worker) and platform
-- admins (who bypass RLS) read or write this operational queue.

create or replace function public.enqueue_passport_render()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_missing text;
begin
  if coalesce(new.is_published, false) is distinct from true then
    return new;
  end if;
  v_missing := array_to_string(array_remove(array[
    case when new.cover_thumbnail is null then 'cover_thumbnail' end,
    case when new.cover_image_url  is null then 'cover_image_url'  end,
    case when new.page_image_urls  is null then 'page_image_urls'  end
  ], null), ',');
  if coalesce(v_missing, '') = '' then
    return new;  -- all renders present, nothing to flag
  end if;
  insert into public.passport_render_queue (passport_id, reason)
  values (new.id, v_missing)
  on conflict (passport_id)
    do update set reason = excluded.reason, enqueued_at = now(), processed_at = null;
  return new;
end;
$$;

drop trigger if exists trg_enqueue_passport_render on public.passports;
create trigger trg_enqueue_passport_render
  after insert or update of is_published, status, cover_thumbnail, cover_image_url, page_image_urls
  on public.passports
  for each row
  execute function public.enqueue_passport_render();

-- One-time backfill: flag every already-published passport that is still
-- missing any baked render (so the existing backlog is visible to the worker).
insert into public.passport_render_queue (passport_id, reason)
select p.id,
       array_to_string(array_remove(array[
         case when p.cover_thumbnail is null then 'cover_thumbnail' end,
         case when p.cover_image_url  is null then 'cover_image_url'  end,
         case when p.page_image_urls  is null then 'page_image_urls'  end
       ], null), ',')
from public.passports p
where p.is_published = true
  and (p.cover_thumbnail is null or p.cover_image_url is null or p.page_image_urls is null)
on conflict (passport_id) do nothing;
