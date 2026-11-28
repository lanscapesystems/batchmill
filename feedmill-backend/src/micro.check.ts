// Behaviour check for micro dosing: micros dose onto their own conveyor scale while the majors dose into the mixer; the belt
// runs into the mixer only after both are finished. Run: MILL_DATA_DIR=<tmp dir> npm run check
import './testScan.js';
import assert from 'node:assert/strict';
import { Mill } from './mill.js';
import { loadBatchesJson, clearActiveBatch } from './db.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Fixture: B1 -> A1 -> MX (majors, mixer scale SC); B2 -> A2 -> MC (micros conveyor, belt scale SM) -> MX; MX -> FB.
const m: any = new Mill();
const mk = (id: string, type: string, config: Record<string, unknown>, mode = 'Auto') => ({
  id, name: id, equipmentType: type, class: type, mode, status: 'not_running', request: false, runCmd: false,
  feedback: false, config, faultTimerMs: 0, positionTimerMs: 0, startTimerMs: 0, stopTimerMs: 0,
});
const cmd = (action: string, targetId?: string, parameters?: Record<string, unknown>) =>
  m.processCommand({ requestId: 'x', action, targetId, parameters });
let w1 = 0, w2 = 0, microCoast = 0, beltValid = true, beltStable = true, wasA2 = false, mcRanEarly = false, mcRan = false;
const scan = (n = 1) => {
  for (let i = 0; i < n; i++) {
    m.scales.SC = { weight: w1, stable: true, valid: true, timestamp: Date.now() };
    m.scales.SM = { weight: w2, stable: beltStable, valid: beltValid, timestamp: Date.now() };
    m.scan();
    const a1 = m.equipment.get('A1'), a2 = m.equipment.get('A2'), mc = m.equipment.get('MC');
    if (a1.runCmd) w1 += 5;
    if (a2.runCmd) w2 += 1;
    if (wasA2 && !a2.runCmd) w2 += microCoast;
    wasA2 = a2.runCmd;
    if (mc.runCmd) {
      mcRan = true;
      const b = m.activeBatch;
      if (b && b.state === 'DOSING' && !b.unloading && b.dosingSteps.some((s: any) => s.state !== 'complete')) mcRanEarly = true;
      const mv = Math.min(w2, 4); w2 -= mv; w1 += mv; // the belt empties into the mixer
    }
    if (m.activeBatch?.state === 'DISCHARGING') w1 = Math.max(0, w1 - 20);
  }
};
const until = (pred: () => boolean, max = 2000) => { for (let i = 0; i < max && !pred(); i++) scan(); return pred(); };
const reset = (recipe: 'both' | 'micro' | 'major' = 'both') => {
  for (const b of loadBatchesJson()) clearActiveBatch(b.id);
  m.equipment.clear(); m.bins = []; m.connections = []; m.queue = []; m.activeBatch = null; m.scales = {}; m.faults = [];
  m.ioOverrides = {}; m.commissioningMode = false; m.queueHeld = true; delete m.globalConfig.estopInput;
  w1 = 0; w2 = 0; microCoast = 0; beltValid = true; beltStable = true; m.globalConfig.microInitialSettleSec = 0.2; wasA2 = false; mcRanEarly = false; mcRan = false;
  const bin = { freefall: 5, settleSec: 0.2, noProgressDelaySec: 0.5, toleranceLbs: 1.5 };
  m.equipment.set('MX', mk('MX', 'mixer', { scaleId: 'SC', capacity: 1000, cleanoutSec: 1 }));
  m.equipment.set('A1', mk('A1', 'auger', { startDelay: 0, stopDelay: 0 }));
  m.equipment.set('A2', mk('A2', 'auger', { startDelay: 0, stopDelay: 0 }));
  m.equipment.set('MC', mk('MC', 'micro_drag', { scaleId: 'SM', startDelay: 0, stopDelay: 0, zeroToleranceLbs: 2, unloadMinSec: 1, failedToEmptySec: 30, capacityLbs: 100 }));
  m.equipment.set('B1', mk('B1', 'bin', bin));
  m.equipment.set('B2', mk('B2', 'bin', { ...bin, freefall: 1 }));
  m.equipment.set('FB', mk('FB', 'finished_bin', {}));
  m.bins = [{ id: 'B1', name: 'B1', ingredientId: 'I1', balance: 1000, capacity: 5000, unit: 'lbs', type: 'ingredient' },
            { id: 'B2', name: 'B2', ingredientId: 'I2', balance: 500, capacity: 5000, unit: 'lbs', type: 'ingredient' },
            { id: 'FB', name: 'FB', ingredientId: null, balance: 0, capacity: 66000, unit: 'lbs', type: 'finished' }];
  m.ingredients = [{ id: 'I1', name: 'Corn', category: 'MAIN', unit: 'lbs' }, { id: 'I2', name: 'Vitamin', category: 'MICRO', unit: 'lbs' }];
  m.recipes = [{ id: 'R', name: 'Recipe', revision: 1, mixTime: 0.3,
    lines: recipe === 'micro' ? [] : [{ ingredientId: 'I1', target: 50, unit: 'lbs' }],
    microLines: recipe === 'major' ? [] : [{ ingredientId: 'I2', target: 10, unit: 'lbs' }] }];
  m.connections = [{ from: 'B1', fromPort: 'discharge', to: 'A1', toPort: 'inlet' }, { from: 'A1', fromPort: 'outlet', to: 'MX', toPort: 'inlet' },
                   { from: 'B2', fromPort: 'discharge', to: 'A2', toPort: 'inlet' }, { from: 'A2', fromPort: 'outlet', to: 'MC', toPort: 'feed' },
                   { from: 'MC', fromPort: 'discharge', to: 'MX', toPort: 'inlet' }, { from: 'MX', fromPort: 'discharge', to: 'FB', toPort: 'inlet' }];
};
const queue = () => cmd('QueueBatch', undefined, { recipeId: 'R', destination: 'FB', acknowledged: true });
const run = () => cmd('SetQueueHold', undefined, { held: false });
const done = () => until(() => m.activeBatch === null && ['COMPLETED', 'ABORTED', 'FAULTED'].includes(m.queue[0].state));
const step = (i: number) => m.activeBatch?.dosingSteps[i] ?? { state: 'none', actual: 0 };

