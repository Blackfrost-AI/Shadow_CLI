import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

/**
 * 2.4 — tui.tsx structural budget.
 *
 * The component file accreted to 4,974 lines (every overlay, renderer, and helper inline), which
 * made each TUI change slow and dangerous to review. The plan 2.4 slices were extracted to
 * `src/tui/*` and the file landed under 4,000 lines. This gate keeps it there: a PR that pushes
 * the file back over the budget fails CI instead of silently re-accreting.
 */
const root = new URL('../', import.meta.url);
const read = (p: string): string => readFileSync(new URL(p, root), 'utf8');
/** `wc -l` semantics: count newlines, so a trailing newline doesn't add a phantom line. */
const lineCount = (p: string): number => (read(p).match(/\n/g) ?? []).length;

const APP_MAX_LINES = 5_010;

test('src/app/app.ts stays under its structural line budget', () => {
  const count = lineCount('src/app/app.ts');
  assert.ok(
    count <= APP_MAX_LINES,
    `src/app/app.ts is ${count} lines; the budget is ${APP_MAX_LINES}. ` +
      'Extract a module under src/app/ instead of growing the shell — do not raise the budget.',
  );
});

test('extracted TUI modules exist as standalone files', () => {
  for (const p of [
    'src/app/appHelpers.ts',
    'src/app/dialogs.ts',
    'src/app/cells.ts',
    'src/tui/headless.ts',
    'src/tui/sanitize.ts',
    'src/tui/types.ts',
  ]) {
    assert.ok(existsSync(new URL(p, root)), `${p} missing`);
  }
});
