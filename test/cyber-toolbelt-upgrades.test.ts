import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { osvQuery, parseLockfilePackages, type OsvQueryData } from '../src/tools/osvQuery.js';
import { binRecon, shannonEntropy } from '../src/tools/binRecon.js';
import { patchBytes } from '../src/tools/patchBytes.js';
import type { ToolContext } from '../src/tools/types.js';

function makeCtx(workspaceRoot: string): ToolContext {
  return { workspaceRoot, signal: new AbortController().signal, log: () => {}, dryRun: false };
}

function buildMinimalElf64(): { buf: Buffer; textVa: string; textOff: number } {
  const buf = Buffer.alloc(0x1040);
  buf.write('\x7fELF', 0, 'latin1');
  buf.writeUInt8(2, 4); // ELF64
  buf.writeUInt8(1, 5); // LE
  buf.writeUInt8(1, 6); // EV_CURRENT
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(62, 18); // x86_64
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(0x401000n, 24);
  buf.writeBigUInt64LE(64n, 32); // e_phoff
  buf.writeUInt16LE(64, 52); // e_ehsize
  buf.writeUInt16LE(56, 54); // e_phentsize
  buf.writeUInt16LE(1, 56); // e_phnum
  // Single PT_LOAD covering the whole file at 0x400000
  buf.writeUInt32LE(1, 64); // PT_LOAD
  buf.writeUInt32LE(5, 68); // PF_R | PF_X
  buf.writeBigUInt64LE(0n, 72); // p_offset
  buf.writeBigUInt64LE(0x400000n, 80); // p_vaddr
  buf.writeBigUInt64LE(0x400000n, 88); // p_paddr
  buf.writeBigUInt64LE(BigInt(buf.length), 96); // p_filesz
  buf.writeBigUInt64LE(BigInt(buf.length), 104); // p_memsz
  buf.writeBigUInt64LE(0x1000n, 112); // p_align
  buf.set(Buffer.from([0x74, 0x05, 0x90, 0xc3]), 0x1000); // je +5; nop; ret
  return { buf, textVa: '0x401000', textOff: 0x1000 };
}

function buildMinimalPe64(): { buf: Buffer; textVa: string; textOff: number } {
  const buf = Buffer.alloc(0x400);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
  const peOff = 0x80;
  buf.write('PE\0\0', peOff, 'latin1');
  buf.writeUInt16LE(0x8664, peOff + 4); // AMD64
  buf.writeUInt16LE(1, peOff + 6); // NumberOfSections
  buf.writeUInt16LE(0xf0, peOff + 20); // SizeOfOptionalHeader (PE32+)
  buf.writeUInt16LE(0x0022, peOff + 22); // EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE
  const opt = peOff + 24;
  buf.writeUInt16LE(0x20b, opt); // PE32+
  buf.writeUInt32LE(0x1000, opt + 16); // AddressOfEntryPoint
  buf.writeBigUInt64LE(0x140000000n, opt + 24); // ImageBase
  buf.writeUInt32LE(0x1000, opt + 32); // SectionAlignment
  buf.writeUInt32LE(0x200, opt + 36); // FileAlignment
  buf.writeUInt32LE(0x2000, opt + 56); // SizeOfImage
  buf.writeUInt32LE(0x200, opt + 60); // SizeOfHeaders
  buf.writeUInt16LE(3, opt + 68); // IMAGE_SUBSYSTEM_WINDOWS_CUI
  buf.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes
  const sec = opt + 0xf0;
  buf.write('.text\0\0\0', sec, 'latin1');
  buf.writeUInt32LE(0x200, sec + 8); // VirtualSize
  buf.writeUInt32LE(0x1000, sec + 12); // VirtualAddress (RVA)
  buf.writeUInt32LE(0x200, sec + 16); // SizeOfRawData
  buf.writeUInt32LE(0x200, sec + 20); // PointerToRawData
  buf.writeUInt32LE(0x60000020, sec + 36); // CODE | EXECUTE | READ
  buf.set(Buffer.from([0x75, 0x04, 0x90, 0xc3]), 0x200); // jne +4; nop; ret
  return { buf, textVa: '0x140001000', textOff: 0x200 };
}

