const fs = require('node:fs');

// Reads the resource table of a Windows PE file without loading the file into memory. Chrome's
// Windows installer keeps the browser as a 7z archive in its resources, so this is how the
// archive is found without running the installer.

function readAt(fd, offset, length) {
  const buf = Buffer.alloc(length);
  const read = fs.readSync(fd, buf, 0, length, offset);
  if (read !== length) throw new Error('the installer file is truncated');
  return buf;
}

function readName(fd, base, value) {
  // The high bit marks a string name; otherwise the entry is a numeric id.
  if (!(value & 0x80000000)) return value;
  const at = base + (value & 0x7fffffff);
  const length = readAt(fd, at, 2).readUInt16LE(0);
  return readAt(fd, at + 2, length * 2).toString('utf16le');
}

function listResources(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const dos = readAt(fd, 0, 64);
    if (dos.toString('latin1', 0, 2) !== 'MZ') throw new Error('not a Windows executable');
    const peOffset = dos.readUInt32LE(0x3c);
    const header = readAt(fd, peOffset, 24);
    if (header.toString('latin1', 0, 4) !== 'PE\0\0') throw new Error('not a Windows executable');
    const sectionCount = header.readUInt16LE(6);
    const optionalSize = header.readUInt16LE(20);
    const optionalOffset = peOffset + 24;
    const optional = readAt(fd, optionalOffset, optionalSize);
    const magic = optional.readUInt16LE(0);
    const dirsAt = magic === 0x20b ? 112 : 96;
    const resourceRva = optional.readUInt32LE(dirsAt + 2 * 8);
    if (!resourceRva) return [];

    const sections = [];
    const table = readAt(fd, optionalOffset + optionalSize, sectionCount * 40);
    for (let i = 0; i < sectionCount; i++) {
      const at = i * 40;
      sections.push({
        virtualSize: table.readUInt32LE(at + 8),
        virtualAddress: table.readUInt32LE(at + 12),
        rawSize: table.readUInt32LE(at + 16),
        rawOffset: table.readUInt32LE(at + 20),
      });
    }
    const toOffset = (rva) => {
      const section = sections.find((s) => rva >= s.virtualAddress
        && rva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize));
      if (!section) throw new Error('the installer resource table points outside its sections');
      return rva - section.virtualAddress + section.rawOffset;
    };

    const base = toOffset(resourceRva);
    const found = [];
    const walk = (dirOffset, depth, trail) => {
      if (depth > 2) return;
      const dir = readAt(fd, dirOffset, 16);
      const count = dir.readUInt16LE(12) + dir.readUInt16LE(14);
      const entries = readAt(fd, dirOffset + 16, count * 8);
      for (let i = 0; i < count; i++) {
        const name = readName(fd, base, entries.readUInt32LE(i * 8));
        const target = entries.readUInt32LE(i * 8 + 4);
        const path = [...trail, name];
        if (target & 0x80000000) {
          walk(base + (target & 0x7fffffff), depth + 1, path);
        } else {
          const data = readAt(fd, base + target, 8);
          found.push({
            type: path[0],
            name: path[1],
            offset: toOffset(data.readUInt32LE(0)),
            size: data.readUInt32LE(4),
          });
        }
      }
    };
    walk(base, 0, []);
    return found;
  } finally {
    fs.closeSync(fd);
  }
}

// Copies one resource to its own file by streaming, so a 500 MB payload never sits in memory.
async function extractResource(file, resource, dest) {
  await new Promise((resolve, reject) => {
    const input = fs.createReadStream(file, { start: resource.offset, end: resource.offset + resource.size - 1 });
    const output = fs.createWriteStream(dest);
    input.on('error', reject);
    output.on('error', reject);
    output.on('finish', resolve);
    input.pipe(output);
  });
  return dest;
}

module.exports = { listResources, extractResource };
