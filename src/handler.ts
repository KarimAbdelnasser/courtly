import type { IncomingMessage, ServerResponse } from 'node:http';
import { CONN, db, ensure } from './db';
import { send, readBody } from './http';
import { book, cancelBooking, clampContenders, confirmHold, hold, playerName, race, releaseExpired, releaseHold } from './booking';

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://local');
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
    const courts = await db().query<{ id: string }>('select * from courts where venue_id=$1 order by name', [venue]);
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
    const player = playerName(b.player ?? req.headers['x-player']);
    if (!b.slot_id) return send(res, 400, { error: 'invalid_request', message: 'slot_id is required' });
    const r = await book(String(b.slot_id), player);
    return send(res, r.status, r);
  }

  if (p === '/api/race' && method === 'POST') {
    await releaseExpired();
    const b = await readBody(req);
    if (!b.slot_id) return send(res, 400, { error: 'invalid_request', message: 'slot_id is required' });
    return send(res, 200, await race(String(b.slot_id), clampContenders(b.contenders)));
  }

  const m = p.match(/^\/api\/holds(\/([^/]+))?(\/[a-z]+)?$/);
  if (m) {
    const id = m[2]; const action = m[3] || '';
    if (method === 'POST' && !id) {
      await releaseExpired();
      const b = await readBody(req);
      if (!b.slot_id) return send(res, 400, { error: 'invalid_request', message: 'slot_id is required' });
      const { status, ...body } = await hold(String(b.slot_id), playerName(b.player));
      return send(res, status, body);
    }
    if (method === 'POST' && id && action === '/confirm') {
      const b = await readBody(req);
      const { status, ...body } = await confirmHold(id, playerName(b.player));
      return send(res, status, body);
    }
    if (method === 'DELETE' && id) {
      await releaseHold(id);
      return send(res, 200, { ok: true });
    }
  }

  if (p === '/api/bookings' && method === 'GET') {
    const player = url.searchParams.get('player');
    const cols = `select b.*, s.starts_at, s.ends_at, c.name as court, v.name as venue from bookings b join slots s on s.id=b.slot_id join courts c on c.id=b.court_id join venues v on v.id=c.venue_id`;
    const r = player
      ? await db().query(`${cols} where b.player=$1 and b.status='confirmed' order by s.starts_at`, [player])
      : await db().query(`${cols} where b.status='confirmed' order by s.starts_at limit 40`);
    return send(res, 200, { bookings: r.rows });
  }

  const d = p.match(/^\/api\/bookings\/([^/]+)$/);
  if (d && method === 'DELETE') {
    return (await cancelBooking(d[1]))
      ? send(res, 200, { ok: true, cancelled: d[1] })
      : send(res, 404, { error: 'not_found' });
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

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (!CONN) return send(res, 503, { error: 'database_unavailable', message: 'DATABASE_URL is not configured.' });
    await ensure();
    await handle(req, res);
  } catch (e) {
    console.error('handler error', e);
    send(res, 500, { error: 'internal_error', message: String((e as Error).message || e) });
  }
}
