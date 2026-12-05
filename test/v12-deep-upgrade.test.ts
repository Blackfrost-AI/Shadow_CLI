import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isolateHome, assertStoreIsolated } from './helpers/isolateHome.js';
import { removeFixtureTree } from './helpers/removeFixtureTree.js';

const isolated = isolateHome('v12-deep-upgrade');
const { GLOBAL_DIR } = await import('../src/state/globalStore.js');
assertStoreIsolated(GLOBAL_DIR, isolated.home);
const { loadConfig } = await import('../src/config.js');
const { SessionLog } = await import('../src/state/session.js');
const { listRewindableTurns } = await import('../src/state/rewind.js');
after(async () => {
  await removeFixtureTree(isolated.home);
});

import { OpenAIProvider } from '../src/provider/openai.js';
import { ResponsesProvider } from '../src/provider/responses.js';
import { StreamLoopBreaker } from '../src/provider/streamLoopBreaker.js';
import { parseToolArgs } from '../src/provider/toolJson.js';
import { resolveFallbackEntry } from '../src/provider/fallback.js';
import { clampLocalContextBudget } from '../src/util/contextBudget.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ok } from '../src/tools/types.js';
import { Context } from '../src/agent/context.js';
import { EventBus } from '../src/agent/events.js';
import { WorkCenter } from '../src/app/workCenter.js';
import { headTailClamp, makeRunShell } from '../src/tools/runShell.js';
import { BgRegistry } from '../src/tools/bgShell.js';
import { applyHunks, parsePatch } from '../src/tools/applyPatch.js';
import { diffLines } from '../src/util/diff.js';
import { parseInline, wrapSpans } from '../src/util/markdown.js';
import { resolveClipboardBin } from '../src/util/clipboard.js';
import { InteractiveGate } from '../src/tui/gate.js';
import { printableText, isKeyChar, isSpaceKey } from '../src/app/overlayInput.js';
import { LiveToolTracker, OpsHudCache } from '../src/app/liveTools.js';
import { buildTurnImageBlocks, parseEditorCommand } from '../src/app/appHelpers.js';
import { PendingDialog } from '../src/app/dialogs.js';
import { ActivityPanel } from '../src/app/activity.js';
import { stripInvisible } from '../src/util/width.js';

// ── Wave 1: Config, 1M Context Auto-Scaling, KV-Cache & Reasoning Replay ─────