// ── micro steps are tagged and ordered: majors first, micros after, the micro knows its conveyor ──
reset(); queue();
assert.deepEqual(m.queue[0].dosingSteps.map((s: any) => [s.ingredientId, !!s.micro, s.conveyorId]), [['I1', false, undefined], ['I2', true, 'MC']]);

// a bin whose auger feeds the micros conveyor shows up as a micro bin (no separate type to configure)
reset(); const snapBins = m.getSnapshot().bins; assert.equal(snapBins.find((b: any) => b.id === 'B2').type, 'micro_hopper'); assert.equal(snapBins.find((b: any) => b.id === 'B1').type, 'ingredient');
assert.equal(m.bins.find((b: any) => b.id === 'B2').type, 'ingredient', 'the stored type is untouched');

// ── both tracks dose at once; the belt waits for both, then runs into the mixer ──
reset(); queue(); run();
let both = false;
assert.ok(until(() => { const a1 = m.equipment.get('A1'), a2 = m.equipment.get('A2'); if (a1.runCmd && a2.runCmd) both = true; return m.activeBatch?.state === 'MIXING' || m.activeBatch?.state === 'DISCHARGING'; }));
assert.ok(both, 'micro auger ran while the major auger was still feeding');
assert.equal(mcRanEarly, false, 'the belt never ran before every major and micro was finished');
assert.ok(mcRan, 'the belt ran into the mixer');
assert.ok(w2 < 2, 'the belt is empty before mixing starts');
assert.ok(done(), 'batch completes');
assert.equal(m.queue[0].state, 'COMPLETED');
assert.ok(Math.abs(m.bins.find((b: any) => b.id === 'B2').balance - (500 - 10)) < 1.6, 'micro bin deducted');
assert.ok(m.bins.find((b: any) => b.id === 'B1').balance < 960, 'major bin deducted');
assert.ok(m.bins.find((b: any) => b.id === 'FB').balance > 55, 'destination got majors and micros');

// ── no micros: the belt never runs; micros only: unload as soon as they are done ──
reset('major'); queue(); run(); assert.ok(done()); assert.equal(mcRan, false, 'a recipe with no micros never runs the belt');
reset('micro'); queue(); run(); assert.ok(done()); assert.equal(mcRan, true); assert.equal(m.queue[0].state, 'COMPLETED');

// ── augers between the bin's feeder and the mixer are requested too; settling waits for all of them to stop ──
reset('major'); m.equipment.set('A3', mk('A3', 'auger', { startDelay: 0, stopDelay: 0.5 }));
m.connections = m.connections.map((c: any) => c.from === 'A1' ? { ...c, to: 'A3' } : c).concat({ from: 'A3', fromPort: 'outlet', to: 'MX', toPort: 'inlet' });
queue(); m.equipment.get('A3').mode = 'Off'; run(); scan(3);
assert.match(m.getSnapshot().queueControl.waiting, /A3 is not in Auto/); m.equipment.get('A3').mode = 'Auto';
assert.ok(until(() => m.equipment.get('A1').runCmd && m.equipment.get('A3').runCmd), 'feeder and the auger after it both run');
assert.ok(until(() => step(0).state === 'settling'));
assert.equal(m.equipment.get('A3').runCmd, false, 'nothing is still conveying while the scale settles');
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// ── gates between a bin and the scale ──
const gate = (id: string, extra: Record<string, unknown> = {}) => { const g: any = mk(id, 'gate', { openOutput: `${id}_O`, closeOutput: `${id}_C`, ...extra }); m.equipment.set(id, g); return g; };
const link = (from: string, to: string, fromPort = 'out1') => ({ from, fromPort, to, toPort: 'inlet' });
const splice = (from: string, to: string, ...via: any[]) => { m.connections = m.connections.filter((c: any) => !(c.from === from && c.to === to)).concat(via); };
const open = (id: string) => m.ioOutputs[`${id}_O`] === true && m.ioOutputs[`${id}_C`] === false;
const shut = (id: string) => m.ioOutputs[`${id}_O`] === false && m.ioOutputs[`${id}_C`] === true;
const running = (id: string) => m.equipment.get(id).runCmd;

// a gate fed by an auger moves first; the bin gate above the auger opens only once the auger runs, and is shut again after
reset('major'); const bg = gate('BG'); const dv = gate('DV', { closedLimitInput: 'DV_CL', positionTimeout: 5 });
m.equipment.get('B1').config.freefall = 10; // the auger runs on while the bin gate shuts: one more scan of material than without it
splice('B1', 'A1', link('B1', 'BG', 'discharge'), link('BG', 'A1'));
splice('A1', 'MX', link('A1', 'DV'), link('DV', 'FB', 'out1'), link('DV', 'MX', 'out2'));
queue(); assert.equal(m.queue[0].dosingSteps[0].augerId, 'A1', 'the auger below the gate meters the bin');
dv.mode = 'Off'; run(); scan(3); assert.match(m.getSnapshot().queueControl.waiting, /DV is not in Auto/); dv.mode = 'Auto';
m.ioInputs.DV_CL = false; scan(8); assert.ok(shut('DV') && shut('BG'), 'diverter driving, bin gate held shut'); assert.equal(running('A1'), false, 'auger waits for the diverter limit');
const binGateOpens = () => { assert.ok(until(() => open('BG') || running('A1'))); assert.ok(running('A1') && !open('BG'), 'auger first'); assert.ok(until(() => open('BG')), 'then the bin gate'); };
m.ioInputs.DV_CL = true; binGateOpens();
cmd('PauseBatch'); assert.ok(until(() => m.activeBatch?.state === 'PAUSED')); scan(); assert.ok(shut('BG'), 'bin gate shut on pause');
cmd('ResumeBatch'); binGateOpens();
assert.ok(until(() => step(0).state === 'settling')); scan(); assert.ok(shut('BG') && !bg.owner && !dv.owner, 'bin gate shut and both released');
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// a gate with no auger meters the bin itself: opens to feed, shuts at the cutoff, on pause and on an I/O fault
const gateFed = () => { reset('major'); gate('SG'); m.connections = [link('B1', 'SG', 'discharge'), link('SG', 'MX'), link('MX', 'FB', 'discharge')]; queue(); };
gateFed(); run(); assert.ok(until(() => open('SG')));
for (let i = 0; i < 500 && step(0).state !== 'settling'; i++) { if (open('SG')) w1 += 5; scan(); }
assert.equal(step(0).state, 'settling'); assert.ok(shut('SG'), 'shut at the cutoff');
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');
gateFed(); run(); assert.ok(until(() => open('SG'))); cmd('PauseBatch'); scan(); assert.ok(shut('SG'), 'shut on pause');
assert.ok(until(() => m.activeBatch?.state === 'PAUSED')); scan(3); assert.ok(shut('SG'), 'stays shut'); cmd('ResumeBatch'); assert.ok(until(() => open('SG')), 'resume reopens');
m.ioFaultShutdown('E-OM-02', 'test'); scan(); assert.ok(shut('SG'), 'shut on an I/O fault');
gateFed(); m.connections.push(link('SG', 'FB', 'out2')); run(); scan(3); assert.match(m.getSnapshot().queueControl.waiting, /SG meters B1/);

