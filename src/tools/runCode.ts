import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolCall } from '../provider/provider.js';
import { programCallAllowed } from '../agent/toolExecutionBroker.js';
import { wrapCommand } from '../safety/sandbox.js';
import { fail, ok, type Tool, type ToolContext, type ToolResult } from './types.js';

const inputSchema = z.object({
  code: z.string().min(1).max(16_384).describe(
    'Async JavaScript body. Use await tools.read_file/grep/glob/repository_context and return a bounded JSON-serializable value.',
  ),
  timeoutMs: z.number().int().min(100).max(30_000).optional(),
});

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CALLS = 32;
const MAX_RESULT_CHARS = 16_384;
const MAX_PROTOCOL_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
const RUNNER_BASENAME = 'program-runner.cjs';

// The first stdin line is init; subsequent lines are tool replies. Only JSON data crosses the VM
// boundary. The OS sandbox—not node:vm—is the containment boundary.
const RUNNER_SOURCE = String.raw`
'use strict';
const vm = require('node:vm');
let buffer = '';
let initialized = false;
const pending = new Map();
let seq = 0;
const send = (message) => {
  const line = JSON.stringify(message) + '\n';
  if (line.length > 65536) {
    process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'protocol message too large' } }) + '\n');
    return;
  }
  process.stdout.write(line);
};
const rejectPending = (reason) => {
  for (const reject of pending.values()) reject(new Error(reason));
  pending.clear();
};
const call = (name, args) => new Promise((resolve, reject) => {
  const id = 'call_' + (++seq);
  pending.set(id, { resolve, reject });
  send({ type: 'call', id, name, input: args });
});
const tools = {};
for (const name of ['read_file', 'grep', 'glob', 'repository_context']) tools[name] = (args) => call(name, args);
const onReply = (line) => {
  let message;
  try { message = JSON.parse(line); } catch { rejectPending('malformed protocol reply'); return; }
  if (!message || typeof message.id !== 'string') { rejectPending('invalid protocol reply id'); return; }
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  entry.resolve(message.result);
};
const start = async (init) => {
  const context = vm.createContext({
    tools,
    process: undefined,
    require: undefined,
    module: undefined,
    exports: undefined,
    fetch: undefined,
    __dirname: undefined,
    __filename: undefined,
  }, { codeGeneration: { strings: false, wasm: false } });
  try {
    const result = await vm.runInContext('(async () => {' + init.code + '\n})()', context, { filename: 'program.js' });
    send({ type: 'return', value: result });
  } catch (error) {
    send({ type: 'error', error: { message: error && error.message ? String(error.message) : String(error) } });
  }
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (buffer.length > 65536) { rejectPending('protocol buffer overflow'); return; }
  if (!initialized) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    const initLine = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    initialized = true;
    try { start(JSON.parse(initLine)); }
    catch (error) { send({ type: 'error', error: { message: 'invalid init: ' + String(error && error.message || error) } }); }
  }
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) onReply(line);
  }
});
process.stdin.on('error', (error) => rejectPending(String(error && error.message || error)));
process.stdin.resume();
`;

interface ProtocolCall { type: 'call'; id: string; name: string; input: unknown }
interface ProtocolReturn { type: 'return'; value: unknown }
interface ProtocolError { type: 'error'; error: { message: string } }
type ProtocolMessage = ProtocolCall | ProtocolReturn | ProtocolError;

function parseProtocolMessage(line: string): ProtocolMessage | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  if (message.type === 'call' && typeof message.id === 'string' && typeof message.name === 'string') {
    return { type: 'call', id: message.id, name: message.name, input: message.input };
  }
  if (message.type === 'return') return { type: 'return', value: message.value };
  if (message.type === 'error' && message.error && typeof message.error === 'object' && typeof (message.error as Record<string, unknown>).message === 'string') {
    return { type: 'error', error: { message: (message.error as Record<string, string>).message } };
  }
  return null;
}

/** Narrow model-facing broker response. Raw ToolResult.data/meta/images never enter generated code. */
function programResult(result: ToolResult): { ok: boolean; summary: string; error?: ToolResult['error'] } {
  return {
    ok: result.ok,
    summary: result.summary.slice(0, MAX_RESULT_CHARS),
    error: result.error ? { ...result.error, message: result.error.message.slice(0, 4096) } : undefined,
  };
}

