import crypto from 'node:crypto';
import { Pool, type PoolClient } from 'pg';

export const CONN = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_URL_UNPOOLED;
export const HOLD_SECONDS = 120;

/** Hosted Postgres needs TLS; a local server usually has none. */
export function sslFor(conn: string | undefined): false | { rejectUnauthorized: false } {
  if (!conn) return false;
  if (/sslmode=disable/.test(conn) || /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(conn)) return false;
  return { rejectUnauthorized: false };
}

let pool: Pool | null = null;
export const db = (): Pool =>
  pool || (pool = new Pool({ connectionString: CONN, ssl: sslFor(CONN), max: 8, idleTimeoutMillis: 8000, connectionTimeoutMillis: 8000 }));

export async function closeDb(): Promise<void> {
  const p = pool;
  pool = null;
  ready = null;
  if (p) await p.end();
}

export const rid = (prefix: string): string => prefix + '_' + crypto.randomBytes(8).toString('hex');

let ready: Promise<void> | null = null;
export const ensure = (): Promise<void> =>
  (ready = ready || init().catch((e: unknown) => { ready = null; throw e; }));

/** Run fn inside a transaction on one client; roll back on any throw. */
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (e) {
    try { await client.query('rollback'); } catch { /* connection already gone */ }
    throw e;
  } finally {
    client.release();
  }
}

export async function init(): Promise<void> {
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
  const n = await c.query<{ n: number }>('select count(*)::int as n from slots');
  if (n.rows[0].n === 0) await seed();
}

type CourtRow = [id: string, venue: string, name: string, surface: string, price: number];

export async function seed(): Promise<void> {
  const c = db();
  const venues = [
    { id: 'ven_zamalek', name: 'Zamalek Padel Club', city: 'Cairo' },
    { id: 'ven_maadi', name: 'Maadi Racket House', city: 'Cairo' },
  ];
  for (const v of venues) await c.query('insert into venues (id,name,city) values ($1,$2,$3) on conflict do nothing', [v.id, v.name, v.city]);
  const courts: CourtRow[] = [
    ['crt_z1', 'ven_zamalek', 'Court 1 · centre', 'panoramic', 600],
    ['crt_z2', 'ven_zamalek', 'Court 2 · glass', 'panoramic', 550],
    ['crt_z3', 'ven_zamalek', 'Court 3 · roof', 'synthetic', 480],
    ['crt_m1', 'ven_maadi', 'Court A', 'panoramic', 520],
    ['crt_m2', 'ven_maadi', 'Court B', 'synthetic', 420],
  ];
  for (const [id, venue, name, surface, price] of courts) {
    await c.query('insert into courts (id,venue_id,name,surface,price) values ($1,$2,$3,$4,$5) on conflict do nothing', [id, venue, name, surface, price]);
  }
  const all: (string | number)[][] = [];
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
    const vals: string[] = []; const args: (string | number)[] = [];
    chunk.forEach((r, j) => {
      const o = j * 6;
      vals.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6})`);
      args.push(...r);
    });
    await c.query(`insert into slots (id,court_id,starts_at,ends_at,price,status) values ${vals.join(',')} on conflict do nothing`, args);
  }
  const some = await c.query<{ id: string; court_id: string }>(`select id, court_id from slots where starts_at > now() and starts_at < now() + interval '1 day' order by random() limit 9`);
  let k = 0;
  for (const s of some.rows) {
    const player = ['Nour', 'Hassan', 'Mariam'][k % 3];
    await c.query(`insert into bookings (id,slot_id,court_id,player,reference,created_at) values ($1,$2,$3,$4,$5, now() - interval '3 hours')`, [rid('bkg'), s.id, s.court_id, player, 'CT-' + (1000 + k)]);
    await c.query(`update slots set status='booked' where id=$1`, [s.id]);
    k++;
  }
}
