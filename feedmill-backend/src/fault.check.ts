// Behaviour check for fault set / clear / horn, modelled on the Omron FaultReset + horn logic.
// Run: MILL_DATA_DIR=<tmp dir> npm run check
import './testScan.js';
import assert from 'node:assert/strict';
import { Mill } from './mill.js';
import { loadBatchesJson, clearActiveBatch } from './db.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const m: any = new Mill();
const mk = (id: string, type: string, config: Record<string, unknown>, mode = 'Auto') => ({
  id, name: id, equipmentType: type, class: type, mode, status: 'not_running', request: false, runCmd: false,
  feedback: false, config, faultTimerMs: 0, positionTimerMs: 0, startTimerMs: 0, stopTimerMs: 0,
});
const cmd = (action: string, targetId?: string, parameters?: Record<string, unknown>) =>
  m.processCommand({ requestId: 'x', action, targetId, parameters });
let weight = 0, scaleValid = true, scaleStable = true;
const feed = () => { m.scales.SC = { weight, stable: scaleStable, valid: scaleValid, timestamp: Date.now() }; };
const scan = (n = 1) => { for (let i = 0; i < n; i++) { feed(); m.scan(); } };
const active = (code: string) => m.faults.some((f: any) => f.code === code && f.active);
const reset = () => {
  for (const b of loadBatchesJson()) clearActiveBatch(b.id);
  m.equipment.clear(); m.bins = []; m.connections = []; m.queue = []; m.activeBatch = null; m.scales = {}; m.faults = [];
  delete m.globalConfig.estopInput; m.ioOverrides = {}; m.commissioningMode = false; m.queueHeld = true;
  weight = 0; scaleValid = true; scaleStable = true;
  m.equipment.set('MX', mk('MX', 'mixer', { scaleId: 'SC', capacity: 1000, cleanoutSec: 1 }));
  m.equipment.set('A1', mk('A1', 'auger', { startDelay: 0, stopDelay: 0 }));
  m.equipment.set('B1', mk('B1', 'bin', { freefall: 5, settleSec: 0.2, noProgressDelaySec: 0.5 }));
  m.equipment.set('FB', mk('FB', 'finished_bin', {}));
  m.bins = [{ id: 'B1', name: 'B1', ingredientId: 'I1', balance: 1000, capacity: 5000, unit: 'lbs', type: 'ingredient' },
            { id: 'FB', name: 'FB', ingredientId: null, balance: 0, capacity: 66000, unit: 'lbs', type: 'finished' }];
  m.ingredients = [{ id: 'I1', name: 'Corn', category: 'MAIN', unit: 'lbs' }];
  m.recipes = [{ id: 'R', name: 'Recipe', revision: 1, mixTime: 0.3, lines: [{ ingredientId: 'I1', target: 50, unit: 'lbs' }], microLines: [] }];
  m.connections = [{ from: 'B1', fromPort: 'discharge', to: 'A1', toPort: 'inlet' }, { from: 'A1', fromPort: 'outlet', to: 'MX', toPort: 'inlet' },
                   { from: 'MX', fromPort: 'discharge', to: 'FB', toPort: 'inlet' }];
  feed();
};
const queue = () => cmd('QueueBatch', undefined, { recipeId: 'R', destination: 'FB', acknowledged: true });
const run = () => cmd('SetQueueHold', undefined, { held: false });

// ── ResetFaults clears latched faults and trip latches; acknowledges; leaves level faults alone ──
reset();
const aug: any = mk('A9', 'auger', { runOutput: 'A9_OUT', runConfirmAux: 'A9_AUX' }, 'Hand'); m.equipment.set('A9', aug);
m.ioInputs.A9_AUX = false; scan(10);
assert.equal(aug.status, 'fault'); assert.ok(active('E-MT-01') || active('E-GT-03'), 'starter feedback fault raised');
m.signals.push({ id: 'ESB', direction: 'DI', label: 'estop' }); m.globalConfig.estopInput = 'ESB'; m.ioInputs.ESB = false; scan(2);
assert.ok(active('E-ES-01'));
assert.equal(cmd('ClearFault', m.faults.find((f: any) => f.code === 'E-ES-01').id).accepted, false, 'E-stop fault cannot be cleared by hand'); assert.ok(active('E-ES-01'));
const r: any = cmd('ResetFaults');
assert.equal(r.accepted, true); assert.match(r.reason, /1 cleared, 1 still present/);
assert.equal(aug.status, 'not_running', 'trip latch released'); assert.ok(active('E-ES-01'), 'E-stop fault follows the circuit, not the reset');
assert.ok(m.faults.filter((f: any) => !f.active).every((f: any) => f.clearedAt), 'cleared faults are stamped');
m.ioInputs.ESB = true; scan(2); assert.ok(!active('E-ES-01'), 'E-stop fault clears itself when the circuit is back');
cmd('SetEquipmentMode', 'A9', { mode: 'Off' });

