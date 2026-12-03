-- NOT APPLIED. Run only with the fully tested upgrade release, not the earlier narrow repair.
-- Prevent newly invited staff from bypassing the role checks using the older direct API.
begin;
do $$ declare t text; p record; begin
  for p in select schemaname,tablename,policyname from pg_policies where schemaname='public' and 'authenticated'=any(roles)
    and tablename in ('bookings','enquiries','rooms','concierge_sessions','testimonials','newsletter_subscribers','guest_requests','settings') loop
    execute format('drop policy %I on %I.%I',p.policyname,p.schemaname,p.tablename);
  end loop;
  foreach t in array array['bookings','enquiries','rooms','concierge_sessions','testimonials','newsletter_subscribers','guest_requests','settings'] loop
    if to_regclass('public.'||t) is not null then
      execute format('revoke all on public.%I from public, authenticated',t);
      execute format('grant select,insert,update,delete on public.%I to service_role',t);
      if t in ('rooms','testimonials') then execute format('grant select on public.%I to authenticated',t); end if;
      if t in ('enquiries','concierge_sessions','newsletter_subscribers','guest_requests') then execute format('grant insert on public.%I to authenticated',t); end if;
    end if;
  end loop;
end $$;
-- A signed-in worker can still use the public contact forms, under intake policies.
do $$ begin
  if to_regclass('public.newsletter_subscribers') is not null then
    create policy fn_newsletter_staff_intake on public.newsletter_subscribers for insert to authenticated
      with check(email is not null and length(email)<=254 and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$');
  end if;
  if to_regclass('public.guest_requests') is not null then
    create policy fn_guest_request_staff_intake on public.guest_requests for insert to authenticated
      with check(length(trim(guest_name))>=2 and length(trim(description))>=3 and status='new');
  end if;
end $$;
-- Booking submissions now pass through the rate-checked, idempotent Edge Function.
revoke insert on public.bookings from anon;
-- Public catalogue revision is non-private and may be read by every client.
grant select on public.fn_catalog_version to anon,authenticated;
commit;
