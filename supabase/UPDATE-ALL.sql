-- Velanzo: everything added after the first file, in one go. Safe to run again.
-- Paste all of this in Supabase -> SQL Editor -> New query -> Run.

-- ===== 20261017000000_owner_lock_and_pin_reset.sql =====
-- Velanzo cloud database, part 2: only the approved email can become the owner, and forgotten PINs.
-- Run this once in Supabase (SQL Editor) after the first file. Never edit it afterwards.

-- ---------- 1. Who may become the owner ----------
-- The one email address of the business owner is put here ONCE by whoever sets Velanzo up (see docs/SETUP-CLOUD.md):
--     insert into owner_allow (email) values ('owner@example.com');
-- Only that email, confirmed through the link Supabase sends, can ever create the owner account.
-- (An entry '*' means "any confirmed email" and is only for testing.)
create table if not exists owner_allow (email text primary key);
alter table owner_allow enable row level security;
revoke all on owner_allow from anon, authenticated;

create or replace function create_owner(p_email text default null) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_mail text; v_confirmed timestamptz;
begin
  if auth.uid() is null then raise exception 'VZ:auth:Sign in first.'; end if;
  perform pg_advisory_xact_lock(4243);
  if _is_owner() then return jsonb_build_object('ok', true); end if;
  if exists (select 1 from owners) then raise exception 'VZ:perm:This Velanzo already has an owner. Ask the owner for a device code.'; end if;
  select lower(u.email), u.email_confirmed_at into v_mail, v_confirmed from auth.users u where u.id = auth.uid();
  if v_mail is null or v_mail = '' then raise exception 'VZ:perm:Sign in with an email address to create the owner account.'; end if;
  if v_confirmed is null then raise exception 'VZ:perm:Confirm your email first: open the link we sent you, then sign in again.'; end if;
  if not exists (select 1 from owner_allow where lower(email) = v_mail or email = '*') then
    raise exception 'VZ:perm:This email address is not approved to create the owner account.';
  end if;
  insert into owners (auth_uid, email) values (auth.uid(), v_mail);
  return jsonb_build_object('ok', true);
end $$;

-- ---------- 2. Nobody but the owner may change an owner's record ----------
create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  if del then
    if not c.owner then perform _deny('Only the owner can delete records.'); end if;
    if not is_new then
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'purchase_items', 'supplier_payments', 'sale_items') then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      if not is_new then perform _deny('Only the owner can cancel a purchase.'); end if;
      perform _need(c, 'buy', 'Buying from suppliers');
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif (old ->> 'from_location_id')::bigint = L and r ->> 'status' = 'cancelled' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'send', 'Cancelling dispatches');
        cols := array['status'];
      else
        perform _deny('This dispatch can''t be changed from here (it may already be received or cancelled).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    end if;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;

-- ---------- 3. Forgotten PIN: the owner approves with a link sent to the owner's email ----------
-- A person who forgot their PIN asks on their own computer. A link goes to the owner's email; opening it lets the owner
-- approve. Then that person chooses a new PIN on their own computer. Nobody ever sees anyone else's PIN.
create table if not exists pin_resets (
  id uuid primary key default gen_random_uuid(),
  device_id integer not null,
  user_id bigint not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'used', 'refused')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
alter table pin_resets enable row level security;
revoke all on pin_resets from anon, authenticated;

-- A computer asks for a new PIN for one of its people. Returns the request and where the link must be sent.
create or replace function request_pin_reset(p_device integer, p_user bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare d devices; u users; v_email text; v_id uuid;
begin
  select * into d from devices where id = p_device and auth_uid = auth.uid() and active = 1;
  if not found then raise exception 'VZ:device:This device is not set up for Velanzo.'; end if;
  select * into u from users where id = p_user and active = 1;
  if not found then raise exception 'VZ:bad:Unknown person.'; end if;
  if d.location_id is null then
    if u.role <> 'admin' then raise exception 'VZ:perm:Only owners sign in on this computer.'; end if;
  elsif u.role <> 'staff' then
    raise exception 'VZ:perm:The owner''s PIN can only be reset on an owner computer.';
  elsif u.location_id is distinct from d.location_id then
    raise exception 'VZ:perm:% does not work at this place.', u.name;
  end if;
  if (select count(*) from pin_resets where device_id = d.id and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'VZ:perm:Too many requests. Please wait a while, or ask the owner to set a new PIN in Settings.';
  end if;
  select email into v_email from owners order by created_at limit 1;
  if v_email is null or v_email = '' then raise exception 'VZ:perm:No owner email is on record, so a link cannot be sent. Ask the owner to set a new PIN in Settings.'; end if;
  update pin_resets set status = 'refused', decided_at = now() where device_id = d.id and user_id = u.id and status in ('pending', 'approved');
  insert into pin_resets (device_id, user_id) values (d.id, u.id) returning id into v_id;
  return jsonb_build_object('id', v_id, 'email', v_email);
end $$;

-- The asking computer checks whether the owner has decided: pending, approved, refused, used or expired.
create or replace function check_pin_reset(p_device integer, p_id uuid) returns text language plpgsql security definer set search_path = public as $$
declare r pin_resets;
begin
  select pr.* into r from pin_resets pr join devices d on d.id = pr.device_id
    where pr.id = p_id and pr.device_id = p_device and d.auth_uid = auth.uid() and d.active = 1;
  if not found then return 'unknown'; end if;
  if r.status = 'pending' and r.created_at < now() - interval '30 minutes' then return 'expired'; end if;
  if r.status = 'approved' and r.decided_at < now() - interval '15 minutes' then return 'expired'; end if;
  return r.status;
end $$;

-- The asking computer chose its new PIN: the permission can be used only once.
create or replace function use_pin_reset(p_device integer, p_id uuid) returns void language plpgsql security definer set search_path = public as $$
begin
  if check_pin_reset(p_device, p_id) <> 'approved' then raise exception 'VZ:perm:This PIN reset is not approved, or it has run out of time.'; end if;
  update pin_resets set status = 'used' where id = p_id;
end $$;

-- The owner sees who is waiting for approval.
create or replace function list_pin_resets() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can do this.'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', pr.id, 'name', u.name, 'place', coalesce(l.name, 'Owner computer'), 'device', d.label, 'minutes', floor(extract(epoch from (now() - pr.created_at)) / 60))
      order by pr.created_at desc)
    from pin_resets pr join users u on u.id = pr.user_id join devices d on d.id = pr.device_id left join locations l on l.id = d.location_id
    where pr.status = 'pending' and pr.created_at > now() - interval '30 minutes'), '[]'::jsonb);
end $$;

-- The owner approves or refuses.
create or replace function decide_pin_reset(p_id uuid, p_approve boolean) returns void language plpgsql security definer set search_path = public as $$
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can do this.'; end if;
  update pin_resets set status = case when p_approve then 'approved' else 'refused' end, decided_at = now()
    where id = p_id and status = 'pending' and created_at > now() - interval '30 minutes';
  if not found then raise exception 'VZ:bad:This request is no longer waiting (it may be old, or already decided).'; end if;
end $$;

revoke execute on function request_pin_reset(integer, bigint), check_pin_reset(integer, uuid), use_pin_reset(integer, uuid),
  list_pin_resets(), decide_pin_reset(uuid, boolean) from public, anon;
grant execute on function request_pin_reset(integer, bigint), check_pin_reset(integer, uuid), use_pin_reset(integer, uuid),
  list_pin_resets(), decide_pin_reset(uuid, boolean) to authenticated;


-- ===== 20261018000000_push_fix.sql =====
-- Velanzo cloud database, part 3: fix for saving changes on Supabase. Run once in the SQL Editor, after parts 1 and 2.
-- Supabase refuses a DELETE with no WHERE; push() had one (emptying its scratch list), so every save failed.
-- Also: when the cloud itself has a problem (not a refusal), push() now says "retry", and the device keeps the change.

