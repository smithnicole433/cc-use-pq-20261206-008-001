import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, expectError } from './harness.js';

let cleanup;
const f = await fixture({ after(callback) { cleanup = callback; } });
try {
  const wall = await f.enroll('gallery-wall');
  const foyer = await f.enroll('gallery-foyer');
  const legacy = await f.content('The city gardens originally opened as a plant nursery.');
  const exhibit = await f.content(Buffer.alloc(100_017, 47), { slot: 'scan', format: 'image/png' });
  const substitute = await f.release(1, [legacy.item]);
  const release = await f.release(2, [legacy.item, exhibit.item]);
  const player = f.agent(wall);
  const installed = await player.install('garden');
  assert.equal(installed.screen.installed.manifest, release.digest);
  const playback = await player.playback('garden');
  assert.deepEqual(await readFile(join(playback.playable, exhibit.item.digest)), exhibit.bytes);
  const pending = await f.claim(foyer);
  await f.client(foyer.name).segment(pending.lease, exhibit.item, 0, 511);
  const recovery = await f.withdraw(release, 'Exhibition authorization ended');
  assert.equal(recovery.channels[0].manifest, substitute.digest);
  await expectError(f.client(foyer.name).segment(pending.lease, exhibit.item, 512, 1023), 410, 'LEASE_CLOSED');
  const blocked = await player.playback('garden');
  assert.equal(blocked.playable, null);
  assert.equal(blocked.screen.playback.reason, 'manifest_withdrawn');
  await f.reopen();
  const restored = await f.agent(wall).install('garden');
  assert.equal(restored.screen.installed.manifest, substitute.digest);
  assert.equal(restored.screen.installed.epoch, recovery.channels[0].epoch);
  const trial = await f.content('Candidate opening text for the spring rotation.');
  const draft = await f.draft(3, [trial.item]);
  await f.review(draft);
  const pilot = await f.request('sender', 'channels/north/garden/pilot', 'POST', {
    manifest: draft.digest,
    categories: [{ formats: ['image/png', 'text/plain'], seats: 1, proofMs: 4_000 }],
    recoveryMs: 10_000,
    heartbeatMs: 2_000
  });
  const foyerPlayer = f.agent(foyer);
  const piloted = await foyerPlayer.install('garden');
  assert.equal(piloted.screen.installed.manifest, draft.digest);
  assert.equal(piloted.screen.playback.state, 'pilot');
  assert.equal((await f.claim(wall)).manifest.digest, substitute.digest);
  await foyerPlayer.beat('garden');
  f.advance(2_000);
  await foyerPlayer.beat('garden');
  f.advance(2_000);
  assert.equal((await foyerPlayer.beat('garden')).playback.satisfied, true);
  const expanded = await f.request('sender', 'pilots/' + pilot.round + '/expand', 'POST',
    { expectedEpoch: restored.screen.installed.epoch });
  assert.equal(expanded.manifest, draft.digest);
  assert.equal((await f.state(foyer)).playback.state, 'current');
  const integrity = await f.request('auditor', 'audit/integrity');
  const audit = await f.audit();
  assert.equal(audit.at(-1).digest, integrity.digest);
  assert.equal(audit.at(-1).kind, 'pilot.expanded');
  console.log(JSON.stringify({
    confirmedManifest: release.digest,
    transferAfterWithdrawal: 'lease_closed',
    playbackDuringWithdrawal: blocked.screen.playback.state,
    fallbackManifest: substitute.digest,
    fallbackEpoch: restored.screen.installed.epoch,
    pilotRound: pilot.round,
    pilotExpandedManifest: expanded.manifest,
    pilotExpandedEpoch: expanded.epoch,
    audit: integrity
  }, null, 2));
} finally {
  await cleanup();
}
