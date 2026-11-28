import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isolateHome, assertStoreIsolated } from './helpers/isolateHome.js';

const isolated = isolateHome('cli-tui-uniformity');
const store = await import('../src/state/globalStore.js');
assertStoreIsolated(store.GLOBAL_DIR, isolated.home);

const { classifySlashCommand, resolveArgCompletions, buildShadowHelpLines } = await import('../src/tui/slashCatalog.js');
const { classifySlash, slashMatches } = await import('../src/tui/slashMenu.js');
const { findSlashCommand, runSlashCommand } = await import('../src/tui/slash.js');
const { isLiveSafeSlash, findTerminalCommand } = await import('../src/tui/commandCatalog.js');
const { runOpsCommand } = await import('../src/security/ops/operator.js');
const { runReplSlash } = await import('../src/cli/replSlash.js');
const { parseArgs } = await import('../src/cli/flags.js');
const { generateCompletionScript, runModelCommand, wantsHelp } = await import('../src/cli/cliCommands.js');
const { MenuOverlay } = await import('../src/app/menuOverlay.js');
const { PI_KEYS } = await import('../src/app/keymap.js');
const { buildShadowCommandSpecs, runShadowTheme } = await import('../src/app/slashHelpers.js');
const { ShadowAutocompleteProvider } = await import('../src/app/autocomplete.js');
const { Context } = await import('../src/agent/context.js');
const { SessionLog } = await import('../src/state/session.js');

after(() => rmSync(isolated.home, { recursive: true, force: true }));

test('slash classification is case-insensitive, passes filesystem paths through, and explains unavailable commands in both renderers', () => {
  assert.equal(findTerminalCommand('/HELP')?.name, '/help');
  assert.equal(findSlashCommand('/MODEL')?.name, '/model');

  const upperPi = classifySlashCommand('/HELP keys', 'pi', []);
  assert.equal(upperPi.kind, 'command');
  if (upperPi.kind === 'command') {
    assert.equal(upperPi.handler, 'help');
    assert.equal(upperPi.arg, 'keys');
  }

  // Filesystem paths never trigger "Unknown command" in either renderer.
  for (const path of ['/Users/craigmac/file.ts', '/etc/hosts', '/tmp']) {
    assert.equal(classifySlashCommand(path, 'pi', []).kind, 'message', `pi path ${path}`);
    assert.equal(classifySlashCommand(path, 'ink', []).kind, 'message', `ink path ${path}`);
  }

  // Renderer-unavailable commands report explicit unavailability instead of a typo in BOTH renderers.
  const jobsInInk = classifySlash('/jobs', []);
  assert.equal(jobsInInk.kind, 'unavailable');
  assert.match(jobsInInk.unavailableReason ?? '', /default Shadow terminal/);

  const vimInPi = classifySlashCommand('/vim', 'pi', []);
  assert.equal(vimInPi.kind, 'unavailable');
  if (vimInPi.kind === 'unavailable') assert.match(vimInPi.reason, /Ink-only/);

  // Transposition typos get a suggestion.
  const typo = classifySlashCommand('/modle', 'pi', []);
  assert.equal(typo.kind, 'typo');
  if (typo.kind === 'typo') assert.equal(typo.suggestion, '/model');
});

test('multi-word argument completions survive spaces and aliases inherit canonical completions', async () => {
  const cfg = {
    provider: 'mock',
    model: 'm',
    models: [
      { label: 'Opus', provider: 'anthropic', model: 'claude-opus-4-8' },
      { label: 'LocalGemma', provider: 'openai', model: '/tmp/gemma.gguf', gguf: '/tmp/gemma.gguf' },
    ],
  } as never;
  const ctx = { cfg, workspaceRoot: '/tmp', sessions: [], turns: [], extraRoots: [] };

  // Multi-word argument completions work after spaces in Ink slashMatches and shared resolver.
  const cfgMatches = slashMatches('/config set temp', undefined, ctx);
  assert.ok(cfgMatches.some((m) => m.name === '/config set temperature'));

  const motionMatches = slashMatches('/accessibility motion o', undefined, ctx);
  assert.ok(motionMatches.some((m) => m.name === '/accessibility motion off'));
  assert.ok(motionMatches.some((m) => m.name === '/accessibility motion on'));

  const mcpMatches = slashMatches('/mcp enable b', undefined, ctx);
  assert.ok(mcpMatches.some((m) => m.name === '/mcp enable browser'));

  const localMatches = slashMatches('/local use Local', undefined, ctx);
  assert.ok(localMatches.some((m) => m.name === '/local use LocalGemma'));

  // Shadow fullscreen autocomplete inherits completions for aliases (/color -> /theme) and covers /ops, /work, /skills.
  const specs = buildShadowCommandSpecs({
    opts: { cfg, workspaceRoot: '/tmp' } as never,
    tmuxClient: { list: async () => [] },
    getEffort: () => 'high',
    getRewindable: () => [],
    getAdditionalRoots: () => [],
    discoverCommands: () => [],
  });
  const provider = new ShadowAutocompleteProvider(specs, '/tmp');
  const signal = new AbortController().signal;

  const colorSuggestions = await provider.getSuggestions(['/color sh'], 0, 9, { signal });
  assert.ok(colorSuggestions?.items.some((i) => i.value === 'shadow'), '/color inherits /theme completions');

  const opsSuggestions = await provider.getSuggestions(['/ops st'], 0, 7, { signal });
  assert.ok(opsSuggestions?.items.some((i) => i.value === 'status'));

  const skillsSuggestions = await provider.getSuggestions(['/skills act'], 0, 11, { signal });
  assert.ok(skillsSuggestions?.items.some((i) => i.value === 'activate'));

  // Bare `/` filters out aliases.
  const bare = await provider.getSuggestions(['/'], 0, 1, { signal });
  assert.ok(bare?.items.length);
  assert.ok(!bare!.items.some((i) => i.value === '/new' || i.value === '/color' || i.value === '/exit'));

  // Shared resolver sanity for /ops and /work.
  assert.ok(resolveArgCompletions('/ops', 'rec', ctx).some((a) => a.value === 'recover'));
  assert.ok(resolveArgCompletions('/work', 'art', ctx).some((a) => a.value === 'artifacts'));
});