// a gate between a micro auger and the conveyor; a gate and an auger between the conveyor and the mixer
reset('micro'); gate('MG'); gate('UG'); m.equipment.set('A4', mk('A4', 'auger', { startDelay: 0, stopDelay: 0 }));
splice('A2', 'MC', link('A2', 'MG'), link('MG', 'MC'));
splice('MC', 'MX', link('MC', 'UG'), link('UG', 'A4'), link('A4', 'MX'));
queue(); assert.equal(m.queue[0].dosingSteps[0].conveyorId, 'MC'); run();
assert.ok(until(() => running('A2'))); assert.ok(open('MG'));
assert.ok(until(() => running('MC'))); assert.ok(open('UG') && running('A4'), 'unload route runs');
assert.ok(until(() => m.activeBatch?.state === 'MIXING')); assert.ok(!running('MC') && !running('A4') && shut('UG'), 'delivered once the route has stopped');
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// mixer outlet gate (double-coil): conveyor first, then the gate; shut again after the discharge
reset('major'); gate('OG'); m.equipment.set('A6', mk('A6', 'auger', { startDelay: 0.3, stopDelay: 0 }));
splice('MX', 'FB', link('MX', 'OG', 'discharge'), link('OG', 'A6'), link('A6', 'FB'));
queue(); run(); let opened = false;
assert.ok(until(() => {
  if (open('OG') && m.activeBatch?.state !== 'CLEAROUT' && m.activeBatch) { opened = true; assert.equal(m.activeBatch.state, 'DISCHARGING'); assert.ok(running('A6'), 'gate open only onto a running conveyor'); }
  return m.queue[0].state === 'COMPLETED';
}));
assert.ok(opened); scan(); assert.ok(shut('OG')); assert.equal(m.queue[0].state, 'COMPLETED');

// hammermill refill B6 -> SG -> A5 -> DG -> A7 -> HM -> HG -> RA -> RG -> BD: both sides run like the mixer fill
reset('major'); const hm: any = mk('HM', 'hammermill', { autoEnable: true, destination: 'BD', lowLevelInput: 'LO', highLevelInput: 'HI' });
hm.enabled = true; m.equipment.set('HM', hm);
for (const id of ['A5', 'A7', 'RA']) m.equipment.set(id, mk(id, 'auger', { startDelay: 0, stopDelay: 0 }));
for (const id of ['SG', 'HG']) { gate(id, { closedLimitInput: `${id}_CL`, positionTimeout: 5 }); m.ioInputs[`${id}_CL`] = true; }
m.equipment.get('RA').config.stopDelay = 0.3;
m.equipment.set('DG', mk('DG', 'gate', { openOutput: 'DG_O' }));
m.equipment.set('RG', mk('RG', 'gate', { openOutput: 'RG_O', openLimitInput: 'RG_OL', positionTimeout: 5 }));
m.equipment.set('B6', mk('B6', 'bin', {})); m.equipment.set('BD', mk('BD', 'bin', { lowLevelInput: 'LO', highLevelInput: 'HI' }));
m.connections = [link('B6', 'SG', 'discharge'), link('SG', 'A5'), link('A5', 'DG'), link('DG', 'A7'), link('A7', 'HM'),
  link('HM', 'HG'), link('HG', 'RA'), link('RA', 'RG'), link('RG', 'BD'), link('RG', 'FB', 'out2')];
const all = ['RA', 'HM', 'A7', 'A5'], steering = () => m.ioOutputs.DG_O === true && m.ioOutputs.RG_O === true;
m.ioInputs.LO = false; m.ioInputs.HI = false; m.ioInputs.RG_OL = false; scan(8);
assert.ok(steering(), 'auger-fed gates on both sides driven first'); assert.ok(!all.some(running) && shut('HG') && shut('SG'), 'everything waits for them');
m.ioInputs.RG_OL = true; const started: string[] = [];
assert.ok(until(() => { for (const id of ['RA', 'HG', 'HM', 'A7', 'A5', 'SG']) if (!started.includes(id) && (id.endsWith('G') ? open(id) : running(id))) started.push(id); return started.length === 6; }));
assert.deepEqual(started, ['RA', 'HG', 'HM', 'A7', 'A5', 'SG']);
m.ioInputs.HG_CL = false; m.ioInputs.SG_CL = false; m.ioInputs.LO = true; m.ioInputs.HI = true; scan(8);
assert.ok(shut('HG') && shut('SG') && all.every(running) && steering(), 'augers below the holding gates wait for them to shut');
m.ioInputs.HG_CL = true; m.ioInputs.SG_CL = true;
assert.ok(until(() => { if (!steering()) assert.ok(!all.some(running), 'auger-fed gates hold until every auger has stopped'); return !m.ioOutputs.DG_O && !m.ioOutputs.RG_O; }));
assert.ok(!all.some(running) && m.equipment.get('SG').owner === 'REFILL-HM' && !m.equipment.get('SG').request, 'idle but still locked while enabled');