test('osv_query: parseLockfilePackages handles package-lock.json, requirements.txt, go.mod, Cargo.lock', () => {
  const npm = parseLockfilePackages(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0' },
        'node_modules/lodash': { version: '4.17.20' },
        'node_modules/a/node_modules/@scope/pkg': { version: '2.1.0' },
      },
    }),
  );
  assert.equal(npm.format, 'package-lock.json');
  assert.deepEqual(npm.packages, [
    { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
    { ecosystem: 'npm', name: '@scope/pkg', version: '2.1.0' },
  ]);

  const py = parseLockfilePackages('requirements.txt', '# comment\nFlask[async]==2.2.0\n-r extra.txt\nrequests==2.31.0 # inline\n');
  assert.deepEqual(py.packages, [
    { ecosystem: 'PyPI', name: 'Flask', version: '2.2.0' },
    { ecosystem: 'PyPI', name: 'requests', version: '2.31.0' },
  ]);

  const go = parseLockfilePackages('go.mod', 'module example.com/app\n\nrequire (\n\tgolang.org/x/net v0.17.0 // indirect\n)\nrequire github.com/pkg/errors v0.9.1\n');
  assert.deepEqual(go.packages, [
    { ecosystem: 'Go', name: 'golang.org/x/net', version: '0.17.0' },
    { ecosystem: 'Go', name: 'github.com/pkg/errors', version: '0.9.1' },
  ]);

  const cargo = parseLockfilePackages('Cargo.lock', '[[package]]\nname = "serde"\nversion = "1.0.197"\n\n[[package]]\nname = "tokio"\nversion = "1.37.0"\n');
  assert.deepEqual(cargo.packages, [
    { ecosystem: 'crates.io', name: 'serde', version: '1.0.197' },
    { ecosystem: 'crates.io', name: 'tokio', version: '1.37.0' },
  ]);
});