test('Wave 1: temperature is optional (not forced to 1.0) and sampling knobs parse cleanly', () => {
  const ws = mkdtempSync(join(tmpdir(), 'v12-cfg-'));
  try {
    const cfg = loadConfig(ws, { topP: 0.95, presencePenalty: 0.2, repetitionPenalty: 1.05 });
    assert.equal(cfg.temperature, undefined, 'unset temperature stays undefined so server defaults win');
    assert.equal(cfg.topP, 0.95);
    assert.equal(cfg.presencePenalty, 0.2);
    assert.equal(cfg.repetitionPenalty, 1.05);
    assert.equal(cfg.reasoningRoundtrip, 'turn');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('Wave 1: clampLocalContextBudget scales UP to 1M server window when not explicitly pinned', () => {
  const scaled = clampLocalContextBudget(128_000, 1_048_576, { explicit: false });
  assert.ok(scaled > 700_000, `expected >700K auto-scaled budget, got ${scaled}`);
  const pinned = clampLocalContextBudget(128_000, 1_048_576, { explicit: true });
  assert.equal(pinned, 128_000, 'explicit user budget is respected');
});

test('Wave 1: OpenAIProvider & ResponsesProvider enable promptCaching and preserve KV prefix', () => {
  const openai = new OpenAIProvider({ apiKey: 'k', baseUrl: 'http://127.0.0.1:8000/v1', model: 'local', selfHosted: true });
  const responses = new ResponsesProvider({ apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' });
  assert.equal(openai.promptCaching, true);
  assert.equal(responses.promptCaching, true);
});

test('Wave 1: ToolRegistry.toSchemas() caches array identity and appends revealed deferred tools monotonically', () => {
  const reg = new ToolRegistry();
  const makeDummy = (name: string, deferred = false) => ({
    name,
    description: name,
    risk: 'read' as const,
    deferred,
    inputSchema: z.object({ x: z.string() }),
    async run() {
      return ok(name, 'read', 1, 'ok', {});
    },
  });
  reg.register(makeDummy('alpha'));
  reg.register(makeDummy('beta'));
  reg.register(makeDummy('z_deferred', true));
  reg.register(makeDummy('a_deferred', true));

  const s1 = reg.toSchemas();
  const s2 = reg.toSchemas();
  assert.equal(s1, s2, 'unchanged schema array is cached by reference');
  assert.deepEqual(s1.map((t) => t.name), ['alpha', 'beta']);

  reg.reveal(['z_deferred']);
  const s3 = reg.toSchemas();
  assert.deepEqual(s3.map((t) => t.name), ['alpha', 'beta', 'z_deferred']);

  // Revealing an earlier-alphabetical deferred tool must APPEND at tail, never reorder prefix.
  reg.reveal(['a_deferred']);
  const s4 = reg.toSchemas();
  assert.deepEqual(s4.map((t) => t.name), ['alpha', 'beta', 'z_deferred', 'a_deferred']);
});

// ── Wave 2: StreamLoopBreaker, String-Aware repairJson, Scoped Fallback ──────

test('Wave 2: StreamLoopBreaker catches escape runaways, periodic blocks, and think oscillation without false positives', () => {
  // 1. JSON escape runaway inside tool_args (threshold >= 512)
  const b1 = new StreamLoopBreaker();
  const hit = b1.observe({ type: 'tool_call_partial', id: 'c1', name: 'write_file', jsonDelta: '{"code":"' + '\\'.repeat(550) });
  assert.ok(hit && hit.channel === 'tool_args', `expected tool_args trip, got ${JSON.stringify(hit)}`);
  assert.match(hit.reason, /repeated/);

  // 2. Exact periodic block loop (MIN_PERIODIC_SPAN = 960 chars)
  const b2 = new StreamLoopBreaker();
  const block = 'Let me reconsider the boundary condition for this register carefully. ';
  let hit2 = null;
  for (let i = 0; i < 18; i++) {
    hit2 = b2.observe({ type: 'thinking', delta: block });
    if (hit2) break;
  }
  assert.ok(hit2 && hit2.channel === 'thinking', `expected thinking trip, got ${JSON.stringify(hit2)}`);
  assert.match(hit2.reason, /repeating|loop/);

  // 3. Normal decorative ASCII/Markdown table separator must NOT false-trigger
  const b3 = new StreamLoopBreaker();
  assert.equal(b3.observe({ type: 'text', delta: '| ' + '-'.repeat(120) + ' |\n' + '='.repeat(120) }), null);
});

test('Wave 2: parseToolArgs repair leaves Python True/False/None inside string payloads intact', () => {
  const payload = '{"code": "flag = True\\nother = False\\nval = None\\nitems = [1, 2,]", "ok": True,}';
  const res = parseToolArgs(payload);
  assert.equal(res.ok, true);
  assert.equal(res.repaired, true);
  const parsed = res.value as { code: string; ok: boolean };
  assert.equal(parsed.ok, true, 'structural Python True outside strings repaired');
  assert.equal(parsed.code, 'flag = True\nother = False\nval = None\nitems = [1, 2,]', 'string contents preserved verbatim');
});

test('Wave 2: resolveFallbackEntry respects provider/baseUrl/selfHosted isolation', () => {
  const entries = [
    { label: 'cloud-m', provider: 'openai' as const, model: 'shared', baseUrl: 'https://api.example.com/v1', selfHosted: false, fallback: 'cloud-fb' },
    { label: 'cloud-fb', provider: 'openai' as const, model: 'cloud-fb', baseUrl: 'https://api.example.com/v1', selfHosted: false },
    { label: 'local-m', provider: 'openai' as const, model: 'shared', baseUrl: 'http://127.0.0.1:8000/v1', selfHosted: true, fallback: 'backup' },
    { label: 'local-fb', provider: 'openai' as const, model: 'backup', baseUrl: 'http://127.0.0.1:8000/v1', selfHosted: true },
  ];
  const matched = resolveFallbackEntry('shared', entries, undefined, {
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    selfHosted: true,
  });
  assert.equal(matched?.label, 'local-fb');
});

// ── Wave 3: Patched Session Deltas, No-Op Dedupe & WorkCenter Noise ──────────

test('Wave 3: SessionLog writes patched delta for in-place microcompact edits and dedupes no-ops', () => {
  const ws = mkdtempSync(join(tmpdir(), 'v12-sess-'));
  try {
    const log = SessionLog.open(ws);
    const ctx = new Context({ contextBudget: 100_000, triggerRatio: 0.8, keepLastTurns: 4 });
    ctx.pinTask({ role: 'user', content: [{ type: 'text', text: 'Inspect big file' }] });
    ctx.append({ role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.ts' } }] });
    ctx.append({ role: 'user', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'x'.repeat(20_000), ok: true }] });
    ctx.append({ role: 'assistant', content: [{ type: 'text', text: 'Done reading.' }] });

    log.recordSnapshot(ctx, 1);
    const sizeAfter1 = statSync(log.path).size;

    // No-op snapshot must write zero bytes.
    log.recordSnapshot(ctx, 1);
    assert.equal(statSync(log.path).size, sizeAfter1, 'duplicate identical snapshot writes 0 bytes');

    // Simulate microcompact() clearing message index 2 in-place on the underlying context buffer.
    const msgs = ctx.requestMessages();
    msgs[2] = { role: 'user', content: [{ type: 'tool_result', toolCallId: 'c1', content: '[compacted]', ok: true }] };
    log.recordSnapshot(ctx, 2);

    const lines = readFileSync(log.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const last = lines[lines.length - 1]!;
    assert.equal(last.kind, 'context_snapshot');
    assert.equal(last.format, 'delta', 'in-place edit emits a delta snapshot instead of rewriting full history');
    const lastData = last.data as { patched?: unknown[] };
    assert.ok(Array.isArray(lastData.patched) && lastData.patched.length === 1, 'delta carries patched entry');

    const restored = SessionLog.findLatestSnapshot(log.path) as { messages: Array<{ content: Array<{ type: string; content?: string }> }> } | null;
    assert.ok(restored);
    assert.equal(restored!.messages[2]!.content[0]!.content, '[compacted]', 'patched delta replays cleanly');

    const turns = listRewindableTurns(log.path);
    assert.ok(turns.length >= 2, 'incremental listRewindableTurns tracks both turns');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('Wave 3: WorkCenter does not notify listeners on main-loop tool calls', () => {
  const wc = new WorkCenter();
  const bus = new EventBus();
  wc.subscribe(bus);
  let notifications = 0;
  wc.onUpdate(() => { notifications++; });
  bus.emit({ type: 'tool_start', call: { id: 'c1', name: 'read_file', input: { path: 'a.ts' } }, risk: 'read' });
  bus.emit({
    type: 'tool_end',
    call: { id: 'c1', name: 'read_file', input: { path: 'a.ts' } },
    result: ok('read_file', 'read', 1, 'ok', {}),
  });
  assert.equal(notifications, 0, 'main-loop tool events must not wake WorkCenter listeners');
});

// ── Wave 4: Tool Layer & Rendering Ergonomics ────────────────────────────────

test('Wave 4: headTailClamp keeps both head and error tail plus log path hint', () => {
  const big = 'HEAD_START\n' + 'x'.repeat(20_000) + '\nFINAL_TRACEBACK_ERROR: boom';
  const clamped = headTailClamp(big, 1_000, '/tmp/run.out.log');
  assert.ok(clamped.includes('HEAD_START'), 'head preserved');
  assert.ok(clamped.includes('FINAL_TRACEBACK_ERROR: boom'), 'tail preserved');
  assert.ok(clamped.includes('/tmp/run.out.log'), 'log path hint included');
});

test('Wave 4: run_shell kills foreground process on explicit Esc/Ctrl+C abort (does not promote)', async (t) => {
  if (process.platform === 'win32') return t.skip('posix shell only');
  const ws = mkdtempSync(join(tmpdir(), 'v12-sh-'));
  try {
    const bg = new BgRegistry();
    const shell = makeRunShell({ sandbox: 'off', bg });
    const ac = new AbortController();
    const run = shell.run(
      { command: 'sleep 5; echo should_not_finish', timeout_ms: 60_000 },
      { workspaceRoot: ws, signal: ac.signal, log: () => {}, dryRun: false },
    );
    await new Promise((r) => setTimeout(r, 150));
    ac.abort(); // explicit Esc/Ctrl+C (NOT 'user_steer')
    const res = await run;
    assert.equal(res.ok, false, 'explicit abort must fail, not silently return ok: true');
    assert.equal(res.error?.code, 'aborted');
    assert.equal(res.data?.promotedId, undefined, 'explicit abort must NOT promote to background');
    assert.equal(bg.list().length, 0, 'no leaked background shell');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('Wave 4: diffLines diffs a 2,500-line file cleanly instead of returning diff too large', () => {
  const lines = Array.from({ length: 2_500 }, (_, i) => `line_${i}`);
  const oldText = lines.join('\n');
  lines[1250] = 'line_1250_MODIFIED';
  const newText = lines.join('\n');
  const d = diffLines(oldText, newText);
  assert.ok(d.some((l) => l.tag === '-' && l.text === 'line_1250'), 'shows removed line');
  assert.ok(d.some((l) => l.tag === '+' && l.text === 'line_1250_MODIFIED'), 'shows added line');
  assert.ok(!d.some((l) => l.text.includes('diff too large')), 'must not bail out on large files with small edits');
});

test('Wave 4: parseInline keeps snake_case intact and wrapSpans preserves link metadata', () => {
  const spans = parseInline('use run_shell or edit_file and foo_bar_baz');
  assert.equal(spans.map((s) => s.text).join(''), 'use run_shell or edit_file and foo_bar_baz');
  assert.ok(spans.every((s) => !s.italic && !s.bold), 'intra-word underscores must not italicize/bold');

  const emph = parseInline('normal _italic_ and __bold__');
  assert.ok(emph.some((s) => s.text === 'italic' && s.italic));
  assert.ok(emph.some((s) => s.text === 'bold' && s.bold));

  const wrapped = wrapSpans(parseInline('see [Blackfrost Docs](https://blackfrost.ai/docs) now'), 24);
  const flat = wrapped.flat();
  assert.ok(flat.some((s) => s.linkLabel && s.url === 'https://blackfrost.ai/docs'), 'url & linkLabel survive wrapSpans');
  assert.ok(flat.some((s) => s.link), 'dim link tail flag survives wrapSpans');
});

test('Wave 4: applyHunks preserves indentation on full-trim fuzzy match (EQ[2])', () => {
  const src = 'def f():\n    x = 1\n    y = 2\n    return x + y\n';
  const patch = parsePatch('*** Begin Patch\n*** Update File: a.py\n@@\n x = 1\n-y = 2\n+y = 99\n return x + y\n*** End Patch');
  assert.ok(patch.ok && patch.ops[0]?.kind === 'update');
  const applied = applyHunks(src, patch.ops[0].hunks);
  assert.ok(applied.ok);
  assert.equal(applied.content, 'def f():\n    x = 1\n    y = 99\n    return x + y\n');
});

test('Wave 4: resolveClipboardBin skips wl-copy on Linux when WAYLAND_DISPLAY is unset', () => {
  const spec = resolveClipboardBin('linux', { WAYLAND_DISPLAY: '' });
  assert.notEqual(spec?.bin, 'wl-copy');
});

// ── Wave 5: Shadow Pi-TUI Parity, Kitty CSI-u, Live Tools & Gate Safety ──────

test('Wave 5: Kitty CSI-u helpers decode shifted/disambiguated keys cleanly', () => {
  assert.equal(printableText('\x1b[71;2u'), 'G');
  assert.equal(isKeyChar('\x1b[71;2u', 'G'), true);
  assert.equal(isKeyChar('\x1b[47u', '/'), true);
  assert.equal(isSpaceKey('\x1b[32u'), true);
  assert.equal(printableText('\x1b[27u'), null, 'Escape CSI-u is not printable text');
});

test('Wave 5: LiveToolTracker tracks parallel tools + shell tail; OpsHudCache rate-limits reads', () => {
  const tracker = new LiveToolTracker();
  tracker.onToolCallPartial('edit_file', 2048);
  assert.match(tracker.format() ?? '', /preparing edit_file/);
  tracker.onToolStart('c1', 'run_shell', '$ npm test');
  tracker.onShellOutput('running...\n12 passed\n');
  assert.match(tracker.format() ?? '', /run_shell: \$ npm test · 12 passed/);
  tracker.onToolStart('c2', 'grep', 'TODO');
  assert.match(tracker.format() ?? '', /2 tools \(run_shell, grep\)/);
  tracker.onToolEnd('c1', 'run_shell');
  assert.equal(tracker.format(), 'grep: TODO');

  let reads = 0;
  const cache = new OpsHudCache(() => `ops #${++reads}`, 2_000);
  assert.equal(cache.read(1000), 'ops #1');
  assert.equal(cache.read(1500), 'ops #1', 'cached within TTL');
  assert.equal(cache.read(3500), 'ops #2', 'refreshed past TTL');
});

test('Wave 5: InteractiveGate settles pre-aborted signals immediately without deadlocking', async () => {
  const gate = new InteractiveGate();
  const ac = new AbortController();
  ac.abort();
  const decision = await gate.request({
    id: 'req-1',
    kind: 'permission',
    call: { id: 'c1', name: 'run_shell', input: { command: 'ls' } },
    risk: 'exec',
    preview: '$ ls',
    reason: 'test',
    signal: ac.signal,
  });
  assert.equal(decision, 'deny');
  assert.equal(gate.awaiting, false);
});

test('Wave 5: neutral ImageBlock, argv-safe parseEditorCommand, PendingDialog diff & ActivityPanel wrap', () => {
  const blocks = buildTurnImageBlocks([{ mediaType: 'image/png', data: 'AAAA' }]);
  assert.deepEqual(blocks, [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }]);

  assert.deepEqual(parseEditorCommand('code --wait'), { bin: 'code', args: ['--wait'] });
  assert.deepEqual(parseEditorCommand('"/Applications/Visual Studio Code.app/bin/code" -w'), {
    bin: '/Applications/Visual Studio Code.app/bin/code',
    args: ['-w'],
  });

  // PendingDialog renders inline diff for edit_file and accepts Kitty Escape on questions
  let answered: unknown = null;
  const dlg = new PendingDialog(
    {
      id: 'req-2',
      kind: 'permission',
      call: { id: 'e1', name: 'edit_file', input: { path: 'foo.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' } },
      risk: 'write',
      preview: 'edit_file foo.ts',
      reason: 'write',
    },
    {
      decide: (d) => { answered = d; },
      onQuestionIndexChange: () => {},
      repaint: () => {},
      getAutonomy: () => 'manual',
      selections: {},
      cursors: {},
    },
    () => ({ cols: 100, rows: 30 }),
  );
  const rendered = stripInvisible(dlg.render(100).join('\n'));
  assert.match(rendered, /const a = 1;/, 'inline diff shows removed line');
  assert.match(rendered, /const a = 2;/, 'inline diff shows added line');
  dlg.handleInput('\x1b[27u'); // Kitty CSI-u Escape
  assert.equal(answered, 'deny');

  // ActivityPanel wrapIndent preserves every character across wraps (no 4-char ANSI slice bug)
  const longCmd = 'echo ' + '0123456789'.repeat(8);
  const panel = new ActivityPanel(
    [{ n: 1, turn: 1, name: 'run_shell', arg: longCmd, ok: true, durationMs: 120, summary: 'ok' }],
    () => {},
    () => 30,
  );
  const out = stripInvisible(panel.render(45).join('\n')).replace(/\s+/g, '');
  assert.ok(out.includes('0123456789'.repeat(8)), 'no 4-char wrap deletion in ActivityPanel');
});
