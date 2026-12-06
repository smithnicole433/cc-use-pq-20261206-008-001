import { randomBytes } from 'node:crypto';
import { ensure, fields, found, hex, id, list, number, oneOf, text, unique } from '../contract.js';
import { append } from '../trust/ledger.js';
import { canonical, getSigningKey, sha256, verifyDocument } from '../trust/signatures.js';
import { checkCompatibility, terminalProfile } from '../terminals/inventory.js';
import { activate, channelState } from './channels.js';
import { eligibleManifest, manifestView } from './catalog.js';
import { formats } from './content.js';
import {
  activeRound, categoryConfig, categoryKey, roundById, roundConfig, seatFor, trustedCandidate
} from './pilot-store.js';

const maxWindowMs = 7 * 24 * 60 * 60 * 1000;
const maxHeartbeatMs = 60 * 60 * 1000;

function watermark(store, venue, exhibit) {
  return store.one(`SELECT max(m.serial) AS serial FROM promotions p
    JOIN manifests m ON m.digest = p.manifest WHERE p.venue = ? AND p.exhibit = ?`, venue, exhibit);
}

export function openPilot(store, actor, venue, exhibit, input, at) {
  fields(input, ['manifest', 'categories', 'recoveryMs', 'heartbeatMs']);
  const channel = channelState(store, venue, exhibit);
  ensure(channel.manifest !== null, 409, 'CHANNEL_EMPTY');
  const manifest = hex(input.manifest, 'manifest');
  const view = eligibleManifest(store, manifest);
  ensure(view.body.exhibit === channel.exhibit, 409, 'WRONG_EXHIBIT');
  ensure(manifest !== channel.manifest, 409, 'PILOT_REDUNDANT');
  ensure(!activeRound(store, channel.venue, channel.exhibit), 409, 'PILOT_ACTIVE');
  const published = watermark(store, channel.venue, channel.exhibit);
  ensure(published.serial === null || view.body.serial > published.serial, 409, 'SERIAL_DOWNGRADE');
  const categories = list(input.categories, 'categories', 1, 8).map(entry => {
    fields(entry, ['formats', 'seats', 'proofMs']);
    const declared = unique(list(entry.formats, 'formats', 1, formats.length)
      .map(format => oneOf(format, formats, 'format')), 'formats');
    return {
      formats: [...declared].sort(),
      seats: number(entry.seats, 'seats', 1, 8),
      proofMs: number(entry.proofMs, 'proofMs', 1000, maxWindowMs)
    };
  });
  unique(categories.map(entry => categoryKey(entry.formats)), 'categories');
  const recoveryMs = number(input.recoveryMs, 'recoveryMs', 1000, maxWindowMs);
  const heartbeatMs = number(input.heartbeatMs, 'heartbeatMs', 1000, maxHeartbeatMs);
  ensure(recoveryMs >= heartbeatMs, 422, 'INVALID_PILOT_CONFIG', { field: 'recoveryMs' });
  const needed = new Set(view.body.items.map(item => item.format));
  for (const entry of categories) {
    const missing = [...needed].filter(format => !entry.formats.includes(format));
    ensure(missing.length === 0, 409, 'PILOT_CATEGORY_INCOMPATIBLE',
      { formats: entry.formats, missing });
  }
  const round = randomBytes(32).toString('hex');
  const config = { categories, recoveryMs, heartbeatMs };
  store.run(`INSERT INTO pilot_rounds
    (round, venue, exhibit, manifest, publisher, config, opened_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
  round, channel.venue, channel.exhibit, manifest, actor.name, canonical(config), at);
  append(store, at, 'pilot.opened', actor.name, round, {
    venue: channel.venue, exhibit: channel.exhibit, manifest,
    categories, recoveryMs, heartbeatMs
  });
  return pilotStatus(store, round, at);
}

export function pilotStatus(store, roundId, at) {
  const round = found(roundById(store, hex(roundId, 'round')), 'PILOT_UNKNOWN');
  const config = roundConfig(round);
  const seats = store.all('SELECT * FROM pilot_seats WHERE round = ? ORDER BY category, seat',
    round.round);
  const categories = config.categories.map(entry => {
    const key = categoryKey(entry.formats);
    const holders = seats.filter(seat => seat.category === key).map(seat => ({
      seat: seat.seat,
      terminal: seat.terminal,
      assignedAt: seat.assigned_at,
      contactedAt: seat.contacted_at,
      continuousMs: seat.last_beat === null ? 0 : seat.last_beat - seat.span_start,
      satisfied: seat.satisfied_at !== null,
      stale: at - seat.contacted_at >= config.recoveryMs
    }));
    const satisfied = holders.filter(holder => holder.satisfied).length;
    return {
      category: key,
      formats: entry.formats,
      seats: entry.seats,
      proofMs: entry.proofMs,
      occupied: holders.length,
      satisfied,
      sufficient: holders.length === entry.seats && satisfied === entry.seats,
      holders
    };
  });
  const insufficient = categories.filter(entry => !entry.sufficient).map(entry => entry.category);
  return {
    round: round.round,
    venue: round.venue,
    exhibit: round.exhibit,
    manifest: round.manifest,
    state: round.state,
    publisher: round.publisher,
    openedAt: round.opened_at,
    closedAt: round.closed_at,
    reason: round.reason,
    recoveryMs: config.recoveryMs,
    heartbeatMs: config.heartbeatMs,
    categories,
    sufficient: insufficient.length === 0,
    insufficient
  };
}

export function channelPilot(store, venue, exhibit, at) {
  const channel = channelState(store, venue, exhibit);
  const latest = found(store.one(`SELECT round FROM pilot_rounds
    WHERE venue = ? AND exhibit = ? ORDER BY opened_at DESC, rowid DESC LIMIT 1`,
  channel.venue, channel.exhibit), 'PILOT_UNKNOWN');
  return pilotStatus(store, latest.round, at);
}

export function substituteSeat(store, actor, roundId, input, at) {
  fields(input, ['terminal'], ['seat']);
  const round = found(roundById(store, hex(roundId, 'round')), 'PILOT_UNKNOWN');
  ensure(round.state === 'active', 409, 'PILOT_NOT_ACTIVE');
  const terminal = terminalProfile(store, id(input.terminal, 'terminal'));
  ensure(terminal.venue === round.venue, 409, 'PILOT_VENUE_MISMATCH');
  ensure(terminal.suspendedAt === null, 409, 'TERMINAL_INACTIVE');
  const config = roundConfig(round);
  const category = categoryKey(terminal.formats);
  const catConfig = categoryConfig(config, category);
  ensure(catConfig, 409, 'PILOT_CATEGORY_UNCOVERED');
  ensure(!seatFor(store, round.round, terminal.name), 409, 'PILOT_SEAT_HELD');
  checkCompatibility(terminal, manifestView(store, round.manifest).body.items);
  const cutoff = at - config.recoveryMs;
  let seat;
  if (input.seat !== undefined) {
    const index = number(input.seat, 'seat', 0, catConfig.seats - 1);
    seat = found(store.one('SELECT * FROM pilot_seats WHERE round = ? AND category = ? AND seat = ?',
      round.round, category, index), 'SEAT_UNKNOWN');
    ensure(seat.contacted_at <= cutoff, 409, 'SEAT_WITHIN_RECOVERY',
      { contactedAt: seat.contacted_at, recoveryMs: config.recoveryMs });
  } else {
    seat = store.one(`SELECT * FROM pilot_seats WHERE round = ? AND category = ?
      AND contacted_at <= ? ORDER BY contacted_at LIMIT 1`, round.round, category, cutoff);
    ensure(seat, 409, 'SEAT_WITHIN_RECOVERY', { recoveryMs: config.recoveryMs });
  }
  const previous = seat.terminal;
  store.run(`UPDATE pilot_seats SET terminal = ?, assigned_at = ?, contacted_at = ?,
      span_start = NULL, last_beat = NULL, satisfied_at = NULL
    WHERE round = ? AND category = ? AND seat = ?`,
  terminal.name, at, at, round.round, category, seat.seat);
  const cancelled = store.run(`UPDATE leases SET disposition = 'cancelled', reason = 'pilot_seat_replaced'
    WHERE round = ? AND terminal = ? AND disposition = 'open'`, round.round, previous).changes;
  append(store, at, 'pilot.seat.substituted', actor.name, round.round, {
    venue: round.venue, exhibit: round.exhibit, manifest: round.manifest,
    category, seat: seat.seat, previous, terminal: terminal.name, cancelled
  });
  return {
    round: round.round, category, seat: seat.seat,
    previous, terminal: terminal.name, cancelled, repeated: false
  };
}

export function expandPilot(store, actor, roundId, input, at) {
  fields(input, ['expectedEpoch']);
  number(input.expectedEpoch, 'expectedEpoch');
  const round = found(roundById(store, hex(roundId, 'round')), 'PILOT_UNKNOWN');
  if (round.state !== 'active') {
    ensure(round.state === 'expanded', 409, 'PILOT_ALREADY_CLOSED');
    const promotion = store.one('SELECT * FROM promotions WHERE venue = ? AND exhibit = ? AND manifest = ?',
      round.venue, round.exhibit, round.manifest);
    ensure(promotion && promotion.publisher === actor.name &&
      input.expectedEpoch === promotion.epoch - 1, 409, 'PILOT_ALREADY_CLOSED');
    return {
      venue: round.venue, exhibit: round.exhibit, epoch: promotion.epoch,
      manifest: round.manifest, round: round.round, repeated: true
    };
  }
  const status = pilotStatus(store, round.round, at);
  ensure(status.sufficient, 409, 'PILOT_EVIDENCE_INSUFFICIENT', { insufficient: status.insufficient });
  const view = eligibleManifest(store, round.manifest);
  const channel = channelState(store, round.venue, round.exhibit);
  ensure(channel.epoch === input.expectedEpoch, 409, 'CHANNEL_CHANGED', { epoch: channel.epoch });
  const published = watermark(store, round.venue, round.exhibit);
  ensure(published.serial === null || view.body.serial > published.serial, 409, 'SERIAL_DOWNGRADE');
  const next = activate(store, channel, round.manifest, 'channel_promoted');
  store.run('INSERT INTO promotions VALUES (?, ?, ?, ?, ?, ?)',
    round.venue, round.exhibit, next.epoch, round.manifest, actor.name, at);
  store.run("UPDATE pilot_rounds SET state = 'expanded', closed_at = ? WHERE round = ?",
    at, round.round);
  append(store, at, 'channel.promoted', actor.name, round.exhibit, {
    venue: round.venue, manifest: round.manifest, epoch: next.epoch,
    previousManifest: channel.manifest, cancelled: next.cancelled, pilot: round.round
  });
  append(store, at, 'pilot.expanded', actor.name, round.round, {
    venue: round.venue, exhibit: round.exhibit, manifest: round.manifest, epoch: next.epoch
  });
  return {
    venue: round.venue, exhibit: round.exhibit, epoch: next.epoch, manifest: round.manifest,
    cancelled: next.cancelled, round: round.round, repeated: false
  };
}

export function stopPilot(store, actor, roundId, input, at) {
  fields(input, ['reason']);
  const reason = text(input.reason, 'reason');
  const round = found(roundById(store, hex(roundId, 'round')), 'PILOT_UNKNOWN');
  if (round.state !== 'active') {
    ensure(round.state === 'stopped' && round.reason === reason, 409, 'PILOT_ALREADY_CLOSED');
    return { ...pilotStatus(store, round.round, at), cancelled: 0, repeated: true };
  }
  store.run("UPDATE pilot_rounds SET state = 'stopped', closed_at = ?, reason = ? WHERE round = ?",
    at, reason, round.round);
  const cancelled = store.run(`UPDATE leases SET disposition = 'cancelled', reason = 'pilot_stopped'
    WHERE round = ? AND disposition = 'open'`, round.round).changes;
  append(store, at, 'pilot.stopped', actor.name, round.round, {
    venue: round.venue, exhibit: round.exhibit, manifest: round.manifest, reason, cancelled
  });
  return { ...pilotStatus(store, round.round, at), cancelled, repeated: false };
}

function beatBody(body) {
  fields(body, ['schema', 'terminal', 'keyId', 'round', 'manifest', 'at']);
  number(body.schema, 'schema', 1, 1);
  id(body.terminal, 'terminal');
  id(body.keyId, 'keyId');
  hex(body.round, 'round');
  hex(body.manifest, 'manifest');
  number(body.at, 'at');
  return body;
}

export function recordPlayback(store, actor, roundId, request, at) {
  fields(request, ['body', 'signature']);
  const body = beatBody(request.body);
  const round = found(roundById(store, hex(roundId, 'round')), 'PILOT_UNKNOWN');
  ensure(body.round === round.round, 409, 'PILOT_ROUND_MISMATCH');
  const terminal = terminalProfile(store, actor.name);
  ensure(body.terminal === terminal.name && body.keyId === terminal.keyId,
    403, 'TERMINAL_SIGNER_MISMATCH');
  const key = getSigningKey(store, body.keyId, 'terminal');
  ensure(key.owner === terminal.name && key.disabled_at === null, 403, 'TERMINAL_KEY_INACTIVE');
  verifyDocument(key.material, 'playback', body, request.signature);
  const encoded = canonical(body);
  const digest = sha256(encoded);
  const prior = store.one('SELECT received_at FROM pilot_beats WHERE digest = ?', digest);
  if (prior) {
    return {
      round: round.round, terminal: terminal.name, manifest: body.manifest,
      receivedAt: prior.received_at, repeated: true
    };
  }
  ensure(round.state === 'active', 409, 'PILOT_NOT_ACTIVE');
  ensure(body.manifest === round.manifest, 409, 'PILOT_MANIFEST_MISMATCH');
  ensure(trustedCandidate(store, round.manifest), 409, 'MANIFEST_UNTRUSTED');
  const seat = seatFor(store, round.round, terminal.name);
  ensure(seat, 409, 'PILOT_SEAT_REQUIRED');
  ensure(store.one('SELECT 1 FROM installations WHERE terminal = ? AND exhibit = ? AND manifest = ?',
    terminal.name, round.exhibit, round.manifest), 409, 'PILOT_INSTALLATION_REQUIRED');
  const config = roundConfig(round);
  const catConfig = categoryConfig(config, seat.category);
  const spanStart = seat.last_beat === null || at - seat.last_beat > config.heartbeatMs
    ? at : seat.span_start;
  const continuous = at - spanStart;
  const satisfiedAt = seat.satisfied_at ?? (continuous >= catConfig.proofMs ? at : null);
  store.run(`INSERT INTO pilot_beats (digest, round, terminal, manifest, body, signature, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
  digest, round.round, terminal.name, round.manifest, encoded, request.signature, at);
  store.run(`UPDATE pilot_seats SET contacted_at = ?, last_beat = ?, span_start = ?, satisfied_at = ?
    WHERE round = ? AND category = ? AND seat = ?`,
  at, at, spanStart, satisfiedAt, round.round, seat.category, seat.seat);
  if (satisfiedAt !== null && seat.satisfied_at === null) {
    append(store, at, 'pilot.seat.satisfied', terminal.name, round.round, {
      venue: round.venue, exhibit: round.exhibit, manifest: round.manifest,
      category: seat.category, seat: seat.seat, continuousMs: continuous
    });
  }
  return {
    round: round.round, terminal: terminal.name, manifest: round.manifest, receivedAt: at,
    continuousMs: continuous, requiredMs: catConfig.proofMs,
    satisfied: satisfiedAt !== null, repeated: false
  };
}
