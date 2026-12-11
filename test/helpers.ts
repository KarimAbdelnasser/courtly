import { db, rid } from '../src/db';

export const hasDb = Boolean(process.env.TEST_DATABASE_URL);
export const describeDb = hasDb ? describe : describe.skip;

let n = 0;
/** A new open slot far in the future, so tests never share a row. */
export async function freshSlot(price = 500): Promise<string> {
  const id = rid('slot');
  const start = new Date(Date.UTC(2100, 0, 1) + (Date.now() % 1e9) * 1000 + n++ * 3600e3 + Math.floor(Math.random() * 1e6) * 3600e3);
  const end = new Date(start.getTime() + 3600e3);
  await db().query("insert into slots (id,court_id,starts_at,ends_at,price,status) values ($1,'crt_z1',$2,$3,$4,'open')", [id, start.toISOString(), end.toISOString(), price]);
  return id;
}

export async function slotStatus(id: string): Promise<string> {
  const r = await db().query<{ status: string }>('select status from slots where id=$1', [id]);
  return r.rows[0].status;
}

export async function confirmedBookings(slotId: string): Promise<number> {
  const r = await db().query<{ n: number }>("select count(*)::int as n from bookings where slot_id=$1 and status='confirmed'", [slotId]);
  return r.rows[0].n;
}
