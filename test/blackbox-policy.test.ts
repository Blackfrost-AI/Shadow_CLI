import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HTTP_METHODS,
  canonicalizeUrl,
  evaluateRedirectPolicy,
  evaluateRequestPolicy,
} from '../src/security/blackbox/policy.js';
import type { BlackboxPolicy, RedirectPolicyInput } from '../src/security/blackbox/policy.js';

const policy: BlackboxPolicy = {
  targets: [
    { origin: 'https://example.test', pathPrefix: '/api' },
    { origin: 'https://other.test', pathPrefix: '/' },
  ],
  excludedTargets: [{ origin: 'https://example.test', pathPrefix: '/api/private' }],
  allowedMethods: [...HTTP_METHODS],
  followRedirects: true,
  allowStateChangingRedirects: false,
  maxRedirects: 3,
  maxRequests: 10,
  maxBytes: 1024,
};

function allowed(decision: ReturnType<typeof evaluateRequestPolicy>) {
  assert.equal(decision.allowed, true, decision.allowed ? undefined : decision.reason);
  if (!decision.allowed) throw new Error('unreachable');
  return decision.request;
}

function denied(decision: ReturnType<typeof evaluateRequestPolicy>, code?: string) {
  assert.equal(decision.allowed, false);
  if (decision.allowed) throw new Error('unreachable');
  if (code) assert.equal(decision.code, code);
  return decision;
}

function redirect(overrides: Partial<RedirectPolicyInput> = {}, policyOverrides: Partial<BlackboxPolicy> = {}) {
  return evaluateRedirectPolicy(
    { ...policy, ...policyOverrides },
    {
      url: 'https://example.test/api/start',
      method: 'GET',
      headers: {},
      status: 302,
      location: '/api/next',
      ...overrides,
    },
  );
}

test('canonical URL normalization removes fragments, default ports, dot segments, and equivalent escapes', () => {
  assert.equal(
    canonicalizeUrl('HTTPS://EXAMPLE.TEST:443/a/../api/%7euser?x=%7e#fragment'),
    'https://example.test/api/~user?x=~',
  );
  assert.equal(canonicalizeUrl('https://example.test./api'), 'https://example.test/api');
  assert.throws(() => canonicalizeUrl('file:///etc/passwd'));
  assert.equal(canonicalizeUrl('https://example.test/api/%2e%2e/private'), 'https://example.test/private');
  denied(evaluateRequestPolicy(policy, { url: 'https://example.test/api/%2e%2e/private', method: 'GET' }), 'target_denied');
  assert.throws(() => canonicalizeUrl('https://example.test/api/%2Fprivate'));
  assert.throws(() => canonicalizeUrl(' https://example.test/api'));
  assert.throws(() => canonicalizeUrl('https://example.test/api/%ZZ'));
});

test('request policy denies by default and normalizes before target comparison', () => {
  const request = allowed(evaluateRequestPolicy(policy, {
    url: 'HTTPS://EXAMPLE.TEST:443/public/../api/%761?q=%7e#ignored',
    method: 'GET',
  }));
  assert.equal(request.url, 'https://example.test/api/v1?q=~');
  assert.equal(request.origin, 'https://example.test');
  denied(evaluateRequestPolicy(policy, { url: 'https://evil.test/api', method: 'GET' }), 'target_denied');
  denied(evaluateRequestPolicy(policy, { url: 'https://example.test/apix', method: 'GET' }), 'target_denied');
  denied(evaluateRequestPolicy(policy, { url: 'https://example.test/api', method: 'get' as 'GET' }), 'invalid_input');
});

test('exclusions override targets and path prefixes respect segment boundaries', () => {
  allowed(evaluateRequestPolicy(policy, { url: 'https://example.test/api/public', method: 'GET' }));
  allowed(evaluateRequestPolicy(policy, { url: 'https://example.test/api/privateer', method: 'GET' }));
  denied(evaluateRequestPolicy(policy, { url: 'https://example.test/api/private', method: 'GET' }), 'excluded_target');
  denied(evaluateRequestPolicy(policy, { url: 'https://example.test/api/private/child', method: 'GET' }), 'excluded_target');
  denied(evaluateRequestPolicy(policy, { url: 'https://example.test/api/%70rivate/child', method: 'GET' }), 'excluded_target');
});

test('method, aggregate request, UTF-8 byte, and malformed budget checks fail closed', () => {
  denied(evaluateRequestPolicy({ ...policy, allowedMethods: ['POST'] }, {
    url: 'https://example.test/api', method: 'GET',
  }), 'method_denied');
  denied(evaluateRequestPolicy(policy, {
    url: 'https://example.test/api', method: 'GET', usage: { requests: 10, bytes: 0 },
  }), 'request_limit');
  denied(evaluateRequestPolicy(policy, {
    url: 'https://example.test/api', method: 'POST', body: '😀', usage: { requests: 0, bytes: 1023 },
  }), 'byte_limit');
  const exact = allowed(evaluateRequestPolicy(policy, {
    url: 'https://example.test/api', method: 'POST', body: '😀', usage: { requests: 9, bytes: 1020 },
  }));
  assert.equal(exact.byteCount, 4);
  denied(evaluateRequestPolicy({ ...policy, maxRequests: 0 }, {
    url: 'https://example.test/api', method: 'GET',
  }), 'invalid_policy');
});

