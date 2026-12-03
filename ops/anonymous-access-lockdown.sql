-- Narrow production correction, separate from the feature upgrade.
-- Reviewed against live metadata on 2026-12-03. Requires production authorization.
-- Keeps signed-in administration unchanged. Does not delete or rewrite records.
begin;
do $$ declare p record; t text; begin
  -- Remove anon-specific permissive policies. Retain the existing constrained
  -- PUBLIC insert policies and authenticated-only Admin full access policies.
  for p in select schemaname,tablename,policyname from pg_policies
    where schemaname='public' and 'anon'=any(roles)
      and tablename in ('bookings','enquiries','rooms','concierge_sessions','testimonials','newsletter_subscribers','guest_requests') loop
    execute format('drop policy %I on %I.%I',p.policyname,p.schemaname,p.tablename);
  end loop;
  foreach t in array array['bookings','enquiries','rooms','concierge_sessions','testimonials','newsletter_subscribers','guest_requests','settings'] loop
    execute format('revoke all on table public.%I from anon',t);
  end loop;
end $$;
grant select on public.rooms, public.testimonials to anon;
grant insert on public.bookings, public.enquiries, public.concierge_sessions, public.newsletter_subscribers, public.guest_requests to anon;
create policy fn_newsletter_intake on public.newsletter_subscribers for insert to anon
  with check(email is not null and length(email)<=254 and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$');
create policy fn_guest_request_intake on public.guest_requests for insert to anon
  with check(length(trim(guest_name))>=2 and length(trim(description))>=3 and status='new');
commit;
