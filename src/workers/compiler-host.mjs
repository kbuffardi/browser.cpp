import { ConsoleStdout, Directory, File, OpenFile, PreopenDirectory, WASI } from '@bjorn3/browser_wasi_shim';
import { parseCompilePlan } from './compile-plan.mjs';

const decoder = new TextDecoder();

function components(path) {
  const value = String(path);
  if (value.startsWith('/') || value.split('/').includes('..') || value.includes('\0')) {
    throw new Error(`Unsafe compiler archive path: ${value}`);
  }
  return value.split('/').filter((part) => part && part !== '.');
}

function filesystemComponents(path) {
  const value = String(path).replace(/^\/+/, '');
  const parts = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error(`Unsafe compiler filesystem path: ${path}`);
      parts.pop();
    } else {
      if (part.includes('\0')) throw new Error(`Unsafe compiler filesystem path: ${path}`);
      parts.push(part);
    }
  }
  return parts;
}

export class CompilerFilesystem {
  constructor() {
    this.root = new Directory(new Map());
  }

  mkdir(path) {
    let dir = this.root;
    for (const part of filesystemComponents(path)) {
      if (!dir.contents.has(part)) {
        const child = new Directory(new Map());
        child.parent = dir;
        dir.contents.set(part, child);
      }
      dir = dir.contents.get(part);
      if (!(dir instanceof Directory)) throw new Error(`Not a directory: ${path}`);
    }
    return dir;
  }

  writeFile(path, bytes) {
    const parts = filesystemComponents(path);
    const name = parts.pop();
    if (!name) throw new Error(`Invalid file path: ${path}`);
    this.mkdir(parts.join('/')).contents.set(name, new File(bytes));
  }

  readFile(path) {
    let entry = this.root;
    for (const part of filesystemComponents(path)) {
      if (!(entry instanceof Directory)) throw new Error(`File not found: ${path}`);
      entry = entry.contents.get(part);
    }
    if (!(entry instanceof File)) throw new Error(`File not found: ${path}`);
    return entry.data;
  }
}

function snapshotPaths(dir, prefix = '', paths = new Set()) {
  for (const [name, entry] of dir.contents) {
    const path = prefix ? `${prefix}/${name}` : name;
    paths.add(path);
    if (entry instanceof Directory) snapshotPaths(entry, path, paths);
  }
  return paths;
}

function field(bytes) {
  return decoder.decode(bytes).replace(/\0.*$/, '');
}

function paxFields(bytes) {
  const result = {};
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0) throw new Error('Invalid PAX record');
    const lengthText = decoder.decode(bytes.subarray(offset, space));
    if (!/^[0-9]+$/.test(lengthText)) throw new Error('Invalid PAX record length');
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end > bytes.length || end <= space + 2 || bytes[end - 1] !== 10) {
      throw new Error('Invalid PAX record length');
    }
    const record = decoder.decode(bytes.subarray(space + 1, end - 1));
    const equals = record.indexOf('=');
    if (equals <= 0) throw new Error('Invalid PAX record');
    result[record.slice(0, equals)] = record.slice(equals + 1);
    offset = end;
  }
  return result;
}

export function extractCompilerArchive(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const fs = new CompilerFilesystem();
  let offset = 0;
  let globalPax = {};
  let localPax = {};
  let longName = null;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    const name = field(header.subarray(0, 100));
    if (!name) return fs;
    const prefix = field(header.subarray(257, 265)) === 'ustar  ' ? '' : field(header.subarray(345, 500));
    const headerPath = prefix ? `${prefix}/${name}` : name;
    const type = header[156];
    const sizeField = field(header.subarray(124, 136)).trim();
    if (sizeField && !/^[0-7]+$/.test(sizeField)) throw new Error(`Invalid tar size: ${headerPath}`);
    const extended = type === 76 || type === 120 || type === 103;
    const pax = { ...globalPax, ...localPax };
    const paxSize = extended ? '' : pax.size;
    if (paxSize && !/^[0-9]+$/.test(paxSize)) throw new Error(`Invalid PAX size: ${headerPath}`);
    const size = paxSize ? Number(paxSize) : parseInt(sizeField || '0', 8);
    const end = offset + 512 + Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || end > bytes.length) throw new Error(`Truncated tar entry: ${headerPath}`);
    const data = bytes.subarray(offset + 512, offset + 512 + size);
    if (type === 76) longName = field(data);
    else if (type === 120) localPax = { ...localPax, ...paxFields(data) };
    else if (type === 103) globalPax = { ...globalPax, ...paxFields(data) };
    else {
      const path = pax.path || longName || headerPath;
      components(path);
      localPax = {};
      longName = null;
      if (type === 53) fs.mkdir(path);
      else if (type === 48 || type === 0) fs.writeFile(path, data);
      else throw new Error(`Unsupported tar entry type: ${path}`);
    }
    offset = end;
  }
  throw new Error('Truncated tar archive');
}