// a cause that is still there raises a fresh fault after reset
cmd('SetEquipmentMode', 'A9', { mode: 'Hand' }); scan(10); assert.equal(aug.status, 'fault');
cmd('ResetFaults'); cmd('SetEquipmentMode', 'A9', { mode: 'Hand' }); scan(10);
assert.equal(aug.status, 'fault', 'no feedback: faults again'); assert.ok(m.faults.filter((f: any) => f.active).length >= 1);
cmd('SetEquipmentMode', 'A9', { mode: 'Off' }); cmd('ResetFaults');

// ── horn: a new fault re-arms a silenced horn; reset ends it ──
reset(); Object.assign(m.globalConfig, { hornAutoSilenceSec: 60, hornOnSec: 5, hornOffSec: 0 }); // steady horn, whatever an earlier check left in the shared config
m.globalConfig.hornOutput = 'HORN'; m.signals.push({ id: 'HORN', direction: 'DO', label: 'horn' });
(m as any).raiseFault('A1', 'WARNING', 'one', 'W-TEST-01'); scan(2); assert.equal(m.getSnapshot().horn.on, true);
cmd('SilenceHorn'); scan(2); assert.equal(m.getSnapshot().horn.silenced, true); assert.equal(m.getSnapshot().horn.on, false);
(m as any).raiseFault('A1', 'WARNING', 'two', 'W-TEST-02'); scan(1); assert.equal(m.getSnapshot().horn.silenced, false, 'new fault re-arms');
cmd('ResetFaults'); scan(2); assert.equal(m.getSnapshot().horn.on, false, 'no active faults: no horn');

// ── scale fault: invalid past the delay latches; reset while still invalid re-raises; valid + reset clears ──
reset(); scaleValid = false; scan(15); assert.ok(!active('E-SC-01'), 'inside the delay: no fault');
scan(10); assert.ok(active('E-SC-01'), 'invalid past the delay');
cmd('ResetFaults'); scan(1); assert.ok(active('E-SC-01'), 'still invalid: raised again');
scaleValid = true; scan(2); assert.ok(active('E-SC-01'), 'latched until reset'); cmd('ResetFaults'); scan(2); assert.ok(!active('E-SC-01'));
delete m.scales.SC; m.equipment.get('MX').config.scaleId = 'NOPE'; scan(40); assert.ok(!active('E-SC-01'), 'no reading at all is not a fault');

// ── zero tolerance at batch start: either side, fault + wait ──
reset(); queue(); run(); weight = 50; scan(3);
assert.ok(active('E-BA-05'), 'mixer off zero (above)'); assert.match(m.getSnapshot().queueControl.waiting, /mixer not empty/); assert.equal(m.activeBatch, null);
cmd('ResetFaults'); weight = -20; scan(3);
assert.ok(active('E-BA-05'), 'mixer off zero (below)'); assert.match(m.getSnapshot().queueControl.waiting, /zero it/); assert.equal(m.activeBatch, null);
weight = 0; scan(3); assert.equal(m.activeBatch?.id, m.queue[0].id, 'starts by itself once the scale is back at zero');
cmd('ResetFaults');

// ── mixer over capacity while dosing: stop the feeder, pause, fault; Reset never resumes ──
reset(); m.equipment.get('MX').config.capacity = 100; queue(); run();
for (let i = 0; i < 200 && m.activeBatch?.dosingSteps?.[0]?.state !== 'feeding'; i++) scan();
assert.equal(m.activeBatch.dosingSteps[0].state, 'feeding'); weight = 150; scan(2);
assert.ok(active('E-BA-04')); assert.ok(['PAUSING', 'PAUSED'].includes(m.activeBatch.state)); assert.match(m.activeBatch.faultReason, /over capacity/);
scan(5); assert.equal(m.activeBatch.state, 'PAUSED');
cmd('ResetFaults'); scan(5); assert.equal(m.activeBatch.state, 'PAUSED', 'reset does not resume the batch');
assert.ok(!active('E-BA-04'));

