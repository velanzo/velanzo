-- Velanzo cloud database, part 21: a variant's price on the website (products.online_price; null = the product's
-- online price, or its price in the shop). The product's own online price is in its website settings (product_templates.web).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table products add column if not exists online_price double precision;

-- _apply as in part 20, plus: people who may add items may change it.
create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_key text := coalesce(del_key, r ->> 'id');
begin
  -- one bill per website order: a second one (made on another computer before they synced) is refused,
  -- and that computer drops it (its stock comes back when it downloads again)
  if t = 'sales' and not del and coalesce(r ->> 'online_ref', '') <> '' and r ->> 'status' = 'done'
     and exists (select 1 from sales s where s.online_ref = r ->> 'online_ref' and s.status = 'done' and s.id::text <> v_key) then
    raise exception 'VZ:conflict:Website order % already has bill % (made on another computer). This copy was not kept.', r ->> 'online_ref',
      (select s.bill_no from sales s where s.online_ref = r ->> 'online_ref' and s.status = 'done' and s.id::text <> v_key limit 1);
  end if;
  if t = 'products' and not del and not c.owner then
    perform _apply_v12(c, t, r, del, del_key);
    if ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then
      if r ? 'images' then update products set images = r ->> 'images' where id::text = v_key; end if;
      if r ? 'online' then update products set online = (r ->> 'online')::integer where id::text = v_key; end if;
      if r ? 'web' then update products set web = r ->> 'web' where id::text = v_key; end if;
      if r ? 'template_id' then update products set template_id = (r ->> 'template_id')::bigint where id::text = v_key; end if;
      if r ? 'online_price' then update products set online_price = (r ->> 'online_price')::double precision where id::text = v_key; end if;
    end if;
    return;
  end if;
  if t = 'product_templates' then
    if del then
      if not c.owner then perform _deny('Only the owner can delete products.'); end if;
      delete from product_templates where id::text = v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
      return;
    end if;
    if not c.owner and not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
    if exists (select 1 from product_templates where id::text = v_key) then
      update product_templates x set (name, category, article_no, sale_price, cost_price, sizes, colors, images, image_colors, web, online, position, active, web_id, updated_at)
        = (select coalesce(n.name, x.name), case when r ? 'category' then n.category else x.category end, case when r ? 'article_no' then n.article_no else x.article_no end,
                  coalesce(n.sale_price, x.sale_price), case when r ? 'cost_price' and (c.owner or 'see_cost' = any(c.perms) or 'buy' = any(c.perms)) then n.cost_price else x.cost_price end,
                  case when r ? 'sizes' then n.sizes else x.sizes end, case when r ? 'colors' then n.colors else x.colors end,
                  case when r ? 'images' then n.images else x.images end, case when r ? 'image_colors' then n.image_colors else x.image_colors end,
                  case when r ? 'web' then n.web else x.web end, case when r ? 'online' then n.online else x.online end,
                  coalesce(n.position, x.position), coalesce(n.active, x.active), case when r ? 'web_id' then n.web_id else x.web_id end,
                  coalesce(n.updated_at, x.updated_at)
           from jsonb_populate_record(null::product_templates, r) n)
      where x.id::text = v_key;
    else
      insert into product_templates select * from jsonb_populate_record(null::product_templates, r) on conflict (id) do nothing;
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
