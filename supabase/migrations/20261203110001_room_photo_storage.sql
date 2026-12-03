-- Public photographs only. Uploads use the authorized Edge Function and service role.
-- Skip on the isolated PGlite test database, which has no Supabase Storage schema.
do $$ begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
    values('room-photos','room-photos',true,700000,array['image/webp'])
    on conflict(id) do update set public=true,file_size_limit=700000,allowed_mime_types=array['image/webp'];
  end if;
end $$;