// ── bus health: a lone glitch is ignored, a chattering or dead bus trips once, the fault latches until a steady bus ──
const checkRack = m.checkRack; m.checkRack = async () => { m.rackCheckDue = false; }; // the card check has its own section below
reset(); Object.assign(m.omronConfig, { couplerType: 'NX-ECC', rackVerified: true }); m.dtMs = 20; m.lastDaemonStartUs = null;
const bus = (healthy: boolean, n = 1) => { for (let i = 0; i < n; i++) m.updateBusHealth({ healthy, daemonStartUs: 1, atUs: 0, inputs: {}, rotation: {} }); };
const busFaults = () => m.faults.filter((f: any) => f.code === 'E-OM-02').length;
bus(true, 5); bus(false); bus(true, 100); assert.equal(busFaults(), 0, 'one bad sample');
for (let i = 0; i < 1000; i++) bus(i % 2 === 0);
assert.ok(active('E-OM-02') && busFaults() === 1, 'chattering bus: one fault, not hundreds');
const clear = (code: string) => cmd('ClearFault', m.faults.find((f: any) => f.code === code && f.active).id);
bus(true, 50); assert.equal(clear('E-OM-02').accepted, false, '1 s healthy is not enough'); cmd('ResetFaults'); assert.ok(active('E-OM-02'));
bus(true, 60); assert.ok(active('E-OM-02'), 'latched: it does not clear itself');
assert.equal(clear('E-OM-02').accepted, true); assert.ok(!active('E-OM-02'));
bus(false, 9); assert.ok(!active('E-OM-02')); bus(false); assert.ok(active('E-OM-02'), 'trips after 200 ms bad');

// ── the fault list sent to the screens is limited; active faults are never dropped ──
reset(); (m as any).raiseFault('A1', 'WARNING', 'keep', 'W-KEEP');
for (let i = 0; i < 300; i++) { (m as any).raiseFault('A1', 'WARNING', 'x', `W-X-${i}`); (m as any).clearFault(`W-X-${i}`); }
assert.equal(m.faults.length, 200); assert.ok(active('W-KEEP'));

// ── entries the daemon could not register: one fault naming them, inputs read off, cleared once they are back ──
reset(); Object.assign(m.omronConfig, { couplerType: 'NX-ECC', rackVerified: true }); m.dtMs = 20; m.lastDaemonStartUs = null;
m.signals.push({ id: 'I:02.00', direction: 'DI', label: 'x' }); m.ioInputs['I:02.00'] = true;
const daemon = (missing: string[]) => ({ healthy: true, daemonStartUs: 1, atUs: 0, inputs: {}, rotation: {}, missing });
m.updateBusHealth(daemon(['I:02.00'])); m.readRealInputs(daemon(['I:02.00']));
assert.ok(active('E-OM-03')); assert.match(m.faults.find((f: any) => f.code === 'E-OM-03').message, /I:02\.00/);
assert.equal(m.ioInputs['I:02.00'], false, 'a missing input is not held at its old value');
m.updateBusHealth(null); assert.ok(active('E-OM-03'), 'no daemon data: nothing proves they are back');
m.updateBusHealth(daemon([])); assert.ok(!active('E-OM-03'));

// ── a bus read answers later; nothing else may use the coupler or edit the config until it has ──
reset(); m.omronConfig.couplerType = 'none';
const probe = () => cmd('ReadOmronRack', undefined, { probe: true });
const first: any = probe(); assert.ok(first.later);
assert.match((probe() as any).reason, /rack is being read/i);
first.later.then(async () => {
  assert.equal(m.guardConfigEdit(), null, 'free again once it has answered');
  await reconnect();
  console.log('fault checks passed');
}).catch((e: unknown) => { console.error(e); process.exit(1); });