export async function runCompilerTool(module, fs, command, args, capture) {
  const output = () => new ConsoleStdout((bytes) => capture(decoder.decode(bytes, { stream: true })));
  const preopen = new PreopenDirectory('/', []);
  preopen.dir = fs.root;
  const wasi = new WASI([command, ...args], [], [new OpenFile(new File([])), output(), output(), preopen], { debug: false });
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  return wasi.start(instance);
}

const SYSROOT = '/wasi-sysroot-33.0+m';
const RESOURCE_DIR = '/wasi-sdk-33.0-arm64-macos/lib/clang/22';

export async function compileWithWasi({ clang, lld, archive, sources, files, flags = [], outputName = null }) {
  const fs = extractCompilerArchive(archive);
  fs.mkdir('tmp');
  for (const file of files || []) {
    if (file?.path && file.content != null) {
      fs.writeFile(file.path, typeof file.content === 'string' ? new TextEncoder().encode(file.content) : file.content);
    }
  }
  const driverArgs = [
    '--target=wasm32-wasip1', `--sysroot=${SYSROOT}`, `-resource-dir=${RESOURCE_DIR}`,
    '-fwasm-exceptions', '-mllvm', '-wasm-use-legacy-eh=false',
    '-nostdinc++',
    '-isystem', `${SYSROOT}/include/wasm32-wasip1/eh/c++/v1`,
    '-isystem', `${SYSROOT}/include/c++/v1`,
    `-L${SYSROOT}/lib/wasm32-wasip1/eh`,
    ...flags, ...sources, '-lunwind',
    '-Wl,--mllvm=-exception-model=wasm',
    '-Wl,--mllvm=-wasm-enable-eh',
    '-Wl,--mllvm=-wasm-use-legacy-eh=false',
  ];
  if (outputName) driverArgs.push('-o', outputName);
  let output = '';
  const capture = (text) => { output += text; };
  const originalPaths = snapshotPaths(fs.root);
  const driverCode = await runCompilerTool(clang, fs, 'clang++', [...driverArgs, '-###'], capture);
  if (driverCode !== 0) return { success: false, diagnostics: output };
  const plan = parseCompilePlan(output);
  output = '';
  for (const step of plan.compileSteps) {
    const parent = step.objectPath.split('/').slice(0, -1).join('/');
    const dir = fs.mkdir(parent);
    const name = step.objectPath.split('/').pop();
    const path = filesystemComponents(step.objectPath).join('/');
    const entry = dir.contents.get(name);
    // The dry-run driver leaves empty temporary objects behind. The standalone
    // cc1 invocation cannot overwrite those files in this WASI environment.
    // Never remove anything that existed before the driver ran.
    if (!originalPaths.has(path) && entry instanceof File && entry.data.length === 0) {
      dir.contents.delete(name);
    }
    if (await runCompilerTool(clang, fs, 'clang++', step.args, capture) !== 0) {
      return { success: false, diagnostics: output };
    }
  }
  fs.mkdir(plan.linkStep.outputPath.split('/').slice(0, -1).join('/'));
  if (await runCompilerTool(lld, fs, 'wasm-ld', plan.linkStep.args, capture) !== 0) {
    return { success: false, diagnostics: output };
  }
  return {
    success: true,
    diagnostics: output,
    outputPath: plan.linkStep.outputPath,
    outputBytes: fs.readFile(plan.linkStep.outputPath),
  };
}