// the destination list follows the flow path; it is locked until the mill is stopped
const hmSnap = () => m.getSnapshot().equipment.find((e: any) => e.id === 'HM');
assert.deepEqual(hmSnap().destinations, ['BD', 'FB'], 'every bin reached through gates and augers, not the source bin');
assert.equal(hmSnap().destinationLocked, true);
assert.match(cmd('SetHammermillDestination', 'HM', { destination: 'FB' }).reason, /Stop HM to change/);
assert.equal(cmd('SetHammermillEnabled', 'HM', { enabled: false }).accepted, true); scan(3);
assert.equal(hmSnap().destinationLocked, false);
assert.match(cmd('SetHammermillDestination', 'HM', { destination: 'B6' }).reason, /No flow path/);
assert.equal(cmd('SetHammermillDestination', 'HM', { destination: 'FB' }).accepted, true); assert.equal(hm.config.destination, 'FB');
hm.config.destination = 'BD';

// a mill cannot be enabled, nor a refill start, on equipment something else owns
const ra = m.equipment.get('RA'); ra.owner = '99';
assert.match(cmd('SetHammermillEnabled', 'HM', { enabled: true }).reason, /RA is in use by batch 99/);
assert.ok(!hm.enabled && m.faults.some((f: any) => f.code === 'E-HM-04' && f.active));
ra.owner = undefined; cmd('ResetFaults'); assert.equal(cmd('SetHammermillEnabled', 'HM', { enabled: true }).accepted, true);
ra.owner = '99'; m.ioInputs.LO = false; m.ioInputs.HI = false; scan(3);
assert.ok(m.faults.some((f: any) => f.code === 'E-HM-04' && f.active), 'refill faults instead of taking it');
assert.equal(ra.owner, '99'); assert.ok(!m.refills.has('HM') && !m.equipment.get('A5').request, 'no refill started');
ra.owner = undefined; m.abortRefills(); hm.enabled = false;

// the active batch reserves its whole route until it finishes, paused included, without locking the mode
reset('major'); m.equipment.set('A6', mk('A6', 'auger', { startDelay: 0, stopDelay: 0 }));
m.equipment.set('FB2', mk('FB2', 'finished_bin', {})); m.bins.push({ id: 'FB2', name: 'FB2', ingredientId: null, balance: 0, capacity: 66000, unit: 'lbs', type: 'finished' });
splice('MX', 'FB', link('MX', 'A6'), link('A6', 'FB'), link('MX', 'FB2'));
const mill: any = mk('HM', 'hammermill', { autoEnable: true }); m.equipment.set('HM', mill); m.connections.push(link('A6', 'HM'));
queue(); run(); assert.ok(until(() => running('A1'))); assert.ok(!m.equipment.get('A6').owner, 'not owned yet');
assert.match(cmd('SetHammermillEnabled', 'HM', { enabled: true }).reason, /A6 is reserved by batch/);
assert.match(cmd('SetEquipmentMode', 'A6', { mode: 'Off' }).reason, /Pause batch .* before switching A6 Off/, 'reserved, not yet owned');
assert.match(cmd('SetEquipmentMode', 'A1', { mode: 'Off' }).reason, /Pause batch/);
assert.match(cmd('SetEquipmentMode', 'A6', { mode: 'Hand' }).reason, /Pause batch .* before switching A6 to Hand/);
assert.equal(cmd('SetEquipmentMode', 'A6', { mode: 'Auto' }).accepted, true, 'Auto is always accepted');
cmd('PauseBatch'); assert.match(cmd('SetEquipmentMode', 'A1', { mode: 'Off' }).reason, /Pause batch/, 'still pausing');
assert.ok(until(() => m.activeBatch?.state === 'PAUSED'));
assert.match(cmd('SetHammermillEnabled', 'HM', { enabled: true }).reason, /A6 is reserved by batch/);
for (const mode of ['Off', 'Hand', 'Auto']) assert.equal(cmd('SetEquipmentMode', 'A6', { mode }).accepted, true, `paused: ${mode}`);
// a destination whose route something else owns is refused
assert.equal(cmd('SetBatchDestination', undefined, { destination: 'FB2' }).accepted, true);
assert.equal(cmd('SetHammermillEnabled', 'HM', { enabled: true }).accepted, true, 'the old route is free again'); cmd('SetHammermillEnabled', 'HM', { enabled: false });
m.equipment.get('A6').owner = 'REFILL-HM'; assert.match(cmd('SetBatchDestination', undefined, { destination: 'FB' }).reason, /A6 is locked by hammermill HM/);
assert.equal(m.activeBatch.destination, 'FB2'); m.equipment.get('A6').owner = undefined;
cmd('ResumeBatch'); assert.ok(done()); assert.equal(cmd('SetHammermillEnabled', 'HM', { enabled: true }).accepted, true, 'free once the batch is finished');