export function makeRunCodeTool(): Tool<z.infer<typeof inputSchema>, { result: unknown; calls: number }> {
  return {
    name: 'run_code',
    description:
      'OPT-IN read-only programmatic tool calling. Run an async JavaScript body in an OS-sandboxed child with no ambient filesystem, network, environment, or process access. Only read_file, grep, glob, and repository_context are available through the normal approval/audit broker. Intermediate values stay in the child; return a bounded JSON result.',
    risk: 'exec',
    deferred: true,
    searchAliases: ['ptc', 'programmatic tools', 'code actions', 'batch reads', 'aggregate files', 'javascript tools'],
    inputSchema,
    async run(input, ctx) {
      const startedAt = Date.now();
      if (!ctx.toolExecutor) return fail('run_code', 'exec', 0, 'ptc_unavailable', 'Programmatic tool calling requires the host execution broker.');
      let scratch = '';
      try {
        scratch = join(ctx.workspaceRoot, '.shadow', 'tmp', `ptc-${randomUUID()}`);
        mkdirSync(scratch, { recursive: true, mode: 0o700 });
        const runnerPath = join(scratch, RUNNER_BASENAME);
        writeFileSync(runnerPath, RUNNER_SOURCE, { mode: 0o600 });
        chmodSync(runnerPath, 0o600);
        const wrapped = wrapCommand({
          command: '',
          execArgv: [process.execPath, '--max-old-space-size=64', '--max-semi-space-size=16', runnerPath],
          workspaceRoot: ctx.workspaceRoot,
          allowNetwork: false,
          enabled: true,
          exclusiveWriteRoot: scratch,
          readConfined: true,
        });
        if (!wrapped.sandboxed) {
          return fail('run_code', 'exec', Date.now() - startedAt, 'ptc_sandbox_unavailable', `Refusing to run generated code unconfined. ${wrapped.note ?? 'No OS sandbox is available.'}`);
        }
        return await executeChild({ argv: wrapped.argv, scratch, input, ctx, startedAt });
      } catch (error) {
        return fail('run_code', 'exec', Date.now() - startedAt, 'ptc_launch_failed', (error as Error).message);
      } finally {
        if (scratch) rmSync(scratch, { recursive: true, force: true });
      }
    },
  };
}

