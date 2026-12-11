import { closeDb, db, ensure } from '../src/db';
import { book, cancelBooking, confirmHold, hold, race, releaseExpired, releaseHold } from '../src/booking';
import { confirmedBookings, describeDb, freshSlot, slotStatus } from './helpers';

describeDb('booking against Postgres', () => {
  beforeAll(() => ensure());
  afterAll(() => closeDb());

  describe('race', () => {
    it('lets exactly one of eight concurrent bookings win', async () => {
      const slot = await freshSlot();
      const r = await race(slot, 8);
      expect(r.winners).toBe(1);
      expect(r.results.filter((x) => x.status === 409 && x.code === 'slot_taken')).toHaveLength(7);
      expect(await confirmedBookings(slot)).toBe(1);
      expect(await slotStatus(slot)).toBe('booked');
    });

    it('holds across repeated races, not just once', async () => {
      for (let i = 0; i < 10; i++) {
        const slot = await freshSlot();
        const results = await Promise.all(Array.from({ length: 6 }, (_, k) => book(slot, 'p' + k)));
        expect(results.filter((x) => x.status === 201)).toHaveLength(1);
        expect(await confirmedBookings(slot)).toBe(1);
      }
    });

    it('does not make unrelated slots wait on each other', async () => {
      const slots = await Promise.all(Array.from({ length: 6 }, () => freshSlot()));
      const results = await Promise.all(slots.map((s) => book(s, 'Nour')));
      expect(results.every((x) => x.status === 201)).toBe(true);
    });
  });

  describe('book', () => {
    it('returns 404 for a slot that does not exist', async () => {
      expect((await book('slot_missing', 'Nour')).status).toBe(404);
    });

    it('refuses a booked slot with 409', async () => {
      const slot = await freshSlot();
      expect((await book(slot, 'Nour')).status).toBe(201);
      const second = await book(slot, 'Hassan');
      expect(second).toMatchObject({ status: 409, code: 'slot_taken', held_by: 'booked' });
    });
  });

  describe('holds', () => {
    it('blocks booking while held, then confirms into a booking', async () => {
      const slot = await freshSlot(600);
      const h = await hold(slot, 'Mariam');
      expect(h.status).toBe(201);
      if (h.status !== 201) return;
      expect(await slotStatus(slot)).toBe('held');
      expect(await book(slot, 'Hassan')).toMatchObject({ status: 409, held_by: 'held' });

      const c = await confirmHold(h.hold_id, 'Mariam');
      expect(c).toMatchObject({ status: 201, slot_id: slot, price: 600 });
      expect(await slotStatus(slot)).toBe('booked');
      expect(await confirmedBookings(slot)).toBe(1);
      expect((await confirmHold(h.hold_id, 'Mariam')).status).toBe(404);
    });

    it('lets only one of two concurrent holds through', async () => {
      const slot = await freshSlot();
      const [a, b] = await Promise.all([hold(slot, 'A'), hold(slot, 'B')]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
    });

    it('refuses to confirm an expired hold and releases the slot', async () => {
      const slot = await freshSlot();
      const h = await hold(slot, 'Omar');
      if (h.status !== 201) throw new Error('hold failed');
      await db().query("update holds set expires_at = now() - interval '1 second' where id=$1", [h.hold_id]);

      expect(await confirmHold(h.hold_id, 'Omar')).toMatchObject({ status: 409, error: 'hold_expired' });
      await releaseExpired();
      expect(await slotStatus(slot)).toBe('open');
      expect((await book(slot, 'Salma')).status).toBe(201);
    });

    it('releases a hold on request', async () => {
      const slot = await freshSlot();
      const h = await hold(slot, 'Dina');
      if (h.status !== 201) throw new Error('hold failed');
      await releaseHold(h.hold_id);
      expect(await slotStatus(slot)).toBe('open');
    });
  });

  describe('cancel', () => {
    it('reopens the slot and only cancels once', async () => {
      const slot = await freshSlot();
      const b = await book(slot, 'Tarek');
      expect(await cancelBooking(b.booking_id!)).toBe(true);
      expect(await slotStatus(slot)).toBe('open');
      expect(await cancelBooking(b.booking_id!)).toBe(false);
      expect((await book(slot, 'Youssef')).status).toBe(201);
    });
  });
});
