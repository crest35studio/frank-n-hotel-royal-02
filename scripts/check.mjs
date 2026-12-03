import fs from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const html=await fs.readFile('index.html','utf8');
let count=0;
for(const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)){
  if(!m[2].trim()||/type=["'](?:application\/ld\+json|module)/.test(m[1]))continue;
  new vm.Script(m[2],{filename:`index-inline-${++count}`});
}
assert(!html.includes("db.from('bookings').insert"),'Legacy booking writes must be removed');
assert(!html.includes("sb.from('bookings').insert"),'Modal booking writes must be removed');
assert(html.includes('assets/booking.mjs'));
const config=await fs.readFile('assets/config.js','utf8');assert(config.includes('enabled:false'),'Release must remain disabled until production review');
for(const f of ['frank-n-hotel-admin.html','frank-n-hotel-admin_5.html','frank-n-hotel-admin-v6_2.html'])assert(!(await fs.readFile(f,'utf8')).includes('DELETE_PIN'));
console.log(`Parsed ${count} inline website scripts; legacy booking writes removed; release switch off.`);