async function executeChild(opts: {
  argv: string[];
  scratch: string;
  input: z.infer<typeof inputSchema>;
  ctx: ToolContext;
  startedAt: number;
}): Promise<ToolResult<{ result: unknown; calls: number }>> {
  const { argv, scratch, input, ctx, startedAt } = opts;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: scratch,
    env: { HOME: scratch, TMPDIR: scratch, PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const runId = randomUUID().slice(0, 8);
  let buffer = '';
  let stderr = '';
  let calls = 0;
  let settled = false;
  let timedOut = false;
  let spawnError: Error | undefined;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let protocolFailure: string | undefined;
  const controller = new AbortController();

  const kill = (): void => { if (!child.killed) child.kill('SIGKILL'); };
  const finish = (result: ToolResult<{ result: unknown; calls: number }>): ToolResult<{ result: unknown; calls: number }> => {
    if (settled) return result;
    settled = true;
    clearTimeout(timeout);
    ctx.signal.removeEventListener('abort', onAbort);
    kill();
    return result;
  };
  const timeout = setTimeout(() => { timedOut = true; controller.abort('ptc_timeout'); kill(); }, timeoutMs);
  const onAbort = (): void => { controller.abort('ptc_interrupted'); kill(); };
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  child.on('error', (error) => { spawnError = error; kill(); });
  child.on('exit', (code, signal) => { exitCode = code; signalCode = signal; });
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    if (buffer.length >= MAX_PROTOCOL_CHARS) { protocolFailure = 'protocol buffer overflow'; kill(); }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    if (stderr.length >= MAX_STDERR_CHARS) { protocolFailure = 'stderr overflow'; kill(); }
  });
  child.stdin.on('error', () => {});

  const raceAbort = <T>(promise: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    if (controller.signal.aborted) return reject(new Error('ptc_cancelled'));
    const onCancel = (): void => reject(new Error('ptc_cancelled'));
    controller.signal.addEventListener('abort', onCancel, { once: true });
    promise.then(
      (value) => { controller.signal.removeEventListener('abort', onCancel); resolve(value); },
      (error) => { controller.signal.removeEventListener('abort', onCancel); reject(error); },
    );
  });

  const send = (message: Record<string, unknown>): void => {
    const line = JSON.stringify(message) + '\n';
    if (line.length > MAX_PROTOCOL_CHARS) { protocolFailure = 'outbound protocol message too large'; kill(); return; }
    child.stdin.write(line);
  };

  const processMessage = async (message: ProtocolMessage): Promise<ToolResult<{ result: unknown; calls: number }> | undefined> => {
    if (controller.signal.aborted) return finish(fail('run_code', 'exec', Date.now() - startedAt, timedOut ? 'ptc_timeout' : 'ptc_interrupted', timedOut ? `Program exceeded ${timeoutMs}ms.` : 'Program was interrupted.'));
    if (message.type === 'return') {
      const serialized = JSON.stringify(message.value);
      if (serialized === undefined || serialized.length > MAX_RESULT_CHARS) {
        return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_result_too_large', `Program result must be JSON-serializable and at most ${MAX_RESULT_CHARS} characters.`));
      }
      return finish(ok('run_code', 'exec', Date.now() - startedAt, `Program returned after ${calls} brokered read-only call(s).`, { result: message.value, calls }));
    }
    if (message.type === 'error') return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_program_error', message.error.message));
    if (++calls > MAX_CALLS) return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_call_limit', `Program exceeded the ${MAX_CALLS}-call limit.`));
    const call: ToolCall = { id: `ptc_${runId}_${calls}`, name: message.name, input: message.input };
    if (!programCallAllowed(call)) {
      send({ id: message.id, result: { ok: false, summary: `Tool ${call.name} is not available in the read-only PTC pilot.`, error: { code: 'tool_not_allowed', message: 'Tool is not allowed in the read-only PTC pilot.', recoverable: true } } });
      return undefined;
    }
    const result = await raceAbort(ctx.toolExecutor!(call));
    send({ id: message.id, result: programResult(result) });
    return undefined;
  };

  child.stdin.write(JSON.stringify({ code: input.code }) + '\n');
  while (!settled) {
    if (protocolFailure) return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_protocol_limit', protocolFailure));
    if (spawnError) return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_spawn_failed', spawnError.message));
    if (controller.signal.aborted) return finish(fail('run_code', 'exec', Date.now() - startedAt, timedOut ? 'ptc_timeout' : 'ptc_interrupted', timedOut ? `Program exceeded ${timeoutMs}ms.` : 'Program was interrupted.'));
    if (exitCode !== null || signalCode !== null) {
      return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_child_exit', `Program runner exited (code=${exitCode ?? 'null'}, signal=${signalCode ?? 'null'}). ${stderr.slice(-2000)}`));
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = parseProtocolMessage(line);
    if (!message) return finish(fail('run_code', 'exec', Date.now() - startedAt, 'ptc_protocol_error', 'Child emitted an invalid protocol message.'));
    try {
      const result = await processMessage(message);
      if (result) return result;
    } catch (error) {
      return finish(fail('run_code', 'exec', Date.now() - startedAt, timedOut ? 'ptc_timeout' : 'ptc_interrupted', (error as Error).message));
    }
  }
  return fail('run_code', 'exec', Date.now() - startedAt, 'ptc_internal', 'Program runner settled unexpectedly.');
}

export function runnerDigestForTest(): string {
  return createHash('sha256').update(RUNNER_SOURCE).digest('hex');
}

export const RUN_CODE_TEST_CONSTANTS = { MAX_CALLS, MAX_RESULT_CHARS, DEFAULT_TIMEOUT_MS, MAX_PROTOCOL_CHARS };
export { RUNNER_SOURCE as RUNNER_SOURCE_FOR_TEST };
