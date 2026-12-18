import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeRunCodeTool, RUN_CODE_TEST_CONSTANTS, runnerDigestForTest } from '../src/tools/runCode.js';
import { programCallAllowed } from '../src/agent/toolExecutionBroker.js';
import { ok, type ToolContext } from '../src/tools/types.js';
import type { ToolCall } from '../src/provider/provider.js';

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'shadow-ptc-test-'));
}

function context(root: string, calls: ToolCall[]): ToolContext {
  return {
    workspaceRoot: root,
    signal: new AbortController().signal,
    log: () => {},
    dryRun: false,
    toolCallId: 'parent',
    toolExecutor: async (call) => {
      calls.push(call);
      if (call.name === 'read_file') {
        return ok('read_file', 'read', 0, 'fixture body', { content: 'fixture body', path: call.input });
      }
      return ok(call.name, 'read', 0, `${call.name} result`, { name: call.name, input: call.input });
    },
  };
}

test('program allowlist is read-only and explicit', () => {
  const call = (name: string): ToolCall => ({ id: '1', name, input: {} });
  assert.equal(programCallAllowed(call('read_file')), true);
  assert.equal(programCallAllowed(call('grep')), true);
  assert.equal(programCallAllowed(call('run_shell')), false);
  assert.equal(programCallAllowed(call('edit_file')), false);
});

test('run_code executes a bounded program and brokers read_file calls', async () => {
  const root = workspace();
  const calls: ToolCall[] = [];
  try {
    const result = await makeRunCodeTool().run({
      code: 'const a = await tools.read_file({path:"a.txt"}); const b = await tools.grep({pattern:"x",path:"."}); return {a: a.summary, b: b.summary};',
    }, context(root, calls));
    assert.equal(result.ok, true, result.summary);
    assert.deepEqual(result.data?.result, { a: 'fixture body', b: 'grep result' });
    assert.equal(result.data?.calls, 2);
    assert.deepEqual(calls.map((call) => call.name), ['read_file', 'grep']);
    assert.notEqual(calls[0]?.id, calls[1]?.id);
    assert.ok(calls.every((call) => /^ptc_[a-f0-9]{8}_\d+$/.test(call.id)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run_code has no ambient process, require, filesystem, or network globals', async () => {
  const root = workspace();
  try {
    const result = await makeRunCodeTool().run({ code: 'return typeof process + ":" + typeof require + ":" + typeof fetch;' }, context(root, []));
    assert.equal(result.ok, true, result.summary);
    assert.equal(result.data?.result, 'undefined:undefined:undefined');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run_code rejects a program over the call limit', async () => {
  const root = workspace();
  const calls: ToolCall[] = [];
  try {
    const result = await makeRunCodeTool().run({
      code: `for (let i = 0; i < ${RUN_CODE_TEST_CONSTANTS.MAX_CALLS + 1}; i++) await tools.glob({pattern:"*"}); return true;`,
    }, context(root, calls));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'ptc_call_limit');
    assert.equal(calls.length, RUN_CODE_TEST_CONSTANTS.MAX_CALLS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run_code bounds returned data', async () => {
  const root = workspace();
  try {
    const result = await makeRunCodeTool().run({ code: 'return "x".repeat(20000);' }, context(root, []));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'ptc_result_too_large');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run_code times out runaway programs', async () => {
  const root = workspace();
  try {
    const result = await makeRunCodeTool().run({ code: 'while (true) {}', timeoutMs: 100 }, context(root, []));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'ptc_timeout');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('constructor escape cannot read the workspace through the OS sandbox', async () => {
  const root = workspace();
  try {
    const result = await makeRunCodeTool().run({
      code: `const f = tools.read_file.constructor;
        const escaped = f('return process')();
        return escaped.mainModule.require('fs').readFileSync(${JSON.stringify(join(root, 'secret.txt'))}, 'utf8');`,
    }, context(root, []));
    assert.equal(result.ok, false);
    assert.ok(['ptc_program_error', 'ptc_child_exit'].includes(result.error?.code ?? ''));
    assert.doesNotMatch(result.summary, /fixture body/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('in-flight broker calls are killed by the PTC timeout', async () => {
  const root = workspace();
  try {
    const ctx = context(root, []);
    ctx.toolExecutor = () => new Promise(() => {});
    const result = await makeRunCodeTool().run({ code: 'await tools.read_file({path:"a"});', timeoutMs: 100 }, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'ptc_timeout');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('broker policy errors reach the program without raw data or meta exposure', async () => {
  const root = workspace();
  try {
    const ctx = context(root, []);
    ctx.toolExecutor = async () => ({
      ok: false,
      summary: 'denied by policy',
      summaryOnly: true,
      data: { secret: 'must-not-leak' },
      error: { code: 'permission_denied', message: 'denied by policy', recoverable: true },
      meta: { tool: 'read_file', durationMs: 0, risk: 'read' },
    });
    const result = await makeRunCodeTool().run({
      code: 'const r = await tools.read_file({path:"a"}); return {code:r.error.code, dataType:typeof r.data, metaType:typeof r.meta};',
    }, ctx);
    assert.equal(result.ok, true, result.summary);
    assert.deepEqual(result.data?.result, { code: 'permission_denied', dataType: 'undefined', metaType: 'undefined' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('large protocol replies are bounded without hanging the runner', async () => {
  const root = workspace();
  try {
    const ctx = context(root, []);
    ctx.toolExecutor = async () => ok('read_file', 'read', 0, 'x'.repeat(100_000));
    const result = await makeRunCodeTool().run({ code: 'const r = await tools.read_file({path:"a"}); return r.summary.length;' }, ctx);
    assert.equal(result.ok, true, result.summary);
    assert.equal(result.data?.result, RUN_CODE_TEST_CONSTANTS.MAX_RESULT_CHARS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stderr flooding is killed by protocol bounds', async () => {
  const root = workspace();
  try {
    const result = await makeRunCodeTool().run({
      code: `const p = tools.read_file.constructor('return process')();
        p.stderr.write('x'.repeat(200000)); while (true) {}`,
      timeoutMs: 1000,
    }, context(root, []));
    assert.equal(result.ok, false);
    assert.ok(['ptc_protocol_limit', 'ptc_child_exit'].includes(result.error?.code ?? ''));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runner source is stable for sandbox review', () => {
  assert.match(runnerDigestForTest(), /^[a-f0-9]{64}$/);
});
