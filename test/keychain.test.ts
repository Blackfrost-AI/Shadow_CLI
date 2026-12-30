import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolateHome, assertStoreIsolated } from './helpers/isolateHome.js';

// Redirect ~/.shadow to a throwaway HOME BEFORE importing globalStore/keychain so any Windows
// DPAPI blob written during the test never touches the user's real ~/.shadow/vault.key.dpapi.
const { home: HOME, shadowDir: SHADOW } = isolateHome('keychain');

const store = await import('../src/state/globalStore.js');
assertStoreIsolated(store.GLOBAL_DIR, HOME);
const keychain = await import('../src/auth/keychain.js');

test('keychain: Windows DPAPI scripts load System.Security and fail closed on errors', () => {
  for (const script of [keychain.WIN_PROTECT_SCRIPT, keychain.WIN_UNPROTECT_SCRIPT]) {
    assert.match(
      script,
      /Add-Type\s+-AssemblyName\s+System\.Security/,
      'Windows PowerShell 5.1 requires Add-Type -AssemblyName System.Security for ProtectedData',
    );
    assert.match(
      script,
      /\$ErrorActionPreference='Stop'/,
      'script stops on error instead of emitting empty stdout',
    );
  }
});

test(
  'keychain (win32): storeKey → retrieveKey → clearKey round-trips via DPAPI',
  { skip: process.platform !== 'win32' },
  () => {
    const keyB64 = randomBytes(32).toString('base64');
    const blobPath = join(SHADOW, 'vault.key.dpapi');

    assert.equal(keychain.available(), true, 'PowerShell DPAPI backend is available on Windows');
    assert.equal(keychain.storeKey(keyB64), true, 'storeKey succeeds with DPAPI');
    assert.equal(existsSync(blobPath), true, 'vault.key.dpapi written');

    const onDisk = readFileSync(blobPath, 'utf8').trim();
    assert.ok(onDisk.length > 0, 'DPAPI blob is non-empty');
    assert.notEqual(onDisk, keyB64, 'DPAPI blob is encrypted, not raw key material');

    assert.equal(keychain.retrieveKey(), keyB64, 'retrieveKey unprotects the exact cached key');

    keychain.clearKey();
    assert.equal(existsSync(blobPath), false, 'clearKey removes vault.key.dpapi');
    assert.equal(keychain.retrieveKey(), null, 'retrieveKey returns null after clearKey');
  },
);

test(
  'keychain (win32): retrieveKey returns null on empty or corrupt DPAPI blob without throwing',
  { skip: process.platform !== 'win32' },
  () => {
    const blobPath = join(SHADOW, 'vault.key.dpapi');
    writeFileSync(blobPath, '', 'utf8');
    assert.equal(keychain.retrieveKey(), null, 'empty blob returns null');

    writeFileSync(blobPath, 'not-valid-dpapi-blob!!!', 'utf8');
    assert.equal(keychain.retrieveKey(), null, 'corrupt blob returns null');

    keychain.clearKey();
  },
);

test.after(() => rmSync(HOME, { recursive: true, force: true }));