create or replace function push(p_device integer, p_user bigint, p_groups jsonb, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  g jsonb;
  item jsonb;
  results jsonb := '[]';
  msg text;
  cname text;
begin
  -- one writer at a time, so change numbers are committed in order and pull() never skips one
  perform pg_advisory_xact_lock(4242);
  c := _context(p_device, p_user);
  create temp table if not exists _touched (location_id bigint, product_id bigint) on commit drop;
  for g in select * from jsonb_array_elements(coalesce(p_groups, '[]')) loop
    if exists (select 1 from push_log where grp = g ->> 'grp') then
      results := results || jsonb_build_array(jsonb_build_object('grp', g ->> 'grp', 'ok', true));
      continue;
    end if;
    begin
      delete from _touched where true; -- (Supabase refuses a DELETE without a WHERE)
      for item in select * from jsonb_array_elements(g -> 'rows') loop
        perform _apply(c, item ->> 't', item -> 'r', coalesce((item ->> 'del')::integer, 0) = 1, item ->> 'k');
      end loop;
      -- stock is always the sum of its history, so moves from different devices never overwrite each other
      insert into stock (location_id, product_id, qty)
        select s.location_id, s.product_id,
          (select coalesce(sum(m.qty), 0) from movements m where m.location_id = s.location_id and m.product_id = s.product_id)
        from (select distinct location_id, product_id from _touched) s
      on conflict (location_id, product_id) do update set qty = excluded.qty;
      insert into push_log (grp, device_id) values (g ->> 'grp', c.device_id);
      results := results || jsonb_build_array(jsonb_build_object('grp', g ->> 'grp', 'ok', true));
    exception when others then
      get stacked diagnostics cname = constraint_name;
      msg := sqlerrm;
      if msg like 'VZ:device:%' or msg like 'VZ:removed:%' then raise; end if;
      if sqlstate = '23505' then
        msg := case cname when 'products_barcode' then 'This barcode is already used by another item.'
          when 'locations_code' then 'This short code is already used by another place.'
          else 'This number is already used (' || coalesce(cname, 'duplicate') || ').' end;
      end if;
      -- 'retry': a problem on the cloud's side, not a refusal. The device keeps the change and sends it again later.
      results := results || jsonb_build_array(jsonb_build_object('grp', g ->> 'grp', 'ok', false,
        'retry', (msg not like 'VZ:%' and sqlstate not like '22%' and sqlstate not like '23%'),
        'error', regexp_replace(msg, '^VZ:[a-z]+:', '')));
    end;
  end loop;
  perform _seen(c, p_now);
  return jsonb_build_object('results', results);
end $$;


-- ===== 20261019000000_purchase_orders.sql =====
-- Velanzo cloud database, part 4: purchase orders (ordered today, counted into stock when the goods arrive).
-- Run once in the SQL Editor, after parts 1 to 3.
alter table purchases add column if not exists expected_date text;
alter table purchases add column if not exists received_at text;
alter table purchase_items add column if not exists ordered_qty integer;
alter table purchase_items add column if not exists planned_price double precision;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  if del then
    if not c.owner then perform _deny('Only the owner can delete records.'); end if;
    if not is_new then
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif old ->> 'status' = 'ordered' and (old ->> 'location_id')::bigint = L and r ->> 'status' in ('done', 'void') then
        cols := array['status', 'total', 'total_qty', 'paid', 'invoice_no', 'date', 'received_at', 'notes']; -- the goods arrived, or the order was cancelled
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        -- the same record again (e.g. an order made and cancelled before the first save reached the cloud): only the notes may differ
        cols := array['notes'];
      else
        perform _deny('Only the owner can cancel a purchase.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif (old ->> 'from_location_id')::bigint = L and r ->> 'status' = 'cancelled' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'send', 'Cancelling dispatches');
        cols := array['status'];
      else
        perform _deny('This dispatch can''t be changed from here (it may already be received or cancelled).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    end if;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;


-- ===== 20261020000000_user_logins.sql =====
-- Velanzo cloud database, part 5: every shop or warehouse person signs in with a user ID and password made by the owner.
-- Run once in the SQL Editor, after parts 1 to 4.
--
-- The owner makes the login (Settings -> Users). The person signs in on their computer; that computer then belongs to
-- them and their place. Passwords live only here (hashed with bcrypt) and are never sent to any computer.
-- The one-time device codes of part 1 are switched off: a login replaces them.

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create table if not exists user_logins (
  user_id bigint primary key,
  login_id text not null,
  pw_hash text not null,
  created_at timestamptz not null default now(),
  changed_at timestamptz
);
create unique index if not exists user_logins_login on user_logins (lower(login_id));
alter table user_logins enable row level security;
revoke all on user_logins from anon, authenticated;

create table if not exists login_attempts (login text not null, at timestamptz not null default now());
create index if not exists login_attempts_login on login_attempts (login, at);
alter table login_attempts enable row level security;
revoke all on login_attempts from anon, authenticated;

-- The owner makes (or changes) a person's user ID and password. The person must already exist (it is sent by the owner's computer first).
create or replace function set_user_login(p_user bigint, p_login text, p_password text) returns void language plpgsql security definer set search_path = public as $$
declare v_login text := lower(trim(coalesce(p_login, '')));
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can do this.'; end if;
  if v_login !~ '^[a-z0-9][a-z0-9._-]{2,29}$' then raise exception 'VZ:bad:The user ID must be 3 to 30 letters or numbers (no spaces).'; end if;
  if not exists (select 1 from users where id = p_user and role = 'staff') then raise exception 'VZ:bad:This person is not saved in the cloud yet. Wait until "All saved online" shows, then try again.'; end if;
  if exists (select 1 from user_logins where lower(login_id) = v_login and user_id <> p_user) then raise exception 'VZ:bad:This user ID is already taken. Choose another.'; end if;
  if p_password is null or p_password = '' then
    -- only the user ID changes; the password stays
    if not exists (select 1 from user_logins where user_id = p_user) then raise exception 'VZ:bad:Type a password for this user.'; end if;
    update user_logins set login_id = v_login, changed_at = now() where user_id = p_user;
    return;
  end if;
  if length(p_password) < 6 then raise exception 'VZ:bad:The password must be at least 6 characters.'; end if;
  insert into user_logins (user_id, login_id, pw_hash) values (p_user, v_login, extensions.crypt(p_password, extensions.gen_salt('bf')))
    on conflict (user_id) do update set login_id = excluded.login_id, pw_hash = excluded.pw_hash, changed_at = now();
end $$;

-- A person signs in on a computer. Wrong tries are counted per user ID (a failed try is recorded and answered, not raised,
-- because a raised error would undo the record). The computer becomes a device of the person's place.
create or replace function login_with_id(p_login text, p_password text, p_label text, p_now text default null) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_login text := lower(trim(coalesce(p_login, ''))); l user_logins; u users; loc locations; d devices;
begin
  if auth.uid() is null then raise exception 'VZ:auth:Sign in first.'; end if;
  delete from login_attempts where at < now() - interval '1 day';
  if (select count(*) from login_attempts where login = v_login and at > now() - interval '15 minutes') >= 8 then
    return jsonb_build_object('ok', false, 'error', 'Too many wrong tries. Wait 15 minutes and try again, or ask the owner for a new password.');
  end if;
  select * into l from user_logins where lower(login_id) = v_login;
  if not found or l.pw_hash is distinct from extensions.crypt(coalesce(p_password, ''), l.pw_hash) then
    insert into login_attempts (login) values (v_login);
    return jsonb_build_object('ok', false, 'error', 'Wrong user ID or password.');
  end if;
  select * into u from users where id = l.user_id and active = 1 and role = 'staff';
  if not found then return jsonb_build_object('ok', false, 'error', 'This user is switched off. Ask the owner.'); end if;
  select * into loc from locations where id = u.location_id and active = 1;
  if not found then return jsonb_build_object('ok', false, 'error', 'The place of this user is closed. Ask the owner.'); end if;
  delete from login_attempts where login = v_login;
  perform pg_advisory_xact_lock(4242);
  update devices set active = 0 where auth_uid = auth.uid() and active = 1; -- one computer, one sign-in
  insert into devices (auth_uid, label, location_id, last_user_id, created_at) values (auth.uid(), left(p_label, 60), loc.id, u.id, p_now) returning * into d;
  update devices set code = _letters(d.id) where id = d.id;
  return jsonb_build_object('ok', true, 'id', d.id, 'code', _letters(d.id), 'location_id', loc.id, 'user_id', u.id, 'user_name', u.name);
end $$;

-- A person signs out: this computer stops being a device of the business.
create or replace function release_device(p_device integer) returns void language plpgsql security definer set search_path = public as $$
begin
  update devices set active = 0 where id = p_device and auth_uid = auth.uid();
end $$;

-- Who has a user ID (the owner's list shows it). Never the passwords.
create or replace function list_user_logins() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can do this.'; end if;
  return coalesce((select jsonb_object_agg(user_id::text, login_id) from user_logins), '{}'::jsonb);
end $$;

-- A computer changes only the columns it really sent (so a half-filled record can never blank a passcode).
create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  if del then
    if not c.owner then perform _deny('Only the owner can delete records.'); end if;
    if not is_new then
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif old ->> 'status' = 'ordered' and (old ->> 'location_id')::bigint = L and r ->> 'status' in ('done', 'void') then
        cols := array['status', 'total', 'total_qty', 'paid', 'invoice_no', 'date', 'received_at', 'notes']; -- the goods arrived, or the order was cancelled
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        -- the same record again (e.g. an order made and cancelled before the first save reached the cloud): only the notes may differ
        cols := array['notes'];
      else
        perform _deny('Only the owner can cancel a purchase.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif (old ->> 'from_location_id')::bigint = L and r ->> 'status' = 'cancelled' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'send', 'Cancelling dispatches');
        cols := array['status'];
      else
        perform _deny('This dispatch can''t be changed from here (it may already be received or cancelled).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    -- a computer may change only the allowed columns it actually sent (a missing one is left as it is)
    if cols is not null then cols := array(select c2 from unnest(cols) c2 where r ? c2); end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    end if;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;

-- Passcode hashes: a 4-number passcode could be guessed from its hash in seconds, so a computer now receives only the
-- hash of the person who signed in on it (the owner's computers receive everyone's). Names are still shared.
create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.), but PINs only of the people who can log in on this device
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', r - 'rev' - 'synced_at') end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;

-- The one-time device codes are replaced by logins.
revoke execute on function claim_device(text, text, text), create_setup_code(bigint) from public, anon, authenticated;
revoke execute on function set_user_login(bigint, text, text), login_with_id(text, text, text, text), release_device(integer), list_user_logins() from public, anon;
grant execute on function set_user_login(bigint, text, text), login_with_id(text, text, text, text), release_device(integer), list_user_logins() to authenticated;


-- ===== 20261021000000_drafts.sql =====
-- Velanzo cloud database, part 6: drafts. A purchase order and a dispatch start as a draft (nothing moves), are
-- confirmed (an order sent to the supplier / a parcel sent), then done (goods arrived / parcel received).
-- A place may change, confirm or cancel its own draft and reset a confirmed one to draft; once stock has moved only
-- the owner can reset it. Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  if del then
    if not c.owner then
      -- a place may take lines out of its own purchase order or parcel until it is done; nothing else is deleted except by the owner
      if t not in ('purchase_items', 'dispatch_items') then perform _deny('Only the owner can delete records.'); end if;
      if is_new then return; end if; -- (a line made and taken out again before it reached the cloud)
      if t = 'purchase_items' then
        perform _need(c, 'buy', 'Buying from suppliers');
        select to_jsonb(p) into par from purchases p where p.id = (old ->> 'purchase_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'ordered') or (par ->> 'location_id')::bigint is distinct from L then perform _deny('Only lines of a draft or an order can be removed.'); end if;
      else
        perform _need(c, 'send', 'Sending stock');
        select to_jsonb(d) into par from dispatches d where d.id = (old ->> 'dispatch_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'in_transit') or (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Only lines of a draft parcel can be removed.'); end if;
      end if;
    end if;
    if not is_new then
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  -- (the owner may: resetting received goods to a draft makes their lines editable again)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null and not c.owner then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif (old ->> 'location_id')::bigint is distinct from L then
        perform _deny('This purchase is for another place.');
      elsif old ->> 'status' in ('draft', 'ordered') and r ->> 'status' in ('draft', 'ordered', 'done', 'void') then
        -- a draft or an order: changed, confirmed, reset to draft, received or cancelled
        cols := array['status', 'supplier_id', 'invoice_no', 'date', 'expected_date', 'notes', 'total', 'total_qty', 'paid', 'received_at'];
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again: only the notes may differ
      else
        perform _deny('Only the owner can cancel or reset a purchase whose goods arrived.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty', 'planned_price']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'from_location_id')::bigint = L and old ->> 'status' in ('draft', 'in_transit') and r ->> 'status' in ('draft', 'in_transit', 'cancelled') then
        -- the sender: a draft changed or sent, a parcel on the way reset to draft or cancelled
        perform _need(c, 'send', 'Sending stock');
        cols := array['status', 'to_location_id', 'notes', 'total_qty', 'total_value', 'created_at'];
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif L in ((old ->> 'from_location_id')::bigint, (old ->> 'to_location_id')::bigint) and old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again
      else
        perform _deny('This dispatch can''t be changed from here (only the owner can reset a received one).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (par ->> 'from_location_id')::bigint = L then
        perform _need(c, 'send', 'Sending stock');
        if par ->> 'status' not in ('draft', 'in_transit') then perform _deny('This parcel was already received.'); end if;
        cols := array['qty', 'price', 'received_qty']; -- the sender's lines (received_qty only goes back to empty on a reset)
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    -- a computer may change only the allowed columns it actually sent (a missing one is left as it is)
    if cols is not null then cols := array(select c2 from unnest(cols) c2 where r ? c2); end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    end if;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;


-- ===== 20261022000000_discounts_vouchers.sql =====
-- Velanzo cloud database, part 7: discounts and vouchers. A bill line can carry a discount (it keeps the price before
-- the discount), a bill can use one voucher, and the owner makes vouchers (a code worth Rs or % off) that every shop can use.
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table sale_items add column if not exists list_price double precision;
alter table sales add column if not exists voucher_code text;
alter table sales add column if not exists voucher double precision not null default 0;

create table if not exists vouchers (id bigint primary key, code text not null, kind text not null default 'amt', value double precision not null,
  min_bill double precision not null default 0, expires text, max_uses integer not null default 1, note text, active integer not null default 1,
  user_id bigint, created_at text not null, rev bigint, synced_at timestamptz);
create unique index if not exists vouchers_code on vouchers (upper(code));
create index if not exists vouchers_rev on vouchers (rev);
alter table vouchers enable row level security;
do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'vouchers_stamp') then
    create trigger vouchers_stamp before insert or update on vouchers for each row execute function _stamp();
  end if;
end $$;
revoke all on vouchers from anon, authenticated;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses', 'vouchers') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  if del then
    if not c.owner then
      -- a place may take lines out of its own purchase order or parcel until it is done; nothing else is deleted except by the owner
      if t not in ('purchase_items', 'dispatch_items') then perform _deny('Only the owner can delete records.'); end if;
      if is_new then return; end if; -- (a line made and taken out again before it reached the cloud)
      if t = 'purchase_items' then
        perform _need(c, 'buy', 'Buying from suppliers');
        select to_jsonb(p) into par from purchases p where p.id = (old ->> 'purchase_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'ordered') or (par ->> 'location_id')::bigint is distinct from L then perform _deny('Only lines of a draft or an order can be removed.'); end if;
      else
        perform _need(c, 'send', 'Sending stock');
        select to_jsonb(d) into par from dispatches d where d.id = (old ->> 'dispatch_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'in_transit') or (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Only lines of a draft parcel can be removed.'); end if;
      end if;
    end if;
    if not is_new then
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  -- (the owner may: resetting received goods to a draft makes their lines editable again)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null and not c.owner then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'vouchers' then
      perform _deny('Only the owner can make or change vouchers.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif (old ->> 'location_id')::bigint is distinct from L then
        perform _deny('This purchase is for another place.');
      elsif old ->> 'status' in ('draft', 'ordered') and r ->> 'status' in ('draft', 'ordered', 'done', 'void') then
        -- a draft or an order: changed, confirmed, reset to draft, received or cancelled
        cols := array['status', 'supplier_id', 'invoice_no', 'date', 'expected_date', 'notes', 'total', 'total_qty', 'paid', 'received_at'];
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again: only the notes may differ
      else
        perform _deny('Only the owner can cancel or reset a purchase whose goods arrived.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty', 'planned_price']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'from_location_id')::bigint = L and old ->> 'status' in ('draft', 'in_transit') and r ->> 'status' in ('draft', 'in_transit', 'cancelled') then
        -- the sender: a draft changed or sent, a parcel on the way reset to draft or cancelled
        perform _need(c, 'send', 'Sending stock');
        cols := array['status', 'to_location_id', 'notes', 'total_qty', 'total_value', 'created_at'];
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif L in ((old ->> 'from_location_id')::bigint, (old ->> 'to_location_id')::bigint) and old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again
      else
        perform _deny('This dispatch can''t be changed from here (only the owner can reset a received one).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (par ->> 'from_location_id')::bigint = L then
        perform _need(c, 'send', 'Sending stock');
        if par ->> 'status' not in ('draft', 'in_transit') then perform _deny('This parcel was already received.'); end if;
        cols := array['qty', 'price', 'received_qty']; -- the sender's lines (received_qty only goes back to empty on a reset)
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      if (r ->> 'list_price') is not null and (r ->> 'list_price')::numeric > (r ->> 'price')::numeric then perform _need(c, 'discount', 'Giving discounts'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    -- a computer may change only the allowed columns it actually sent (a missing one is left as it is)
    if cols is not null then cols := array(select c2 from unnest(cols) c2 where r ? c2); end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    end if;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;

create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.), but PINs only of the people who can log in on this device
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'vouchers', x.rev, to_jsonb(x) from vouchers x where x.rev > p_since
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', r - 'rev' - 'synced_at') end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;

create or replace function restore_begin() returns text language plpgsql security definer set search_path = public as $$
declare e text := gen_random_uuid()::text;
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can restore a backup.'; end if;
  perform pg_advisory_xact_lock(4242);
  truncate settings, locations, users, suppliers, products, stock, movements, purchases, purchase_items, supplier_payments,
    dispatches, dispatch_items, sales, sale_items, expenses, vouchers, tombstones, push_log;
  update meta set value = e where key = 'epoch';
  return e;
end $$;


-- ===== 20261023000000_free_deleted_logins.sql =====
-- Velanzo cloud database: the user ID of a deleted person can be used again.
-- Run this once in Supabase (SQL Editor). Never edit it afterwards.

create or replace function set_user_login(p_user bigint, p_login text, p_password text) returns void language plpgsql security definer set search_path = public as $$
declare v_login text := lower(trim(coalesce(p_login, '')));
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can do this.'; end if;
  if v_login !~ '^[a-z0-9][a-z0-9._-]{2,29}$' then raise exception 'VZ:bad:The user ID must be 3 to 30 letters or numbers (no spaces).'; end if;
  if not exists (select 1 from users where id = p_user and role = 'staff') then raise exception 'VZ:bad:This person is not saved in the cloud yet. Wait until "All saved online" shows, then try again.'; end if;
  -- a login left behind by a deleted person no longer belongs to anyone
  delete from user_logins ul where lower(ul.login_id) = v_login and ul.user_id <> p_user and not exists (select 1 from users where id = ul.user_id);
  if exists (select 1 from user_logins where lower(login_id) = v_login and user_id <> p_user) then raise exception 'VZ:bad:This user ID is already taken. Choose another.'; end if;
  if p_password is null or p_password = '' then
    -- only the user ID changes; the password stays
    if not exists (select 1 from user_logins where user_id = p_user) then raise exception 'VZ:bad:Type a password for this user.'; end if;
    update user_logins set login_id = v_login, changed_at = now() where user_id = p_user;
    return;
  end if;
  if length(p_password) < 6 then raise exception 'VZ:bad:The password must be at least 6 characters.'; end if;
  insert into user_logins (user_id, login_id, pw_hash) values (p_user, v_login, extensions.crypt(p_password, extensions.gen_salt('bf')))
    on conflict (user_id) do update set login_id = excluded.login_id, pw_hash = excluded.pw_hash, changed_at = now();
end $$;


-- ===== 20261105000000_many_computers.sql =====
-- Velanzo cloud database, part 8: several computers working on the same records at the same time.
-- A document (order, parcel, bill) carries a version; a change made on old information is refused, so nothing is received or
-- cancelled twice. Deleted records do not come back, nothing still in use is deleted, and new records must point at things
-- the cloud has. Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table purchases add column if not exists changed_by integer;
alter table dispatches add column if not exists changed_by integer;
alter table sales add column if not exists changed_by integer;

create or replace function _record_name(t text) returns text language sql immutable as $$
  select case t when 'purchases' then 'purchase' when 'dispatches' then 'parcel' when 'sales' then 'bill' when 'products' then 'item'
    when 'suppliers' then 'supplier' when 'locations' then 'place' when 'users' then 'person' when 'vouchers' then 'voucher'
    when 'expenses' then 'expense' when 'movements' then 'stock change' when 'sale_items' then 'bill line'
    when 'purchase_items' then 'purchase line' when 'dispatch_items' then 'parcel line' when 'supplier_payments' then 'payment' else 'record' end
$$;
revoke execute on function _record_name(text) from public, anon, authenticated;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses', 'vouchers') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  -- Deleted on another computer: a change made without knowing that cannot bring it back.
  if is_new and not del and t <> 'settings' and exists (select 1 from tombstones tb where tb.tbl = t and tb.k = v_key) then
    raise exception 'VZ:conflict:This % was deleted on another computer, so the change could not be saved.', _record_name(t);
  end if;
  -- A document (order, parcel, bill) changed on old information: another computer changed it first. Refused as a whole
  -- action, stock moves included, so nothing is ever received or cancelled twice. (A computer never clashes with itself.)
  if not is_new and not del and t in ('purchases', 'dispatches', 'sales') and r ? '_base'
     and (old ->> 'rev') is distinct from (r ->> '_base') and (old ->> 'changed_by') is distinct from c.device_id::text then
    raise exception 'VZ:conflict:% % was changed on another computer first, so this change was not applied. Check it and do it again if it is still needed.',
      initcap(_record_name(t)), coalesce(old ->> 'purchase_no', old ->> 'dispatch_no', old ->> 'bill_no', '');
  end if;

  if del then
    if not c.owner then
      -- a place may take lines out of its own purchase order or parcel until it is done; nothing else is deleted except by the owner
      if t not in ('purchase_items', 'dispatch_items') then perform _deny('Only the owner can delete records.'); end if;
      if is_new then return; end if; -- (a line made and taken out again before it reached the cloud)
      if t = 'purchase_items' then
        perform _need(c, 'buy', 'Buying from suppliers');
        select to_jsonb(p) into par from purchases p where p.id = (old ->> 'purchase_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'ordered') or (par ->> 'location_id')::bigint is distinct from L then perform _deny('Only lines of a draft or an order can be removed.'); end if;
      else
        perform _need(c, 'send', 'Sending stock');
        select to_jsonb(d) into par from dispatches d where d.id = (old ->> 'dispatch_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'in_transit') or (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Only lines of a draft parcel can be removed.'); end if;
      end if;
    end if;
    if not is_new then
      -- another computer may have used it in the meantime
      if (t = 'locations' and (exists (select 1 from users where location_id = v_key::bigint)
            or exists (select 1 from devices where location_id = v_key::bigint and active = 1)
            or exists (select 1 from stock where location_id = v_key::bigint and qty <> 0)
            or exists (select 1 from movements where location_id = v_key::bigint)
            or exists (select 1 from sales where location_id = v_key::bigint)
            or exists (select 1 from purchases where location_id = v_key::bigint)
            or exists (select 1 from expenses where location_id = v_key::bigint)
            or exists (select 1 from dispatches where from_location_id = v_key::bigint or to_location_id = v_key::bigint)))
         or (t = 'users' and (exists (select 1 from movements where user_id = v_key::bigint)
            or exists (select 1 from sales where user_id = v_key::bigint)
            or exists (select 1 from purchases where user_id = v_key::bigint)
            or exists (select 1 from supplier_payments where user_id = v_key::bigint)
            or exists (select 1 from expenses where user_id = v_key::bigint)
            or exists (select 1 from vouchers where user_id = v_key::bigint)
            or exists (select 1 from dispatches where created_by = v_key::bigint or received_by = v_key::bigint)))
         or (t = 'vouchers' and exists (select 1 from sales where voucher_code = old ->> 'code')) then
        raise exception 'VZ:conflict:% was used on another computer in the meantime, so it was not deleted. Close or switch it off instead.', coalesce(old ->> 'name', old ->> 'code');
      end if;
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- what a new record points at must be in the cloud (it may have been deleted or refused meanwhile)
  if is_new then
    if (t in ('sales', 'purchases', 'movements') and not exists (select 1 from locations where id = (r ->> 'location_id')::bigint))
       or (t = 'expenses' and r ->> 'location_id' is not null and not exists (select 1 from locations where id = (r ->> 'location_id')::bigint))
       or (t = 'dispatches' and (not exists (select 1 from locations where id = (r ->> 'from_location_id')::bigint)
                                 or not exists (select 1 from locations where id = (r ->> 'to_location_id')::bigint))) then
      raise exception 'VZ:conflict:The shop or warehouse of this % was deleted on another computer.', _record_name(t);
    end if;
    if t in ('movements', 'sale_items', 'purchase_items', 'dispatch_items') and not exists (select 1 from products where id = (r ->> 'product_id')::bigint) then
      raise exception 'VZ:conflict:An item on this % is not in the cloud (it was refused or deleted on another computer).', _record_name(t);
    end if;
    if (t = 'sale_items' and not exists (select 1 from sales where id = (r ->> 'sale_id')::bigint))
       or (t = 'purchase_items' and not exists (select 1 from purchases where id = (r ->> 'purchase_id')::bigint))
       or (t = 'dispatch_items' and not exists (select 1 from dispatches where id = (r ->> 'dispatch_id')::bigint)) then
      raise exception 'VZ:conflict:The document of this % is not in the cloud.', _record_name(t);
    end if;
  end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  -- (the owner may: resetting received goods to a draft makes their lines editable again)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null and not c.owner then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'vouchers' then
      perform _deny('Only the owner can make or change vouchers.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif (old ->> 'location_id')::bigint is distinct from L then
        perform _deny('This purchase is for another place.');
      elsif old ->> 'status' in ('draft', 'ordered') and r ->> 'status' in ('draft', 'ordered', 'done', 'void') then
        -- a draft or an order: changed, confirmed, reset to draft, received or cancelled
        cols := array['status', 'supplier_id', 'invoice_no', 'date', 'expected_date', 'notes', 'total', 'total_qty', 'paid', 'received_at'];
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again: only the notes may differ
      else
        perform _deny('Only the owner can cancel or reset a purchase whose goods arrived.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty', 'planned_price']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'from_location_id')::bigint = L and old ->> 'status' in ('draft', 'in_transit') and r ->> 'status' in ('draft', 'in_transit', 'cancelled') then
        -- the sender: a draft changed or sent, a parcel on the way reset to draft or cancelled
        perform _need(c, 'send', 'Sending stock');
        cols := array['status', 'to_location_id', 'notes', 'total_qty', 'total_value', 'created_at'];
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif L in ((old ->> 'from_location_id')::bigint, (old ->> 'to_location_id')::bigint) and old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again
      else
        perform _deny('This dispatch can''t be changed from here (only the owner can reset a received one).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (par ->> 'from_location_id')::bigint = L then
        perform _need(c, 'send', 'Sending stock');
        if par ->> 'status' not in ('draft', 'in_transit') then perform _deny('This parcel was already received.'); end if;
        cols := array['qty', 'price', 'received_qty']; -- the sender's lines (received_qty only goes back to empty on a reset)
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      if (r ->> 'list_price') is not null and (r ->> 'list_price')::numeric > (r ->> 'price')::numeric then perform _need(c, 'discount', 'Giving discounts'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    -- a computer may change only the allowed columns it actually sent (a missing one is left as it is)
    if cols is not null then cols := array(select c2 from unnest(cols) c2 where r ? c2); end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    end if;
  end if;
  if t in ('purchases', 'dispatches', 'sales') then
    execute format('update %I set changed_by = $1 where id = $2::bigint', t) using c.device_id, v_key;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;

create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.), but PINs only of the people who can log in on this device
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'vouchers', x.rev, to_jsonb(x) from vouchers x where x.rev > p_since
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', case when t in ('purchases', 'dispatches', 'sales') then r - 'synced_at' else r - 'rev' - 'synced_at' end) end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch, 'v', 8,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;


-- ===== 20261106000000_same_login_many_computers.sql =====
-- Velanzo cloud database, part 9: the same login on several computers.
-- A computer that signs a person in no longer switches off the owner's other computers, a person's computer follows them when the
-- owner moves them to another place, changes that were ignored still come back to the computer, and computers can compare
-- what they hold with the cloud. Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

-- A person was moved to another place: the computer they signed in on goes with them, instead of stopping.
create or replace function _follow_user(p_device integer, p_user bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_user is null then return; end if;
  if exists (select 1 from devices d join users u on u.id = p_user
      where d.id = p_device and d.auth_uid = auth.uid() and d.active = 1 and d.location_id is not null
        and u.role = 'staff' and u.active = 1 and u.location_id is not null and u.location_id is distinct from d.location_id) then
    perform pg_advisory_xact_lock(4242);
    update devices set location_id = (select location_id from users where id = p_user) where id = p_device and auth_uid = auth.uid();
  end if;
end $$;

create or replace function login_with_id(p_login text, p_password text, p_label text, p_now text default null) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_login text := lower(trim(coalesce(p_login, ''))); l user_logins; u users; loc locations; d devices;
begin
  if auth.uid() is null then raise exception 'VZ:auth:Sign in first.'; end if;
  delete from login_attempts where at < now() - interval '1 day';
  if (select count(*) from login_attempts where login = v_login and at > now() - interval '15 minutes') >= 8 then
    return jsonb_build_object('ok', false, 'error', 'Too many wrong tries. Wait 15 minutes and try again, or ask the owner for a new password.');
  end if;
  select * into l from user_logins where lower(login_id) = v_login;
  if not found or l.pw_hash is distinct from extensions.crypt(coalesce(p_password, ''), l.pw_hash) then
    insert into login_attempts (login) values (v_login);
    return jsonb_build_object('ok', false, 'error', 'Wrong user ID or password.');
  end if;
  select * into u from users where id = l.user_id and active = 1 and role = 'staff';
  if not found then return jsonb_build_object('ok', false, 'error', 'This user is switched off. Ask the owner.'); end if;
  select * into loc from locations where id = u.location_id and active = 1;
  if not found then return jsonb_build_object('ok', false, 'error', 'The place of this user is closed. Ask the owner.'); end if;
  delete from login_attempts where login = v_login;
  perform pg_advisory_xact_lock(4242);
  -- one computer, one sign-in. (Only for a computer's own anonymous sign-in: the owner's account is on many computers at once.)
  update devices set active = 0 where auth_uid = auth.uid() and active = 1 and not _is_owner();
  insert into devices (auth_uid, label, location_id, last_user_id, created_at) values (auth.uid(), left(p_label, 60), loc.id, u.id, p_now) returning * into d;
  update devices set code = _letters(d.id) where id = d.id;
  return jsonb_build_object('ok', true, 'id', d.id, 'code', _letters(d.id), 'location_id', loc.id, 'user_id', u.id, 'user_name', u.name);
end $$;

-- A person signs out: this computer stops being a device of the business. (One writer at a time, see push().)
create or replace function release_device(p_device integer) returns void language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(4242);
  update devices set active = 0 where id = p_device and auth_uid = auth.uid();
end $$;

-- A computer signed in again and got a new device number: the old number is no longer in use.
create or replace function replace_device(p_old integer, p_new integer) returns void language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(4242);
  update devices o set active = 0 from devices n
  where o.id = p_old and n.id = p_new and o.id <> n.id and n.auth_uid = auth.uid() and n.active = 1
    and (o.auth_uid = auth.uid() or (o.last_user_id is not null and o.last_user_id = n.last_user_id));
end $$;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses', 'vouchers') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  -- Deleted on another computer: a change made without knowing that cannot bring it back.
  if is_new and not del and t <> 'settings' and exists (select 1 from tombstones tb where tb.tbl = t and tb.k = v_key) then
    raise exception 'VZ:conflict:This % was deleted on another computer, so the change could not be saved.', _record_name(t);
  end if;
  -- A document (order, parcel, bill) changed on old information: another computer changed it first. Refused as a whole
  -- action, stock moves included, so nothing is ever received or cancelled twice. (A computer never clashes with itself.)
  if not is_new and not del and t in ('purchases', 'dispatches', 'sales') and r ? '_base'
     and (old ->> 'rev') is distinct from (r ->> '_base') and (old ->> 'changed_by') is distinct from c.device_id::text then
    raise exception 'VZ:conflict:% % was changed on another computer first, so this change was not applied. Check it and do it again if it is still needed.',
      initcap(_record_name(t)), coalesce(old ->> 'purchase_no', old ->> 'dispatch_no', old ->> 'bill_no', '');
  end if;

  if del then
    if not c.owner then
      -- a place may take lines out of its own purchase order or parcel until it is done; nothing else is deleted except by the owner
      if t not in ('purchase_items', 'dispatch_items') then perform _deny('Only the owner can delete records.'); end if;
      if is_new then return; end if; -- (a line made and taken out again before it reached the cloud)
      if t = 'purchase_items' then
        perform _need(c, 'buy', 'Buying from suppliers');
        select to_jsonb(p) into par from purchases p where p.id = (old ->> 'purchase_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'ordered') or (par ->> 'location_id')::bigint is distinct from L then perform _deny('Only lines of a draft or an order can be removed.'); end if;
      else
        perform _need(c, 'send', 'Sending stock');
        select to_jsonb(d) into par from dispatches d where d.id = (old ->> 'dispatch_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'in_transit') or (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Only lines of a draft parcel can be removed.'); end if;
      end if;
    end if;
    if not is_new then
      -- another computer may have used it in the meantime
      if (t = 'locations' and (exists (select 1 from users where location_id = v_key::bigint)
            or exists (select 1 from devices where location_id = v_key::bigint and active = 1)
            or exists (select 1 from stock where location_id = v_key::bigint and qty <> 0)
            or exists (select 1 from movements where location_id = v_key::bigint)
            or exists (select 1 from sales where location_id = v_key::bigint)
            or exists (select 1 from purchases where location_id = v_key::bigint)
            or exists (select 1 from expenses where location_id = v_key::bigint)
            or exists (select 1 from dispatches where from_location_id = v_key::bigint or to_location_id = v_key::bigint)))
         or (t = 'users' and (exists (select 1 from movements where user_id = v_key::bigint)
            or exists (select 1 from sales where user_id = v_key::bigint)
            or exists (select 1 from purchases where user_id = v_key::bigint)
            or exists (select 1 from supplier_payments where user_id = v_key::bigint)
            or exists (select 1 from expenses where user_id = v_key::bigint)
            or exists (select 1 from vouchers where user_id = v_key::bigint)
            or exists (select 1 from dispatches where created_by = v_key::bigint or received_by = v_key::bigint)))
         or (t = 'vouchers' and exists (select 1 from sales where voucher_code = old ->> 'code')) then
        raise exception 'VZ:conflict:% was used on another computer in the meantime, so it was not deleted. Close or switch it off instead.', coalesce(old ->> 'name', old ->> 'code');
      end if;
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- what a new record points at must be in the cloud (it may have been deleted or refused meanwhile)
  if is_new then
    if (t in ('sales', 'purchases', 'movements') and not exists (select 1 from locations where id = (r ->> 'location_id')::bigint))
       or (t = 'expenses' and r ->> 'location_id' is not null and not exists (select 1 from locations where id = (r ->> 'location_id')::bigint))
       or (t = 'dispatches' and (not exists (select 1 from locations where id = (r ->> 'from_location_id')::bigint)
                                 or not exists (select 1 from locations where id = (r ->> 'to_location_id')::bigint))) then
      raise exception 'VZ:conflict:The shop or warehouse of this % was deleted on another computer.', _record_name(t);
    end if;
    if t in ('movements', 'sale_items', 'purchase_items', 'dispatch_items') and not exists (select 1 from products where id = (r ->> 'product_id')::bigint) then
      raise exception 'VZ:conflict:An item on this % is not in the cloud (it was refused or deleted on another computer).', _record_name(t);
    end if;
    if (t = 'sale_items' and not exists (select 1 from sales where id = (r ->> 'sale_id')::bigint))
       or (t = 'purchase_items' and not exists (select 1 from purchases where id = (r ->> 'purchase_id')::bigint))
       or (t = 'dispatch_items' and not exists (select 1 from dispatches where id = (r ->> 'dispatch_id')::bigint)) then
      raise exception 'VZ:conflict:The document of this % is not in the cloud.', _record_name(t);
    end if;
  end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  -- (the owner may: resetting received goods to a draft makes their lines editable again)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null and not c.owner then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'vouchers' then
      perform _deny('Only the owner can make or change vouchers.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif (old ->> 'location_id')::bigint is distinct from L then
        perform _deny('This purchase is for another place.');
      elsif old ->> 'status' in ('draft', 'ordered') and r ->> 'status' in ('draft', 'ordered', 'done', 'void') then
        -- a draft or an order: changed, confirmed, reset to draft, received or cancelled
        cols := array['status', 'supplier_id', 'invoice_no', 'date', 'expected_date', 'notes', 'total', 'total_qty', 'paid', 'received_at'];
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again: only the notes may differ
      else
        perform _deny('Only the owner can cancel or reset a purchase whose goods arrived.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty', 'planned_price']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'from_location_id')::bigint = L and old ->> 'status' in ('draft', 'in_transit') and r ->> 'status' in ('draft', 'in_transit', 'cancelled') then
        -- the sender: a draft changed or sent, a parcel on the way reset to draft or cancelled
        perform _need(c, 'send', 'Sending stock');
        cols := array['status', 'to_location_id', 'notes', 'total_qty', 'total_value', 'created_at'];
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif L in ((old ->> 'from_location_id')::bigint, (old ->> 'to_location_id')::bigint) and old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again
      else
        perform _deny('This dispatch can''t be changed from here (only the owner can reset a received one).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (par ->> 'from_location_id')::bigint = L then
        perform _need(c, 'send', 'Sending stock');
        if par ->> 'status' not in ('draft', 'in_transit') then perform _deny('This parcel was already received.'); end if;
        cols := array['qty', 'price', 'received_qty']; -- the sender's lines (received_qty only goes back to empty on a reset)
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      if (r ->> 'list_price') is not null and (r ->> 'list_price')::numeric > (r ->> 'price')::numeric then perform _need(c, 'discount', 'Giving discounts'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    -- a computer may change only the allowed columns it actually sent (a missing one is left as it is)
    if cols is not null then cols := array(select c2 from unnest(cols) c2 where r ? c2); end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    else
      -- nothing was changed (or nothing it may change): the record still comes back, so the computer ends up with what the cloud has
      execute format('update %I set %I = %I where %I::text = $1', t, kc, kc, kc) using v_key;
    end if;
  end if;
  if t in ('purchases', 'dispatches', 'sales') then
    execute format('update %I set changed_by = $1 where id = $2::bigint', t) using c.device_id, v_key;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;

create or replace function push(p_device integer, p_user bigint, p_groups jsonb, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  g jsonb;
  item jsonb;
  results jsonb := '[]';
  msg text;
  cname text;
begin
  -- one writer at a time, so change numbers are committed in order and pull() never skips one
  perform pg_advisory_xact_lock(4242);
  perform _follow_user(p_device, p_user);
  c := _context(p_device, p_user);
  create temp table if not exists _touched (location_id bigint, product_id bigint) on commit drop;
  for g in select * from jsonb_array_elements(coalesce(p_groups, '[]')) loop
    if exists (select 1 from push_log where grp = g ->> 'grp') then
      results := results || jsonb_build_array(jsonb_build_object('grp', g ->> 'grp', 'ok', true));
      continue;
    end if;
    begin
      delete from _touched where true; -- (Supabase refuses a DELETE without a WHERE)
      for item in select * from jsonb_array_elements(g -> 'rows') loop
        perform _apply(c, item ->> 't', item -> 'r', coalesce((item ->> 'del')::integer, 0) = 1, item ->> 'k');
      end loop;
      -- stock is always the sum of its history, so moves from different devices never overwrite each other
      insert into stock (location_id, product_id, qty)
        select s.location_id, s.product_id,
          (select coalesce(sum(m.qty), 0) from movements m where m.location_id = s.location_id and m.product_id = s.product_id)
        from (select distinct location_id, product_id from _touched) s
      on conflict (location_id, product_id) do update set qty = excluded.qty;
      insert into push_log (grp, device_id) values (g ->> 'grp', c.device_id);
      results := results || jsonb_build_array(jsonb_build_object('grp', g ->> 'grp', 'ok', true));
    exception when others then
      get stacked diagnostics cname = constraint_name;
      msg := sqlerrm;
      if msg like 'VZ:device:%' or msg like 'VZ:removed:%' then raise; end if;
      if sqlstate = '23505' then
        msg := case cname when 'products_barcode' then 'This barcode is already used by another item.'
          when 'locations_code' then 'This short code is already used by another place.'
          else 'This number is already used (' || coalesce(cname, 'duplicate') || ').' end;
      end if;
      -- 'retry': a problem on the cloud's side, not a refusal. The device keeps the change and sends it again later.
      results := results || jsonb_build_array(jsonb_build_object('grp', g ->> 'grp', 'ok', false,
        'retry', (msg not like 'VZ:%' and sqlstate not like '22%' and sqlstate not like '23%'),
        'error', regexp_replace(msg, '^VZ:[a-z]+:', '')));
    end;
  end loop;
  perform _seen(c, p_now);
  return jsonb_build_object('results', results);
end $$;

create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  perform _follow_user(p_device, p_user);
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.), but PINs only of the people who can log in on this device
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'vouchers', x.rev, to_jsonb(x) from vouchers x where x.rev > p_since
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', case when t in ('purchases', 'dispatches', 'sales') then r - 'synced_at' else r - 'rev' - 'synced_at' end) end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch, 'v', 9, 'location_id', c.location_id,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;

create or replace function sync_check(p_device integer, p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_buy boolean;
  out_tables jsonb;
  max_rev bigint;
begin
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id;
  v_buy := v_owner or 'buy' = any(c.place_perms);
  with x (t, rev, v) as (
    select 'settings', s.rev, 0::numeric from settings s
    union all select 'locations', y.rev, 0 from locations y
    union all select 'users', y.rev, 0 from users y
    union all select 'suppliers', y.rev, 0 from suppliers y where v_buy
    union all select 'supplier_payments', y.rev, 0 from supplier_payments y where v_buy
    union all select 'products', y.rev, round((y.sale_price * 100)::numeric) from products y
    union all select 'stock', y.rev, y.qty from stock y where y.qty <> 0
    union all select 'movements', y.rev, 0 from movements y where v_owner or y.location_id = v_loc
    union all select 'purchases', y.rev, y.rev from purchases y where v_buy and (v_owner or y.location_id = v_loc)
    union all select 'purchase_items', y.rev, 0 from purchase_items y join purchases p on p.id = y.purchase_id where v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', y.rev, y.rev from dispatches y where v_owner or y.from_location_id = v_loc or y.to_location_id = v_loc
    union all select 'dispatch_items', y.rev, 0 from dispatch_items y join dispatches d on d.id = y.dispatch_id where v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc
    union all select 'sales', y.rev, y.rev from sales y where v_owner or y.location_id = v_loc
    union all select 'sale_items', y.rev, 0 from sale_items y join sales s on s.id = y.sale_id where v_owner or s.location_id = v_loc
    union all select 'expenses', y.rev, 0 from expenses y where v_owner or y.location_id = v_loc
    union all select 'vouchers', y.rev, 0 from vouchers y
    union all select '_tombstones', y.rev, 0 from tombstones y
  ), g as (
    select t, count(*) as n, coalesce(sum(v), 0) as s, max(rev) as m from x group by t
  )
  select coalesce(jsonb_object_agg(t, jsonb_build_object('n', n, 's', s)), '{}'), coalesce(max(m), 0) into out_tables, max_rev from g;
  return jsonb_build_object('tables', out_tables - '_tombstones', 'max_rev', max_rev);
end $$;

revoke execute on function _follow_user(integer, bigint) from public, anon, authenticated;
revoke execute on function replace_device(integer, integer), sync_check(integer, bigint) from public, anon;
grant execute on function replace_device(integer, integer), sync_check(integer, bigint) to authenticated;

-- Sending a lot at once (after a long time offline) may take a while on a small server.
do $$ begin
  execute 'alter role authenticated set statement_timeout = ''30s''';
exception when others then null;
end $$;
notify pgrst, 'reload config';


-- ===== 20261107000000_article_number.sql =====
-- Velanzo cloud database, part 10: an item's article number (its style code, printed on the label).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table products add column if not exists article_no text;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  kc text := case when t = 'settings' then 'key' else 'id' end;
  v_key text := coalesce(del_key, r ->> kc);
  old jsonb;
  par jsonb;
  cols text[];
  L bigint := c.location_id;
  is_new boolean;
begin
  if t not in ('settings', 'locations', 'users', 'suppliers', 'products', 'movements', 'purchases', 'purchase_items',
    'supplier_payments', 'dispatches', 'dispatch_items', 'sales', 'sale_items', 'expenses', 'vouchers') then
    raise exception 'VZ:bad:Unknown kind of record: %', t;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where %I::text = $1', t, kc) into old using v_key;
  is_new := old is null;

  -- Deleted on another computer: a change made without knowing that cannot bring it back.
  if is_new and not del and t <> 'settings' and exists (select 1 from tombstones tb where tb.tbl = t and tb.k = v_key) then
    raise exception 'VZ:conflict:This % was deleted on another computer, so the change could not be saved.', _record_name(t);
  end if;
  -- A document (order, parcel, bill) changed on old information: another computer changed it first. Refused as a whole
  -- action, stock moves included, so nothing is ever received or cancelled twice. (A computer never clashes with itself.)
  if not is_new and not del and t in ('purchases', 'dispatches', 'sales') and r ? '_base'
     and (old ->> 'rev') is distinct from (r ->> '_base') and (old ->> 'changed_by') is distinct from c.device_id::text then
    raise exception 'VZ:conflict:% % was changed on another computer first, so this change was not applied. Check it and do it again if it is still needed.',
      initcap(_record_name(t)), coalesce(old ->> 'purchase_no', old ->> 'dispatch_no', old ->> 'bill_no', '');
  end if;

  if del then
    if not c.owner then
      -- a place may take lines out of its own purchase order or parcel until it is done; nothing else is deleted except by the owner
      if t not in ('purchase_items', 'dispatch_items') then perform _deny('Only the owner can delete records.'); end if;
      if is_new then return; end if; -- (a line made and taken out again before it reached the cloud)
      if t = 'purchase_items' then
        perform _need(c, 'buy', 'Buying from suppliers');
        select to_jsonb(p) into par from purchases p where p.id = (old ->> 'purchase_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'ordered') or (par ->> 'location_id')::bigint is distinct from L then perform _deny('Only lines of a draft or an order can be removed.'); end if;
      else
        perform _need(c, 'send', 'Sending stock');
        select to_jsonb(d) into par from dispatches d where d.id = (old ->> 'dispatch_id')::bigint;
        if par is null or par ->> 'status' not in ('draft', 'in_transit') or (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Only lines of a draft parcel can be removed.'); end if;
      end if;
    end if;
    if not is_new then
      -- another computer may have used it in the meantime
      if (t = 'locations' and (exists (select 1 from users where location_id = v_key::bigint)
            or exists (select 1 from devices where location_id = v_key::bigint and active = 1)
            or exists (select 1 from stock where location_id = v_key::bigint and qty <> 0)
            or exists (select 1 from movements where location_id = v_key::bigint)
            or exists (select 1 from sales where location_id = v_key::bigint)
            or exists (select 1 from purchases where location_id = v_key::bigint)
            or exists (select 1 from expenses where location_id = v_key::bigint)
            or exists (select 1 from dispatches where from_location_id = v_key::bigint or to_location_id = v_key::bigint)))
         or (t = 'users' and (exists (select 1 from movements where user_id = v_key::bigint)
            or exists (select 1 from sales where user_id = v_key::bigint)
            or exists (select 1 from purchases where user_id = v_key::bigint)
            or exists (select 1 from supplier_payments where user_id = v_key::bigint)
            or exists (select 1 from expenses where user_id = v_key::bigint)
            or exists (select 1 from vouchers where user_id = v_key::bigint)
            or exists (select 1 from dispatches where created_by = v_key::bigint or received_by = v_key::bigint)))
         or (t = 'vouchers' and exists (select 1 from sales where voucher_code = old ->> 'code')) then
        raise exception 'VZ:conflict:% was used on another computer in the meantime, so it was not deleted. Close or switch it off instead.', coalesce(old ->> 'name', old ->> 'code');
      end if;
      execute format('delete from %I where %I::text = $1', t, kc) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  -- history lines and bill/purchase lines never change once written
  if not is_new and t in ('movements', 'supplier_payments', 'sale_items') then return; end if;
  -- what a new record points at must be in the cloud (it may have been deleted or refused meanwhile)
  if is_new then
    if (t in ('sales', 'purchases', 'movements') and not exists (select 1 from locations where id = (r ->> 'location_id')::bigint))
       or (t = 'expenses' and r ->> 'location_id' is not null and not exists (select 1 from locations where id = (r ->> 'location_id')::bigint))
       or (t = 'dispatches' and (not exists (select 1 from locations where id = (r ->> 'from_location_id')::bigint)
                                 or not exists (select 1 from locations where id = (r ->> 'to_location_id')::bigint))) then
      raise exception 'VZ:conflict:The shop or warehouse of this % was deleted on another computer.', _record_name(t);
    end if;
    if t in ('movements', 'sale_items', 'purchase_items', 'dispatch_items') and not exists (select 1 from products where id = (r ->> 'product_id')::bigint) then
      raise exception 'VZ:conflict:An item on this % is not in the cloud (it was refused or deleted on another computer).', _record_name(t);
    end if;
    if (t = 'sale_items' and not exists (select 1 from sales where id = (r ->> 'sale_id')::bigint))
       or (t = 'purchase_items' and not exists (select 1 from purchases where id = (r ->> 'purchase_id')::bigint))
       or (t = 'dispatch_items' and not exists (select 1 from dispatches where id = (r ->> 'dispatch_id')::bigint)) then
      raise exception 'VZ:conflict:The document of this % is not in the cloud.', _record_name(t);
    end if;
  end if;
  -- a purchase line can change only while it belongs to a purchase order (it is counted when the goods arrive)
  -- (the owner may: resetting received goods to a draft makes their lines editable again)
  if not is_new and t = 'purchase_items' and old ->> 'ordered_qty' is null and not c.owner then return; end if;

  if not c.owner then
    case t
    when 'settings', 'locations' then
      perform _deny('Only the owner can change settings, shops and the warehouse.');
    when 'vouchers' then
      perform _deny('Only the owner can make or change vouchers.');
    when 'users' then
      -- people may change their own PIN, and nobody but the owner may touch an owner's row (even from a shop computer)
      if is_new or (r ->> 'id')::bigint is distinct from c.user_id or old ->> 'role' is distinct from 'staff' then perform _deny('Only the owner can add or change people.'); end if;
      cols := array['pin_salt', 'pin_hash'];  -- people may change their own PIN
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      cols := array['name', 'phone', 'address', 'notes'];
    when 'supplier_payments' then
      perform _need(c, 'buy', 'Paying suppliers');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      cols := array['name', 'category', 'size', 'color', 'barcode', 'sale_price', 'active', 'updated_at', 'article_no'];
      if 'see_cost' = any(c.perms) or 'buy' = any(c.perms) then cols := cols || array['cost_price']; end if;
    when 'movements' then
      if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Stock can only be changed at this device''s own place.'); end if;
      case r ->> 'type'
        when 'sale' then perform _need(c, 'sell', 'Selling');
        when 'return' then perform _need(c, 'returns', 'Taking returns');
        when 'purchase' then perform _need(c, 'buy', 'Buying from suppliers');
        when 'dispatch_out' then perform _need(c, 'send', 'Sending stock');
        when 'dispatch_in' then perform _need(c, 'receive', 'Receiving stock');
        when 'adjust' then perform _need(c, 'correct_stock', 'Correcting stock');
        when 'opening' then
          if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding items is switched off for this person or place.'); end if;
        when 'void' then
          case r ->> 'ref_type'
            when 'sale' then perform _need(c, 'void_bills', 'Cancelling bills');
            when 'dispatch' then perform _need(c, 'send', 'Cancelling dispatches');
            else perform _deny('Only the owner can cancel this.');
          end case;
        else perform _deny('Unknown kind of stock change.');
      end case;
    when 'purchases' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if is_new then
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Purchases can only be entered for this device''s own place.'); end if;
      elsif (old ->> 'location_id')::bigint is distinct from L then
        perform _deny('This purchase is for another place.');
      elsif old ->> 'status' in ('draft', 'ordered') and r ->> 'status' in ('draft', 'ordered', 'done', 'void') then
        -- a draft or an order: changed, confirmed, reset to draft, received or cancelled
        cols := array['status', 'supplier_id', 'invoice_no', 'date', 'expected_date', 'notes', 'total', 'total_qty', 'paid', 'received_at'];
      elsif old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again: only the notes may differ
      else
        perform _deny('Only the owner can cancel or reset a purchase whose goods arrived.');
      end if;
    when 'purchase_items' then
      perform _need(c, 'buy', 'Buying from suppliers');
      select to_jsonb(p) into par from purchases p where p.id = (r ->> 'purchase_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is from another place.'); end if;
      if not is_new then cols := array['qty', 'cost', 'ordered_qty', 'planned_price']; end if;
    when 'dispatches' then
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (r ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (old ->> 'from_location_id')::bigint = L and old ->> 'status' in ('draft', 'in_transit') and r ->> 'status' in ('draft', 'in_transit', 'cancelled') then
        -- the sender: a draft changed or sent, a parcel on the way reset to draft or cancelled
        perform _need(c, 'send', 'Sending stock');
        cols := array['status', 'to_location_id', 'notes', 'total_qty', 'total_value', 'created_at'];
      elsif (old ->> 'to_location_id')::bigint = L and r ->> 'status' = 'received' and old ->> 'status' = 'in_transit' then
        perform _need(c, 'receive', 'Receiving stock');
        cols := array['status', 'received_qty', 'received_by', 'received_at'];
      elsif L in ((old ->> 'from_location_id')::bigint, (old ->> 'to_location_id')::bigint) and old ->> 'status' is not distinct from r ->> 'status' then
        cols := array['notes']; -- the same record again
      else
        perform _deny('This dispatch can''t be changed from here (only the owner can reset a received one).');
      end if;
    when 'dispatch_items' then
      select to_jsonb(d) into par from dispatches d where d.id = (coalesce(old, r) ->> 'dispatch_id')::bigint;
      if par is null then perform _deny('Unknown dispatch.'); end if;
      if is_new then
        perform _need(c, 'send', 'Sending stock');
        if (par ->> 'from_location_id')::bigint is distinct from L then perform _deny('Stock can only be sent from this device''s own place.'); end if;
      elsif (par ->> 'from_location_id')::bigint = L then
        perform _need(c, 'send', 'Sending stock');
        if par ->> 'status' not in ('draft', 'in_transit') then perform _deny('This parcel was already received.'); end if;
        cols := array['qty', 'price', 'received_qty']; -- the sender's lines (received_qty only goes back to empty on a reset)
      else
        perform _need(c, 'receive', 'Receiving stock');
        if (par ->> 'to_location_id')::bigint is distinct from L then perform _deny('Only the receiving place can count this dispatch.'); end if;
        cols := array['received_qty'];
      end if;
    when 'sales' then
      if is_new then
        perform _need(c, 'sell', 'Selling');
        if (r ->> 'location_id')::bigint is distinct from L then perform _deny('Bills can only be made for this device''s own shop.'); end if;
        if coalesce((r ->> 'discount')::numeric, 0) > 0 then perform _need(c, 'discount', 'Giving discounts'); end if;
      else
        perform _need(c, 'void_bills', 'Cancelling bills');
        if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
        cols := array['status', 'void_reason', 'voided_by', 'voided_at'];
      end if;
    when 'sale_items' then
      select to_jsonb(s) into par from sales s where s.id = (r ->> 'sale_id')::bigint;
      if par is null or (par ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if (r ->> 'qty')::integer < 0 then perform _need(c, 'returns', 'Taking returns'); end if;
      if (r ->> 'list_price') is not null and (r ->> 'list_price')::numeric > (r ->> 'price')::numeric then perform _need(c, 'discount', 'Giving discounts'); end if;
      -- the cost of what was sold comes from the cloud's own price list (the shop may not see costs)
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    when 'expenses' then
      perform _need(c, 'expenses', 'Recording expenses');
      if (coalesce(old, r) ->> 'location_id')::bigint is distinct from L then perform _deny('Expenses can only be recorded for this device''s own place.'); end if;
      cols := array['date', 'category', 'amount', 'note'];
    end case;
  end if;

  if is_new then
    if t = 'dispatch_items' and not c.owner then
      r := r || jsonb_build_object('cost', (select cost_price from products where id = (r ->> 'product_id')::bigint));
    end if;
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then -- the owner may change every column sent
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in (kc, 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    -- a computer may change only the allowed columns it actually sent (a missing one is left as it is)
    if cols is not null then cols := array(select c2 from unnest(cols) c2 where r ? c2); end if;
    if cols is not null and array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where %I::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t, kc)
        using r, v_key;
    else
      -- nothing was changed (or nothing it may change): the record still comes back, so the computer ends up with what the cloud has
      execute format('update %I set %I = %I where %I::text = $1', t, kc, kc, kc) using v_key;
    end if;
  end if;
  if t in ('purchases', 'dispatches', 'sales') then
    execute format('update %I set changed_by = $1 where id = $2::bigint', t) using c.device_id, v_key;
  end if;
  if t = 'movements' then
    insert into _touched values ((r ->> 'location_id')::bigint, (r ->> 'product_id')::bigint);
  end if;
end $$;


-- ===== 20261109000000_customers.sql =====
-- Velanzo cloud database, part 11: customers, bills confirmed now and paid later, and the payments customers bring.
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).
-- A bill's open balance = total − what was paid at the counter − its customer payments.

create table if not exists customers (id bigint primary key, name text not null, phone text, address text, notes text,
  created_at text not null, rev bigint, synced_at timestamptz);
create table if not exists customer_payments (id bigint primary key, customer_id bigint not null, sale_id bigint, location_id bigint not null,
  date text not null, amount double precision not null, method text, note text, user_id bigint, created_at text not null,
  rev bigint, synced_at timestamptz);
create index if not exists customer_payments_sale on customer_payments (sale_id);
alter table sales add column if not exists customer_id bigint;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'customers_stamp') then
    create trigger customers_stamp before insert or update on customers for each row execute function _stamp();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'customer_payments_stamp') then
    create trigger customer_payments_stamp before insert or update on customer_payments for each row execute function _stamp();
  end if;
end $$;
alter table customers enable row level security;
alter table customer_payments enable row level security;
revoke all on customers, customer_payments from anon, authenticated;

create or replace function _record_name(t text) returns text language sql immutable as $$
  select case t when 'purchases' then 'purchase' when 'dispatches' then 'parcel' when 'sales' then 'bill' when 'products' then 'item'
    when 'suppliers' then 'supplier' when 'locations' then 'place' when 'users' then 'person' when 'vouchers' then 'voucher'
    when 'expenses' then 'expense' when 'movements' then 'stock change' when 'sale_items' then 'bill line'
    when 'purchase_items' then 'purchase line' when 'dispatch_items' then 'parcel line' when 'supplier_payments' then 'payment'
    when 'customers' then 'customer' when 'customer_payments' then 'customer payment' else 'record' end
$$;
revoke execute on function _record_name(text) from public, anon, authenticated;

-- The rules for every other kind of record stay in _apply_core (the _apply of the parts before this one);
-- _apply handles customers and their payments and hands everything else on.
-- (A later part that redefines _apply must keep this: rename the old one to _apply_core again, as below.)
do $$ begin
  if exists (select 1 from pg_proc where proname = '_apply_core') then
    drop function _apply_core(vz_ctx, text, jsonb, boolean, text);
  end if;
  alter function _apply(vz_ctx, text, jsonb, boolean, text) rename to _apply_core;
end $$;
revoke execute on function _apply_core(vz_ctx, text, jsonb, boolean, text) from public, anon, authenticated;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_key text := coalesce(del_key, r ->> 'id');
  old jsonb;
  cols text[];
  is_new boolean;
begin
  if t not in ('customers', 'customer_payments') then
    perform _apply_core(c, t, r, del, del_key);
    return;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where id::text = $1', t) into old using v_key;
  is_new := old is null;
  if is_new and not del and exists (select 1 from tombstones tb where tb.tbl = t and tb.k = v_key) then
    raise exception 'VZ:conflict:This % was deleted on another computer, so the change could not be saved.', _record_name(t);
  end if;

  if del then
    if not c.owner then perform _deny('Only the owner can delete records.'); end if;
    if not is_new then
      if t = 'customers' and (exists (select 1 from sales where customer_id = v_key::bigint)
                              or exists (select 1 from customer_payments where customer_id = v_key::bigint)) then
        raise exception 'VZ:conflict:% has bills or payments, so the customer was not deleted.', old ->> 'name';
      end if;
      execute format('delete from %I where id::text = $1', t) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  if t = 'customers' then
    if not c.owner then
      if not ('sell' = any(c.perms)) then perform _deny('Adding customers is for people who sell.'); end if;
      cols := array['name', 'phone', 'address', 'notes'];
    end if;
  else
    -- a payment is history: once written it never changes
    if not is_new then return; end if;
    if not exists (select 1 from customers where id = (r ->> 'customer_id')::bigint) then
      raise exception 'VZ:conflict:The customer of this payment is not in the cloud.';
    end if;
    if r ->> 'sale_id' is not null and not exists (select 1 from sales where id = (r ->> 'sale_id')::bigint) then
      raise exception 'VZ:conflict:The bill of this payment is not in the cloud.';
    end if;
    if not c.owner then
      if not ('sell' = any(c.perms)) then perform _deny('Taking customer payments is for people who sell.'); end if;
      if (r ->> 'location_id')::bigint is distinct from c.location_id then perform _deny('Payments can only be taken for this device''s own shop.'); end if;
    end if;
  end if;

  if is_new then
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in ('id', 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    cols := array(select c2 from unnest(cols) c2 where r ? c2);
    if array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where id::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t)
        using r, v_key;
    else
      execute format('update %I set id = id where id::text = $1', t) using v_key;
    end if;
  end if;
end $$;
revoke execute on function _apply(vz_ctx, text, jsonb, boolean, text) from public, anon, authenticated;

-- Downloads now include customers (every computer that sells) and customer payments (each shop its own, the owner all).
-- v 10: computers download everything again once, so they get the customers made before they updated.
create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  v_sell boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  perform _follow_user(p_device, p_user);
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  v_sell := v_owner or 'sell' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'customers', x.rev, to_jsonb(x) from customers x where x.rev > p_since and v_sell
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'customer_payments', x.rev, to_jsonb(x) from customer_payments x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'vouchers', x.rev, to_jsonb(x) from vouchers x where x.rev > p_since
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', case when t in ('purchases', 'dispatches', 'sales') then r - 'synced_at' else r - 'rev' - 'synced_at' end) end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch, 'v', 10, 'location_id', c.location_id,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;

create or replace function restore_begin() returns text language plpgsql security definer set search_path = public as $$
declare e text := gen_random_uuid()::text;
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can restore a backup.'; end if;
  perform pg_advisory_xact_lock(4242);
  truncate settings, locations, users, suppliers, customers, products, stock, movements, purchases, purchase_items, supplier_payments,
    dispatches, dispatch_items, sales, sale_items, customer_payments, expenses, vouchers, tombstones, push_log;
  update meta set value = e where key = 'epoch';
  return e;
end $$;


-- ===== 20261114000000_delete_records.sql =====
-- Velanzo cloud database, part 12: Delete Selected Data (More -> Delete).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).
-- Until now only the owner could delete records. Now shop and warehouse people may delete their OWN place's bills,
-- purchases, transfers and expenses (and items, suppliers and customers nothing points at), with the same switches as
-- for making them. A done bill needs "Cancel bills"; a purchase whose goods arrived or a received transfer stays owner-only.

create or replace function _staff_delete_check(c vz_ctx, t text, old jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  L bigint := c.location_id;
  v_id bigint := (old ->> 'id')::bigint;
begin
  case t
    when 'sales' then
      if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This bill is from another shop.'); end if;
      if old ->> 'status' = 'done' then perform _need(c, 'void_bills', 'Cancelling bills');
      elsif not ('sell' = any(c.perms) or 'void_bills' = any(c.perms)) then perform _deny('Selling is switched off for this person or place.'); end if;
    when 'customer_payments' then
      if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This payment is from another shop.'); end if;
      perform _need(c, 'sell', 'Selling');
    when 'purchases' then
      if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This purchase is for another place.'); end if;
      perform _need(c, 'buy', 'Buying from suppliers');
      if old ->> 'status' = 'done' then perform _deny('Only the owner can delete a purchase whose goods arrived.'); end if;
    when 'dispatches' then
      if (old ->> 'from_location_id')::bigint is distinct from L then perform _deny('Only the sending place can delete this transfer.'); end if;
      perform _need(c, 'send', 'Sending stock');
      if old ->> 'status' = 'received' then perform _deny('Only the owner can delete a transfer that was received.'); end if;
    when 'expenses' then
      if (old ->> 'location_id')::bigint is distinct from L then perform _deny('This expense is for another place.'); end if;
      perform _need(c, 'expenses', 'Expenses');
    when 'products' then
      if not ('add_items' = any(c.perms) or 'buy' = any(c.perms)) then perform _deny('Adding and changing items is switched off for this person or place.'); end if;
      if exists (select 1 from sale_items where product_id = v_id) or exists (select 1 from purchase_items where product_id = v_id)
         or exists (select 1 from dispatch_items where product_id = v_id) then
        raise exception 'VZ:conflict:% is on bills, purchases or transfers, so it was not deleted.', old ->> 'name';
      end if;
      if exists (select 1 from stock where product_id = v_id and qty <> 0) then perform _deny('This item still has stock: only the owner can delete it.'); end if;
    when 'suppliers' then
      perform _need(c, 'buy', 'Buying from suppliers');
      if exists (select 1 from purchases where supplier_id = v_id) or exists (select 1 from supplier_payments where supplier_id = v_id) then
        raise exception 'VZ:conflict:% has purchases or payments, so the supplier was not deleted.', old ->> 'name';
      end if;
    when 'customers' then
      perform _need(c, 'sell', 'Selling');
      if exists (select 1 from sales where customer_id = v_id) or exists (select 1 from customer_payments where customer_id = v_id) then
        raise exception 'VZ:conflict:% has bills or payments, so the customer was not deleted.', old ->> 'name';
      end if;
    else perform _deny('Only the owner can delete records.');
  end case;
end $$;
revoke execute on function _staff_delete_check(vz_ctx, text, jsonb) from public, anon, authenticated;

-- A shop or warehouse person deletes one record. Lines are checked through their bill, purchase or transfer
-- (which may already be gone: it can be deleted first in the same action).
create or replace function _staff_delete(c vz_ctx, t text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  old jsonb;
  par jsonb;
  pt text;
begin
  execute format('select to_jsonb(x) from %I x where id::text = $1', t) into old using p_key;
  if old is null then return; end if; -- (already gone, or never reached the cloud)
  if t in ('sale_items', 'purchase_items', 'dispatch_items') then
    pt := case t when 'sale_items' then 'sales' when 'purchase_items' then 'purchases' else 'dispatches' end;
    execute format('select to_jsonb(x) from %I x where id::text = $1', pt) into par
      using old ->> case t when 'sale_items' then 'sale_id' when 'purchase_items' then 'purchase_id' else 'dispatch_id' end;
    if par is not null then perform _staff_delete_check(c, pt, par); end if;
  else
    perform _staff_delete_check(c, t, old);
  end if;
  execute format('delete from %I where id::text = $1', t) using p_key;
  insert into tombstones as tb (tbl, k) values (t, p_key) on conflict (tbl, k) do update set k = excluded.k;
end $$;
revoke execute on function _staff_delete(vz_ctx, text, text) from public, anon, authenticated;

-- _apply as in part 11 (customers), plus: deletions by shop and warehouse people go through _staff_delete.
create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_key text := coalesce(del_key, r ->> 'id');
  old jsonb;
  cols text[];
  is_new boolean;
begin
  if del and not c.owner and t in ('sales', 'sale_items', 'customer_payments', 'purchases', 'purchase_items', 'dispatches', 'dispatch_items',
                                   'expenses', 'products', 'suppliers', 'customers') then
    perform _staff_delete(c, t, coalesce(del_key, r ->> 'id'));
    return;
  end if;
  if t not in ('customers', 'customer_payments') then
    perform _apply_core(c, t, r, del, del_key);
    return;
  end if;
  if v_key is null then raise exception 'VZ:bad:A % record has no id', t; end if;
  execute format('select to_jsonb(x) from %I x where id::text = $1', t) into old using v_key;
  is_new := old is null;
  if is_new and not del and exists (select 1 from tombstones tb where tb.tbl = t and tb.k = v_key) then
    raise exception 'VZ:conflict:This % was deleted on another computer, so the change could not be saved.', _record_name(t);
  end if;

  if del then
    if not c.owner then perform _deny('Only the owner can delete records.'); end if;
    if not is_new then
      if t = 'customers' and (exists (select 1 from sales where customer_id = v_key::bigint)
                              or exists (select 1 from customer_payments where customer_id = v_key::bigint)) then
        raise exception 'VZ:conflict:% has bills or payments, so the customer was not deleted.', old ->> 'name';
      end if;
      execute format('delete from %I where id::text = $1', t) using v_key;
      insert into tombstones as tb (tbl, k) values (t, v_key) on conflict (tbl, k) do update set k = excluded.k;
    end if;
    return;
  end if;

  if t = 'customers' then
    if not c.owner then
      if not ('sell' = any(c.perms)) then perform _deny('Adding customers is for people who sell.'); end if;
      cols := array['name', 'phone', 'address', 'notes'];
    end if;
  else
    -- a payment is history: once written it never changes
    if not is_new then return; end if;
    if not exists (select 1 from customers where id = (r ->> 'customer_id')::bigint) then
      raise exception 'VZ:conflict:The customer of this payment is not in the cloud.';
    end if;
    if r ->> 'sale_id' is not null and not exists (select 1 from sales where id = (r ->> 'sale_id')::bigint) then
      raise exception 'VZ:conflict:The bill of this payment is not in the cloud.';
    end if;
    if not c.owner then
      if not ('sell' = any(c.perms)) then perform _deny('Taking customer payments is for people who sell.'); end if;
      if (r ->> 'location_id')::bigint is distinct from c.location_id then perform _deny('Payments can only be taken for this device''s own shop.'); end if;
    end if;
  end if;

  if is_new then
    execute format('insert into %I select * from jsonb_populate_record(null::%I, $1)', t, t) using r;
  else
    if cols is null then
      select array_agg(a.attname::text) into cols from pg_attribute a
      where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname::text not in ('id', 'rev', 'synced_at') and r ? a.attname::text;
    end if;
    cols := array(select c2 from unnest(cols) c2 where r ? c2);
    if array_length(cols, 1) > 0 then
      execute format('update %I set (%s) = (select %s from jsonb_populate_record(null::%I, $1)) where id::text = $2',
        t, (select string_agg(quote_ident(x), ', ') from unnest(cols) x), (select string_agg(quote_ident(x), ', ') from unnest(cols) x), t)
        using r, v_key;
    else
      execute format('update %I set id = id where id::text = $1', t) using v_key;
    end if;
  end if;
end $$;
revoke execute on function _apply(vz_ctx, text, jsonb, boolean, text) from public, anon, authenticated;


-- ===== 20261115000000_round_off.sql =====
-- Velanzo cloud database, part 13: "Amount actually received" on bills.
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).
-- round_off = what the customer really paid minus the bill total before it (999 paid as 1,000 → +1). total includes it.
alter table sales add column if not exists round_off double precision not null default 0;


-- ===== 20261125000000_purchase_payments.sql =====
-- Velanzo cloud database, part 14: paying a received purchase later.
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).
-- A supplier payment can be for one purchase (purchase_id). A purchase with no supplier gets payments with supplier_id 0.
alter table supplier_payments add column if not exists purchase_id bigint;
create index if not exists idx_spay_purchase on supplier_payments (purchase_id);


-- ===== 20261126000000_attention_done.sql =====
-- Velanzo cloud database, part 15: Attention. Something unusual (a big stock correction, a sale at a loss …) stays on
-- the Attention list until someone presses Done. checks_done keeps those "Done" marks, so every computer sees them.
-- Also: sync_check now counts customers and customer payments (computers that had customers kept repairing themselves).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

create table if not exists checks_done (id bigint primary key, k text not null, kind text, title text, note text,
  user_id bigint, created_at text not null, rev bigint, synced_at timestamptz);
create index if not exists checks_done_k on checks_done (k);
do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'checks_done_stamp') then
    create trigger checks_done_stamp before insert or update on checks_done for each row execute function _stamp();
  end if;
end $$;
alter table checks_done enable row level security;
revoke all on checks_done from anon, authenticated;

-- _apply handles checks_done and hands everything else on to the _apply of part 12 (kept as _apply_v12).
-- (Running this file again first drops the old _apply_v12: parts 11 and 12 have just made _apply again.)
do $$ begin
  if exists (select 1 from pg_proc where proname = '_apply_v12') then
    drop function _apply_v12(vz_ctx, text, jsonb, boolean, text);
  end if;
  alter function _apply(vz_ctx, text, jsonb, boolean, text) rename to _apply_v12;
end $$;
revoke execute on function _apply_v12(vz_ctx, text, jsonb, boolean, text) from public, anon, authenticated;

create or replace function _apply(c vz_ctx, t text, r jsonb, del boolean, del_key text) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_key text := coalesce(del_key, r ->> 'id');
begin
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

-- Downloads now include the Done marks (for everyone who may see costs, like the reports that use them).
create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  v_sell boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  perform _follow_user(p_device, p_user);
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  v_sell := v_owner or 'sell' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'customers', x.rev, to_jsonb(x) from customers x where x.rev > p_since and v_sell
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'customer_payments', x.rev, to_jsonb(x) from customer_payments x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'vouchers', x.rev, to_jsonb(x) from vouchers x where x.rev > p_since
    union all select 'checks_done', x.rev, to_jsonb(x) from checks_done x where x.rev > p_since and v_cost
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', case when t in ('purchases', 'dispatches', 'sales') then r - 'synced_at' else r - 'rev' - 'synced_at' end) end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch, 'v', 10, 'location_id', c.location_id,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;

-- "Does this computer hold the same as the cloud?": the same tables and rules as pull (now with customers,
-- customer payments and the Done marks).
create or replace function sync_check(p_device integer, p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_buy boolean;
  v_sell boolean;
  v_cost boolean;
  out_tables jsonb;
  max_rev bigint;
begin
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id;
  v_buy := v_owner or 'buy' = any(c.place_perms);
  v_sell := v_owner or 'sell' = any(c.place_perms);
  v_cost := v_owner or 'see_cost' = any(c.place_perms) or 'buy' = any(c.place_perms);
  with x (t, rev, v) as (
    select 'settings', s.rev, 0::numeric from settings s
    union all select 'locations', y.rev, 0 from locations y
    union all select 'users', y.rev, 0 from users y
    union all select 'suppliers', y.rev, 0 from suppliers y where v_buy
    union all select 'customers', y.rev, 0 from customers y where v_sell
    union all select 'supplier_payments', y.rev, 0 from supplier_payments y where v_buy
    union all select 'products', y.rev, round((y.sale_price * 100)::numeric) from products y
    union all select 'stock', y.rev, y.qty from stock y where y.qty <> 0
    union all select 'movements', y.rev, 0 from movements y where v_owner or y.location_id = v_loc
    union all select 'purchases', y.rev, y.rev from purchases y where v_buy and (v_owner or y.location_id = v_loc)
    union all select 'purchase_items', y.rev, 0 from purchase_items y join purchases p on p.id = y.purchase_id where v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', y.rev, y.rev from dispatches y where v_owner or y.from_location_id = v_loc or y.to_location_id = v_loc
    union all select 'dispatch_items', y.rev, 0 from dispatch_items y join dispatches d on d.id = y.dispatch_id where v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc
    union all select 'sales', y.rev, y.rev from sales y where v_owner or y.location_id = v_loc
    union all select 'sale_items', y.rev, 0 from sale_items y join sales s on s.id = y.sale_id where v_owner or s.location_id = v_loc
    union all select 'customer_payments', y.rev, 0 from customer_payments y where v_owner or y.location_id = v_loc
    union all select 'expenses', y.rev, 0 from expenses y where v_owner or y.location_id = v_loc
    union all select 'vouchers', y.rev, 0 from vouchers y
    union all select 'checks_done', y.rev, 0 from checks_done y where v_cost
    union all select '_tombstones', y.rev, 0 from tombstones y
  ), g as (
    select t, count(*) as n, coalesce(sum(v), 0) as s, max(rev) as m from x group by t
  )
  select coalesce(jsonb_object_agg(t, jsonb_build_object('n', n, 's', s)), '{}'), coalesce(max(m), 0) into out_tables, max_rev from g;
  return jsonb_build_object('tables', out_tables - '_tombstones', 'max_rev', max_rev);
end $$;
revoke execute on function sync_check(integer, bigint) from public, anon;
grant execute on function sync_check(integer, bigint) to authenticated;

create or replace function restore_begin() returns text language plpgsql security definer set search_path = public as $$
declare e text := gen_random_uuid()::text;
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can restore a backup.'; end if;
  perform pg_advisory_xact_lock(4242);
  truncate settings, locations, users, suppliers, customers, products, stock, movements, purchases, purchase_items, supplier_payments,
    dispatches, dispatch_items, sales, sale_items, customer_payments, expenses, vouchers, checks_done, tombstones, push_log;
  update meta set value = e where key = 'epoch';
  return e;
end $$;

create or replace function _record_name(t text) returns text language sql immutable as $$
  select case t when 'purchases' then 'purchase' when 'dispatches' then 'parcel' when 'sales' then 'bill' when 'products' then 'item'
    when 'suppliers' then 'supplier' when 'locations' then 'place' when 'users' then 'person' when 'vouchers' then 'voucher'
    when 'expenses' then 'expense' when 'movements' then 'stock change' when 'sale_items' then 'bill line'
    when 'purchase_items' then 'purchase line' when 'dispatch_items' then 'parcel line' when 'supplier_payments' then 'payment'
    when 'customers' then 'customer' when 'customer_payments' then 'customer payment' when 'checks_done' then 'Done mark' else 'record' end
$$;
revoke execute on function _record_name(text) from public, anon, authenticated;


-- ===== 20261129000000_item_pictures.sql =====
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


-- ===== 20261130000000_website.sql =====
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


-- ===== 20261201000000_website_details.sql =====
-- Velanzo cloud database, part 18: the website details of an item.
-- products.web: description, fit, department, badge, compare-at price and size chart (JSON), shown on the website.
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

alter table products add column if not exists web text;

-- _apply as in part 17, plus: people who may add items may also change the website details.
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
      if r ? 'web' then update products set web = r ->> 'web' where id::text = v_key; end if;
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


-- ===== 20261202000000_product_templates.sql =====
-- Velanzo cloud database, part 19: products (templates) and their variants.
-- A product has what the website shows (name, category, price, sizes, colours with colour codes, size chart,
-- description, pictures …); each variant (an item: one size and colour) has its barcode, price and stock, and
-- products.template_id says whose variant it is. web_id: the website's product id, once linked.
-- The items there were become variants of products made from them, one product per name (the product's number is
-- that of its first item: every computer makes the very same products by itself).
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

create table if not exists product_templates (id bigint primary key, name text not null, category text, article_no text,
  sale_price double precision not null default 0, cost_price double precision, sizes text, colors text, images text, image_colors text,
  web text, online integer, position integer not null default 0, active integer not null default 1, web_id text,
  created_at text not null, updated_at text, rev bigint, synced_at timestamptz);
do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'product_templates_stamp') then
    create trigger product_templates_stamp before insert or update on product_templates for each row execute function _stamp();
  end if;
end $$;
alter table product_templates enable row level security;
revoke all on product_templates from anon, authenticated;
alter table products add column if not exists template_id bigint;
create index if not exists products_template on products (template_id);

-- the products there were: one product per name (only items that have none yet, so running this again changes nothing)
insert into product_templates (id, name, category, article_no, sale_price, cost_price, sizes, colors, images, web, online, active, created_at, updated_at)
select g.id, trim(f.name), f.category, f.article_no, coalesce(g.price, 0), f.cost_price, g.sizes, g.colors, g.images, g.web, g.online, g.active, f.created_at, f.updated_at
from (
  select min(p.id) as id, lower(trim(p.name)) as k,
    min(p.sale_price) filter (where p.sale_price > 0) as price,
    max(p.online) as online, max(p.active) as active,
    (array_agg(p.images order by p.id) filter (where p.images is not null))[1] as images,
    (array_agg(p.web order by p.id) filter (where p.web is not null))[1] as web,
    (select coalesce(jsonb_agg(s.size order by s.first)::text, '[]') from (select y.size, min(y.id) as first from products y
       where lower(trim(y.name)) = min(lower(trim(p.name))) and coalesce(y.size, '') <> '' group by y.size) s) as sizes,
    (select coalesce(jsonb_agg(jsonb_build_object('name', s.color, 'hex', null) order by s.first)::text, '[]') from (select y.color, min(y.id) as first from products y
       where lower(trim(y.name)) = min(lower(trim(p.name))) and coalesce(y.color, '') <> '' group by y.color) s) as colors
  from products p where p.template_id is null
    and not exists (select 1 from product_templates t where lower(trim(t.name)) = lower(trim(p.name)))
  group by lower(trim(p.name))
) g join products f on f.id = g.id
on conflict (id) do nothing;
update products p set template_id = (select t.id from product_templates t where lower(trim(t.name)) = lower(trim(p.name)) order by t.id limit 1)
where p.template_id is null;

-- _apply as in part 18, plus: products (people who may add items make and change them; only the owner deletes one),
-- and the product an item belongs to.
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
      if r ? 'web' then update products set web = r ->> 'web' where id::text = v_key; end if;
      if r ? 'template_id' then update products set template_id = (r ->> 'template_id')::bigint where id::text = v_key; end if;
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

-- Downloads now include the products (their cost only for those who may see costs).
create or replace function pull(p_device integer, p_user bigint, p_since bigint, p_limit integer default 2000, p_now text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_perms text[];
  v_cost boolean;
  v_buy boolean;
  v_sell boolean;
  out_rows jsonb;
  max_rev bigint;
  n integer;
  epoch text;
begin
  perform _follow_user(p_device, p_user);
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id; v_perms := c.place_perms;
  v_cost := v_owner or 'see_cost' = any(v_perms) or 'buy' = any(v_perms);
  v_buy := v_owner or 'buy' = any(v_perms);
  v_sell := v_owner or 'sell' = any(v_perms);
  with x (t, rev, r) as (
    select 'settings', s.rev, to_jsonb(s) from settings s where s.rev > p_since
    union all select 'locations', x.rev, to_jsonb(x) from locations x where x.rev > p_since
    -- everyone's name (for "sent by" etc.); the passcode hash and switches only of the person this computer belongs to
    union all select 'users', x.rev, case when v_owner or x.id = (select last_user_id from devices where id = c.device_id) then to_jsonb(x)
      else to_jsonb(x) - 'pin_salt' - 'pin_hash' - 'perms' end from users x where x.rev > p_since
    union all select 'devices', x.rev, to_jsonb(x) - 'auth_uid' - 'seen_ts' from devices x where x.rev > p_since and (v_owner or x.id = c.device_id)
    union all select 'suppliers', x.rev, to_jsonb(x) from suppliers x where x.rev > p_since and v_buy
    union all select 'customers', x.rev, to_jsonb(x) from customers x where x.rev > p_since and v_sell
    union all select 'supplier_payments', x.rev, to_jsonb(x) from supplier_payments x where x.rev > p_since and v_buy
    union all select 'product_templates', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from product_templates x where x.rev > p_since
    union all select 'products', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost_price' end from products x where x.rev > p_since
    union all select 'stock', x.rev, to_jsonb(x) from stock x where x.rev > p_since
    union all select 'movements', x.rev, to_jsonb(x) from movements x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'purchases', x.rev, to_jsonb(x) from purchases x where x.rev > p_since and v_buy and (v_owner or x.location_id = v_loc)
    union all select 'purchase_items', x.rev, to_jsonb(x) from purchase_items x join purchases p on p.id = x.purchase_id
      where x.rev > p_since and v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', x.rev, to_jsonb(x) from dispatches x where x.rev > p_since and (v_owner or x.from_location_id = v_loc or x.to_location_id = v_loc)
    union all select 'dispatch_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from dispatch_items x join dispatches d on d.id = x.dispatch_id
      where x.rev > p_since and (v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc)
    union all select 'sales', x.rev, to_jsonb(x) from sales x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'sale_items', x.rev, case when v_cost then to_jsonb(x) else to_jsonb(x) - 'cost' end
      from sale_items x join sales s on s.id = x.sale_id where x.rev > p_since and (v_owner or s.location_id = v_loc)
    union all select 'customer_payments', x.rev, to_jsonb(x) from customer_payments x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'expenses', x.rev, to_jsonb(x) from expenses x where x.rev > p_since and (v_owner or x.location_id = v_loc)
    union all select 'vouchers', x.rev, to_jsonb(x) from vouchers x where x.rev > p_since
    union all select 'checks_done', x.rev, to_jsonb(x) from checks_done x where x.rev > p_since and v_cost
    union all select 'tombstones', x.rev, to_jsonb(x) from tombstones x where x.rev > p_since
  ), page as (
    select * from x order by rev limit p_limit
  )
  select coalesce(jsonb_agg(
           case when t = 'tombstones' then jsonb_build_object('t', r ->> 'tbl', 'k', r ->> 'k', 'del', 1)
                else jsonb_build_object('t', t, 'r', case when t in ('purchases', 'dispatches', 'sales') then r - 'synced_at' else r - 'rev' - 'synced_at' end) end order by rev), '[]'),
         max(rev), count(*)
    into out_rows, max_rev, n from page;
  select value into epoch from meta where key = 'epoch';
  perform _seen(c, p_now);
  return jsonb_build_object('rows', out_rows, 'cursor', coalesce(max_rev, p_since), 'more', n >= p_limit, 'epoch', epoch, 'v', 10, 'location_id', c.location_id,
    'scope', case when v_owner then 'owner' else v_loc::text || ':' || array_to_string(array(select unnest(v_perms) order by 1), ',') end);
end $$;

-- the same tables as pull, now with the products
create or replace function sync_check(p_device integer, p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c vz_ctx;
  v_owner boolean;
  v_loc bigint;
  v_buy boolean;
  v_sell boolean;
  v_cost boolean;
  out_tables jsonb;
  max_rev bigint;
begin
  c := _context(p_device, p_user);
  v_owner := c.owner; v_loc := c.location_id;
  v_buy := v_owner or 'buy' = any(c.place_perms);
  v_sell := v_owner or 'sell' = any(c.place_perms);
  v_cost := v_owner or 'see_cost' = any(c.place_perms) or 'buy' = any(c.place_perms);
  with x (t, rev, v) as (
    select 'settings', s.rev, 0::numeric from settings s
    union all select 'locations', y.rev, 0 from locations y
    union all select 'users', y.rev, 0 from users y
    union all select 'suppliers', y.rev, 0 from suppliers y where v_buy
    union all select 'customers', y.rev, 0 from customers y where v_sell
    union all select 'supplier_payments', y.rev, 0 from supplier_payments y where v_buy
    union all select 'product_templates', y.rev, 0 from product_templates y
    union all select 'products', y.rev, round((y.sale_price * 100)::numeric) from products y
    union all select 'stock', y.rev, y.qty from stock y where y.qty <> 0
    union all select 'movements', y.rev, 0 from movements y where v_owner or y.location_id = v_loc
    union all select 'purchases', y.rev, y.rev from purchases y where v_buy and (v_owner or y.location_id = v_loc)
    union all select 'purchase_items', y.rev, 0 from purchase_items y join purchases p on p.id = y.purchase_id where v_buy and (v_owner or p.location_id = v_loc)
    union all select 'dispatches', y.rev, y.rev from dispatches y where v_owner or y.from_location_id = v_loc or y.to_location_id = v_loc
    union all select 'dispatch_items', y.rev, 0 from dispatch_items y join dispatches d on d.id = y.dispatch_id where v_owner or d.from_location_id = v_loc or d.to_location_id = v_loc
    union all select 'sales', y.rev, y.rev from sales y where v_owner or y.location_id = v_loc
    union all select 'sale_items', y.rev, 0 from sale_items y join sales s on s.id = y.sale_id where v_owner or s.location_id = v_loc
    union all select 'customer_payments', y.rev, 0 from customer_payments y where v_owner or y.location_id = v_loc
    union all select 'expenses', y.rev, 0 from expenses y where v_owner or y.location_id = v_loc
    union all select 'vouchers', y.rev, 0 from vouchers y
    union all select 'checks_done', y.rev, 0 from checks_done y where v_cost
    union all select '_tombstones', y.rev, 0 from tombstones y
  ), g as (
    select t, count(*) as n, coalesce(sum(v), 0) as s, max(rev) as m from x group by t
  )
  select coalesce(jsonb_object_agg(t, jsonb_build_object('n', n, 's', s)), '{}'), coalesce(max(m), 0) into out_tables, max_rev from g;
  return jsonb_build_object('tables', out_tables - '_tombstones', 'max_rev', max_rev);
end $$;
revoke execute on function sync_check(integer, bigint) from public, anon;
grant execute on function sync_check(integer, bigint) to authenticated;

create or replace function restore_begin() returns text language plpgsql security definer set search_path = public as $$
declare e text := gen_random_uuid()::text;
begin
  if not _is_owner() then raise exception 'VZ:perm:Only the owner can restore a backup.'; end if;
  perform pg_advisory_xact_lock(4242);
  truncate settings, locations, users, suppliers, customers, product_templates, products, stock, movements, purchases, purchase_items, supplier_payments,
    dispatches, dispatch_items, sales, sale_items, customer_payments, expenses, vouchers, checks_done, tombstones, push_log;
  update meta set value = e where key = 'epoch';
  return e;
end $$;

create or replace function _record_name(t text) returns text language sql immutable as $$
  select case t when 'purchases' then 'purchase' when 'dispatches' then 'parcel' when 'sales' then 'bill' when 'products' then 'item'
    when 'suppliers' then 'supplier' when 'locations' then 'place' when 'users' then 'person' when 'vouchers' then 'voucher'
    when 'expenses' then 'expense' when 'movements' then 'stock change' when 'sale_items' then 'bill line'
    when 'purchase_items' then 'purchase line' when 'dispatch_items' then 'parcel line' when 'supplier_payments' then 'payment'
    when 'customers' then 'customer' when 'customer_payments' then 'customer payment' when 'checks_done' then 'Done mark' when 'product_templates' then 'product' else 'record' end
$$;
revoke execute on function _record_name(text) from public, anon, authenticated;


-- ===== 20261203000000_one_bill_per_order.sql =====
-- Velanzo cloud database, part 20: one bill per website order.
-- Two computers could each mark the same website order paid before they synced: the second bill is refused now.
-- Run once in Supabase (or run supabase/UPDATE-ALL.sql, which is safe to run again).

-- _apply as in part 19, plus that check.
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


-- ===== 20261204000000_online_price.sql =====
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


