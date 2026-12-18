// Windows K9 pilot: the glasses' HTTP file-transfer stage only.
// Interoperability reference (no vendor SDK code copied):
// https://github.com/FerSaiyan/Alternative-HeyCyan-App-and-SDK/blob/main/android/AGENTS.md
import {request} from 'node:http';
import {isIPv4} from 'node:net';
import {networkInterfaces} from 'node:os';
import {createInterface} from 'node:readline/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const INDEX = '/files/media.config';
const JPEG_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,118}\.jpe?g$/i;
const LIMIT = 24 * 1024 * 1024;
const isPrivate = (ip) => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(ip);
const ipNum = (ip) => ip.split('.').reduce((n, part) => (n << 8) | Number(part), 0);

export function validatePeer(peer, local, interfaces = networkInterfaces()) {
  if (!isPrivate(peer) || !isPrivate(local) || peer === local) throw new Error('Use the two distinct private IPv4 endpoints of the paired glasses link.');
  const all = Object.values(interfaces).flat().filter((entry) => entry && !entry.internal && entry.family === 'IPv4');
  const nic = all.find((entry) => entry.address === local);
  if (!nic || all.some((entry) => entry.address === peer) || !isIPv4(nic.netmask)) throw new Error('Local address is not assigned, or the peer is this laptop.');
  const mask = ipNum(nic.netmask);
  const network = ipNum(local) & mask;
  const remote = ipNum(peer);
  if (!mask || (remote & mask) !== network || remote === network || remote === (network | ~mask)) throw new Error('The glasses peer must be on the selected local link.');
  return {hostname:peer, localAddress:local, port:80};
}

export function getBytes(target, path, limit, deadline = 6000) {
  return new Promise((resolve, reject) => {
    const req = request({...target, method:'GET', path, agent:false}, (resp) => {
      if (resp.statusCode !== 200) {
        resp.destroy();
        reject(new Error('Glasses returned HTTP ' + resp.statusCode));
        return;
      }
      const length = Number(resp.headers['content-length']);
      if (Number.isFinite(length) && length > limit) {
        resp.destroy();
        reject(new Error('Transfer exceeds size limit'));
        return;
      }
      let bytes = 0;
      const chunks = [];
      resp.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > limit) {
          resp.destroy(new Error('Transfer exceeds size limit'));
        } else {
          chunks.push(chunk);
        }
      });
      resp.on('error', reject);
      resp.on('aborted', () => reject(new Error('Transfer was interrupted')));
      resp.on('end', () => {
        if (!resp.complete || (Number.isFinite(length) && bytes !== length)) reject(new Error('Incomplete response'));
        else resolve(Buffer.concat(chunks, bytes));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Glasses transfer timed out')), deadline);
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

export function jpegNames(manifest) {
  return new Set(manifest.toString('utf8').split(/\r?\n/).map((name) => name.trim()).filter((name) => JPEG_NAME.test(name)));
}

export function onlyNew(before, after) {
  const fresh = [...after].filter((name) => !before.has(name));
  if (fresh.length > 1) throw new Error('More than one new photo appeared. Start a fresh test to avoid copying the wrong photo.');
  return fresh[0] ?? null;
}

export function inspectImage(bytes) {
  const fail = () => { throw new Error('Expected a complete full-size JPEG, not a thumbnail'); };
  if (bytes.length < 20 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) fail();
  let i = 2;
  let image = null;
  while (i + 4 <= bytes.length) {
    if (bytes[i++] !== 0xff) return fail();
    while (bytes[i] === 0xff) i++;
    const mark = bytes[i++];
    if (i + 2 > bytes.length) return fail();
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length - 2) return fail();
    if ([0xc0,0xc1,0xc2].includes(mark)) {
      if (size < 11) return fail();
      const height = bytes.readUInt16BE(i+3);
      const width = bytes.readUInt16BE(i+5);
      if (Math.min(width,height) < 600 || width * height > 48_000_000) return fail();
      image = {width,height};
    }
    if (mark === 0xda) {
      if (!image || i + size >= bytes.length - 2) return fail();
      return image;
    }
    i += size;
  }
  return fail();
}

export async function importNewPhoto(target, before, fetchBytes = getBytes, tries = 8) {
  for (let attempt=0; attempt<tries; attempt++) {
    const name = onlyNew(before, jpegNames(await fetchBytes(target, INDEX, 192*1024)));
    if (name) {
      const data = await fetchBytes(target, '/files/' + encodeURIComponent(name), LIMIT, 15000);
      return {data, ...inspectImage(data)};
    }
    if (attempt + 1 < tries) await delay(850);
  }
  throw new Error('No new photo appeared in the glasses album.');
}

async function main() {
  const [peer, local, out, extra] = process.argv.slice(2);
  if (!peer || !local || !out || extra || !/\.jpe?g$/i.test(out)) {
    throw new Error('Usage: node heycyan-photo-probe.mjs <verified-glasses-ip> <windows-peer-link-ip> <new-output.jpg>');
  }
  if (!process.stdin.isTTY) throw new Error('A supervised capture in an interactive terminal is required.');
  const target = validatePeer(peer, local);
  const before = jpegNames(await getBytes(target, INDEX, 192*1024));
  const input = createInterface({input:process.stdin,output:process.stdout});
  try {
    const answer = await input.question('Point at a test page, take ONE photo, then type IMPORT to copy only that new image: ');
    if (answer.trim() !== 'IMPORT') return;
  } finally {
    input.close();
  }
  const photo = await importNewPhoto(target, before);
  await writeFile(out, photo.data, {flag:'wx'});
  console.log('Saved new glasses JPEG: ' + photo.width + ' x ' + photo.height + ' (' + photo.data.length + ' bytes). Check that the full page is legible.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
