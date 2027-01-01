'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) !== 0) {
      hash.update(chunk.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function validateArtifacts(dir, entries, forbidden = [], strict = false) {
  const errors = [];
  for (const { name, sha256 } of entries) {
    const file = path.join(dir, name);
    try {
      if (!fs.lstatSync(file).isFile()) {
        errors.push(`${name} is not a regular file`);
      } else if (sha256File(file) !== sha256) {
        errors.push(`${name} has an unexpected SHA-256`);
      }
    } catch (error) {
      if (error.code === 'ENOENT') errors.push(`${name} is missing`);
      else throw error;
    }
  }
  for (const name of forbidden) {
    try {
      fs.lstatSync(path.join(dir, name));
      errors.push(`${name} is a stale artifact`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (strict) {
    try {
      const known = new Set([...entries.map((entry) => entry.name), ...forbidden]);
      for (const name of fs.readdirSync(dir)) {
        if (!known.has(name)) errors.push(`${name} is unexpected`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return errors;
}

function tarName(name) {
  if (!name || name.startsWith('/') || name.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Unsafe tar path: ${name}`);
  }
  if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
  for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) {
    const prefix = name.slice(0, i);
    const leaf = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(leaf) <= 100) {
      return { name: leaf, prefix };
    }
  }
  throw new Error(`Tar path exceeds USTAR limits: ${name}`);
}

function writeTar(sources, output) {
  const entries = [];
  function walk(dir, relative, exclude) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const member = `${relative}/${name}`;
      if (exclude && exclude(member)) continue;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) walk(file, member, exclude);
      else if (stat.isFile()) entries.push({ file, member, size: stat.size });
      else throw new Error(`Unsupported link or special file: ${file}`);
    }
  }
  for (const { dir, prefix, exclude } of sources) {
    tarName(prefix);
    walk(dir, prefix, exclude);
  }
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.member), Buffer.from(b.member)));
  for (let i = 1; i < entries.length; i += 1) {
    if (entries[i - 1].member === entries[i].member) {
      throw new Error(`Duplicate tar path: ${entries[i].member}`);
    }
  }
  const fd = fs.openSync(output, 'w');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const zeros = Buffer.alloc(1024);
    const write = (buffer, length = buffer.length) => {
      let offset = 0;
      while (offset < length) {
        const count = fs.writeSync(fd, buffer, offset, length - offset);
        if (!count) throw new Error(`Failed to write tar: ${output}`);
        offset += count;
      }
    };
    for (const { file, member, size } of entries) {
      const parts = tarName(member);
      const header = Buffer.alloc(512);
      const string = (offset, length, value) => header.write(value, offset, length, 'utf8');
      const octal = (offset, length, value) => {
        const text = value.toString(8);
        if (text.length > length - 1) throw new Error(`Tar numeric field overflow: ${member}`);
        string(offset, length, `${text.padStart(length - 1, '0')}\0`);
      };
      string(0, 100, parts.name);
      octal(100, 8, 0o644);
      octal(108, 8, 0);
      octal(116, 8, 0);
      octal(124, 12, size);
      octal(136, 12, 0);
      header.fill(0x20, 148, 156);
      header[156] = 0x30;
      string(257, 6, 'ustar\0');
      string(263, 2, '00');
      string(345, 155, parts.prefix);
      const checksum = header.reduce((sum, byte) => sum + byte, 0);
      string(148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
      write(header);
      const input = fs.openSync(file, 'r');
      try {
        let remaining = size;
        while (remaining > 0) {
          const count = fs.readSync(input, chunk, 0, Math.min(chunk.length, remaining), null);
          if (!count) throw new Error(`File truncated while archiving: ${file}`);
          write(chunk, count);
          remaining -= count;
        }
      } finally {
        fs.closeSync(input);
      }
      const padding = (512 - (size % 512)) % 512;
      if (padding) write(zeros, padding);
    }
    write(zeros);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { sha256File, validateArtifacts, writeTar };