test('osv_query: lockfile batch scan posts package identities only to querybatch and envelopes response', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-osv-batch-'));
  const origFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedBody: { queries?: unknown[] } = {};
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    capturedBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
      JSON.stringify({
        results: [
          { vulns: [{ id: 'GHSA-jf85-cpcp-j695', modified: '2025-01-01T00:00:00Z' }] },
          {},
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    writeFileSync(join(ws, 'requirements.txt'), 'Flask==2.2.0\nrequests==2.32.3\n');
    const res = await osvQuery.run({ lockfile: 'requirements.txt' }, makeCtx(ws));
    assert.equal(res.ok, true, res.error?.message);
    assert.equal(res.summaryOnly, true);
    assert.equal(capturedUrl, 'https://api.osv.dev/v1/querybatch');
    assert.equal(capturedBody.queries?.length, 2);
    const data = res.data as OsvQueryData;
    assert.equal(data.vulnCount, 1);
    assert.equal(data.lockfileBatch?.scannedPackages, 2);
    assert.equal(data.lockfileBatch?.vulnerablePackages, 1);
    assert.equal(data.lockfileBatch?.hits[0]?.name, 'Flask');
    assert.match(res.summary, /UNTRUSTED/i);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(ws, { recursive: true, force: true });
  }
});

test('bin_recon: hashes, entropy (packed detection), and ASCII + UTF-16LE strings with RE2 filter', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-binrecon-up-'));
  try {
    // Mix ASCII + UTF-16LE strings + high-entropy tail
    const ascii = Buffer.from('\0\0secret_api_endpoint_v1\0\0', 'ascii');
    const utf16 = Buffer.from('WideStringMarker123', 'utf16le');
    const highEnt = Buffer.alloc(1024);
    for (let i = 0; i < highEnt.length; i++) highEnt[i] = i & 0xff; // uniform 256 byte distribution = 8.0 bits/byte
    const blob = Buffer.concat([ascii, utf16, Buffer.from([0, 0]), highEnt]);
    writeFileSync(join(ws, 'sample.bin'), blob);
    const ctx = makeCtx(ws);

    const h = await binRecon.run({ action: 'hashes', path: 'sample.bin' }, ctx);
    assert.equal(h.ok, true, h.error?.message);
    const hd = h.data as { sha256: string; md5: string; sha1: string; sizeBytes: number };
    assert.equal(hd.sizeBytes, blob.length);
    assert.equal(hd.sha256, createHash('sha256').update(blob).digest('hex'));
    assert.equal(hd.md5, createHash('md5').update(blob).digest('hex'));
    assert.equal(hd.sha1, createHash('sha1').update(blob).digest('hex'));

    assert.equal(shannonEntropy(Buffer.alloc(256, 0)), 0);
    assert.equal(shannonEntropy(highEnt), 8);
    const e = await binRecon.run({ action: 'entropy', path: 'sample.bin' }, ctx);
    assert.equal(e.ok, true);
    const ed = e.data as { overallEntropy: number; likelyPackedOrEncrypted: boolean };
    assert.ok(ed.overallEntropy > 7.2);
    assert.equal(ed.likelyPackedOrEncrypted, true);

    const s = await binRecon.run({ action: 'strings', path: 'sample.bin', min_length: 8, filter: '(endpoint|WideString)' }, ctx);
    assert.equal(s.ok, true, s.error?.message);
    const sd = s.data as { strings: Array<{ encoding: string; value: string }> };
    assert.ok(sd.strings.some((x) => x.encoding === 'ascii' && x.value === 'secret_api_endpoint_v1'));
    assert.ok(sd.strings.some((x) => x.encoding === 'utf16le' && x.value === 'WideStringMarker123'));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('patch_bytes: patches and cleanly reverts ELF64 and PE32+ binaries by VA with receipt verification', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-patch-elfpe-'));
  const ctx = makeCtx(ws);
  try {
    // 1. ELF64 patch + mismatch refusal + revert
    const elf = buildMinimalElf64();
    const elfPath = join(ws, 'target.elf');
    writeFileSync(elfPath, elf.buf);

    const badElf = await patchBytes.run(
      { action: 'patch', path: 'target.elf', va: elf.textVa, expected_hex: 'deadbeef', new_hex: '90909090' },
      ctx,
    );
    assert.equal(badElf.ok, false);
    assert.equal(badElf.error?.code, 'expected_mismatch');

    const okElf = await patchBytes.run(
      { action: 'patch', path: 'target.elf', va: elf.textVa, expected_hex: '7405', new_hex: '9090', reason: 'NOP branch' },
      ctx,
    );
    assert.equal(okElf.ok, true, okElf.error?.message);
    const elfReceipt = (okElf.data as { receipt: string }).receipt;
    assert.equal(readFileSync(elfPath).subarray(elf.textOff, elf.textOff + 2).toString('hex'), '9090');

    const revElf = await patchBytes.run({ action: 'revert', path: 'target.elf', receipt_id: elfReceipt }, ctx);
    assert.equal(revElf.ok, true, revElf.error?.message);
    assert.equal(readFileSync(elfPath).equals(elf.buf), true);

    // 2. PE32+ patch + revert
    const pe = buildMinimalPe64();
    const pePath = join(ws, 'target.exe');
    writeFileSync(pePath, pe.buf);

    const okPe = await patchBytes.run(
      { action: 'patch', path: 'target.exe', va: pe.textVa, expected_hex: '7504', new_hex: '9090', reason: 'NOP PE check' },
      ctx,
    );
    assert.equal(okPe.ok, true, okPe.error?.message);
    const peReceipt = (okPe.data as { receipt: string }).receipt;
    assert.equal(readFileSync(pePath).subarray(pe.textOff, pe.textOff + 2).toString('hex'), '9090');

    const revPe = await patchBytes.run({ action: 'revert', path: 'target.exe', receipt_id: peReceipt }, ctx);
    assert.equal(revPe.ok, true, revPe.error?.message);
    assert.equal(readFileSync(pePath).equals(pe.buf), true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
