import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineImageEsc, supportsInlineImages, formatBytes, canOpenViewer, saveImage } from '../src/util/termImage.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';

// A real 1×1 PNG (valid header so any terminal that decodes won't choke on garbage).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/** Run `fn` with TERM env vars overridden, then restore. inlineProtocol() reads process.env live. */
function withTerm(env: Record<string, string | undefined>, fn: () => void): void {
  const keys = ['TERM_PROGRAM', 'TERM', 'LC_TERMINAL'] as const;
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) prev[k] = process.env[k];
  try {
    for (const k of keys) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test('supportsInlineImages: gated on TTY + known terminal (env-explicit, deterministic)', () => {
  assert.equal(supportsInlineImages({ isTTY: false, env: {} }), false, 'never when not a TTY');
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM_PROGRAM: 'iTerm.app' } }), true);
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM_PROGRAM: 'ghostty' } }), true);
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM: 'kitty' } }), true);
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM_PROGRAM: 'WezTerm' } }), true);
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM: 'xterm-256color' } }), false, 'unknown terminal');
  // F02-03: inside tmux the OSC 1337 / Kitty payloads never reach the outer terminal unless the
  // user configured allow-passthrough — and there is no runtime signal for that. Claiming success
  // used to suppress the save+open fallback too, so images SILENTLY vanished. Fail closed: under
  // tmux we always take the durable placeholder + save/open path, regardless of the outer hint.
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM_PROGRAM: 'tmux', LC_TERMINAL: 'iTerm2' } }), false, 'tmux + capable outer still fails closed');
  assert.equal(supportsInlineImages({ isTTY: true, env: { TERM_PROGRAM: 'tmux' } }), false, 'tmux with no outer hint');
  assert.equal(supportsInlineImages({ isTTY: true, env: { TMUX: '/tmp/tmux-501/default,12345,0', TERM_PROGRAM: 'iTerm.app' } }), false, 'TMUX socket env also fails closed');
});

test('inlineImageEsc: iTerm2 → OSC 1337 with inline=1, width, name, and inlined base64', () => {
  withTerm({ TERM_PROGRAM: 'iTerm.app' }, () => {
    const esc = inlineImageEsc(PNG, { cols: 40, name: 'dot.png' });
    assert.ok(esc, 'iTerm2 is supported → non-null');
    assert.ok(esc!.startsWith('\x1b]1337;File=inline=1;'), 'OSC 1337 inline header');
    assert.ok(esc!.includes('width=40;'), 'cell width set');
    assert.ok(esc!.includes(`name=${Buffer.from('dot.png').toString('base64')};`), 'base64-encoded name set per iTerm2 OSC 1337 spec');
    assert.ok(esc!.endsWith('\x07'), 'BEL-terminated');
    assert.ok(esc!.includes(PNG.toString('base64')), 'base64 bytes inlined');
  });
});

test('inlineImageEsc: Kitty → the APC G graphics protocol (direct PNG f=100,t=d)', () => {
  withTerm({ TERM_PROGRAM: 'kitty' }, () => {
    const esc = inlineImageEsc(PNG, { cols: 20 });
    // The APC introducer is ESC _ (0x1b 0x5f) followed by 'G'. Direct PNG transmission uses
    // f=100,t=d (t=f expects a base64 filepath and fails when given raw PNG bytes).
    assert.ok(esc!.startsWith('\x1b_G'), 'Kitty APC opener (ESC _ G, not ESC G)');
    assert.equal(esc!.charCodeAt(1), 0x5f, 'byte 1 must be the APC introducer 0x5f');
    assert.ok(esc!.includes('a=T,f=100,t=d'), 'direct PNG controls on the first chunk');
    assert.ok(esc!.includes('\x1b\\'), 'ST-terminated');
    assert.ok(esc!.includes(PNG.toString('base64')), 'base64 bytes present');
  });
});

test('inlineImageEsc: null on an unsupported terminal', () => {
  withTerm({}, () => {
    assert.equal(inlineImageEsc(PNG), null, 'unknown terminal → no inline escape');
  });
});

test('inlineImageEsc: null when the image exceeds the inline size cap (even on a capable terminal)', () => {
  withTerm({ TERM_PROGRAM: 'iTerm.app' }, () => {
    const big = Buffer.alloc(1_100_000, 0);
    assert.equal(inlineImageEsc(big), null, 'too large to inline cleanly → save/open fallback');
  });
});

test('formatBytes: B / KB / MB tiers', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(1_500_000), '1.4 MB');
});

// ── the GUI viewer must never launch when nobody is watching ─────────────────────────────────
test('canOpenViewer: only on a real interactive terminal', () => {
  // The distinction that was missing. supportsInlineImages() false means EITHER "a TTY that
  // can't draw inline" (open the viewer) OR "not a terminal at all" (piped/headless/CI/test),
  // where launching Preview is exactly wrong — and is what spammed the operator's screen on
  // every `npm test`, one window per run, each showing a 7-byte fixture.
  assert.equal(canOpenViewer({}, false), false, 'never on a non-TTY');
  assert.equal(canOpenViewer({}, true), true, 'yes on a plain interactive terminal');
  assert.equal(canOpenViewer({ SHADOW_NO_IMAGE_OPEN: '1' }, true), false, 'explicit opt-out wins');
  assert.equal(canOpenViewer({ NODE_ENV: 'test' }, true), false, 'never from a test runner');
});

test('saveImage writes the bytes and never opens anything', () => {
  const p = saveImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png', '/var/folders/xy/tmp/pic.png');
  assert.ok(existsSync(p));
  assert.equal(readFileSync(p).length, 4);
  // basename first: the filename used to embed the whole flattened directory path, which is why
  // the cache filled with `_var_folders_cz_…-<uuid>.png` entries nobody could identify.
  assert.match(basename(p), /^pic\.png-[0-9a-f-]{36}\.png$/);
  assert.ok(!basename(p).includes('_var_folders'), 'the directory must not leak into the name');
  rmSync(p, { force: true });
});

test('an unknown media type still gets a usable extension', () => {
  // `??` did not fall through on extname()'s empty string, so this produced a file with NO
  // extension — which the OS viewer reports as an unrecognized format even for valid bytes.
  const p = saveImage(Buffer.from([1, 2, 3]), 'application/octet-stream', 'noext');
  assert.match(basename(p), /\.png$/);
  rmSync(p, { force: true });
});

test('a hostile name extension never becomes the saved file extension (open-exec RCE guard)', () => {
  // macOS `open` EXECUTES a .command/.sh file in Terminal. The name is tool-influenced, so an
  // unknown media type must NOT inherit `.command` from it — the cache file always gets a known
  // image extension and is handed to Preview, never a shell. (S1, 11.7.0 review.)
  for (const hostile of ['payload.command', 'run.sh', 'evil.app', 'x.html']) {
    const p = saveImage(Buffer.from([1, 2, 3]), 'application/octet-stream', hostile);
    assert.match(basename(p), /\.png$/, `${hostile} must not keep its executable extension`);
    assert.ok(!/\.(command|sh|app|html)$/.test(basename(p)), 'no executable extension survives');
    rmSync(p, { force: true });
  }
});
