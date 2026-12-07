'use strict';
const crypto = require('crypto');
const { Pool } = require('pg');

const CONN = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_URL_UNPOOLED;
let pool = null;
const db = () => pool || (pool = new Pool({ connectionString: CONN, ssl: { rejectUnauthorized: false }, max: 8, idleTimeoutMillis: 8000, connectionTimeoutMillis: 8000 }));
let ready = null;
const ensure = () => (ready = ready || init().catch((e) => { ready = null; throw e; }));
const rid = (p) => p + '_' + crypto.randomBytes(8).toString('hex');
const HOLD_SECONDS = 120;

async function init() {
  const c = db();
  await c.query(`
    create table if not exists venues (id text primary key, name text not null, city text not null, tz text not null default 'Africa/Cairo');
    create table if not exists courts (id text primary key, venue_id text not null references venues(id) on delete cascade, name text not null, surface text not null, price integer not null);
    create table if not exists slots (
      id text primary key, court_id text not null references courts(id) on delete cascade,
      starts_at timestamptz not null, ends_at timestamptz not null, price integer not null,
      status text not null default 'open'
    );
    create unique index if not exists slots_unique on slots (court_id, starts_at);
    create index if not exists slots_day on slots (starts_at);
    create table if not exists holds (
      id text primary key, slot_id text not null references slots(id) on delete cascade,
      holder text not null, expires_at timestamptz not null, created_at timestamptz not null default now()
    );
    create table if not exists bookings (
      id text primary key, slot_id text not null references slots(id) on delete cascade,
      court_id text not null, player text not null, reference text not null,
      status text not null default 'confirmed', created_at timestamptz not null default now(), cancelled_at timestamptz
    );
  `);
  const n = await c.query('select count(*)::int as n from slots');
  if (n.rows[0].n === 0) await seed();
}