test('live-safe metadata marks read-only inspection commands while keeping state mutations deferred', () => {
  for (const cmd of ['/help', '/status', '/cost', '/usage', '/stats', '/copy', '/connections', '/session', '/files', '/branch']) {
    assert.equal(isLiveSafeSlash(cmd, 'pi'), true, `${cmd} should be live-safe in pi`);
  }
  for (const cmd of ['/clear', '/compact', '/effort low', '/model opus', '/resume', '/rewind 0', '/fork']) {
    assert.equal(isLiveSafeSlash(cmd, 'pi'), false, `${cmd} must stay deferred while busy`);
  }
});

test('Ink /model <label>, /memory set/show/delete, /skills unknown subcommand, and /copy validation match Shadow', (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-ink-parity-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const selected: string[] = [];
  const output: string[] = [];
  const ctx = {
    setLine() {},
    setMenuIndex() {},
    pushLine: (l: { text?: string; lines?: { text: string }[] }) => {
      if (l.text) output.push(l.text);
      for (const row of l.lines ?? []) output.push(row.text);
    },
    selectModelRef: { current: async (e: { label: string }) => { selected.push(e.label); } },
    copyLast: () => output.push('COPIED'),
    opts: {
      workspaceRoot: ws,
      cfg: {
        provider: 'mock',
        model: 'm',
        models: [{ label: 'Opus', provider: 'anthropic', model: 'claude-opus-4-8' }],
      },
    },
    currentRef: { current: { provider: 'mock', model: 'm' } },
  };

  runSlashCommand(ctx as never, findSlashCommand('/model')!, '/model Opus');
  assert.deepEqual(selected, ['Opus']);

  runSlashCommand(ctx as never, findSlashCommand('/memory')!, '/memory set release v12');
  runSlashCommand(ctx as never, findSlashCommand('/memory')!, '/memory show release');
  assert.ok(output.some((l) => l.includes('release: v12')));
  runSlashCommand(ctx as never, findSlashCommand('/memory')!, '/memory delete release');

  runSlashCommand(ctx as never, findSlashCommand('/skills')!, '/skills bogus');
  assert.ok(output.some((l) => l.includes('usage: /skills')));

  runSlashCommand(ctx as never, findSlashCommand('/copy')!, '/copy bogus');
  assert.ok(output.some((l) => l.includes('Usage: /copy [code]')));
  assert.ok(!output.includes('COPIED'));
});

test('/ops help prints usage even before any ops run exists', (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-ops-help-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const lines: string[] = [];
  runOpsCommand('help', { workspace: ws, sessionId: 's1', pushLine: (text) => lines.push(text) });
  assert.match(lines.join('\n'), /Usage: \/ops/);
});

test('progressive /help aligns long commands and /theme supports list and preview in Shadow', () => {
  const all = buildShadowHelpLines('all', [{ name: '/terminal-setup', desc: 'Configure Shift+Enter' }], PI_KEYS);
  const row = all.find((l) => l.text.includes('/terminal-setup'))!.text;
  assert.match(row, /\/terminal-setup\s{2,}Configure Shift\+Enter/);
  assert.ok(PI_KEYS.some((k) => k.key === 'Ctrl+P'));
  assert.ok(PI_KEYS.some((k) => k.key === 'Ctrl+R'));
  assert.ok(PI_KEYS.some((k) => k.key.includes('Alt+M')));

  const out: string[] = [];
  const host = {
    opts: { cfg: {} } as never,
    themeName: 'snowfall' as const,
    setThemeName: () => {},
    terminal: { write: () => {} } as never,
    tui: { flash: () => {} } as never,
    invalidateAll: () => {},
    pushLine: (p: { text: string; lines?: { text: string }[] }) => {
      out.push(p.text);
      for (const l of p.lines ?? []) out.push(l.text);
    },
  };
  runShadowTheme(host, 'list');
  assert.ok(out.some((l) => l.includes('snowfall') && l.includes('(current)')));
  out.length = 0;
  runShadowTheme(host, 'preview shadow');
  assert.ok(out.some((l) => l.includes('Theme preview: shadow')));
});

