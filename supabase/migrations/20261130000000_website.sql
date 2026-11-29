-- Velanzo cloud database, part 17: the website (the online store).
-- products.online: "Show on website" (null = never shown, 1 = shown, 0 = switched off: the website hides it).
-- sales.online_ref: the website order a bill was made for (one bill per order).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table products add column if not exists online integer;
alter table sales add column if not exists online_ref text;
create index if not exists sales_online_ref on sales (online_ref);

-- _apply as in part 16, plus: people who may add items may also switch "Show on website".
create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_key text := coalesce(del_key, r ->> 'id');
begin
  if t = 'products' and not del and not c.owner then
    perform _apply_v12(c, t, r, del, del_key);
    if ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then
      if r ? 'images' then update products set images = r ->> 'images' where id::text = v_key; end if;
      if r ? 'online' then update products set online = (r ->> 'online')::integer where id::text = v_key; end if;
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
