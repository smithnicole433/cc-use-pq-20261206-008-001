import assert from 'node:assert/strict';
import test from 'node:test';
import { signedPlaybackBeat } from '../lib/terminals/agent.js';
import { expectError, fixture } from './harness.js';

const covered = ['image/png', 'text/plain'];

function pilotConfig(over = {}) {
  return {
    categories: [{ formats: covered, seats: 1, proofMs: 10_000 }],
    recoveryMs: 20_000,
    heartbeatMs: 5_000,
    ...over
  };
}

async function piloted(f, config = pilotConfig()) {
  const stableContent = await f.content('Stable wall text');
  const stable = await f.release(1, [stableContent.item]);
  const candidateContent = await f.content('Candidate wall text');
  const candidate = await f.draft(2, [candidateContent.item]);
  await f.review(candidate);
  const pilot = await f.request('sender', 'channels/north/garden/pilot', 'POST',
    { manifest: candidate.digest, ...config });
  return { stable, candidate, pilot, candidateItem: candidateContent.item };
}

function beat(screen, round, manifest, at) {
  return signedPlaybackBeat({
    terminal: screen.name, keyId: screen.keyId, round, manifest, at
  }, screen.privateKey);
}

test('pilot seats are assigned per covered category while stable keeps serving other screens', async t => {
  const f = await fixture(t);
  const { stable, candidate, pilot } = await piloted(f);
  assert.equal(pilot.state, 'active');
  const a = await f.enroll('screen-a');
  const b = await f.enroll('screen-b');
  const c = await f.enroll('screen-c', { formats: ['text/plain'] });
  const offerA = await f.claim(a);
  assert.equal(offerA.manifest.digest, candidate.digest);
  assert.equal(offerA.pilot.round, pilot.round);
  assert.equal(offerA.pilot.category, 'image/png,text/plain');
  const again = await f.claim(a);
  assert.equal(again.lease, offerA.lease);
  assert.equal(again.repeated, true);
  assert.equal((await f.claim(b)).manifest.digest, stable.digest);
  assert.equal((await f.claim(b)).pilot, null);
  assert.equal((await f.claim(c)).manifest.digest, stable.digest);
  const status = await f.request('sender', 'channels/north/garden/pilot');
  assert.equal(status.categories[0].occupied, 1);
  assert.equal(status.categories[0].holders[0].terminal, 'screen-a');
  assert.equal(status.sufficient, false);
  assert.deepEqual(status.insufficient, ['image/png,text/plain']);
  const installed = await f.agent(a).install('garden');
  assert.equal(installed.screen.playback.state, 'pilot');
  const state = await f.state(a);
  assert.equal(state.pilot.seatHeld, true);
  assert.equal(state.offered.manifest, candidate.digest);
  assert.equal((await f.agent(a).playback('garden')).playable !== null, true);
  await f.agent(b).install('garden');
  assert.equal((await f.state(b)).playback.state, 'current');
});

test('only continuous playback evidence satisfies a category and enables expansion', async t => {
  const f = await fixture(t);
  const { candidate, pilot } = await piloted(f);
  const a = await f.enroll('screen-a');
  await f.agent(a).install('garden');
  const post = envelope => f.request(a.name, 'pilots/' + pilot.round + '/playback', 'POST', envelope);
  const status = () => f.request('sender', 'channels/north/garden/pilot');
  // the install receipt alone does not count toward expansion
  assert.equal((await status()).categories[0].satisfied, 0);
  await expectError(f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST', { expectedEpoch: 1 }),
    409, 'PILOT_EVIDENCE_INSUFFICIENT');
  const first = beat(a, pilot.round, candidate.digest, 1);
  const one = await post(first);
  assert.equal(one.continuousMs, 0);
  assert.equal(one.satisfied, false);
  // retrying the same signed beat cannot count the same evidence twice
  const retry = await post(first);
  assert.equal(retry.repeated, true);
  assert.equal(retry.receivedAt, one.receivedAt);
  f.advance(5_000);
  assert.equal((await post(beat(a, pilot.round, candidate.digest, 2))).continuousMs, 5_000);
  f.advance(5_000);
  const third = await post(beat(a, pilot.round, candidate.digest, 3));
  assert.equal(third.continuousMs, 10_000);
  assert.equal(third.satisfied, true);
  assert.equal((await status()).sufficient, true);
  assert.deepEqual((await status()).insufficient, []);
  const expanded = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: 1 });
  assert.equal(expanded.epoch, 2);
  assert.equal(expanded.manifest, candidate.digest);
  assert.equal(expanded.repeated, false);
  const replay = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: 1 });
  assert.equal(replay.repeated, true);
  assert.equal((await f.state(a)).playback.state, 'current');
  const fresh = await f.enroll('screen-fresh');
  assert.equal((await f.claim(fresh)).manifest.digest, candidate.digest);
  const kinds = (await f.audit()).map(entry => entry.kind);
  for (const kind of ['pilot.opened', 'pilot.seat.assigned', 'pilot.seat.satisfied', 'pilot.expanded']) {
    assert.ok(kinds.includes(kind), kind);
  }
});