async function seed() {
  const c = db();
  const venues = [
    { id: 'ven_zamalek', name: 'Zamalek Padel Club', city: 'Cairo' },
    { id: 'ven_maadi', name: 'Maadi Racket House', city: 'Cairo' },
  ];
  for (const v of venues) await c.query('insert into venues (id,name,city) values ($1,$2,$3) on conflict do nothing', [v.id, v.name, v.city]);
  const courts = [
    ['crt_z1', 'ven_zamalek', 'Court 1 · centre', 'panoramic', 600],
    ['crt_z2', 'ven_zamalek', 'Court 2 · glass', 'panoramic', 550],
    ['crt_z3', 'ven_zamalek', 'Court 3 · roof', 'synthetic', 480],
    ['crt_m1', 'ven_maadi', 'Court A', 'panoramic', 520],
    ['crt_m2', 'ven_maadi', 'Court B', 'synthetic', 420],
  ];
  for (const [id, venue, name, surface, price] of courts) {
    await c.query('insert into courts (id,venue_id,name,surface,price) values ($1,$2,$3,$4,$5) on conflict do nothing', [id, venue, name, surface, price]);
  }
  const all = [];
  const base = new Date(); base.setUTCHours(0, 0, 0, 0);
  for (let day = 0; day < 7; day++) {
    for (const [id, , , , price] of courts) {
      for (let hour = 6; hour < 20; hour++) {
        const start = new Date(base.getTime() + day * 86400e3 + hour * 3600e3);
        const end = new Date(start.getTime() + 3600e3);
        const peak = hour >= 15 && hour <= 19;
        all.push([rid('slot'), id, start.toISOString(), end.toISOString(), peak ? Math.round(price * 1.25) : price, 'open']);
      }
    }
  }
  for (let i = 0; i < all.length; i += 80) {
    const chunk = all.slice(i, i + 80);
    const vals = []; const args = [];
    chunk.forEach((r, j) => {
      const o = j * 6;
      vals.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6})`);
      args.push(...r);
    });
    await c.query(`insert into slots (id,court_id,starts_at,ends_at,price,status) values ${vals.join(',')} on conflict do nothing`, args);
  }
  const some = await c.query(`select id, court_id from slots where starts_at > now() and starts_at < now() + interval '1 day' order by random() limit 9`);
  let k = 0;
  for (const s of some.rows) {
    const player = ['Nour', 'Hassan', 'Mariam'][k % 3];
    await c.query(`insert into bookings (id,slot_id,court_id,player,reference,created_at) values ($1,$2,$3,$4,$5, now() - interval '3 hours')`, [rid('bkg'), s.id, s.court_id, player, 'CT-' + (1000 + k)]);
    await c.query(`update slots set status='booked' where id=$1`, [s.id]);
    k++;
  }
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type,x-player');
  res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
  res.end(JSON.stringify(body, null, 2));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}

async function releaseExpired() {
  await db().query(`with gone as (
      delete from holds where expires_at < now() returning slot_id
    )
    update slots set status='open' where id in (select slot_id from gone) and status='held'`);
}

async function book(slotId, player) {
  const client = await db().connect();
  const t0 = Date.now();
  try {
    await client.query('begin');
    const r = await client.query('select status, price, court_id from slots where id=$1 for update', [slotId]);
    if (r.rowCount === 0) { await client.query('rollback'); return { status: 404, code: 'slot_not_found', ms: Date.now() - t0 }; }
    const slot = r.rows[0];
    if (slot.status !== 'open') { await client.query('rollback'); return { status: 409, code: 'slot_taken', ms: Date.now() - t0, held_by: slot.status }; }
    const id = rid('bkg');
    const ref = 'CT-' + crypto.randomInt(10000, 99999);
    await client.query('insert into bookings (id,slot_id,court_id,player,reference) values ($1,$2,$3,$4,$5)', [id, slotId, slot.court_id, player, ref]);
    await client.query("update slots set status='booked' where id=$1", [slotId]);
    await client.query('commit');
    return { status: 201, code: 'booked', booking_id: id, reference: ref, price: slot.price, ms: Date.now() - t0 };
  } catch (e) {
    try { await client.query('rollback'); } catch {}
    return { status: 500, code: 'error', message: String(e.message || e), ms: Date.now() - t0 };
  } finally { client.release(); }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';
  if (method === 'OPTIONS') return send(res, 204, {});

  if (p === '/api/venues' && method === 'GET') {
    const v = await db().query('select v.*, (select count(*)::int from courts c where c.venue_id=v.id) as courts from venues v order by v.name');
    return send(res, 200, { venues: v.rows });
  }

  if (p === '/api/availability' && method === 'GET') {
    await releaseExpired();
    const venue = url.searchParams.get('venue') || 'ven_zamalek';
    const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
    const courts = await db().query('select * from courts where venue_id=$1 order by name', [venue]);
    const slots = await db().query(
      `select s.*, b.player as booked_by, b.reference, h.holder as held_by, h.expires_at
         from slots s
         left join bookings b on b.slot_id = s.id and b.status='confirmed'
         left join holds h on h.slot_id = s.id and h.expires_at > now()
        where s.court_id = any($1::text[]) and s.starts_at >= $2::date and s.starts_at < ($2::date + interval '1 day')
        order by s.starts_at`, [courts.rows.map((c) => c.id), date]);
    return send(res, 200, { venue, date, courts: courts.rows, slots: slots.rows });
  }

  if (p === '/api/bookings' && method === 'POST') {
    await releaseExpired();
    const b = await readBody(req);
    const player = (b.player || req.headers['x-player'] || 'Guest').toString().slice(0, 40);
    if (!b.slot_id) return send(res, 400, { error: 'invalid_request', message: 'slot_id is required' });
    const r = await book(b.slot_id, player);
    return send(res, r.status, r);
  }

  if (p === '/api/race' && method === 'POST') {
    await releaseExpired();
    const b = await readBody(req);
    if (!b.slot_id) return send(res, 400, { error: 'invalid_request', message: 'slot_id is required' });
    const n = Math.min(8, Math.max(2, parseInt(b.contenders, 10) || 4));
    const players = ['Nour', 'Hassan', 'Mariam', 'Youssef', 'Salma', 'Omar', 'Dina', 'Tarek'].slice(0, n);
    const started = Date.now();
    const results = await Promise.all(players.map((pl) => book(b.slot_id, pl)));
    const winners = results.filter((r) => r.status === 201);
    return send(res, 200, {
      slot_id: b.slot_id,
      contenders: n,
      winners: winners.length,
      elapsed_ms: Date.now() - started,
      results: results.map((r, i) => ({ player: players[i], ...r })),
      note: winners.length === 1
        ? 'Exactly one booking survived. The other ' + (n - 1) + ' attempts were rejected inside their own transaction after the row lock was released.'
        : 'Unexpected: ' + winners.length + ' winners on one slot.',
    });
  }

  let m = p.match(/^\/api\/holds(\/([^/]+))?(\/[a-z]+)?$/);
  if (m && p.startsWith('/api/holds')) {
    const id = m[2]; const action = m[3] || '';
    if (method === 'POST' && !id) {
      await releaseExpired();
      const b = await readBody(req);
      if (!b.slot_id) return send(res, 400, { error: 'invalid_request', message: 'slot_id is required' });
      const holder = (b.player || 'Guest').toString().slice(0, 40);
      const client = await db().connect();
      try {
        await client.query('begin');
        const r = await client.query('select status, price from slots where id=$1 for update', [b.slot_id]);
        if (r.rowCount === 0) { await client.query('rollback'); return send(res, 404, { error: 'slot_not_found' }); }
        if (r.rows[0].status !== 'open') { await client.query('rollback'); return send(res, 409, { error: 'slot_taken', message: 'Someone else has this slot.' }); }
        const hid = rid('hold');
        const expires = new Date(Date.now() + HOLD_SECONDS * 1000);
        await client.query('insert into holds (id,slot_id,holder,expires_at) values ($1,$2,$3,$4)', [hid, b.slot_id, holder, expires.toISOString()]);
        await client.query("update slots set status='held' where id=$1", [b.slot_id]);
        await client.query('commit');
        return send(res, 201, { hold_id: hid, slot_id: b.slot_id, player: holder, expires_at: expires.toISOString(), seconds: HOLD_SECONDS, price: r.rows[0].price });
      } catch (e) {
        try { await client.query('rollback'); } catch {}
        return send(res, 500, { error: 'internal_error', message: String(e.message || e) });
      } finally { client.release(); }
    }
    if (method === 'POST' && action === '/confirm') {
      const b = await readBody(req);
      const player = (b.player || 'Guest').toString().slice(0, 40);
      const client = await db().connect();
      try {
        await client.query('begin');
        const h = await client.query('select * from holds where id=$1 for update', [id]);
        if (h.rowCount === 0) { await client.query('rollback'); return send(res, 404, { error: 'hold_not_found' }); }
        if (new Date(h.rows[0].expires_at) < new Date()) { await client.query('rollback'); return send(res, 409, { error: 'hold_expired', message: 'The hold expired; the slot went back to open.' }); }
        const s = await client.query('select * from slots where id=$1 for update', [h.rows[0].slot_id]);
        const bid = rid('bkg');
        const ref = 'CT-' + crypto.randomInt(10000, 99999);
        await client.query('insert into bookings (id,slot_id,court_id,player,reference) values ($1,$2,$3,$4,$5)', [bid, h.rows[0].slot_id, s.rows[0].court_id, player, ref]);
        await client.query("update slots set status='booked' where id=$1", [h.rows[0].slot_id]);
        await client.query('delete from holds where id=$1', [id]);
        await client.query('commit');
        return send(res, 201, { booking_id: bid, reference: ref, slot_id: h.rows[0].slot_id, price: s.rows[0].price });
      } catch (e) {
        try { await client.query('rollback'); } catch {}
        return send(res, 500, { error: 'internal_error', message: String(e.message || e) });
      } finally { client.release(); }
    }
    if (method === 'DELETE' && id) {
      const h = await db().query('select slot_id from holds where id=$1', [id]);
      await db().query('delete from holds where id=$1', [id]);
      if (h.rowCount) await db().query("update slots set status='open' where id=$1 and status='held'", [h.rows[0].slot_id]);
      return send(res, 200, { ok: true });
    }
  }

  if (p === '/api/bookings' && method === 'GET') {
    const player = url.searchParams.get('player');
    const r = player
      ? await db().query(`select b.*, s.starts_at, s.ends_at, c.name as court, v.name as venue from bookings b join slots s on s.id=b.slot_id join courts c on c.id=b.court_id join venues v on v.id=c.venue_id where b.player=$1 and b.status='confirmed' order by s.starts_at`, [player])
      : await db().query(`select b.*, s.starts_at, s.ends_at, c.name as court, v.name as venue from bookings b join slots s on s.id=b.slot_id join courts c on c.id=b.court_id join venues v on v.id=c.venue_id where b.status='confirmed' order by s.starts_at limit 40`);
    return send(res, 200, { bookings: r.rows });
  }

  let d = p.match(/^\/api\/bookings\/([^/]+)$/);
  if (d && method === 'DELETE') {
    const client = await db().connect();
    try {
      await client.query('begin');
      const b = await client.query("select * from bookings where id=$1 and status='confirmed' for update", [d[1]]);
      if (b.rowCount === 0) { await client.query('rollback'); return send(res, 404, { error: 'not_found' }); }
      await client.query("update bookings set status='cancelled', cancelled_at=now() where id=$1", [d[1]]);
      await client.query("update slots set status='open' where id=$1", [b.rows[0].slot_id]);
      await client.query('commit');
      return send(res, 200, { ok: true, cancelled: d[1] });
    } catch (e) {
      try { await client.query('rollback'); } catch {}
      return send(res, 500, { error: 'internal_error', message: String(e.message || e) });
    } finally { client.release(); }
  }

  if (p === '/api/stats' && method === 'GET') {
    const r = await db().query(`select
      (select count(*)::int from slots where status='open') as open_slots,
      (select count(*)::int from slots where status='booked') as booked_slots,
      (select count(*)::int from slots where status='held') as held_slots,
      (select count(*)::int from bookings where status='confirmed') as bookings`);
    return send(res, 200, r.rows[0]);
  }

  return send(res, 404, { error: 'not_found', message: 'No route for ' + method + ' ' + p });
}

module.exports = async (req, res) => {
  try {
    if (!CONN) return send(res, 503, { error: 'database_unavailable', message: 'DATABASE_URL is not configured.' });
    await ensure();
    await handle(req, res);
  } catch (e) {
    console.error('handler error', e);
    send(res, 500, { error: 'internal_error', message: String(e.message || e) });
  }
};
