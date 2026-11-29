-- Velanzo cloud database, part 16: pictures of items.
-- products.images: a JSON list of picture addresses, the first one is the main picture.
-- The pictures themselves are in the storage bucket "item-images" (anyone may look at them, e.g. the website;
-- only signed-in Velanzo computers may add them).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table products add column if not exists images text;

-- (Supabase has a "storage" schema; the test database does not)
do $$ begin
  if exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('item-images', 'item-images', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
    on conflict (id) do update set public = true;
    if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'velanzo item images add') then
      execute $p$create policy "velanzo item images add" on storage.objects for insert to authenticated
        with check (bucket_id = 'item-images' and exists (select 1 from devices d where d.auth_uid = auth.uid()))$p$;
    end if;
    if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'velanzo item images read') then
      execute $p$create policy "velanzo item images read" on storage.objects for select using (bucket_id = 'item-images')$p$;
    end if;
  end if;
end $$;

-- _apply as in part 15, plus: people who may add items may also change an item's pictures
-- (the rules of part 10 only let them change the other columns of an item).
create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_key text := coalesce(del_key, r ->> 'id');
begin
  if t = 'products' and not del and not c.owner then
    perform _apply_v12(c, t, r, del, del_key);
    if r ? 'images' and ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then
      update products set images = r ->> 'images' where id::text = v_key;
    end if;
    return;
  end if;
  if t <> 'checks_done' then
    perform _apply_v12(c, t, r, del, del_key);
    return;
  end if;
  if v_key is null then raise exception 'VZ:bad:A checks_done record has no id'; end if;
  if del then
    -- "Not done after all": only the owner
    if not c.owner then perform _deny('Only the owner can undo Done.'); end if;
    delete from checks_done where id::text = v_key;
    insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    return;
  end if;
  -- a Done mark is history: once written it never changes
  if exists (select 1 from checks_done where id::text = v_key) then return; end if;
  if not c.owner and not ('reports' = any(c.perms)) then perform _deny('Marking things as done is for people who see reports.'); end if;
  insert into checks_done select * from jsonb_populate_record(null::checks_done, r);
end $$;
revoke execute on function _apply(vz_ctx, text, jsonb, boolean, text) from public, anon, authenticated;
