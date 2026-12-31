import assert from 'node:assert/strict';
import test from 'node:test';

import { CompilerFilesystem, extractCompilerArchive } from '../src/workers/compiler-host.mjs';

function entry(name, content, { prefix = '', type = '0' } = {}) {
  const data = new TextEncoder().encode(content);
  const result = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  const write = (offset, value) => result.set(new TextEncoder().encode(value), offset);
  write(0, name);
  write(124, data.length.toString(8).padStart(11, '0'));
  write(156, type);
  write(345, prefix);
  result.set(data, 512);
  return result;
}

function archive(...entries) {
  const result = new Uint8Array(entries.reduce((size, item) => size + item.length, 1024));
  let offset = 0;
  for (const item of entries) {
    result.set(item, offset);
    offset += item.length;
  }
  return result;
}

test('compiler archive preserves USTAR paths and file content', () => {
  const root = extractCompilerArchive(archive(entry('header.h', 'hello', { prefix: 'long/include' })));
  assert.equal(new TextDecoder().decode(root.readFile('long/include/header.h')), 'hello');
});

test('compiler archive rejects unsafe and truncated entries', () => {
  assert.throws(() => extractCompilerArchive(archive(entry('../escape', 'x'))), /unsafe/i);
  assert.throws(() => extractCompilerArchive(archive(entry('/absolute', 'x'))), /unsafe/i);
  assert.throws(() => extractCompilerArchive(entry('file', 'hello').subarray(0, 514)), /truncat/i);
  assert.throws(() => extractCompilerArchive(archive(entry('link', '', { type: '2' }))), /unsupported/i);
});

function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let length = new TextEncoder().encode(body).length + 2;
  while (new TextEncoder().encode(`${length} ${body}`).length !== length) {
    length = new TextEncoder().encode(`${length} ${body}`).length;
  }
  return `${length} ${body}`;
}

test('compiler archive reads GNU long names and PAX paths', () => {
  const longPath = `include/${'long-name-'.repeat(12)}header.h`;
  const paxPath = `include/${'é'.repeat(60)}.h`;
  const root = extractCompilerArchive(archive(
    entry('././@LongLink', `${longPath}\0`, { type: 'L' }),
    entry('short', 'gnu'),
    entry('pax-header', paxRecord('path', paxPath), { type: 'x' }),
    entry('short', 'pax'),
  ));
  assert.equal(new TextDecoder().decode(root.readFile(longPath)), 'gnu');
  assert.equal(new TextDecoder().decode(root.readFile(paxPath)), 'pax');
});

test('compiler archive rejects unsafe or malformed extended paths', () => {
  assert.throws(() => extractCompilerArchive(archive(
    entry('././@LongLink', '../escape\0', { type: 'L' }),
    entry('short', 'x'),
  )), /unsafe/i);
  assert.throws(() => extractCompilerArchive(archive(
    entry('pax-header', paxRecord('path', '/escape'), { type: 'x' }),
    entry('short', 'x'),
  )), /unsafe/i);
  assert.throws(() => extractCompilerArchive(archive(
    entry('pax-header', '999 path=broken\n', { type: 'x' }),
    entry('short', 'x'),
  )), /invalid pax/i);
});

test('compiler archive honors a PAX size override', () => {
  const file = entry('short', 'hello');
  file.set(new TextEncoder().encode('00000000001'), 124);
  const root = extractCompilerArchive(archive(
    entry('pax-header', paxRecord('size', '5'), { type: 'x' }),
    file,
    entry('next', 'ok'),
  ));
  assert.equal(new TextDecoder().decode(root.readFile('short')), 'hello');
  assert.equal(new TextDecoder().decode(root.readFile('next')), 'ok');
});

test('compiler filesystem resolves parent components without escaping its root', () => {
  const fs = new CompilerFilesystem();
  fs.mkdir('build/../output');
  fs.writeFile('output/result', new Uint8Array([42]));
  assert.deepEqual(fs.readFile('build/../output/result'), new Uint8Array([42]));
  assert.throws(() => fs.mkdir('build/../../escape'), /unsafe/i);
});
