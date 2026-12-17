'use strict';

const search = document.getElementById('search');
const disconnect = document.getElementById('disconnect');
const status = document.getElementById('status');
let selected = null;
let generation = 0;
let retrying = false;
let activeLoss = null;
const chooser = document.getElementById('chooser');
const choices = document.getElementById('choices');
const history = document.getElementById('history');
const historyEmpty = document.getElementById('history-empty');
const bridge = window.k9DevicePanel;
const setStatus = (text) => { status.textContent = text; };
function paintHistory(rows) {
  history.replaceChildren();
  historyEmpty.hidden = rows.length > 0;
  for (const row of rows) {
    const li = document.createElement('li');
    li.textContent = row.name + ' · ' + row.firmware + ' · last connected ' +
      new Date(row.lastConnected).toLocaleString();
    history.append(li);
  }
}
async function record(version) {
  try { paintHistory(await bridge.record(version)); }
  catch { setStatus(status.textContent + ' History could not be saved.'); }
}
bridge?.onDevices(devices => {
  choices.replaceChildren();
  chooser.hidden = devices === null;
  if (devices === null) return;
  if (!devices.length) {
    const li = document.createElement('li');
    li.textContent = 'Searching for nearby glasses…';
    choices.append(li);
  }
  for (const device of devices) {
    const li = document.createElement('li');
    const option = document.createElement('button');
    option.type = 'button';
    option.textContent = device.name;
    option.addEventListener('click', () => bridge.choose(device.key));
    li.append(option);
    choices.append(li);
  }
});
document.getElementById('cancel').addEventListener('click', () => bridge?.choose(null));
document.getElementById('back').addEventListener('click', () => bridge?.close());
bridge?.history().then(paintHistory).catch(() => { historyEmpty.textContent = 'Connection history is unavailable.'; });
const uuid = (s) => `0000${s}-0000-1000-8000-00805f9b34fb`;
const serviceId = uuid('fea8');
const query = Uint8Array.of(77, 89, 4, 0, 1, 0, 8, 0, 24, 0);

async function identify(gatt) {
  const server = await gatt.connect();
  const service = await server.getPrimaryService(serviceId);
  const [rx, tx] = await Promise.all([service.getCharacteristic(uuid('fe10')), service.getCharacteristic(uuid('fe11'))]);
  let pending = [], timer, listener;
  try {
    const answer = new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 7000);
      listener = () => {
        const v = rx.value;
        if (!v || v.byteLength > 518) return;
        if (pending.length + v.byteLength > 1036) pending = [];
        pending.push(...new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        while (pending.length >= 6) {
          const len = pending[2] + (pending[3] << 8);
          if (pending[0] !== 77 || pending[1] !== 89 || len > 512) { pending=[]; return; }
          if (pending.length < len+6) return;
          const f = pending.splice(0,len+6);
          if (f[4] !== 1 || f[5] !== 0) continue;
          const i = f[6] === 8 && f[7] === 0 ? 8 : 6;
          const n = f[i+1];
          if (f[i] !== 18 || !n || n>78 || i+2+n>f.length) continue;
          const firmware = String.fromCharCode(...f.slice(i+2,i+2+n));
          if (/^MOY-[A-Za-z0-9.-]{3,70}$/.test(firmware)) resolve(firmware);
        }
      };
      rx.addEventListener('characteristicvaluechanged', listener);
    });
    await rx.startNotifications();
    await tx.writeValueWithoutResponse(query);
    const version = await answer;
    if (!version || !gatt.connected) throw Error('No firmware reply.');
    return version;
  } finally {
    clearTimeout(timer);
    if (listener) rx.removeEventListener('characteristicvaluechanged',listener);
    void rx.stopNotifications().catch(()=>{});
  }
}

function reset(message) {
  generation++;
  const current = selected;
  selected = null;
  retrying = false;
  if (current) {
    if (activeLoss) current.removeEventListener('gattserverdisconnected',activeLoss);
    try { current.gatt?.disconnect(); } catch { /* Link already down. */ }
  }
  activeLoss = null;
  search.disabled = !navigator.bluetooth;
  disconnect.disabled = true;
  setStatus(message);
}

async function connect() {
  if (search.disabled) return;
  search.disabled = true;
  const epoch = ++generation;
  setStatus('Select your glasses.');
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters:[{namePrefix:'V03'}, {namePrefix:'AG08'}, {services:[serviceId]}],
      optionalServices:[serviceId]
    });
    if (epoch !== generation) return;
    if (!device.gatt) throw Error('No Bluetooth data connection.');
    selected = device;
    setStatus('Verifying MoYoung Bluetooth control…');
    const version = await identify(device.gatt);
    if (epoch !== generation) return;
    setStatus('Connected. Firmware verified: '+version);
    void record(version);
    disconnect.disabled=false;
    activeLoss = async () => {
      if (retrying || epoch !== generation || selected !== device) return;
      retrying = true;
      setStatus('Bluetooth dropped. Reconnecting…');
      for (const delay of [1200, 2600, 5000]) {
        await new Promise(resolve => setTimeout(resolve,delay));
        if (epoch !== generation) return;
        try {
          const again = await identify(device.gatt);
          if (epoch !== generation) { device.gatt.disconnect(); return; }
          retrying=false;
          setStatus('Reconnected. Firmware verified: '+again);
          void record(again);
          return;
        } catch { if (epoch !== generation) return; try {device.gatt.disconnect()} catch {} }
      }
      if (epoch === generation) reset('Couldn’t reconnect. Wake the glasses and search again.');
    };
    device.addEventListener('gattserverdisconnected',activeLoss);
    if (!device.gatt.connected) void activeLoss();
  } catch (error) {
    if (epoch === generation) reset(error?.name === 'NotFoundError'
      ? 'No glasses selected. Wake them and try again.'
      : 'No MoYoung firmware reply. Disconnect the glasses from the phone and try again.');
  }
}

search.addEventListener('click', () => void connect());
disconnect.addEventListener('click', () => reset('Disconnected.'));
if (!bridge || !navigator.bluetooth) {
  reset('The local glasses connection is unavailable.');
  search.disabled = true;
}