test('a heartbeat gap beyond the configured interval restarts the continuous span', async t => {
  const f = await fixture(t);
  const { pilot } = await piloted(f);
  const a = await f.enroll('screen-a');
  const b = await f.enroll('screen-b');
  await f.agent(a).install('garden');
  const agent = f.agent(a);
  // a terminal without a seat has nothing to report
  assert.equal((await f.agent(b).beat('garden')).beaten, false);
  const first = await agent.beat('garden');
  assert.equal(first.beaten, true);
  assert.equal(first.playback.continuousMs, 0);
  f.advance(6_000);
  assert.equal((await agent.beat('garden')).playback.continuousMs, 0);
  f.advance(5_000);
  assert.equal((await agent.beat('garden')).playback.continuousMs, 5_000);
  f.advance(5_000);
  assert.equal((await agent.beat('garden')).playback.satisfied, true);
  assert.equal(pilot.state, 'active');
});

test('substitution after the recovery window fences the original holder completely', async t => {
  const f = await fixture(t);
  const { stable, candidate, pilot, candidateItem } = await piloted(f);
  const a = await f.enroll('screen-a');
  const b = await f.enroll('screen-b');
  const offerA = await f.claim(a);
  await f.agent(a).install('garden');
  // a same-category inquiry while the seat is taken gets stable and evicts nobody
  assert.equal((await f.claim(b)).manifest.digest, stable.digest);
  const substitute = () => f.request('sender', 'pilots/' + pilot.round + '/substitute', 'POST',
    { terminal: b.name });
  await expectError(substitute(), 409, 'SEAT_WITHIN_RECOVERY');
  // the authorized holder can resume inside the agreed recovery window
  f.advance(10_000);
  const resumed = await f.claim(a);
  assert.equal(resumed.manifest.digest, candidate.digest);
  assert.equal(resumed.repeated, false);
  await expectError(substitute(), 409, 'SEAT_WITHIN_RECOVERY');
  f.advance(20_000);
  const moved = await substitute();
  assert.equal(moved.previous, a.name);
  assert.equal(moved.terminal, b.name);
  assert.equal(moved.cancelled, 1);
  // the old authorization cannot be used to fetch bytes or contribute evidence
  await expectError(f.client(a.name).segment(resumed.lease, candidateItem, 0, 1), 410, 'LEASE_CLOSED');
  await expectError(f.request(a.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(a, pilot.round, candidate.digest, 9)), 409, 'PILOT_SEAT_REQUIRED');
  assert.equal((await f.claim(a)).manifest.digest, stable.digest);
  const demoted = await f.state(a);
  assert.equal(demoted.playback.state, 'blocked');
  assert.equal(demoted.playback.reason, 'pilot_seat_released');
  // the substitute occupies the seat and collects its own evidence
  assert.equal((await f.claim(b)).manifest.digest, candidate.digest);
  await expectError(f.request(b.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(b, pilot.round, candidate.digest, 10)), 409, 'PILOT_INSTALLATION_REQUIRED');
  await f.agent(b).install('garden');
  const post = at => f.request(b.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(b, pilot.round, candidate.digest, at));
  await post(11);
  f.advance(5_000);
  await post(12);
  f.advance(5_000);
  assert.equal((await post(13)).satisfied, true);
  const expanded = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: 1 });
  assert.equal(expanded.manifest, candidate.digest);
  assert.equal((await f.state(a)).playback.state, 'current');
});

