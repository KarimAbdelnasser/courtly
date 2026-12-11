import http from 'node:http';
import type { AddressInfo } from 'node:net';
import handler from '../src/handler';
import { closeDb, ensure } from '../src/db';
import { describeDb, freshSlot } from './helpers';

describeDb('HTTP API', () => {
  let server: http.Server;
  let base = '';

  beforeAll(async () => {
    await ensure();
    server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await closeDb();
  });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  it('POST /api/race returns one 201 and the rest 409', async () => {
    const slot = await freshSlot();
    const r = await call('POST', '/api/race', { slot_id: slot, contenders: 5 });
    expect(r.status).toBe(200);
    expect(r.body.winners).toBe(1);
    expect(r.body.results.map((x: { status: number }) => x.status).sort()).toEqual([201, 409, 409, 409, 409]);
  });

  it('hold → confirm over HTTP', async () => {
    const slot = await freshSlot();
    const h = await call('POST', '/api/holds', { slot_id: slot, player: 'Nour' });
    expect(h.status).toBe(201);
    expect(h.body.seconds).toBe(120);
    expect((await call('POST', '/api/bookings', { slot_id: slot })).status).toBe(409);
    const c = await call('POST', `/api/holds/${h.body.hold_id}/confirm`, { player: 'Nour' });
    expect(c.status).toBe(201);
  });

  it('validates input and unknown routes', async () => {
    expect((await call('POST', '/api/bookings', {})).status).toBe(400);
    expect((await call('POST', '/api/race', {})).status).toBe(400);
    expect((await call('GET', '/api/nope')).status).toBe(404);
    expect((await call('DELETE', '/api/bookings/bkg_missing')).status).toBe(404);
    expect((await call('OPTIONS', '/api/venues')).status).toBe(204);
  });

  it('GET /api/availability lists courts and slots for a venue', async () => {
    const r = await call('GET', '/api/availability?venue=ven_zamalek');
    expect(r.status).toBe(200);
    expect(r.body.courts.length).toBeGreaterThan(0);
  });
});