// an enabled mill reserves its route: a batch cannot take it even while the mill is idle
reset('major'); m.equipment.set('H1', mk('H1', 'hammermill', {})); m.connections.push(link('A1', 'H1'));
assert.equal(cmd('SetHammermillEnabled', 'H1', { enabled: true }).accepted, true); queue(); run(); scan(3);
assert.equal(m.activeBatch, null); assert.match(m.getSnapshot().queueControl.waiting, /A1 is locked by hammermill H1/);
assert.ok(m.faults.some((f: any) => f.code === 'E-BA-07' && f.active)); assert.equal(m.equipment.get('A1').owner, 'REFILL-H1', 'locked while idle');
const mode = (id: string, md: string) => cmd('SetEquipmentMode', id, { mode: md });
assert.match(mode('A1', 'Hand').reason, /locked by hammermill H1/);
for (const id of ['A1', 'H1']) assert.match(mode(id, 'Off').reason, /Disable H1 before/, `${id} cannot go Off while the mill is enabled`);
assert.match(mode('H1', 'Hand').reason, /Disable H1 before switching it to Hand/); assert.equal(mode('H1', 'Auto').accepted, true);
cmd('SetHammermillEnabled', 'H1', { enabled: false }); assert.equal(mode('H1', 'Off').accepted, true, 'disabled: Off is free'); m.connections.pop(); // (an auger with two outlets is only a test shortcut)
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// two mills F -> H -> C -> SA -> DV -> BD / BX: they share the discharge only while neither needs DV moved
reset('major'); m.abortRefills();
for (const n of ['1', '2']) {
  m.equipment.set(`H${n}`, mk(`H${n}`, 'hammermill', { autoEnable: true, destination: 'BD' }));
  for (const id of [`F${n}`, `C${n}`]) m.equipment.set(id, mk(id, 'auger', { startDelay: 0, stopDelay: 0 }));
}
m.equipment.set('SA', mk('SA', 'auger', { startDelay: 0, stopDelay: 0.3 })); gate('DV');
for (const id of ['BD', 'BX']) m.equipment.set(id, mk(id, 'bin', { lowLevelInput: `${id}_LO`, highLevelInput: `${id}_HI` }));
m.connections = [link('F1', 'H1'), link('F2', 'H2'), link('H1', 'C1'), link('H2', 'C2'), link('C1', 'SA'), link('C2', 'SA'), link('SA', 'DV'), link('DV', 'BD'), link('DV', 'BX', 'out2')];
for (const id of ['BD_LO', 'BD_HI', 'BX_LO', 'BX_HI']) m.ioInputs[id] = false;
const enable = (id: string, enabled = true) => cmd('SetHammermillEnabled', id, { enabled });
assert.equal(enable('H1').accepted, true);
assert.equal(cmd('SetHammermillDestination', 'H2', { destination: 'BX' }).accepted, true);
assert.match(enable('H2').reason, /DV is locked by hammermill H1/); cmd('ResetFaults');
assert.equal(cmd('SetHammermillDestination', 'H2', { destination: 'BD' }).accepted, true); assert.equal(enable('H2').accepted, true, 'same bin, same gate position');
const filling = (id: string) => m.refills.get(id)?.state === 'FILLING', mine = (n: string) => [`F${n}`, `H${n}`, `C${n}`];
const owned = (ids: string[], mill: string) => ids.forEach(id => assert.equal(m.equipment.get(id).owner, mill && `REFILL-${mill}`, `${id} locked by ${mill}`));
owned([...mine('1'), 'SA', 'DV'], 'H1'); owned(mine('2'), 'H2'); // locked from Enable, before any refill
assert.ok(until(() => filling('H1') && filling('H2'))); assert.ok(!m.faults.some((f: any) => f.code === 'E-HM-04' && f.active));
assert.ok([...mine('1'), ...mine('2'), 'SA'].every(running));
const off = (id: string) => cmd('SetEquipmentMode', id, { mode: 'Off' });
assert.equal(off('SA').accepted, false); assert.equal(off('H2').accepted, false);
enable('H1', false);
assert.match(off('SA').reason, /Disable H2 before/, 'shared: every mill using it has to be disabled');
assert.match(off('C1').reason, /Wait for H1 to finish stopping/);
assert.ok(until(() => { assert.ok([...mine('2'), 'SA'].every(running) && open('DV'), 'the other mill carries on'); return !m.refills.has('H1'); }));
assert.ok(!mine('1').some(running)); owned([...mine('2'), 'SA', 'DV'], 'H2'); mine('1').forEach(id => assert.ok(!m.equipment.get(id).owner));
assert.equal(enable('H1').accepted, true); owned(mine('1'), 'H1'); owned(['SA', 'DV'], 'H2'); assert.ok(until(() => filling('H1') && filling('H2')), 'joins again');
m.ioInputs.BD_LO = true; m.ioInputs.BD_HI = true; assert.ok(until(() => m.refills.size === 0));
assert.ok(![...mine('1'), ...mine('2'), 'SA'].some(running)); scan(3); owned(mine('1'), 'H1'); owned([...mine('2'), 'SA', 'DV'], 'H2'); // still enabled, still locked
enable('H2', false); owned([...mine('1'), 'SA', 'DV'], 'H1'); enable('H1', false); assert.ok([...m.equipment.values()].every((e: any) => !e.owner && !e.request));

// a gate a running batch will use refuses P1 / P2 until the batch is paused
reset('major'); gate('PG'); splice('MX', 'FB', link('MX', 'PG', 'discharge'), link('PG', 'FB'));
queue(); run(); assert.ok(until(() => running('A1')));
for (const mode of ['P1', 'P2']) assert.match(cmd('SetEquipmentMode', 'PG', { mode }).reason, /Pause batch .* before switching PG to P/);
cmd('PauseBatch'); assert.ok(until(() => m.activeBatch?.state === 'PAUSED')); assert.equal(cmd('SetEquipmentMode', 'PG', { mode: 'P1' }).accepted, true);

