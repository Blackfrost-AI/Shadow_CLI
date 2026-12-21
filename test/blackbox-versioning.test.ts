import { test } from 'node:test';
import assert from 'node:assert/strict';
import { negotiateVersion, assertBlackboxVersion } from '../src/security/blackbox/versioning.js';
import { canonicalJson } from '../src/security/blackbox/contract.js';

test('versionless calls stay legacy and explicit blackbox is required', () => {
  assert.deepEqual(negotiateVersion(undefined), { ok: true, version: 'legacy-v1', explicit: false });
  assert.deepEqual(negotiateVersion('legacy-v1'), { ok: true, version: 'legacy-v1', explicit: true });
  assert.deepEqual(negotiateVersion('blackbox-v1'), { ok: true, version: 'blackbox-v1', explicit: true });
  assert.equal(assertBlackboxVersion('blackbox-v1'), 'blackbox-v1');
  assert.throws(() => assertBlackboxVersion(undefined), /explicitly/);
  assert.throws(() => assertBlackboxVersion('legacy-v1'), /explicitly/);
});

test('unknown and ambiguous versions fail closed', () => {
  for (const value of ['blackbox', 'legacy', 'v2', 'BLACKBOX-V1', 42, {}, ' blackbox-v2 ', ' legacy-v1 ', ' blackbox-v1 ']) {
    const result = negotiateVersion(value);
    assert.equal(result.ok, false, String(value));
  }
});

test('canonical JSON is deterministic, omits optional object fields, and rejects unsafe values', () => {
  assert.equal(canonicalJson({ b: 2, a: 1, optional: undefined }), '{"a":1,"b":2}');
  assert.equal(canonicalJson({ z: [1, undefined, { b: 2, a: 1 }] }), '{"z":[1,null,{"a":1,"b":2}]}');
  assert.equal(canonicalJson(-0), '0');
  assert.throws(() => canonicalJson(undefined));
  assert.throws(() => canonicalJson(NaN));
  assert.throws(() => canonicalJson(1n));
  assert.throws(() => canonicalJson(new Date(0)));
  const protoKey = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>;
  assert.equal(canonicalJson(protoKey), '{"__proto__":{"polluted":true},"safe":1}');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