test('MenuOverlay supports / search across all commands and 1-9 numeric selection', () => {
  const dispatched: string[] = [];
  const tui = { requestRender: () => {}, showOverlay: () => ({ hide: () => {} }) };
  const menu = new MenuOverlay(tui as never, (cmd) => dispatched.push(cmd));
  menu.show();
  menu.handleInput('/');
  menu.handleInput('ops');
  assert.match(menu.render(100).join('\n'), /Ops status/);
  menu.handleInput('\r');
  assert.deepEqual(dispatched, ['/ops']);

  // Numeric selection jumps straight to the numbered item.
  const dispatched2: string[] = [];
  const menu2 = new MenuOverlay(tui as never, (cmd) => dispatched2.push(cmd));
  menu2.show();
  menu2.handleInput('\r'); // into Repository
  menu2.handleInput('3'); // 3rd item = /review
  menu2.handleInput('\r');
  assert.deepEqual(dispatched2, ['/review']);
});

test('REPL slash commands execute locally, pass paths through, and reject typos without calling the model', (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-repl-slash-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const out: string[] = [];
  let autonomy: 'manual' | 'auto-read' | 'auto-edit' | 'full' = 'auto-edit';
  let effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' = 'high';
  const sessionLog = SessionLog.open(ws);
  t.after(() => sessionLog.close());
  const host = {
    workspaceRoot: ws,
    version: '12.0.0',
    cfg: { provider: 'mock', model: 'mock-1', contextBudget: 100_000, effort } as never,
    provider: { name: 'mock', estimateTokens: () => 42 } as never,
    context: new Context({ contextBudget: 100_000, triggerRatio: 0.8, keepLastTurns: 4 }),
    sessionLog,
    getAutonomy: () => autonomy,
    setAutonomy: (l: typeof autonomy) => { autonomy = l; },
    getEffort: () => effort,
    setEffort: (e: typeof effort) => { effort = e; },
    write: (s: string) => { out.push(s); },
  };

  assert.equal(runReplSlash('/help', host), 'handled');
  assert.match(out.join(''), /REPL commands:/);
  assert.equal(runReplSlash('/autonomy full', host), 'handled');
  assert.equal(autonomy, 'full');
  assert.equal(runReplSlash('/status', host), 'handled');
  assert.match(out.join(''), /autonomy\s+full/);
  assert.equal(runReplSlash('/Users/craigmac/foo.ts', host), 'passthrough');
  assert.equal(runReplSlash('/statuz', host), 'handled');
  assert.match(out.join(''), /Did you mean \/status/);
  assert.equal(runReplSlash('/quit', host), 'exit');
});

test('CLI flags validate enums/numbers, support -p/positional prompt/--theme/--renderer, and completion/model subcommands work', async (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-cli-flags-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  assert.equal(parseArgs(['explain', 'the', 'code']).task, 'explain the code');
  assert.equal(parseArgs(['-p', 'hello']).task, 'hello');
  assert.equal(parseArgs(['--prompt', 'hello']).task, 'hello');
  assert.equal(parseArgs(['--theme', 'dark']).theme, 'og');
  assert.equal(parseArgs(['--renderer', 'ink']).renderer, 'ink');
  assert.equal(parseArgs(['--renderer', 'shadow']).renderer, 'pi');

  assert.throws(() => parseArgs(['--max-iterations', 'abc']), /non-negative integer/);
  assert.throws(() => parseArgs(['--web-port', '99999']), /between 0 and 65535/);
  assert.throws(() => parseArgs(['--autonomy', 'chaos']), /--autonomy must be/);
  assert.throws(() => parseArgs(['--effort', 'turbo']), /--effort must be/);
  assert.throws(() => parseArgs(['--theme', 'nonexistent']), /--theme must be/);
  assert.throws(() => parseArgs(['--renderer', 'vt100']), /--renderer must be/);
  assert.throws(() => parseArgs(['--task', 'a', 'b']), /positional prompt conflicts/);

  assert.equal(wantsHelp(['--help']), true);
  assert.equal(wantsHelp(['-h']), true);
  assert.equal(wantsHelp(['list']), false);

  for (const shell of ['bash', 'zsh', 'fish']) {
    const script = generateCompletionScript(shell);
    assert.ok(script && script.includes('shadow'), `${shell} completion script`);
  }
  assert.equal(generateCompletionScript('powershell'), null);

  const out: string[] = [];
  const err: string[] = [];
  assert.equal(await runModelCommand(['--help'], ws, async () => {}, (s) => out.push(s), (s) => err.push(s)), 0);
  assert.match(out.join(''), /usage: shadow model/);
  assert.equal(await runModelCommand(['add', 'FastTest', 'mock', 'mock-fast'], ws, async () => {}, (s) => out.push(s), (s) => err.push(s)), 0);
  assert.match(out.join(''), /Added model preset: FastTest/);
});