// a gate left Off but already on the needed outlet is accepted and never driven; changing a mode to Off stays refused
const offDv = (extra: Record<string, unknown> = {}) => {
  reset('major'); const g: any = gate('DV', extra); splice('A1', 'MX', link('A1', 'DV'), link('DV', 'FB'), link('DV', 'MX', 'out2'));
  g.mode = 'Off'; g.gatePosition = 'open'; delete m.ioOutputs.DV_O; delete m.ioOutputs.DV_C; queue(); run(); return g;
};
let og = offDv(); scan(3); assert.match(m.getSnapshot().queueControl.waiting, /DV is not in Auto/, 'Off on the wrong outlet');
og.gatePosition = 'closed'; assert.ok(until(() => running('A1'))); assert.ok(!m.ioOutputs.DV_O && !m.ioOutputs.DV_C);
assert.match(cmd('SetEquipmentMode', 'A1', { mode: 'Off' }).reason, /Pause batch/);
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED'); assert.equal(og.mode, 'Off');
// it moves away while in use: nothing can drive it back, so the batch pauses
m.ioInputs.DV_CL = true; og = offDv({ closedLimitInput: 'DV_CL' }); assert.ok(until(() => running('A1'))); m.ioInputs.DV_CL = false; scan(3);
assert.match(m.activeBatch.faultReason, /DV is Off and out of position/); assert.ok(['PAUSING', 'PAUSED'].includes(m.activeBatch.state));
// a gate that holds material back has to open and shut, so it cannot be left Off
reset('major'); const bin: any = gate('BG'); splice('B1', 'A1', link('B1', 'BG', 'discharge'), link('BG', 'A1'));
bin.mode = 'Off'; bin.gatePosition = 'open'; queue(); run(); scan(3); assert.match(m.getSnapshot().queueControl.waiting, /BG is not in Auto/);
// a single-coil valve with no limit switches reads P2 once it is Off
const spring: any = mk('SV', 'gate', { openOutput: 'SV_O' }, 'Off'); spring.gatePosition = 'open'; m.equipment.set('SV', spring); scan(); assert.equal(spring.gatePosition, 'closed');
// the hammermill refill accepts it the same way
reset('major'); m.abortRefills(); m.equipment.set('H9', mk('H9', 'hammermill', { autoEnable: true, destination: 'BD' }));
for (const id of ['F9', 'C9']) m.equipment.set(id, mk(id, 'auger', { startDelay: 0, stopDelay: 0 }));
const rg: any = gate('DV'); rg.mode = 'Off'; rg.gatePosition = 'closed';
m.equipment.set('BD', mk('BD', 'bin', { lowLevelInput: 'BD_LO', highLevelInput: 'BD_HI' })); m.ioInputs.BD_LO = false; m.ioInputs.BD_HI = false;
m.connections = [link('F9', 'H9'), link('H9', 'C9'), link('C9', 'DV'), link('DV', 'BD'), link('DV', 'FB', 'out2')];
assert.equal(cmd('SetHammermillEnabled', 'H9', { enabled: true }).accepted, true); scan(5); assert.ok(!m.refills.has('H9'), 'wrong outlet: no refill');
rg.gatePosition = 'open'; assert.ok(until(() => m.refills.get('H9')?.state === 'FILLING'));
cmd('SetHammermillEnabled', 'H9', { enabled: false }); assert.ok(until(() => !m.refills.size));

// Hand runs a hammermill whether it is enabled or not; E-stop and I/O faults still stop it
reset('major'); m.abortRefills(); const hh: any = mk('HH', 'hammermill', {}); hh.status = 'disabled'; hh.enabled = false; m.equipment.set('HH', hh);
const hmode = (md: string) => cmd('SetEquipmentMode', 'HH', { mode: md }), hen = (enabled: boolean) => cmd('SetHammermillEnabled', 'HH', { enabled });
assert.equal(hmode('Hand').accepted, true); scan(3); assert.ok(running('HH') && hh.status === 'running', 'runs while disabled');
assert.match(hen(true).reason, /out of Hand/); scan(2); assert.ok(!hh.enabled && running('HH'), 'a Hand run is not enabled over');
hmode('Auto'); scan(2); assert.ok(!running('HH')); assert.equal(hh.status, 'disabled');
assert.equal(hen(true).accepted, true); assert.match(hmode('Hand').reason, /Disable HH/, 'not selectable while enabled'); hen(false);
hmode('Hand'); scan(2); assert.equal(hmode('Off').accepted, true); scan(2); assert.ok(!running('HH'));
hmode('Hand'); scan(2); m.ioFaultShutdown('E-OM-02', 'test'); scan(2); assert.ok(!running('HH') && hh.mode === 'Off', 'an I/O fault stops it');
hmode('Hand'); scan(2); m.globalConfig.estopInput = 'ES'; m.ioInputs.ES = false; scan(2); assert.ok(!running('HH') && hh.mode === 'Off', 'so does the E-stop');
delete m.globalConfig.estopInput;

// the interlock works through a gate: stop delays nest and a trip drops what feeds it at once
const chain = () => {
  reset('major'); gate('IG'); m.equipment.set('A3', mk('A3', 'auger', { startDelay: 0, stopDelay: 0 }));
  m.equipment.get('A1').config.stopDelay = 0.5; splice('A1', 'MX', link('A1', 'IG'), link('IG', 'A3'), link('A3', 'MX'));
  queue(); run(); assert.ok(until(() => running('A1')));
};
chain(); cmd('PauseBatch'); scan(2); assert.ok(running('A1') && running('A3'), 'the lower auger waits for the one feeding it through the gate');
chain(); m.tripMotor(m.equipment.get('A3'), 'test', 'E-LD-01'); scan(); assert.equal(running('A1'), false, 'dropped at once, stop delay or not');

// a bin gate that fails to close cuts the auger below it; what is downstream stops through its own delays
reset('major'); gate('BG', { closedLimitInput: 'BG_CL', positionTimeout: 0.3 }); m.ioInputs.BG_CL = true;
m.equipment.set('A3', mk('A3', 'auger', { startDelay: 0, stopDelay: 0.5 })); m.equipment.get('A1').config.stopDelay = 2;
splice('B1', 'A1', link('B1', 'BG', 'discharge'), link('BG', 'A1')); splice('A1', 'MX', link('A1', 'A3'), link('A3', 'MX'));
queue(); run(); assert.ok(until(() => open('BG'))); m.ioInputs.BG_CL = false; cmd('PauseBatch');
assert.ok(until(() => m.equipment.get('BG').status === 'fault', 10)); assert.equal(running('A1'), false, 'run command cut, no stop delay'); assert.ok(running('A3'));
assert.ok(until(() => !running('A3'), 10), 'downstream stops through its own delay'); scan(20); assert.equal(running('A1'), false, 'stays down while the gate is faulted');