test('stopping a pilot retires the candidate authorization and restores stable judgment', async t => {
  const f = await fixture(t);
  const { stable, candidate, pilot, candidateItem } = await piloted(f, pilotConfig({
    categories: [{ formats: covered, seats: 2, proofMs: 10_000 }]
  }));
  const a = await f.enroll('screen-a');
  const e = await f.enroll('screen-e');
  await f.claim(a);
  const offerE = await f.claim(e);
  assert.equal(offerE.manifest.digest, candidate.digest);
  await f.agent(a).install('garden');
  assert.equal((await f.state(a)).playback.state, 'pilot');
  const stopped = await f.request('sender', 'pilots/' + pilot.round + '/stop', 'POST',
    { reason: 'Projector lamp fault' });
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.cancelled, 1);
  assert.equal(stopped.repeated, false);
  // open pilot leases end at once
  await expectError(f.client(e.name).segment(offerE.lease, candidateItem, 0, 1), 410, 'LEASE_CLOSED');
  await expectError(f.request(a.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(a, pilot.round, candidate.digest, 1)), 409, 'PILOT_NOT_ACTIVE');
  // devices that switched are judged against the stable version again
  const judged = await f.state(a);
  assert.equal(judged.playback.state, 'blocked');
  assert.equal(judged.playback.reason, 'pilot_stopped');
  assert.equal(judged.offered.manifest, stable.digest);
  assert.equal((await f.agent(a).playback('garden')).playable, null);
  assert.equal((await f.claim(e)).manifest.digest, stable.digest);
  const restored = await f.agent(a).install('garden');
  assert.equal(restored.screen.installed.manifest, stable.digest);
  assert.equal(restored.screen.playback.state, 'current');
  const again = await f.request('sender', 'pilots/' + pilot.round + '/stop', 'POST',
    { reason: 'Projector lamp fault' });
  assert.equal(again.repeated, true);
  await expectError(f.request('sender', 'pilots/' + pilot.round + '/stop', 'POST',
    { reason: 'Different reason' }), 409, 'PILOT_ALREADY_CLOSED');
  // direct publish works again once no round is active
  const published = await f.promote(candidate, 1);
  assert.equal(published.manifest, candidate.digest);
});

test('direct publish is fenced while a pilot round is active on the channel', async t => {
  const f = await fixture(t);
  const { candidate, pilot } = await piloted(f);
  const other = await f.content('Another wall text');
  const third = await f.draft(3, [other.item]);
  await f.review(third);
  await expectError(f.promote(third, 1), 409, 'PILOT_ACTIVE');
  await expectError(f.promote(candidate, 1), 409, 'PILOT_ACTIVE');
  await f.request('sender', 'pilots/' + pilot.round + '/stop', 'POST', { reason: 'Venue decision' });
  const published = await f.promote(third, 1);
  assert.equal(published.manifest, third.digest);
});

test('pilot creation validates the channel, the candidate and the round configuration', async t => {
  const f = await fixture(t);
  const { item } = await f.content('Wall text');
  const open = (manifest, config = pilotConfig(), venue = 'north', exhibit = 'garden') =>
    f.request('sender', 'channels/' + venue + '/' + exhibit + '/pilot', 'POST',
      { manifest, ...config });
  await f.channel('empty');
  const stable = await f.release(2, [item], 0);
  const unreviewed = await f.draft(3, [item]);
  await expectError(open(unreviewed.digest), 409, 'APPROVAL_REQUIRED');
  await expectError(open(stable.digest), 409, 'PILOT_REDUNDANT');
  const older = await f.draft(1, [item]);
  await f.review(older);
  await expectError(open(older.digest), 409, 'SERIAL_DOWNGRADE');
  const candidate = await f.draft(4, [item]);
  await f.review(candidate);
  await expectError(open(candidate.digest, pilotConfig(), 'empty'), 409, 'CHANNEL_EMPTY');
  await expectError(open(candidate.digest, pilotConfig({ recoveryMs: 4_000 })),
    422, 'INVALID_PILOT_CONFIG');
  const png = await f.content(Buffer.alloc(24, 5), { slot: 'poster', format: 'image/png' });
  const rich = await f.draft(5, [item, png.item]);
  await f.review(rich);
  await expectError(open(rich.digest, pilotConfig({
    categories: [{ formats: ['text/plain'], seats: 1, proofMs: 10_000 }]
  })), 409, 'PILOT_CATEGORY_INCOMPATIBLE');
  await f.request('admin', 'exhibits', 'POST', { exhibit: 'rivers', label: 'City rivers' });
  await f.channel('north', 'rivers');
  const riversStable = await f.draft(1, [item], f.studio, 'rivers');
  await f.review(riversStable);
  await f.promote(riversStable, 0, 'north', 'rivers');
  await expectError(open(candidate.digest, pilotConfig(), 'north', 'rivers'), 409, 'WRONG_EXHIBIT');
  const pilot = await open(candidate.digest);
  assert.equal(pilot.state, 'active');
  await expectError(open(candidate.digest), 409, 'PILOT_ACTIVE');
  await expectError(f.request('maker', 'channels/north/garden/pilot', 'POST',
    { manifest: candidate.digest, ...pilotConfig() }), 403, 'ROLE_FORBIDDEN');
  const screen = await f.enroll();
  await expectError(f.request(screen.name, 'channels/north/garden/pilot'), 403, 'ROLE_FORBIDDEN');
});

