import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as edSign,
  type KeyObject,
} from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BlackboxSecretStore,
  CustodyError,
  provisionSecretStore,
  type SecretBinding,
  type SignatureContext,
} from '../src/security/blackbox/secretStore.js';

const sha256 = (...parts: Uint8Array[]): string => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};
const lp = (value: Uint8Array | string): Buffer => {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(data.length, 0);
  return Buffer.concat([length, data]);
};
const binding = (templateId?: string): SecretBinding => ({
  runId: 'run-A', policyGeneration: 7, policyDigest: '11'.repeat(32), role: 'worker', identity: 'user-A',
  origin: 'https://target.test', method: 'POST', bodySha256: '22'.repeat(32),
  ...(templateId === undefined ? {} : { templateId }),
});
const context = (templateId?: string): SignatureContext => ({
  ...binding(templateId), recordType: 'observation', sequence: 0, previousSha256: '00'.repeat(32),
});

// Independent implementation of the original length-prefixed wire format.
function bindingBytes(domain: string, value: SecretBinding): Buffer {
  const fields = [
    value.runId, String(value.policyGeneration), value.policyDigest, value.role, value.identity,
    value.origin, value.method, value.bodySha256,
  ];
  if (value.templateId !== undefined) fields.push(value.templateId);
  return Buffer.concat([lp(domain), ...fields.map((field) => lp(field))]);
}

function signatureMessage(domain: string, bytes: Uint8Array, value: SignatureContext): Buffer {
  return Buffer.concat([
    bindingBytes(domain, value),
    lp(value.recordType), lp(String(value.sequence)), lp(value.previousSha256), lp(bytes),
  ]);
}

function credentialAad(runId: string, handleDigest: string, value: SecretBinding): Buffer {
  return Buffer.concat([
    lp('blackbox-credential-record-v1'), lp(runId), lp(handleDigest),
    bindingBytes('blackbox-credential-binding-v1', value),
  ]);
}

function decryptRecord(key: Buffer, record: Record<string, string>, aad: Buffer): Buffer {
  const ciphertext = Buffer.from(record.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.nonce, 'base64url'));
  decipher.setAAD(aad, { plaintextLength: ciphertext.length });
  decipher.setAuthTag(Buffer.from(record.tag, 'base64url'));
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function fixedEd25519Key(): { privateKey: KeyObject; publicDer: Buffer; keyId: string; pkcs8: string } {
  // RFC 8032-style seed 00..1f in the standard Ed25519 PKCS#8 wrapper.
  const seed = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  });
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer;
  const keyId = sha256(Buffer.from('blackbox-key-id-v1\0evidence-signing\0', 'utf8'), publicDer);
  return { privateKey, publicDer, keyId, pkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') };
}

test('independent fixed Ed25519 vectors preserve legacy bytes and bind template-qualified bytes', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-signature-vector-')));
  const operatorRoot = join(base, 'operator');
  const workerRoot = join(base, 'worker');
  const provisioned = provisionSecretStore({ operatorRoot, workerRoots: [workerRoot] });
  provisioned.cleanup();
  const fixed = fixedEd25519Key();
  writeFileSync(join(operatorRoot, 'durable', 'evidence-signing.json'), `${JSON.stringify({
    version: 1, namespace: 'evidence-signing', keyId: fixed.keyId, key: fixed.pkcs8,
  })}\n`, { mode: 0o600 });
  const store = BlackboxSecretStore.open({ operatorRoot, workerRoots: [workerRoot] });
  try {
    const bytes = Buffer.from([0, 1, 2, 255]);
    const legacyContext = context();
    const domain = 'blackbox-evidence-signature-v1' as const;
    // This signature is made directly with Node crypto over the independently
    // constructed pre-template message, not with BlackboxSecretStore.signEvidence.
    const legacyMessage = signatureMessage(domain, bytes, legacyContext);
    const legacySignature = {
      version: 1 as const, algorithm: 'Ed25519' as const, keyId: fixed.keyId, domain,
      signature: edSign(null, legacyMessage, fixed.privateKey).toString('base64url'),
    };
    assert.equal(store.verifyEvidenceSignature(bytes, legacyContext, legacySignature), true);
    assert.equal(store.verifyEvidenceSignature(bytes, { ...legacyContext, templateId: undefined }, legacySignature), true);
    assert.throws(() => store.verifyEvidenceSignature(bytes, context('first'), legacySignature), CustodyError);

    const qualifiedContext = context('first');
    const qualifiedMessage = signatureMessage(domain, bytes, qualifiedContext);
    const qualifiedSignature = {
      ...legacySignature,
      signature: edSign(null, qualifiedMessage, fixed.privateKey).toString('base64url'),
    };
    assert.equal(store.verifyEvidenceSignature(bytes, qualifiedContext, qualifiedSignature), true);
    assert.throws(() => store.verifyEvidenceSignature(bytes, context('second'), qualifiedSignature), CustodyError);
  } finally {
    try { store.destroy(); } catch { /* best-effort fixture cleanup */ }
    rmSync(base, { recursive: true, force: true });
  }
});

test('independent AES-GCM vectors prove templateId is authenticated AAD and legacy AAD still opens', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-aad-vector-')));
  const operatorRoot = join(base, 'operator');
  const workerRoot = join(base, 'worker');
  const store = provisionSecretStore({ operatorRoot, workerRoots: [workerRoot] });
  try {
    const runId = (JSON.parse(readFileSync(join(operatorRoot, 'custody.json'), 'utf8')) as { activeRun: string }).activeRun;
    const keyRecord = JSON.parse(readFileSync(join(operatorRoot, 'runs', runId, 'credential-encryption.json'), 'utf8')) as { key: string };
    const key = Buffer.from(keyRecord.key, 'base64url');
    const plaintext = Buffer.from('independent-template-aad-canary');

    const qualifiedHandle = store.sealCredential(plaintext, binding('first'));
    const qualifiedDigest = sha256(Buffer.from(qualifiedHandle, 'utf8'));
    const qualifiedRecord = JSON.parse(readFileSync(join(operatorRoot, 'runs', runId, `${qualifiedDigest}.json`), 'utf8')) as Record<string, string>;
    const qualifiedAad = credentialAad(runId, qualifiedDigest, binding('first'));
    assert.deepEqual(decryptRecord(key, qualifiedRecord, qualifiedAad), plaintext);
    assert.throws(() => decryptRecord(key, qualifiedRecord, credentialAad(runId, qualifiedDigest, binding())), /authenticate|auth|tag|bad decrypt/i);

    const legacyHandle = store.sealCredential(plaintext, binding());
    const legacyDigest = sha256(Buffer.from(legacyHandle, 'utf8'));
    const legacyRecord = JSON.parse(readFileSync(join(operatorRoot, 'runs', runId, `${legacyDigest}.json`), 'utf8')) as Record<string, string>;
    assert.deepEqual(decryptRecord(key, legacyRecord, credentialAad(runId, legacyDigest, binding())), plaintext);
    assert.throws(() => decryptRecord(key, legacyRecord, credentialAad(runId, legacyDigest, binding('first'))), /authenticate|auth|tag|bad decrypt/i);
  } finally {
    try { store.destroy(); } catch { /* best-effort fixture cleanup */ }
    rmSync(base, { recursive: true, force: true });
  }
});
