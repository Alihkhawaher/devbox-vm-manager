'use strict';
/*
 * The Windows 11 profile of appliance VMs (lib/appliance.js PROFILES): its
 * defaults, the QEMU command line, the setup files, and telling a guest restart
 * from a power-off. Nothing here runs QEMU; the install itself was done by hand
 * (README "Windows 11").
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const st = require('../lib/state');
const tasks = require('../lib/tasks');
const platform = require('../lib/platform');
const appliance = require('../lib/appliance');
const vm = require('../lib/vm');
const { useTempRoot, resetConfig, rm } = require('./helpers');

function withRoot(fn) {
  const root = useTempRoot('win11');
  tasks._reset();
  st.loadState();
  return Promise.resolve().then(() => fn(root)).finally(() => { tasks._reset(); resetConfig(); rm(root); });
}
const win = (more) => st.newVmRecord({ kind: 'appliance', appliance: Object.assign({ profile: 'windows11', bus: 'sata', vga: 'std', media: 'iso' }, more) });

test('windows11: the run settings under WHPX and TCG; no profile = the probe as before', async () => {
  const w = await vm.runSetting(win(), 'whpx');
  assert.equal(w.machine, 'q35,pic=off');
  assert.equal(w.cpu, appliance.PROFILES.windows11.cpu);
  const t = await vm.runSetting(win(), 'tcg');
  assert.equal(t.machine, 'q35', 'pic=off is for WHPX');
  assert.equal(await vm.runSetting(st.newVmRecord({ kind: 'appliance', appliance: {} }), 'tcg'), null);
  const base = { name: 'w', disk: 'd', drives: [], mem: 4096, cpus: 4, netdev: 'user,id=n0', mac: 'm', monitor: { host: '127.0.0.2', port: 1 }, serial: { host: '127.0.0.2', port: 2 } };
  const line = vm.qemuArgs(Object.assign({}, base, { accel: 'whpx', accelOpts: w.accelOpts, cpuModel: w.cpu, machine: w.machine, nic: 'e1000e' })).join(' ');
  assert.match(line, /-machine q35,pic=off -accel whpx -accel tcg/);
  assert.match(line, /-device e1000e,netdev=n0/);
  assert.doesNotMatch(line, /kernel-irqchip/);
  const tcg = vm.qemuArgs(Object.assign({}, base, { accel: 'tcg', cpuModel: t.cpu })).join(' ');
  assert.ok(tcg.lastIndexOf('-cpu ' + t.cpu) > tcg.indexOf('-cpu max'), 'the last -cpu counts');
  assert.match(tcg, /-device virtio-net-pci,netdev=n0/, 'virtio stays the default');
});

test('windows11: the setup files are a USB stick only while the ISO is attached', () => {
  const o = { disk: 'D:/d/w.qcow2', media: 'D:/d/w.iso', setupFiles: 'D:/d/w-setup', display: { host: '127.0.0.2', port: 5901 } };
  assert.match(appliance.qemuArgs(win(), o).extra.join(' '), /file=fat:rw:D:\/d\/w-setup -device usb-storage,bus=xhci\.0,drive=setup0/);
  assert.doesNotMatch(appliance.qemuArgs(win({ media: 'disk' }), o).extra.join(' '), /usb-storage/);
});

test('guestRestarted: a restart, a power-off, a quit, a running guest', () => {
  const up = 'runstate_set current_run_state 6 (prelaunch) new_state 9 (running)\r\n';
  const down = 'runstate_set current_run_state 9 (running) new_state 11 (shutdown)\r\n';
  assert.equal(appliance.guestRestarted(up + down), true);
  assert.equal(appliance.guestRestarted(up + 'qemu_system_shutdown_request reason=6\r\n' + down), false);
  assert.equal(appliance.guestRestarted(up), false);
  assert.equal(appliance.guestRestarted(''), false);
});

test('validateCreate: profile defaults, what is given wins, setup files are checked', { skip: !platform.findTool('qemu-img') && 'no QEMU here' }, () => withRoot(async (root) => {
  const iso = path.join(root, 'w.iso');
  fs.writeFileSync(iso, 'x');
  const a = await appliance.validateCreate({ name: 'w1', source: iso, profile: 'windows11' });
  assert.deepEqual([a.firmware, a.bus, a.vga, a.diskGB, a.profile], ['uefi', 'sata', 'std', 64, 'windows11']);
  const b = await appliance.validateCreate({ name: 'w2', source: iso, profile: 'windows11', cpus: 1, diskGB: 80 });
  assert.deepEqual([b.cpus, b.diskGB], [1, 80]);
  await assert.rejects(appliance.validateCreate({ name: 'w3', source: iso, profile: 'windows95' }), /profile must be/);
  await assert.rejects(appliance.validateCreate({ name: 'w4', source: iso, setupFiles: root }), /goes with a profile/);
  await assert.rejects(appliance.validateCreate({ name: 'w5', source: iso, profile: 'windows11', setupFiles: root }), /no autounattend\.xml/);
  fs.writeFileSync(path.join(root, 'autounattend.xml'), '<unattend/>');
  const c = await appliance.validateCreate({ name: 'w6', source: iso, profile: 'windows11', setupFiles: root });
  assert.equal(c.setupFiles, root);
}));

test('state: the profile survives a save and an unknown one is dropped', () => {
  assert.equal(st.cleanAppliance({ profile: 'windows11' }).profile, 'windows11');
  assert.equal(st.cleanAppliance({ profile: 'x' }).profile, null);
  assert.equal(st.cleanAppliance({}).profile, null);
});
