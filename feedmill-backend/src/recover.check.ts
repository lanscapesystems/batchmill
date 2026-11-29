// A feed cut off by a restart is read back from the scale; scan writes wait for the outputs; how long scans take.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mill-recover-'));
Object.assign(process.env, {
  SCAN_MS: '100', MILL_DATA_DIR: dir, FEEDMILL_IO_CONF_PATH: path.join(dir, 'io.conf'),
  FEEDMILL_IO_STATE_PATH: path.join(dir, 'io-state.json'), FEEDMILL_IO_COMMAND_PATH: path.join(dir, 'io-command.txt'),
});
/* eslint-disable @typescript-eslint/no-explicit-any */
(async () => {
const { Mill } = await import('./mill.js');
const db = await import('./db.js');
const { scanTimes } = await import('./scanTimes.js');

let m: any, weight = 0, valid = true;
const mk = (id: string, type: string, config: Record<string, unknown>) => ({
  id, name: id, equipmentType: type, class: type, mode: 'Auto', status: 'not_running', request: false, runCmd: false,
  feedback: false, config, faultTimerMs: 0, positionTimerMs: 0, startTimerMs: 0, stopTimerMs: 0,
});
const feed = () => { m.scales.SC = { weight, stable: true, valid, timestamp: Date.now() }; };
const boot = () => {
  m = new Mill();
  m.equipment.clear();
  m.equipment.set('MX', mk('MX', 'mixer', { scaleId: 'SC', capacity: 1000 }));
  m.equipment.set('A1', mk('A1', 'auger', { startDelay: 0, stopDelay: 0 }));
  m.equipment.set('B1', mk('B1', 'bin', { freefall: 5, settleSec: 0.2 }));
  m.equipment.set('FB', mk('FB', 'finished_bin', {}));
  m.bins = [{ id: 'B1', name: 'B1', ingredientId: 'I1', balance: 5000, capacity: 5000, unit: 'lbs', type: 'ingredient' },
            { id: 'FB', name: 'FB', ingredientId: null, balance: 0, capacity: 66000, unit: 'lbs', type: 'finished' }];
  m.ingredients = [{ id: 'I1', name: 'Corn', category: 'MAIN', unit: 'lbs' }];
  m.recipes = [{ id: 'R', name: 'Recipe', revision: 1, mixTime: 0.3, lines: [{ ingredientId: 'I1', target: 500, unit: 'lbs' }], microLines: [] }];
  m.connections = [{ from: 'B1', fromPort: 'discharge', to: 'A1', toPort: 'inlet' }, { from: 'A1', fromPort: 'outlet', to: 'MX', toPort: 'inlet' },
                   { from: 'MX', fromPort: 'discharge', to: 'FB', toPort: 'inlet' }];
  feed();
};
const cmd = (action: string, parameters?: any) => m.processCommand({ requestId: 'x', action, parameters });
const scan = () => { feed(); m.scan(); };
const step = () => m.activeBatch.dosingSteps[0];
const saved = () => db.loadBatchesJson()[0];
// a batch that has fed 200 lb of its 500 when the power goes
const cutMidFeed = () => {
  if (m) { for (const b of db.loadBatchesJson()) db.clearActiveBatch(b.id); m.stop(); }
  weight = 0; valid = true; boot();
  assert.equal(cmd('QueueBatch', { recipeId: 'R', destination: 'FB', acknowledged: true }).accepted, true);
  cmd('SetQueueHold', { held: false });
  for (let i = 0; i < 50 && m.activeBatch?.dosingSteps[0].state !== 'feeding'; i++) scan();
  assert.equal(step().state, 'feeding');
  for (let i = 0; i < 20; i++) { weight += 10; scan(); }
  assert.equal(step().actual, 200);
  assert.equal(saved().dosingSteps[0].actual, 0, 'nothing is saved while the weight climbs');
  m.stop(); boot();
  assert.equal(m.activeBatch.state, 'PAUSED'); assert.equal(step().recount, true);
};

// writes made during a scan reach the database only after the outputs are written
boot();
cmd('QueueBatch', { recipeId: 'R', destination: 'FB', acknowledged: true }); cmd('SetQueueHold', { held: false });
const outputs = m.computeOutputs.bind(m);
let savedAtOutputs = '';
m.computeOutputs = () => { savedAtOutputs = saved().state; outputs(); };
scan();
assert.equal(savedAtOutputs, 'IDLE', 'not yet written when the outputs go out');
assert.notEqual(saved().state, 'IDLE', 'written by the end of the scan');

// resume: the scale's amount is shown, and taken only once confirmed (also after a second restart)
cutMidFeed(); weight = 203; m.stop(); boot(); // 3 lb landed after the cut
let r: any = cmd('ResumeBatch');
assert.equal(r.reason, 'Recount'); assert.deepEqual(r.data.recount, [{ ingredientName: 'Corn', target: 500, dosed: 203, problem: undefined }]);
assert.equal(m.activeBatch.state, 'PAUSED');
assert.equal(cmd('ResumeBatch', { rebaseline: true }).reason, 'Recount', 'a re-baseline does not skip the question');
assert.equal(cmd('ResumeBatch', { recount: true }).accepted, true);
assert.equal(step().actual, 203); assert.equal(step().baselineWeight, 0); assert.equal(step().recount, undefined); assert.equal(m.activeBatch.state, 'DOSING');

// a reading that cannot be the amount fed is refused
for (const [w, why] of [[-40, /below the start/], [560, /over its 500 lb target/]] as const) {
  cutMidFeed(); weight = w; feed();
  r = cmd('ResumeBatch', { recount: true }); assert.equal(r.accepted, false); assert.match(r.reason, why); assert.equal(r.data, undefined);
}
cutMidFeed(); valid = false; feed(); assert.match(cmd('ResumeBatch', { recount: true }).reason, /scale invalid/);

// abort: the same question, then the amount comes off the bin and the mixer is unloaded
cutMidFeed(); weight = 200; feed();
r = cmd('AbortBatch', { mode: 'unload' }); assert.equal(r.reason, 'Recount'); assert.equal(r.data.recount[0].dosed, 200);
assert.equal(m.bins[0].balance, 5000, 'nothing posted before the confirmation');
assert.equal(cmd('AbortBatch', { mode: 'unload', recount: true }).accepted, true);
assert.equal(m.bins[0].balance, 4800); assert.equal(m.activeBatch.state, 'ROUTE_PRECHECK'); assert.equal(m.activeBatch.unloading, true);
// with no usable reading the batch can still be given up, and the mixer is treated as holding material
cutMidFeed(); valid = false; feed();
r = cmd('AbortBatch', { mode: 'unload' }); assert.equal(r.data.recount[0].dosed, null); assert.match(r.data.recount[0].problem, /scale invalid/);
assert.equal(cmd('AbortBatch', { mode: 'unload', recount: true }).accepted, true); assert.equal(m.activeBatch.unloading, true);
cutMidFeed(); weight = 120; feed();
assert.equal(cmd('AbortBatch', { mode: 'cancel', acknowledged: true, recount: true }).accepted, true);
assert.equal(m.activeBatch, null); assert.equal(m.bins[0].balance, 4880); assert.equal(db.loadBatchesJson().length, 0);
m.stop();

// scan times: average over the last minute, longest since startup
const t = scanTimes();
t.add(9, 0); assert.deepEqual(t.get(), { avgMs: 0, maxMs: 9 }, 'no average before the first second is over');
for (let at = 20; at <= 1000; at += 20) t.add(1, at);
assert.deepEqual(t.get(), { avgMs: 1.16, maxMs: 9 });
for (let at = 1020; at <= 70_000; at += 20) t.add(0.5, at); // the slow start has left the average, not the maximum
assert.deepEqual(t.get(), { avgMs: 0.5, maxMs: 9 });
// a real scan is timed
m = undefined; // stopped above: its database is closed
cutMidFeed(); for (let i = 0; i < 3; i++) scan();
assert.ok(m.getSnapshot().scanStats.maxMs > 0);
m.stop();

console.log('recover.check: all passed');
})();
