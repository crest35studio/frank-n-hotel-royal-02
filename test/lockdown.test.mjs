import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import {PGlite} from '@electric-sql/pglite';
test('narrow anonymous lockdown keeps valid intake, public rooms and authenticated administration',async()=>{
  const db=new PGlite();try{
    await db.exec(`create role anon;create role authenticated;create schema auth;create function auth.role() returns text language sql as 'select current_user::text';grant usage on schema auth to public;
      create table rooms(id int,name text,price_ngn int);create table testimonials(id int,is_active boolean);create table settings(key text,value text);
      create table bookings(id int,guest_name text,check_in date,room_name text);create table enquiries(id int,name text,email text,message text);
      create table concierge_sessions(id int,session_id text);create table newsletter_subscribers(id int,email text);create table guest_requests(id int,guest_name text,description text,status text);
      insert into rooms values(1,'Test room',100);insert into bookings values(1,'Existing guest',current_date,'Test room');
      do $$ declare t text;begin foreach t in array array['rooms','testimonials','settings','bookings','enquiries','concierge_sessions','newsletter_subscribers','guest_requests']loop
        execute format('alter table %I enable row level security',t);execute format('grant all on %I to anon, authenticated',t);
        execute format('create policy "Admin full access" on %I for all to authenticated using(true) with check(true)',t);
        execute format('create policy unsafe_anon on %I for all to anon using(true) with check(true)',t);
      end loop;end $$;
      create policy "Public read rooms" on rooms for select to public using(true);
      create policy "Public read testimonials" on testimonials for select to public using(is_active=true);
      create policy "Public can submit bookings" on bookings for insert to public with check(length(trim(guest_name))>1 and check_in>=current_date and room_name is not null);
      create policy "Public can submit enquiries" on enquiries for insert to public with check(length(trim(name))>1 and email like '%@%.%' and length(trim(message))>2);
      create policy "Public can submit sessions" on concierge_sessions for insert to public with check(length(trim(session_id))>4);`);
    // settings has no anon policy in the real snapshot: remove the synthetic one.
    await db.exec('drop policy unsafe_anon on settings');
    await db.exec(await fs.readFile('ops/anonymous-access-lockdown.sql','utf8'));
    await db.exec('set role anon');
    for(const t of ['bookings','enquiries','concierge_sessions','newsletter_subscribers','guest_requests','settings'])await assert.rejects(db.query(`select * from ${t}`),/permission denied/);
    await assert.rejects(db.query('update rooms set price_ngn=1'),/permission denied/);
    await assert.rejects(db.query('delete from bookings'),/permission denied/);
    assert.equal((await db.query('select * from rooms')).rows.length,1);
    await db.query("insert into bookings values(2,'Valid guest',current_date,'Test room')");
    await db.query("insert into enquiries values(1,'Valid guest','valid@example.test','A real question')");
    await db.query("insert into concierge_sessions values(1,'session-123')");
    await db.query("insert into newsletter_subscribers values(1,'valid@example.test')");
    await assert.rejects(db.query("insert into enquiries values(2,'x','invalid','bad')"),/row-level security/);
    await db.exec('reset role;set role authenticated');
    assert.equal((await db.query('select * from bookings')).rows.length,2);
    await db.query('update rooms set price_ngn=200 where id=1');
    assert.equal((await db.query('select price_ngn from rooms')).rows[0].price_ngn,200);
  }finally{await db.close();}
});
