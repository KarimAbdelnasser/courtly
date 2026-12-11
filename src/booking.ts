import crypto from 'node:crypto';
import { db, rid, tx, HOLD_SECONDS } from './db';

export type SlotStatus = 'open' | 'held' | 'booked';

export interface BookResult {
  status: 201 | 404 | 409 | 500;
  code: 'booked' | 'slot_not_found' | 'slot_taken' | 'error';
  ms: number;
  booking_id?: string;
  reference?: string;
  price?: number;
  held_by?: string;
  message?: string;
}

export type HoldResult =
  | { status: 201; hold_id: string; slot_id: string; player: string; expires_at: string; seconds: number; price: number }
  | { status: 404; error: 'slot_not_found' }
  | { status: 409; error: 'slot_taken'; message: string };

export type ConfirmResult =
  | { status: 201; booking_id: string; reference: string; slot_id: string; price: number }
  | { status: 404; error: 'hold_not_found' }
  | { status: 409; error: 'hold_expired'; message: string };

const reference = () => 'CT-' + crypto.randomInt(10000, 99999);

/** Bound the race endpoint: at least two contenders, at most eight. */
export function clampContenders(v: unknown): number {
  return Math.min(8, Math.max(2, parseInt(String(v), 10) || 4));
}

/** A player name from untrusted input, never empty and at most 40 characters. */
export function playerName(v: unknown, fallback = 'Guest'): string {
  return (v == null || v === '' ? fallback : String(v)).slice(0, 40);
}

/** Expired holds go back to open before anything reads availability. */
export async function releaseExpired(): Promise<void> {
  await db().query(`with gone as (
      delete from holds where expires_at < now() returning slot_id
    )
    update slots set status='open' where id in (select slot_id from gone) and status='held'`);
}

/**
 * Book a slot. The row lock serialises contenders for the same slot: the
 * first commits, the rest wait on the lock, then see 'booked' and get 409.
 */
export async function book(slotId: string, player: string): Promise<BookResult> {
  const t0 = Date.now();
  try {
    return await tx(async (c) => {
      const r = await c.query<{ status: SlotStatus; price: number; court_id: string }>('select status, price, court_id from slots where id=$1 for update', [slotId]);
      if (r.rowCount === 0) return { status: 404, code: 'slot_not_found', ms: Date.now() - t0 } as const;
      const slot = r.rows[0];
      if (slot.status !== 'open') return { status: 409, code: 'slot_taken', ms: Date.now() - t0, held_by: slot.status } as const;
      const id = rid('bkg');
      const ref = reference();
      await c.query('insert into bookings (id,slot_id,court_id,player,reference) values ($1,$2,$3,$4,$5)', [id, slotId, slot.court_id, player, ref]);
      await c.query("update slots set status='booked' where id=$1", [slotId]);
      return { status: 201, code: 'booked', booking_id: id, reference: ref, price: slot.price, ms: Date.now() - t0 } as const;
    });
  } catch (e) {
    return { status: 500, code: 'error', message: String((e as Error).message || e), ms: Date.now() - t0 };
  }
}

/** Fire several players at one slot at once and report every outcome. */
export async function race(slotId: string, contenders: number) {
  const players = ['Nour', 'Hassan', 'Mariam', 'Youssef', 'Salma', 'Omar', 'Dina', 'Tarek'].slice(0, contenders);
  const started = Date.now();
  const results = await Promise.all(players.map((pl) => book(slotId, pl)));
  const winners = results.filter((r) => r.status === 201).length;
  return {
    slot_id: slotId,
    contenders,
    winners,
    elapsed_ms: Date.now() - started,
    results: results.map((r, i) => ({ player: players[i], ...r })),
    note: winners === 1
      ? 'Exactly one booking survived. The other ' + (contenders - 1) + ' attempts were rejected inside their own transaction after the row lock was released.'
      : 'Unexpected: ' + winners + ' winners on one slot.',
  };
}

/** Hold an open slot for HOLD_SECONDS while the player fills in details. */
export function hold(slotId: string, holder: string): Promise<HoldResult> {
  return tx(async (c) => {
    const r = await c.query<{ status: SlotStatus; price: number }>('select status, price from slots where id=$1 for update', [slotId]);
    if (r.rowCount === 0) return { status: 404, error: 'slot_not_found' } as const;
    if (r.rows[0].status !== 'open') return { status: 409, error: 'slot_taken', message: 'Someone else has this slot.' } as const;
    const hid = rid('hold');
    const expires = new Date(Date.now() + HOLD_SECONDS * 1000);
    await c.query('insert into holds (id,slot_id,holder,expires_at) values ($1,$2,$3,$4)', [hid, slotId, holder, expires.toISOString()]);
    await c.query("update slots set status='held' where id=$1", [slotId]);
    return { status: 201, hold_id: hid, slot_id: slotId, player: holder, expires_at: expires.toISOString(), seconds: HOLD_SECONDS, price: r.rows[0].price } as const;
  });
}

/** Turn a live hold into a booking. An expired hold is refused. */
export function confirmHold(holdId: string, player: string): Promise<ConfirmResult> {
  return tx(async (c) => {
    const h = await c.query<{ slot_id: string; expires_at: Date }>('select * from holds where id=$1 for update', [holdId]);
    if (h.rowCount === 0) return { status: 404, error: 'hold_not_found' } as const;
    if (new Date(h.rows[0].expires_at) < new Date()) return { status: 409, error: 'hold_expired', message: 'The hold expired; the slot went back to open.' } as const;
    const slotId = h.rows[0].slot_id;
    const s = await c.query<{ court_id: string; price: number }>('select * from slots where id=$1 for update', [slotId]);
    const bid = rid('bkg');
    const ref = reference();
    await c.query('insert into bookings (id,slot_id,court_id,player,reference) values ($1,$2,$3,$4,$5)', [bid, slotId, s.rows[0].court_id, player, ref]);
    await c.query("update slots set status='booked' where id=$1", [slotId]);
    await c.query('delete from holds where id=$1', [holdId]);
    return { status: 201, booking_id: bid, reference: ref, slot_id: slotId, price: s.rows[0].price } as const;
  });
}

export async function releaseHold(holdId: string): Promise<void> {
  const h = await db().query<{ slot_id: string }>('select slot_id from holds where id=$1', [holdId]);
  await db().query('delete from holds where id=$1', [holdId]);
  if (h.rowCount) await db().query("update slots set status='open' where id=$1 and status='held'", [h.rows[0].slot_id]);
}

/** Cancel a confirmed booking; the slot returns to open. */
export function cancelBooking(bookingId: string): Promise<boolean> {
  return tx(async (c) => {
    const b = await c.query<{ slot_id: string }>("select * from bookings where id=$1 and status='confirmed' for update", [bookingId]);
    if (b.rowCount === 0) return false;
    await c.query("update bookings set status='cancelled', cancelled_at=now() where id=$1", [bookingId]);
    await c.query("update slots set status='open' where id=$1", [b.rows[0].slot_id]);
    return true;
  });
}