// stopping a batch: the holding gate shuts first, then the augers stop, then the single-coil gate they feed shuts
const stopOrder = (id: string, auger: string, trigger: () => void, steer = () => running(auger)) => {
  assert.ok(until(() => open(id))); m.ioInputs[`${id}_CL`] = false; trigger(); scan(3);
  assert.ok(shut(id) && running(auger) && steer(), 'auger runs until the gate is shut');
  m.ioInputs[`${id}_CL`] = true;
  assert.ok(until(() => { if (!steer()) assert.ok(!running(auger), 'auger-fed gate holds while its auger runs'); return !running(auger) && !steer(); }));
};
const binGated = () => {
  reset('major'); gate('BG', { closedLimitInput: 'BG_CL', positionTimeout: 5 }); m.ioInputs.BG_CL = true;
  m.equipment.set('DV', mk('DV', 'gate', { openOutput: 'DV_O' })); m.equipment.get('A1').config.stopDelay = 0.3;
  splice('B1', 'A1', link('B1', 'BG', 'discharge'), link('BG', 'A1')); splice('A1', 'MX', link('A1', 'DV'), link('DV', 'MX'));
  queue(); run();
};
const diverter = () => m.ioOutputs.DV_O === true;
binGated(); stopOrder('BG', 'A1', () => assert.equal(cmd('PauseBatch').accepted, true), diverter);
binGated(); stopOrder('BG', 'A1', () => assert.ok(until(() => step(0).state === 'cutoff')), diverter);
reset('major'); gate('OG', { closedLimitInput: 'OG_CL', positionTimeout: 5 }); m.ioInputs.OG_CL = true;
m.equipment.set('A6', mk('A6', 'auger', { startDelay: 0, stopDelay: 0.3 }));
splice('MX', 'FB', link('MX', 'OG', 'discharge'), link('OG', 'A6'), link('A6', 'FB'));
queue(); run(); stopOrder('OG', 'A6', () => assert.equal(cmd('PauseBatch').accepted, true));

// ── release gate ──
reset(); queue(); run(); w2 = 5; scan(3);
assert.match(m.getSnapshot().queueControl.waiting, /micros conveyor not empty/); w2 = 0;
beltValid = false; scan(3); assert.match(m.getSnapshot().queueControl.waiting, /micros scale invalid/); beltValid = true;
m.equipment.get('MC').mode = 'Hand'; scan(2); assert.match(m.getSnapshot().queueControl.waiting, /MC is not in Auto/); m.equipment.get('MC').mode = 'Auto';
delete m.equipment.get('MC').config.scaleId; scan(2); assert.match(m.getSnapshot().queueControl.waiting, /MC has no scale assigned/); m.equipment.get('MC').config.scaleId = 'SM';
const keep = m.connections; m.connections = keep.filter((c: any) => c.to !== 'MC'); scan(2);
assert.match(m.getSnapshot().queueControl.waiting, /a micro but A2 does not feed a micros conveyor/); m.connections = keep;
m.queue[0].dosingSteps[0].micro = undefined; m.queue[0].dosingSteps[1].micro = undefined; scan(2);
assert.match(m.getSnapshot().queueControl.waiting, /in the major list but A2 feeds the micros conveyor/);

// ── pause stops both tracks; Resume restarts both ──
reset(); queue(); run();
assert.ok(until(() => m.equipment.get('A1').runCmd && m.equipment.get('A2').runCmd));
assert.equal(cmd('PauseBatch').accepted, true); assert.ok(until(() => m.activeBatch?.state === 'PAUSED'));
assert.equal(m.equipment.get('A1').runCmd, false); assert.equal(m.equipment.get('A2').runCmd, false);
assert.equal(cmd('ResumeBatch').accepted, true);
assert.ok(until(() => m.equipment.get('A1').runCmd || m.equipment.get('A2').runCmd), 'both feeders come back');
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// ── micros scale lost mid-feed pauses the batch and stops the major feeder too ──
reset(); queue(); run();
assert.ok(until(() => step(1).state === 'feeding'));
beltValid = false; scan(3);
assert.equal(m.activeBatch.state === 'PAUSING' || m.activeBatch.state === 'PAUSED', true); assert.match(m.activeBatch.faultReason, /Micros scale invalid/);
assert.ok(until(() => m.activeBatch?.state === 'PAUSED')); assert.equal(m.equipment.get('A1').runCmd, false);
assert.equal(cmd('ResumeBatch').accepted, false, 'cannot resume without the micros scale'); beltValid = true; scan(); assert.equal(cmd('ResumeBatch').accepted, true);

// ── a tolerance hold on the micro track does not stop the majors; each is resolved on its own ──
reset(); microCoast = 6; queue(); run();
assert.ok(until(() => m.activeBatch?.tolHold !== undefined && m.activeBatch !== null), 'micro overshoots into the tolerance hold');
assert.equal(m.activeBatch.tolHold.stepIndex, 1);
assert.ok(until(() => step(0).state === 'complete'), 'the major track carried on while the micro waited');
assert.equal(step(1).state, 'hold'); assert.equal(m.activeBatch.state, 'DOSING'); assert.equal(mcRan, false, 'belt waits for the held micro');
assert.equal(cmd('ResolveTolerance', undefined, { choice: 'ignore' }).accepted, true);
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// ── over capacity on the belt stops the feeders ──
reset(); queue(); run(); m.equipment.get('MC').config.capacityLbs = 3;
assert.ok(until(() => m.activeBatch?.state === 'PAUSING' || m.activeBatch?.state === 'PAUSED'));
assert.match(m.activeBatch.faultReason, /over capacity/); assert.ok(m.faults.some((f: any) => f.code === 'E-BA-02' && f.active));

// ── a dosing problem on a micro step: Accept completes that micro step and the batch goes on ──
reset(); queue(); run();
assert.ok(until(() => step(1).state === 'feeding'));
m.equipment.get('B2').config.failedToAchieveSec = 0.3; // total feed time for the step
assert.ok(until(() => !!m.activeBatch?.dosingError), 'failed to achieve weight');
assert.equal(m.activeBatch.dosingError.stepIndex, 1);
assert.ok(until(() => m.activeBatch?.state === 'PAUSED'));
assert.equal(cmd('AcceptDosing').accepted, true);
assert.ok(done()); assert.equal(m.queue[0].state, 'COMPLETED');

