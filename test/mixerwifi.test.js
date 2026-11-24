// Mixer on a building's Wi-Fi: find it by an address a person types (when the network doesn't
// pass the broadcast search), remember where it was found, and only from the booth Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { XR18Simulator } from '../src/simulator/xr18-sim.js';
import { Bridge } from '../src/bridge.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(50);
  }
  return false;
}

async function rig(t, settings) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const sim = await new XR18Simulator({ port }).start();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mix-wifi-'));
  if (settings) fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings));
  // mixerHost 'auto': it has to search. The simulator only answers on 127.0.0.1, which the
  // broadcast search never reaches, just like a school network that drops broadcasts.
  const bridge = new Bridge({
    mixerHost: 'auto', mixerPort: port, httpPort: 0, walkinFadeSeconds: 1, dataDir,
    keepAwake: false, pin: false, trustLocalhost: true, protectedBuses: null,
  });
  bridge.start(); // keeps searching until it finds a mixer, so don't wait for it
  await wait(200);
  t.after(() => {
    bridge.stop();
    sim.stop();
  });
  return { bridge, sim, dataDir };
}

test('a typed mixer address is tried and connects; bad addresses are refused', async (t) => {
  const { bridge, dataDir } = await rig(t);
  await wait(500);
  assert.equal(bridge.status.connected, false, 'not found by broadcast');

  bridge.handleCommand({ type: 'tryMixerAddress', host: 'school wifi' });
  bridge.handleCommand({ type: 'tryMixerAddress', host: '10.0.0.255' });
  bridge.handleCommand({ type: 'tryMixerAddress', host: '300.1.1.1' });
  assert.equal(bridge.alerts.filter((a) => /isn't a mixer address/.test(a.message)).length, 3);

  bridge.handleCommand({ type: 'tryMixerAddress', host: '127.0.0.1' }, { local: false });
  await wait(4000);
  assert.equal(bridge.status.connected, false, 'an iPad cannot point the Mac at another address');

  bridge.handleCommand({ type: 'tryMixerAddress', host: '127.0.0.1' });
  assert.ok(await until(() => bridge.status.connected), 'connects at the typed address');
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.deepEqual(saved.mixerHints, ['127.0.0.1']);
});

test('a remembered address is asked directly on the next start', async (t) => {
  const { bridge } = await rig(t, { mixerHints: ['127.0.0.1', '10.20.30.40'] });
  assert.ok(await until(() => bridge.status.connected), 'found without a broadcast');
});

test('mixer drops off and comes back at a new address: reconnects, Hands off keeps everything still', async (t) => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const simA = await new XR18Simulator({ port, host: '127.0.0.1' }).start();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mix-wifi-'));
  const bridge = new Bridge({
    mixerHost: 'auto', mixerPort: port, httpPort: 0, walkinFadeSeconds: 1, dataDir,
    keepAwake: false, pin: false, trustLocalhost: true, protectedBuses: null,
  });
  bridge.start();
  let simB = null;
  let aUp = true;
  t.after(() => {
    bridge.stop();
    if (aUp) simA.stop();
    simB?.stop();
  });
  bridge.handleCommand({ type: 'tryMixerAddress', host: '127.0.0.1' });
  assert.ok(await until(() => bridge.status.connected), 'connected on the mixer’s own Wi-Fi');

  bridge.handleCommand({ type: 'handsOff', on: true });
  await wait(200);
  // The REMOTE switch moves: the mixer's own Wi-Fi goes away.
  simA.stop();
  aUp = false;
  assert.ok(await until(() => !bridge.status.connected, 12000), 'notices the drop');

  // It comes back on the building network at a different address.
  simB = await new XR18Simulator({ port, host: '127.0.0.2' }).start();
  bridge.handleCommand({ type: 'tryMixerAddress', host: '127.0.0.2' });
  assert.ok(await until(() => bridge.status.connected && bridge.status.host === '127.0.0.2', 12000), 'reconnects at the new address');
  assert.equal(bridge.settings.handsOff, true, 'still in Hands off until a person turns it back on');
});
