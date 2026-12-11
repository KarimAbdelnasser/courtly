import { sslFor } from '../src/db';
import { clampContenders, playerName } from '../src/booking';

describe('sslFor', () => {
  it('uses TLS for hosted databases', () => {
    expect(sslFor('postgres://u:p@ep-cool-1.neon.tech/db')).toEqual({ rejectUnauthorized: false });
  });
  it('skips TLS for a local server or sslmode=disable', () => {
    expect(sslFor('postgres://u:p@localhost:5432/db')).toBe(false);
    expect(sslFor('postgres://u:p@127.0.0.1/db')).toBe(false);
    expect(sslFor('postgres://u:p@db.internal/db?sslmode=disable')).toBe(false);
  });
});

describe('clampContenders', () => {
  it.each([
    [undefined, 4], ['abc', 4], [1, 2], [2, 2], [5, 5], ['6', 6], [99, 8],
  ])('%p → %p', (input, expected) => {
    expect(clampContenders(input)).toBe(expected);
  });
});

describe('playerName', () => {
  it('falls back to Guest and trims to 40 characters', () => {
    expect(playerName(undefined)).toBe('Guest');
    expect(playerName('')).toBe('Guest');
    expect(playerName('x'.repeat(60))).toHaveLength(40);
    expect(playerName(42)).toBe('42');
  });
});
