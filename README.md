# Courtly

Padel court bookings that cannot double-book. When two players press book on the same slot at the same instant, exactly one gets a 201 and the other gets a 409.

**Live demo:** https://courtly-booking.vercel.app/

## What it does

- Availability for a venue and a day, with court, price and live status per slot.
- A hold: a slot can be held for two minutes while the player fills in details, and released or confirmed.
- A booking: takes a row lock on the slot inside a transaction, so concurrent requests serialise and only the first commits.
- A race endpoint: fires N contenders at one slot at once and returns every result, which is the proof the lock works.

## Stack

- Node.js 18+ and Postgres (`pg`), deployed as a Vercel function in `api/index.js`.
- Vanilla JavaScript front end in `public/`, no framework and no build step.
- Schema is created on first request (`create table if not exists`), so a fresh database seeds itself.

## Run it locally

```bash
git clone <this repo>
cd courtly
npm install
export DATABASE_URL=postgres://user:pass@host/db
node dev.js            # http://localhost:3000
```

`dev.js` serves `public/` and mounts `api/index.js` as a Node handler. On first request the API creates its tables and seeds two venues, five courts and a week of slots.

## API

```
GET  /api/venues                          venues with court counts
GET  /api/availability?venue=&date=       courts and slots for a day
POST /api/bookings        { slot_id, player }
GET  /api/bookings?player=                a player's confirmed bookings
DELETE /api/bookings/:id                  cancel, slot returns to open
POST /api/holds           { slot_id, player }   201 or 409
POST /api/holds/:id/confirm               turns a hold into a booking
DELETE /api/holds/:id                     release a hold
POST /api/race            { slot_id, contenders }   every contender's status and timing
GET  /api/stats                           open, booked and held counts
```

```bash
curl -s localhost:3000/api/race -H 'content-type: application/json' \
  -d '{"slot_id":"slot_...","contenders":5}'
# winners: 1, results: one 201 and four 409 slot_taken
```

## Architecture

One function handles every route. A booking opens a transaction, selects the slot `for update`, checks its status, inserts the booking and flips the slot to booked, then commits. The lock is what makes the race safe: contenders queue behind it, and the ones that arrive after the commit see `booked` and return 409. Holds use the same lock with an expiry, and an expired hold is released back to open before any read.

## Tests and verification

No automated suite in this repo yet. The behaviour is verified through the race endpoint, which is part of the product: five contenders against one slot returns one 201 and four 409s with individual timings, and the stats endpoint shows the booked count moving by exactly one.

## Notes

- Prices are integers in EGP.
- Demo data seeds itself; nothing is charged anywhere.
