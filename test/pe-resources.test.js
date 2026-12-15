const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listResources, extractResource } = require('../src/pe-resources');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pb-pe-'));

// A minimal PE32+ file with one .rsrc section holding BN/CHROME.7Z/1033 -> payload, the layout
// Chrome's mini_installer uses.
function buildPe(payload) {
  const RSRC_RVA = 0x1000;
  const RAW = 0x200;
  const rsrc = Buffer.alloc(0x200 + payload.length);
  const dir = (at, named, ids) => { rsrc.writeUInt16LE(named, at + 12); rsrc.writeUInt16LE(ids, at + 14); };
  const name = (at, text) => { rsrc.writeUInt16LE(text.length, at); rsrc.write(text, at + 2, 'utf16le'); };
  // Root (type) -> name -> language -> data entry.
  dir(0x00, 1, 0); rsrc.writeUInt32LE(0x80000000 + 0x100, 0x10); rsrc.writeUInt32LE(0x80000000 + 0x18, 0x14);
  dir(0x18, 1, 0); rsrc.writeUInt32LE(0x80000000 + 0x108, 0x28); rsrc.writeUInt32LE(0x80000000 + 0x30, 0x2c);
  dir(0x30, 0, 1); rsrc.writeUInt32LE(1033, 0x40); rsrc.writeUInt32LE(0x48, 0x44);
  rsrc.writeUInt32LE(RSRC_RVA + 0x200, 0x48); rsrc.writeUInt32LE(payload.length, 0x4c);
  name(0x100, 'BN');
  name(0x108, 'CHROME.7Z');
  payload.copy(rsrc, 0x200);

  const head = Buffer.alloc(RAW);
  head.write('MZ', 0, 'latin1');
  head.writeUInt32LE(0x40, 0x3c);
  head.write('PE\0\0', 0x40, 'latin1');
  head.writeUInt16LE(1, 0x40 + 6); // sections
  head.writeUInt16LE(240, 0x40 + 20); // optional header size
  const opt = 0x40 + 24;
  head.writeUInt16LE(0x20b, opt);
  head.writeUInt32LE(RSRC_RVA, opt + 112 + 16);
  head.writeUInt32LE(rsrc.length, opt + 112 + 20);
  const sec = opt + 240;
  head.write('.rsrc', sec, 'latin1');
  head.writeUInt32LE(rsrc.length, sec + 8);
  head.writeUInt32LE(RSRC_RVA, sec + 12);
  head.writeUInt32LE(rsrc.length, sec + 16);
  head.writeUInt32LE(RAW, sec + 20);
  return Buffer.concat([head, rsrc]);
}

test('finds a named resource and copies it out byte for byte', async () => {
  const dir = tmp();
  const payload = Buffer.from('7z\xbc\xaf\x27\x1c fake archive body', 'latin1');
  const file = path.join(dir, 'installer.exe');
  fs.writeFileSync(file, buildPe(payload));

  const resources = listResources(file);
  assert.equal(resources.length, 1);
  assert.equal(resources[0].type, 'BN');
  assert.equal(resources[0].name, 'CHROME.7Z');
  assert.equal(resources[0].size, payload.length);

  const out = path.join(dir, 'chrome.7z');
  await extractResource(file, resources[0], out);
  assert.deepEqual(fs.readFileSync(out), payload);
});

test('rejects files that are not Windows executables', () => {
  const dir = tmp();
  const file = path.join(dir, 'not.exe');
  fs.writeFileSync(file, Buffer.alloc(128));
  assert.throws(() => listResources(file), /not a Windows executable/);
});
