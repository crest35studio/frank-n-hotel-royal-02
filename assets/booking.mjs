import {api,config,esc,money,notice,busy,bindForm,label,bookingStatusLabel} from './client.mjs';
const $=id=>document.getElementById(id);
let rooms=[],booking=null,token=null,requestKey=crypto.randomUUID(),refreshTimer,refreshBusy=false;
let initialToken=window.__franknBookingToken||new URLSearchParams(location.hash.slice(1)).get('booking');
try{initialToken=initialToken||sessionStorage.getItem('fn-current-booking');}catch{}
if(initialToken)history.replaceState(null,'',location.pathname+location.search+'#book');
if(config.preview){const banner=document.createElement('div');banner.className='fn-preview-banner';banner.innerHTML='Isolated preview · no real bookings or messages · <a href="frank-n-hotel-admin.html">Open admin preview</a>';document.body.append(banner);}
const field=(name,title,value='',type='text',extra='')=>`<label>${esc(title)}<input name="${name}" value="${esc(value)}" type="${type}" ${extra}></label>`;
function renderCatalog(list){
  rooms=list;
  const selected=document.querySelector('input[name=suite]:checked')?.dataset.roomId;
  const mosaic=document.querySelector('.suites-mosaic');const radioGrid=document.querySelector('.suite-card-grid');
  mosaic.classList.add('fn-dynamic');
  mosaic.innerHTML=list.map((r,i)=>`<article class="suite-tile" tabindex="0" role="button" data-room-open="${r.id}" aria-label="View ${esc(r.name)}"><div class="suite-tile-bg" role="img" aria-label="${esc(r.photos[0]?.alt||r.name)}"></div><div class="suite-tile-veil"></div><div class="suite-badge">${esc(r.badge)}</div><div class="suite-body"><h3 class="suite-nm">${esc(r.name)}</h3><p class="suite-dsc">${esc(r.description)}</p><div class="suite-foot"><div class="suite-price-wrap"><div class="suite-price">${money(r.price_ngn)}</div><div class="suite-per">per night</div></div><span class="suite-link">DISCOVER</span></div></div></article>`).join('');
  mosaic.querySelectorAll('[data-room-open]').forEach(tile=>{const room=list.find(r=>r.id===tile.dataset.roomOpen);if(room.photos[0])tile.querySelector('.suite-tile-bg').style.backgroundImage=`url("${encodeURI(room.photos[0].src).replace(/"/g,'%22')}")`;tile.onclick=()=>window.openSuiteModal(room.id);tile.onkeydown=e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();tile.click();}};});
  radioGrid.innerHTML=list.map(r=>`<label class="suite-radio-lbl"><input type="radio" name="suite" value="${esc(r.name)}" data-room-id="${r.id}" data-price="${r.price_ngn}" ${r.id===selected?'checked':''}><div class="suite-card-ui">${r.photos[0]?`<img class="fn-photo" src="${esc(r.photos[0].src)}" alt="${esc(r.photos[0].alt)}" loading="lazy">`:''}<div class="sc-body"><div class="sc-name">${esc(r.name)}</div><div class="sc-price">${money(r.price_ngn)} / NIGHT</div></div></div></label>`).join('');
  radioGrid.querySelectorAll('input').forEach(input=>input.onchange=()=>window.bkBuildSummary?.());
  window.fnApplyCatalog?.(list);
  window.dispatchEvent(new CustomEvent('frankn:catalog',{detail:list}));
  document.querySelectorAll('.stat-cell').forEach(cell=>{if(cell.querySelector('.stat-l')?.textContent.includes('Suite Categories')){const n=cell.querySelector('.stat-n');n.textContent=list.length;n.removeAttribute('data-cnt');}});
  window.bkBuildSummary?.();
}
async function refreshCatalog(){
  if(refreshBusy||document.hidden)return;refreshBusy=true;
  try{const result=await api('catalog');renderCatalog(result.rooms);$('fn-booking-error').textContent='';}
  catch(e){$('fn-booking-error').textContent=rooms.length?'Current rates could not be refreshed. We will check the rate again before saving your request.':e.message;}
  finally{refreshBusy=false;}
}
window.fnSelectRoom=function(id){const input=document.querySelector(`input[data-room-id="${CSS.escape(id)}"]`);if(input){input.checked=true;window.bkSetStep(1);$('bk-shell').scrollIntoView({behavior:'smooth',block:'start'});}};
window.fnStartBooking=async function(payload){
  if(booking){showBooking();return;}
  const selected=document.querySelector('input[name=suite]:checked');
  const room=rooms.find(r=>r.id===selected?.dataset.roomId);
  if(!room){$('fn-booking-error').textContent='Choose an available room category after rates have loaded.';return;}
  try{await busy($('btn-reserve'),async()=>{
    const result=await api('booking.create',{
      idempotency_key:requestKey,room_id:room.id,expected_rate:Number(selected.dataset.price),check_in:payload.checkin,check_out:payload.checkout,
      adults:payload.adults,children:payload.children,guest_name:payload.guestName,guest_email:payload.email,guest_phone:payload.phone,
      requests:[payload.purpose,payload.notes].filter(Boolean).join('\n')
    });
    booking=result.booking;token=result.token;try{sessionStorage.setItem('fn-current-booking',token);}catch{}showBooking();
  });}catch(e){if(/rate changed/.test(e.message))await refreshCatalog();$('fn-booking-error').textContent=e.message;}
};
function showBooking(){
  const b=booking;if(!b)return;
  window.bkSetStep(4);$('bk-shell').style.display='';$('bk-success')?.classList.remove('show');
  const target=$('bk-p4');
  const bank=b.bank_snapshot;
  const remaining=Math.max(0,Number(b.requested_ngn)-Number(b.verified_ngn));
  const paymentTitle=b.payment_status==='verified'?'Verified payment':b.payment_status==='reported'?'Transfer awaiting verification':b.payment_status==='discrepancy'?'Payment needs review':'Payment instructions';
  const paymentMessage=b.payment_status==='verified'?`<p>The hotel has verified <strong>${money(b.verified_ngn)}</strong>. Do not repeat this payment. Contact management about any remaining stay balance.</p>`:b.payment_status==='reported'?'<p>Your transfer report is awaiting bank verification. Please do not make the same payment again while management checks it.</p>':b.payment_status==='discrepancy'?`<p>The hotel has verified ${money(b.verified_ngn)} against the required ${money(b.requested_ngn)}. Contact management to resolve the difference before making another transfer.</p>`:`<p>Transfer <strong>${money(remaining)}</strong> to the account below. Use <strong>${esc(b.reference)}</strong> as your transfer reference.</p>`;
  target.innerHTML=`<h3>Your booking request</h3><p><strong>${esc(b.reference)}</strong><br>${esc(b.room_name)} · ${esc(b.check_in)} to ${esc(b.check_out)}<br>${esc(b.guest_name)} · ${esc(b.guest_email)}<br>Booking total: ${money(b.total_ngn)}</p>
    <div class="fn-box"><strong>Booking: ${esc(bookingStatusLabel(b))}</strong><br>Payment: ${esc(label(b.payment_status))}</div>
    ${b.status==='closed'?'<div class="fn-box">This request is closed. Please contact the hotel for assistance.</div>':!bank?'<div class="fn-box"><h3>Awaiting availability confirmation</h3><p>We’ve saved your request and queued a notification for management. The team will check room availability and email you a link to return here for payment.</p><p>Please wait for payment instructions before making a transfer.</p></div>':`<div class="fn-box"><h3>${paymentTitle}</h3>${paymentMessage}<div class="fn-bank-row"><span>Bank</span><strong>${esc(bank.bank_name)}</strong></div><div class="fn-bank-row"><span>Account name</span><strong>${esc(bank.account_name)}</strong></div><div class="fn-bank-row"><span>Account number</span><strong>${esc(bank.account_number)}</strong></div><button id="copy-account">Copy account number</button><p class="fn-muted">${b.status==='confirmed'?'Your reservation is confirmed. Keep these details for your records.':'Your reservation is confirmed after the hotel verifies your payment and confirms the booking.'}</p></div>`}
    ${b.status!=='closed'&&bank&&['awaiting','discrepancy'].includes(b.payment_status)?`<form id="payment-report" class="fn-box"><h3>Have you made the transfer?</h3>${field('payer_name','Name on the transfer',b.guest_name,'text','required minlength="2" maxlength="100"')}${field('amount_ngn','Amount you transferred (NGN)','','number','required min="1" step="0.01"')}${field('transfer_reference','Bank transfer reference (if available)','','text','maxlength="150"')}<button>I’ve made payment</button></form>`:''}
    ${b.payment_status==='reported'?'<div class="fn-box"><h3>Payment notification received</h3><p>Our team will verify your transfer and confirm your reservation. An acknowledgement with your private booking link has been queued for email delivery.</p></div>':''}
    ${b.status==='confirmed'?'<div class="fn-box"><h3>Your reservation is confirmed</h3><p>We look forward to welcoming you.</p></div>':''}
    ${b.amendment?'<div class="fn-box">Your requested change is awaiting management review. Your current booking details remain in place.</div>':''}
    ${!b.amendment&&b.amendment_outcome?.decision==='declined'?`<div class="fn-box"><h3>Change request declined</h3><p>${esc(b.amendment_outcome.reason)}</p><p>This decision kept your existing booking details and recorded payments unchanged. Contact the hotel if you need help with another option.</p></div>`:''}
    <div class="fn-box"><button id="refresh-booking">Refresh booking status</button><button id="copy-booking">Copy private booking link</button>${b.status!=='closed'&&!b.amendment?'<button id="edit-contact">Correct personal details</button><button id="edit-stay">Request room or date change</button>':''}<p class="fn-muted">Keep your private link confidential. For an email address correction, contact the hotel so the new address can be checked.</p></div><div id="guest-editor"></div>`;
  if($('copy-account'))$('copy-account').onclick=()=>navigator.clipboard.writeText(bank.account_number).then(()=>notice('Account number copied')).catch(()=>notice('Select the displayed number and copy it manually.',true));
  $('copy-booking').onclick=()=>navigator.clipboard.writeText(location.origin+location.pathname+'#booking='+encodeURIComponent(token)).then(()=>notice('Private link copied')).catch(()=>notice('Copy is unavailable in this browser. Use the private link in your email.',true));
  $('refresh-booking').onclick=e=>busy(e.target,refreshBooking).catch(()=>{});
  bindForm('payment-report',async v=>{const result=await api('guest.report_payment',{version:b.version,payer_name:v.payer_name,amount_ngn:Number(v.amount_ngn),transfer_reference:v.transfer_reference},token);booking=result.booking;showBooking();});
  if($('edit-contact'))$('edit-contact').onclick=()=>{
    $('guest-editor').innerHTML=`<form id="change-contact" class="fn-box"><h3>Correct personal details</h3>${field('guest_name','Full name',b.guest_name,'text','required minlength="2" maxlength="100"')}${field('guest_phone','Phone number',b.guest_phone,'tel','required minlength="5" maxlength="30"')}<p>Management will review this correction against your booking and any payment report.</p><button>Submit correction</button></form>`;
    bindForm('change-contact',v=>submitChange({kind:'contact',...v}));
  };
  if($('edit-stay'))$('edit-stay').onclick=()=>{
    $('guest-editor').innerHTML=`<form id="change-stay" class="fn-box"><h3>Request a room or date change</h3><label>Room category<select name="room_id">${rooms.map(r=>`<option value="${r.id}" ${r.id===b.room_id?'selected':''}>${esc(r.name)} — ${money(r.price_ngn)} / night</option>`).join('')}</select></label>${field('check_in','Check-in',b.check_in,'date','required')}${field('check_out','Check-out',b.check_out,'date','required')}<p>Availability and any price difference must be agreed with management. Your original booking and verified payments remain recorded.</p><button>Request change</button></form>`;
    bindForm('change-stay',v=>submitChange({kind:'stay',...v}));
  };
  const another=document.createElement('button');another.textContent='Start a separate booking request';another.id='another-booking';target.append(another);
  another.onclick=()=>{if(!confirm('Start a separate request? Keep your private link or email to return to this booking.'))return;try{sessionStorage.removeItem('fn-current-booking');}catch{}booking=null;token=null;requestKey=crypto.randomUUID();history.replaceState(null,'',location.pathname+'#book');window.bkSetStep(1);};
  target.scrollIntoView({behavior:'smooth',block:'nearest'});
}
async function submitChange(data){const result=await api('guest.request_change',{...data,version:booking.version},token);booking=result.booking;showBooking();notice('Change request sent for review');}
async function refreshBooking(){const result=await api('guest.get',{},token);booking=result.booking;showBooking();}
async function resumeBooking(value){
  token=value;history.replaceState(null,'',location.pathname+location.search+'#book');
  try{try{sessionStorage.setItem('fn-current-booking',token);}catch{}await refreshBooking();}
  catch(e){booking=null;try{sessionStorage.removeItem('fn-current-booking');}catch{}window.bkSetStep(4);$('bk-p4').innerHTML=`<div class="fn-box fn-error">${esc(e.message)}. Contact the hotel for a fresh booking link.</div>`;}
}
window.addEventListener('hashchange',()=>{const value=new URLSearchParams(location.hash.slice(1)).get('booking');if(value)resumeBooking(value);});
await refreshCatalog();
if(initialToken)await resumeBooking(initialToken);
if(!config.preview&&config.enabled){
  const sb=await window.__sbLoaded?.catch(()=>null);
  if(sb){const channel=sb.channel('fn-catalog-public').on('postgres_changes',{event:'UPDATE',schema:'public',table:'fn_catalog_version'},()=>{clearTimeout(refreshTimer);refreshTimer=setTimeout(refreshCatalog,200);}).subscribe();window.addEventListener('pagehide',()=>sb.removeChannel(channel),{once:true});}
}
// Visible-page fallback and focus refresh; no continuous booking polling or guest data subscriptions.
setInterval(refreshCatalog,60000);
window.addEventListener('focus',refreshCatalog);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshCatalog();});
