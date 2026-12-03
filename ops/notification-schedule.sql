-- NOT APPLIED. Requires release approval, configured delivery, pg_cron and pg_net.
-- Store NOTIFICATION_WORKER_SECRET in Vault under frankn_notification_worker first.
-- This dedicated secret only authorizes draining the outbox; never use the database
-- service-role credential here. Keep it out of source files and query history.
-- Reference: https://supabase.com/docs/guides/functions/schedule-functions
do $$ begin
  if not exists(select 1 from vault.decrypted_secrets where name='frankn_notification_worker') then
    raise exception 'Configure the dedicated worker secret in Vault first';
  end if;
end $$;
select cron.schedule('frankn-notification-retries','* * * * *',$job$
  select net.http_post(
    url:='https://jjrwisknstiitzwrhjnu.supabase.co/functions/v1/frankn-api',
    headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||(select decrypted_secret from vault.decrypted_secrets where name='frankn_notification_worker')),
    body:='{"action":"messages.drain"}'::jsonb,
    timeout_milliseconds:=90000
  ) where exists(select 1 from public.fn_outbox where attempts<5 and next_attempt_at<=now() and (status='pending' or (status='sending' and lease_until<now())))
    or exists(select 1 from public.fn_outbox where status='sending' and lease_until<now() and attempts>=5);
$job$);