// ── abort with micros on the belt: the belt is emptied into the mixer before the unload ──
reset(); queue(); run();
assert.ok(until(() => step(1).actual > 4 && step(0).actual > 4));
cmd('PauseBatch'); assert.ok(until(() => m.activeBatch?.state === 'PAUSED')); const mixerBefore = w1;
assert.equal(cmd('AbortBatch', undefined, { mode: 'unload' }).accepted, true);
assert.equal(m.activeBatch.state, 'DOSING'); assert.equal(m.activeBatch.unloading, true);
mcRan = false;
assert.ok(until(() => m.activeBatch?.state === 'ROUTE_PRECHECK' || m.activeBatch?.state === 'DISCHARGING'), 'belt unloaded, then the mixer unload');
assert.ok(mcRan, 'the belt ran'); assert.ok(w1 > mixerBefore || m.activeBatch.state === 'DISCHARGING');
assert.ok(done()); assert.equal(m.queue[0].state, 'ABORTED');

// ── shared VFD: one drive for several augers; the drive's output is the OR of the running augers; speed comes from the drive ──
reset();
m.sharedVfds = [{ id: 'VFD1', name: 'Micros VFD', runOutput: 'V_RUN', auxInput: 'V_AUX', analogSpeedOutput: 'V_AO', startDelay: 0.2, speedMinPct: 0, speedMaxPct: 100, speedMinLimit: 0, speedMaxLimit: 100 }];
m.equipment.get('A2').config.sharedVfdId = 'VFD1'; m.equipment.get('A2').config.runOutput = 'A2_RUN';
m.equipment.set('A3', mk('A3', 'auger', { startDelay: 0, stopDelay: 0, sharedVfdId: 'VFD1', runOutput: 'A3_RUN' }));
m.ioInputs.V_AUX = true;
m.equipment.get('A2').mode = 'Hand'; cmd('SetEquipmentSpeed', 'A2', { speed: 40 }); scan(6);
assert.equal(m.ioOutputs.V_RUN, true, 'VFD run output follows the auger on it'); assert.equal(m.ioOutputs.V_AO, 40, 'speed output is the drive\'s');
m.equipment.get('A2').mode = 'Off'; scan(3); assert.equal(m.ioOutputs.V_RUN, false, 'drops when no auger on it is running');
m.equipment.get('A2').mode = 'Hand'; m.ioInputs.V_AUX = false; scan(15);
assert.equal(m.equipment.get('A2').status, 'fault', 'the running auger faults on the VFD feedback timeout');
assert.notEqual(m.equipment.get('A3').status, 'fault', 'an idle auger on the same VFD does not');

// ── shared VFD commands: create / edit, I/O not shared with anything else, auger's own VFD I/O cleared, delete refused while in use ──
reset(); m.sharedVfds = [];
m.equipment.get('A1').config.analogSpeedOutput = 'OLD_AO'; m.equipment.get('A1').config.vfdRunOutput = 'OLD_RUN'; m.equipment.get('A1').config.masterVfd = true;
const cfgV = (p: Record<string, unknown>) => cmd('ConfigureSharedVfd', undefined, p);
assert.equal(cfgV({ name: 'Micros VFD', runOutput: 'V_RUN', auxInput: 'V_AUX', analogSpeedOutput: 'V_AO' }).accepted, true);
assert.equal(m.sharedVfds.length, 1); assert.equal(m.sharedVfds[0].startDelay, 0.7, 'PLC default start delay');
const vid = m.sharedVfds[0].id;
assert.match((cfgV({ name: 'Other', runOutput: 'V_RUN' }) as any).reason, /already used by Micros VFD/);
assert.match((cfgV({ name: 'Other', runOutput: 'OLD_RUN' }) as any).reason, /already used by A1/);
assert.equal(cfgV({ id: vid, name: 'Micros VFD', runOutput: 'V_RUN', auxInput: 'V_AUX', analogSpeedOutput: 'V_AO', startDelay: 1 }).accepted, true, 'editing keeps its own points');
assert.equal(m.sharedVfds[0].startDelay, 1);
assert.equal(cmd('UpdateEquipment', 'A1', { config: { sharedVfdId: 'NOPE' } }).accepted, false);
assert.equal(cmd('UpdateEquipment', 'A1', { config: { sharedVfdId: vid } }).accepted, true);
assert.equal(m.equipment.get('A1').config.analogSpeedOutput, undefined, 'the auger no longer has its own speed output');
assert.equal(m.equipment.get('A1').config.vfdRunOutput, undefined);
assert.equal(cmd('RemoveSharedVfd', vid).accepted, false, 'still used by A1');
cmd('UpdateEquipment', 'A1', { config: { sharedVfdId: '' } }); assert.equal(m.equipment.get('A1').config.sharedVfdId, undefined);
assert.equal(cmd('RemoveSharedVfd', vid).accepted, true); assert.equal(m.sharedVfds.length, 0);

// ── PLC motion rules: a micro waits for the belt scale to be still for the whole initial settle; unload ignores motion ──
reset('micro'); m.globalConfig.microInitialSettleSec = 1; queue(); run();
assert.ok(until(() => m.activeBatch?.state === 'DOSING'));
for (let i = 0; i < 40; i++) { beltStable = i % 5 !== 4; scan(); } // never still for 10 scans in a row
assert.equal(step(0).state, 'pending', 'motion restarts the initial settle');
beltStable = true; scan(5); assert.equal(step(0).state, 'pending'); scan(6); assert.notEqual(step(0).state, 'pending');
assert.ok(until(() => !!m.activeBatch?.microUnloading)); beltStable = false;
assert.ok(until(() => m.activeBatch?.state === 'MIXING'), 'the running belt empties while its scale reads in motion');

console.log('micro checks passed');
process.exit(0);