test('301 and 302 convert POST to GET and drop body plus all body-specific headers', () => {
  for (const status of [301, 302]) {
    const request = allowed(redirect({
      status,
      method: 'POST',
      body: 'secret-body',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'content-length': '11',
        'Transfer-Encoding': 'chunked',
        Digest: 'sha-256=abc',
        'X-Request-Id': 'stable',
      },
    }));
    assert.equal(request.method, 'GET');
    assert.equal(request.body, undefined);
    assert.equal(request.byteCount, 0);
    assert.deepEqual(request.headers, { Accept: 'application/json', 'X-Request-Id': 'stable' });
  }
});

test('303 converts every non-GET/HEAD method to GET and preserves HEAD', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
    const request = allowed(redirect({ status: 303, method, body: 'body', headers: { 'Content-Type': 'text/plain' } }));
    assert.equal(request.method, 'GET');
    assert.equal(request.body, undefined);
    assert.deepEqual(request.headers, {});
  }
  const head = allowed(redirect({ status: 303, method: 'HEAD' }));
  assert.equal(head.method, 'HEAD');
});

test('307 and 308 preserve replayable method/body and deny non-replayable requests', () => {
  for (const status of [307, 308]) {
    const request = allowed(redirect({
      status,
      method: 'POST',
      body: '{"x":1}',
      replayable: true,
      headers: { 'Content-Type': 'application/json' },
    }, { allowStateChangingRedirects: true }));
    assert.equal(request.method, 'POST');
    assert.equal(request.body, '{"x":1}');
    assert.equal(request.headers['Content-Type'], 'application/json');
    denied(redirect({ status, method: 'POST', body: '{"x":1}', replayable: false }, {
      allowStateChangingRedirects: true,
    }), 'non_replayable_redirect');
  }
});

test('state-changing approval gates preserved methods, not mandated POST/303 conversion', () => {
  denied(redirect({ status: 301, method: 'PUT', body: 'x', replayable: true }), 'state_changing_redirect_denied');
  denied(redirect({ status: 307, method: 'DELETE', replayable: true }), 'state_changing_redirect_denied');
  const put = allowed(redirect({ status: 301, method: 'PUT', body: 'x', replayable: true }, {
    allowStateChangingRedirects: true,
  }));
  assert.equal(put.method, 'PUT');
  assert.equal(put.body, 'x');
});

test('redirect enablement, hop count, destination method, and aggregate bytes are revalidated', () => {
  denied(redirect({}, { followRedirects: false }), 'redirects_disabled');
  denied(redirect({ redirectCount: 3 }), 'redirect_limit');
  denied(redirect({ status: 303, method: 'POST' }, { allowedMethods: ['POST'] }), 'method_denied');
  denied(redirect({ status: 307, method: 'POST', body: 'x'.repeat(600), usage: { requests: 0, bytes: 500 } }, {
    allowStateChangingRedirects: true,
  }), 'byte_limit');
  denied(redirect({ status: 300 }), 'unsupported_redirect');
  denied(redirect({ location: 'https://evil.test/' }), 'target_denied');
});

test('credential-free cross-origin GET can follow only when destination is independently allowed', () => {
  const request = allowed(redirect({ location: 'https://other.test/landing', headers: { Accept: 'text/plain' } }));
  assert.equal(request.url, 'https://other.test/landing');
  denied(redirect({ location: 'https://evil.test/landing' }), 'target_denied');
});

test('cross-origin credential denial covers headers and cookies even on GET conversion', () => {
  const credentialHeaders: Readonly<Record<string, string>>[] = [
    { Authorization: 'Bearer canary' },
    { Cookie: 'session=canary' },
    { 'X-Api-Key': 'canary' },
    { 'X-CSRF-Token': 'canary' },
  ];
  for (const headers of credentialHeaders) {
    denied(redirect({ location: 'https://other.test/', method: 'POST', body: 'x', headers }), 'credentialed_cross_origin');
  }
  denied(redirect({ location: 'https://other.test/', credentials: { cookies: true } }), 'credentialed_cross_origin');
  denied(redirect({ location: 'https://other.test/', credentialed: true }), 'credentialed_cross_origin');
});

test('cross-origin credential denial covers source/destination body, userinfo, and query', () => {
  denied(redirect({ location: 'https://other.test/', method: 'POST', status: 303, body: 'token=canary' }), 'credentialed_cross_origin');
  denied(redirect({ url: 'https://user:pass@example.test/api/start', location: 'https://other.test/' }), 'credentialed_cross_origin');
  denied(redirect({ url: 'https://example.test/api/start?session=canary', location: 'https://other.test/' }), 'credentialed_cross_origin');
  denied(redirect({ location: 'https://other.test/?next=canary' }), 'credentialed_cross_origin');
  denied(redirect({ url: 'https://example.test/api/start', location: 'https://user:pass@other.test/' }), 'credentialed_cross_origin');
});

test('HTTPS downgrade and ambiguous redirect locations deny before any send', () => {
  const downgradePolicy: BlackboxPolicy = {
    ...policy,
    targets: [...policy.targets, { origin: 'http://example.test', pathPrefix: '/' }],
  };
  denied(redirect({ location: 'http://example.test/api/next' }, downgradePolicy), 'https_downgrade');
  denied(redirect({ location: ' https://other.test/' }), 'invalid_url');
  denied(redirect({ location: '/api/%2Fnext' }), 'invalid_input');
});