test('a withdrawn candidate ends pilot service while the stable version keeps serving', async t => {
  const f = await fixture(t);
  const { stable, candidate, pilot } = await piloted(f);
  const a = await f.enroll('screen-a');
  await f.claim(a);
  await f.withdraw(candidate);
  // the open pilot lease is fenced and the next claim falls back to stable
  const fallback = await f.claim(a);
  assert.equal(fallback.manifest.digest, stable.digest);
  assert.equal(fallback.pilot, null);
  await expectError(f.request(a.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(a, pilot.round, candidate.digest, 1)), 409, 'MANIFEST_UNTRUSTED');
  await f.request('sender', 'pilots/' + pilot.round + '/stop', 'POST', { reason: 'Candidate withdrawn' });
  // a second round whose evidence completed before withdrawal cannot expand either
  const followup = await f.content('Followup wall text');
  const next = await f.draft(3, [followup.item]);
  await f.review(next);
  const second = await f.request('sender', 'channels/north/garden/pilot', 'POST',
    { manifest: next.digest, ...pilotConfig() });
  f.advance(15_000);
  await f.agent(a).install('garden');
  assert.equal((await f.state(a)).installed.manifest, next.digest);
  const post = at => f.request(a.name, 'pilots/' + second.round + '/playback', 'POST',
    beat(a, second.round, next.digest, at));
  await post(1);
  f.advance(5_000);
  await post(2);
  f.advance(5_000);
  assert.equal((await post(3)).satisfied, true);
  await f.withdraw(next);
  await expectError(f.request('sender', 'pilots/' + second.round + '/expand', 'POST',
    { expectedEpoch: 1 }), 409, 'MANIFEST_UNTRUSTED');
  assert.equal((await f.state(a)).playback.reason, 'manifest_withdrawn');
  await f.request('sender', 'pilots/' + second.round + '/stop', 'POST', { reason: 'Rights issue' });
  const recovered = await f.agent(a).install('garden');
  assert.equal(recovered.screen.installed.manifest, stable.digest);
});

test('pilot progress survives a service restart', async t => {
  const f = await fixture(t);
  const { candidate, pilot } = await piloted(f);
  const a = await f.enroll('screen-a');
  await f.agent(a).install('garden');
  const post = at => f.request(a.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(a, pilot.round, candidate.digest, at));
  await post(1);
  f.advance(5_000);
  assert.equal((await post(2)).continuousMs, 5_000);
  await f.reopen();
  const status = await f.request('sender', 'pilots/' + pilot.round);
  assert.equal(status.categories[0].holders[0].continuousMs, 5_000);
  assert.equal(status.categories[0].holders[0].terminal, a.name);
  f.advance(5_000);
  assert.equal((await post(3)).satisfied, true);
  const expanded = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: 1 });
  assert.equal(expanded.manifest, candidate.digest);
});

test('publisher sees which categories still lack sufficient observation', async t => {
  const f = await fixture(t);
  const { candidate, pilot } = await piloted(f, pilotConfig({
    categories: [
      { formats: covered, seats: 1, proofMs: 10_000 },
      { formats: ['text/plain'], seats: 1, proofMs: 6_000 }
    ]
  }));
  const a = await f.enroll('screen-a');
  const c = await f.enroll('screen-c', { formats: ['text/plain'] });
  assert.equal((await f.claim(a)).manifest.digest, candidate.digest);
  assert.equal((await f.claim(c)).manifest.digest, candidate.digest);
  await f.agent(a).install('garden');
  await f.agent(c).install('garden');
  const beatA = at => f.request(a.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(a, pilot.round, candidate.digest, at));
  await beatA(1);
  f.advance(5_000);
  await beatA(2);
  f.advance(5_000);
  assert.equal((await beatA(3)).satisfied, true);
  let status = await f.request('sender', 'channels/north/garden/pilot');
  assert.deepEqual(status.insufficient, ['text/plain']);
  const denied = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: 1 }).then(() => null, error => error);
  assert.equal(denied.message, 'PILOT_EVIDENCE_INSUFFICIENT');
  assert.deepEqual(denied.body.insufficient, ['text/plain']);
  const beatC = at => f.request(c.name, 'pilots/' + pilot.round + '/playback', 'POST',
    beat(c, pilot.round, candidate.digest, at));
  await beatC(4);
  f.advance(3_000);
  await beatC(5);
  f.advance(3_000);
  assert.equal((await beatC(6)).satisfied, true);
  status = await f.request('sender', 'channels/north/garden/pilot');
  assert.equal(status.sufficient, true);
  const expanded = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: 1 });
  assert.equal(expanded.manifest, candidate.digest);
});