// ── a card pulled, then the coupler power cycled: the cards are read, and the rack fault stays after the bus is back ──
async function reconnect() {
  // fake `ethercat` CLI: the coupler still lists I/O data for slot 2, but only slot 1 has a unit
  let restarts = 0;
  require('child_process').execFile = (c: string, args: string[], _o: unknown, done: (e: null, out: string, err: string) => void) => {
    if (c === 'sudo' && args.includes('feedmill-io-daemon.service')) restarts++;
    const out = args[0] === 'master' ? 'Phase: Operation\nLink: UP\n'
      : args[0] === 'slaves' ? (args.includes('-v') ? 'Product code: 0x000000a7\n' : '0  0:0  PREOP  E  NX-ECC203\n')
      : args[0] === 'pdos' ? 'RxPDO 0x1600\n PDO entry 0x7000:01, 16 bit\nTxPDO 0x1a00\n PDO entry 0x6020:01, 16 bit\n'
      : args.includes('0xf050') && args[args.length - 1] === '1' ? '0x00135256 1266262\n' : '0x00 0\n';
    setImmediate(() => done(null, out, ''));
  };
  reset(); m.checkRack = checkRack; m.dtMs = 100; m.busTripped = false; m.busBadMs = m.busGoodMs = 0; m.lastDaemonStartUs = null;
  Object.assign(m.omronConfig, { couplerType: 'NX-ECC', rackVerified: true,
    cards: [{ slot: 1, model: 'NX-OD5256', status: 'ok' }, { slot: 2, model: 'NX-ID5442', status: 'ok' }],
    discoveredRack: { productId: 0xa7, inputEntries: [], outputEntries: [{ index: 0x7000, subindex: 1, bits: 16, dir: 'output' }] } });
  m.signals.push({ id: 'O:01.00', direction: 'DO', label: 'out' });
  const sent = () => /output O:01\.00 (\d)/.exec(require('fs').readFileSync(process.env.FEEDMILL_IO_COMMAND_PATH, 'utf8'))?.[1];
  m.ioOutputs['O:01.00'] = true;
  const read = async () => { while (m.rackChecking) await new Promise(r => setImmediate(r)); };
  const rackFault = () => m.faults.find((f: any) => f.code === 'E-OM-01' && f.active);
  // the coupler never reaches OP: the missing card is named while the bus is still down
  bus(false, 5); assert.equal(m.guardConfigEdit(), null, 'the rack can still be saved during the read');
  await read(); bus(false);
  assert.ok(active('E-OM-02') && active('E-OM-01'));
  assert.match(rackFault().message, /Slot 2: expected NX-ID5442, got empty/);
  m.computeOutputs(); assert.equal(sent(), '0', 'outputs held off on a rack mismatch');
  // the daemon runs but the coupler stays out of OP: after 10 s the daemon is restarted (its unit rescans), once a minute at most
  assert.equal(restarts, 0);
  for (const [ms, want] of [[11_000, 1], [11_000, 1], [61_000, 2]] as const) {
    m.clockMs += ms; m.rackWaitMs = 0; bus(false); await read();
    assert.equal(restarts, want, `restarts after +${ms} ms`);
  }
  assert.ok(m.faults.some((f: any) => f.code === 'W-OM-04'));
  // the bus comes back: the comm fault can be cleared only once the cards have been read again, the rack fault cannot
  const clear = (code: string) => cmd('ClearFault', m.faults.find((f: any) => f.code === code && f.active).id).accepted;
  const id = rackFault().id;
  bus(true, 25); assert.equal(clear('E-OM-02'), false, 'not until read after reconnecting');
  bus(true, 40); await read(); bus(true);
  assert.equal(clear('E-OM-02'), true);
  assert.equal(clear('E-OM-01'), false, 'the card is still missing');
  cmd('ResetFaults'); bus(true);
  assert.equal(rackFault().id, id, 'the same latched fault, not a new one');
  // solved: the fault stays until the operator clears it
  m.omronConfig.cards = [{ slot: 1, model: 'NX-OD5256', status: 'ok' }]; bus(true, 5);
  assert.ok(active('E-OM-01') && !active('E-OM-02'));
  m.computeOutputs(); assert.equal(sent(), '1', 'outputs back once the cards match');
  cmd('ResetFaults'); bus(true); assert.ok(!active('E-OM-01'));
  m.rackCheckDue = true; m.computeOutputs(); assert.equal(sent(), '0', 'held until the cards are read on a new connection');
}
