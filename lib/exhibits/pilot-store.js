import { ensure } from '../contract.js';
import { append } from '../trust/ledger.js';

// A terminal's category is the exact set of media formats it supports. The
// venue lists the categories a pilot round must cover; a terminal matches a
// category only when its enrolled formats equal the category's formats.
export function categoryKey(formats) {
  return [...formats].sort().join(',');
}

export function roundConfig(round) {
  return JSON.parse(round.config);
}

export function categoryConfig(config, category) {
  return config.categories.find(entry => categoryKey(entry.formats) === category);
}

export function roundById(store, round) {
  return store.one('SELECT * FROM pilot_rounds WHERE round = ?', round);
}

export function activeRound(store, venue, exhibit) {
  return store.one(`SELECT * FROM pilot_rounds
    WHERE venue = ? AND exhibit = ? AND state = 'active'`, venue, exhibit);
}

export function trustedCandidate(store, manifest) {
  return store.one(`SELECT m.digest FROM manifests m
    JOIN decisions d ON d.manifest = m.digest AND d.decision = 'approved'
    JOIN signing_keys k ON k.name = m.signer AND k.disabled_at IS NULL
    LEFT JOIN withdrawals w ON w.manifest = m.digest
    WHERE m.digest = ? AND w.manifest IS NULL`, manifest) !== undefined;
}

// The round a terminal may be served from right now: active and still trusted.
export function liveRound(store, venue, exhibit) {
  const round = activeRound(store, venue, exhibit);
  return round && trustedCandidate(store, round.manifest) ? round : undefined;
}

export function seatFor(store, round, terminal) {
  return store.one('SELECT * FROM pilot_seats WHERE round = ? AND terminal = ?', round, terminal);
}

export function seatsOfCategory(store, round, category) {
  return store.all('SELECT * FROM pilot_seats WHERE round = ? AND category = ? ORDER BY seat',
    round, category);
}

// Decide whether claiming terminal should receive the pilot candidate instead
// of the stable channel manifest. Returns null for the stable path. A seat is
// occupied from the moment a delivery allows the terminal to enable the new
// version; an inquiry alone never displaces an existing holder.
export function pilotTarget(store, terminal, exhibit) {
  const round = liveRound(store, terminal.venue, exhibit);
  if (!round) return null;
  const config = roundConfig(round);
  const category = categoryKey(terminal.formats);
  const catConfig = categoryConfig(config, category);
  if (!catConfig) return null;
  const held = seatFor(store, round.round, terminal.name);
  if (held) return { round, config, category, catConfig, seat: held };
  if (seatsOfCategory(store, round.round, category).length >= catConfig.seats) return null;
  return { round, config, category, catConfig, seat: null };
}

export function assignSeat(store, actor, round, category, catConfig, terminal, at) {
  const used = new Set(seatsOfCategory(store, round.round, category).map(row => row.seat));
  let index = 0;
  while (used.has(index)) index += 1;
  ensure(index < catConfig.seats, 409, 'PILOT_SEATS_FULL');
  store.run(`INSERT INTO pilot_seats (round, category, seat, terminal, assigned_at, contacted_at)
    VALUES (?, ?, ?, ?, ?, ?)`, round.round, category, index, terminal, at, at);
  append(store, at, 'pilot.seat.assigned', actor, round.round, {
    venue: round.venue, exhibit: round.exhibit, manifest: round.manifest,
    category, seat: index, terminal
  });
  return index;
}

export function touchSeat(store, round, terminal, at) {
  store.run('UPDATE pilot_seats SET contacted_at = ? WHERE round = ? AND terminal = ?',
    at, round, terminal);
}
