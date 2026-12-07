const $ = (s, r = document) => r.querySelector(s);
const state = { venues: [], venue: 'ven_zamalek', date: new Date().toISOString().slice(0, 10), courts: [], slots: [], selected: null, hold: null, timer: null, mine: [] };
const player = () => ($('#player').value || 'Guest').trim().slice(0, 20);
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 2200); }
const TZ = 'Africa/Cairo';
const hh = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
const hCairo = (x) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date(x)));
const dayName = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short' });
const dayNum = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
async function api(p, o = {}) {
  const r = await fetch(p, { ...o, headers: { 'content-type': 'application/json', ...(o.headers || {}) } });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = { raw: t }; }
  return { status: r.status, body: b };
}
function days() {
  const out = []; const base = new Date();
  for (let i = 0; i < 7; i++) { const d = new Date(base.getTime() + i * 86400e3).toISOString().slice(0, 10); out.push(d); }
  return out;
}
async function load() {
  const [v, a, s, b] = await Promise.all([
    api('/api/venues'),
    api(`/api/availability?venue=${state.venue}&date=${state.date}`),
    api('/api/stats'),
    api('/api/bookings?player=' + encodeURIComponent(player())),
  ]);
  state.venues = v.body.venues || [];
  state.courts = a.body.courts || []; state.slots = a.body.slots || [];
  state.stats = s.body; state.mine = b.body.bookings || [];
  render();
}
function render() {
  $('#venues').innerHTML = state.venues.map((v) => `<button data-v="${v.id}" class="${v.id === state.venue ? 'on' : ''}">${v.name}</button>`).join('');
  $('#days').innerHTML = days().map((d) => `<button class="day ${d === state.date ? 'on' : ''}" data-d="${d}"><b>${dayName(d)}</b>${dayNum(d)}</button>`).join('');
  $('#chips').innerHTML = `
    <div class="chip"><span>Open slots today</span><b>${state.stats ? state.stats.open_slots : '—'}</b></div>
    <div class="chip"><span>Booked</span><b>${state.stats ? state.stats.booked_slots : '—'}</b></div>
    <div class="chip"><span>On hold right now</span><b>${state.stats ? state.stats.held_slots : '—'}</b></div>`;
  const hours = [...new Set(state.slots.map((s) => hCairo(s.starts_at)))].sort((a, b) => a - b);
  $('#hours').innerHTML = hours.map((h) => `<span>${String(h).padStart(2, '0')}</span>`).join('');
  $('#grid').innerHTML = state.courts.map((c) => {
    const cells = hours.map((h) => {
      const s = state.slots.find((x) => x.court_id === c.id && hCairo(x.starts_at) === h);
      if (!s) return '<div class="cell"></div>';
      const mine = s.booked_by && s.booked_by === player();
      const cls = mine ? 'mine' : s.status;
      const label = s.status === 'open' ? s.price : s.status === 'held' ? 'hold' : mine ? 'you' : '×';
      return `<div class="cell ${cls} ${state.selected === s.id ? 'sel' : ''}" data-slot="${s.id}" data-status="${s.status}" title="${hh(s.starts_at)} · ${s.price} EGP${s.booked_by ? ' · ' + s.booked_by : ''}">${label}</div>`;
    }).join('');
    return `<div class="grow"><div class="gcourt">${c.name}<small>${c.surface} · ${c.price} EGP/h</small></div><div class="gcells">${cells}</div></div>`;
  }).join('');
  document.querySelectorAll('.cell[data-status="open"]').forEach((n) => (n.onclick = () => { state.selected = n.dataset.slot; render(); renderPicked(); }));
  document.querySelectorAll('.cell.mine').forEach((n) => (n.onclick = () => { state.selected = n.dataset.slot; render(); renderPicked(); }));
  $('#myBookings').innerHTML = state.mine.length ? state.mine.map((b) => `<div class="bk">
      <div class="t">${b.court} · ${b.venue}</div>
      <div class="m">${new Date(b.starts_at).toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'short', timeZone: TZ })} · ${hh(b.starts_at)}–${hh(b.ends_at)}</div>
      <div class="ref">ref ${b.reference}</div>
      <div class="x"><button class="btn ghost sm" data-cancel="${b.id}">Cancel</button></div></div>`).join('')
    : '<div class="placeholder">No bookings for this name yet. Pick a green slot above.</div>';
  document.querySelectorAll('[data-cancel]').forEach((n) => (n.onclick = async () => {
    const r = await api('/api/bookings/' + n.dataset.cancel, { method: 'DELETE' });
    toast(r.status === 200 ? 'Booking cancelled, slot released' : 'Could not cancel');
    await load();
  }));
  $('#venues').querySelectorAll('button').forEach((n) => (n.onclick = () => { state.venue = n.dataset.v; load(); }));
  $('#days').querySelectorAll('button').forEach((n) => (n.onclick = () => { state.date = n.dataset.d; load(); }));
  renderPicked();
}
function renderPicked() {
  const s = state.slots.find((x) => x.id === state.selected);
  $('#picked').innerHTML = s ? `Selected: <span class="mono">${hh(s.starts_at)}</span> · ${s.price} EGP` : 'Pick an open slot in the grid first.';
}
async function hold() {
  const s = state.slots.find((x) => x.id === state.selected);
  if (!s) return toast('Pick a slot first');
  if (s.status !== 'open') return toast('That slot is ' + s.status);
  const r = await api('/api/holds', { method: 'POST', body: JSON.stringify({ slot_id: s.id, player: player() }) });
  if (r.status !== 201) return toast(r.body.message || 'Could not hold the slot');
  state.hold = r.body;
  startCountdown();
  await load();
}
function startCountdown() {
  clearInterval(state.timer);
  const bar = $('#holdbar');
  bar.classList.add('on');
  const tick = () => {
    if (!state.hold) return bar.classList.remove('on');
    const left = Math.max(0, Math.round((new Date(state.hold.expires_at) - Date.now()) / 1000));
    bar.innerHTML = `<div><div class="t">Slot on hold for you</div><div class="dim mono" style="font-size:11px">${state.hold.slot_id.slice(0, 12)}</div></div>
      <div class="c">${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}</div>
      <button class="btn sm" id="confirmBtn">Confirm booking</button>
      <button class="btn ghost sm" id="dropBtn" style="background:transparent;color:#faf7f1;border-color:#4a443c">Drop</button>`;
    $('#confirmBtn').onclick = confirmHold;
    $('#dropBtn').onclick = async () => { await api('/api/holds/' + state.hold.hold_id, { method: 'DELETE' }); state.hold = null; clearInterval(state.timer); bar.classList.remove('on'); await load(); toast('Hold released'); };
    if (left === 0) { state.hold = null; clearInterval(state.timer); bar.classList.remove('on'); load(); }
  };
  tick();
  state.timer = setInterval(tick, 1000);
}
async function confirmHold() {
  if (!state.hold) return;
  const r = await api('/api/holds/' + state.hold.hold_id + '/confirm', { method: 'POST', body: JSON.stringify({ player: player() }) });
  if (r.status !== 201) return toast(r.body.message || 'Could not confirm');
  state.hold = null; clearInterval(state.timer); $('#holdbar').classList.remove('on');
  toast('Booked · ref ' + r.body.reference);
  state.selected = null;
  await load();
}
async function race() {
  if (!state.selected) return toast('Pick an open slot first');
  const n = Math.min(8, Math.max(2, +$('#contenders').value || 6));
  const btn = $('#raceBtn'); btn.disabled = true; btn.textContent = 'Racing…';
  const r = await api('/api/race', { method: 'POST', body: JSON.stringify({ slot_id: state.selected, contenders: n }) });
  btn.disabled = false; btn.textContent = 'Race for the selected slot';
  if (r.status !== 200) return toast(r.body.message || 'Race failed');
  const d = r.body;
  $('#raceOut').innerHTML = `<div style="font-size:13px;font-weight:600;margin-bottom:8px">${d.winners} winner${d.winners === 1 ? '' : 's'} out of ${d.contenders} contenders</div>
    ${d.results.map((x) => `<div class="rrow"><span>${x.player}</span><span class="${x.status === 201 ? 'w' : 'l'}">${x.status} · ${x.code} <span class="dim">${x.ms}ms</span></span></div>`).join('')}
    <div class="rsum">total ${d.elapsed_ms}ms · ${d.note}</div>`;
  await load();
}
$('#raceBtn').onclick = race;
$('#holdBtn').onclick = hold;
$('#player').onchange = load;
$('#host').textContent = location.host;
load();
setInterval(() => { if (!state.hold) load(); }, 15000);
document.addEventListener('keydown', (e) => { if (e.key === 'h' && state.selected) hold(); });
