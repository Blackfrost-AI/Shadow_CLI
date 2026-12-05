/**
 * Compact line diff for the chat canvas — so an edit shows real +/- lines instead
 * of a one-line "edited N occurrences" summary. LCS-based, with a few lines of
 * context around each change and a hard cap so a huge edit can't flood the
 * transcript. UI-only: the diff rides on `ToolResult.meta` and is never serialized
 * back to the model. Pure + synchronous → easy to test.
 */
const MAX_LCS_CELLS = 2_000_000; // guard: skip O(n·m) diff for very large files
/** Unified-ish line diff of `oldText` → `newText`. Empty when nothing changed. */
export function diffLines(oldText, newText, opts = {}) {
    if (oldText === newText)
        return [];
    const context = opts.context ?? 3;
    const maxLines = opts.maxLines ?? 60;
    const a = oldText.split('\n');
    const b = newText.split('\n');
    // Strip common leading/trailing unchanged lines BEFORE the LCS cell guard. A 10-line edit in a
    // 5,000-line file previously failed with "(diff too large)" (5000² = 25M > 2M) even though the
    // actual changed span is tiny.
    let prefix = 0;
    const minLen = Math.min(a.length, b.length);
    while (prefix < minLen && a[prefix] === b[prefix])
        prefix++;
    let suffix = 0;
    while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
        suffix++;
    }
    const aMid = a.slice(prefix, a.length - suffix);
    const bMid = b.slice(prefix, b.length - suffix);
    if (aMid.length * bMid.length > MAX_LCS_CELLS) {
        return [{ tag: ' ', text: `(diff too large to display — ${a.length} → ${b.length} lines)` }];
    }
    const midDiff = lcsDiff(aMid, bMid);
    // Re-attach just enough surrounding context lines from the stripped prefix/suffix so collapse()
    // yields the exact same output (including leading/trailing `…` markers when omitted lines exist).
    const leadCtxStart = Math.max(0, prefix - context);
    const tailCtxEnd = Math.min(a.length, a.length - suffix + context);
    const leadCtx = a.slice(leadCtxStart, prefix).map((text) => ({ tag: ' ', text }));
    const tailCtx = a.slice(a.length - suffix, tailCtxEnd).map((text) => ({ tag: ' ', text }));
    const collapsedMid = collapse([...leadCtx, ...midDiff, ...tailCtx], context);
    const trimmed = [];
    if (leadCtxStart > 0 && collapsedMid[0]?.text !== '…')
        trimmed.push({ tag: ' ', text: '…' });
    trimmed.push(...collapsedMid);
    if (tailCtxEnd < a.length && trimmed[trimmed.length - 1]?.text !== '…')
        trimmed.push({ tag: ' ', text: '…' });
    if (trimmed.length > maxLines) {
        return [...trimmed.slice(0, maxLines), { tag: ' ', text: `… (${trimmed.length - maxLines} more diff lines)` }];
    }
    return trimmed;
}
function lcsDiff(a, b) {
    const n = a.length;
    const m = b.length;
    // dp[i][j] = LCS length of a[i:] and b[j:]
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            out.push({ tag: ' ', text: a[i] });
            i++;
            j++;
        }
        else if (dp[i + 1][j] >= dp[i][j + 1]) {
            out.push({ tag: '-', text: a[i] });
            i++;
        }
        else {
            out.push({ tag: '+', text: b[j] });
            j++;
        }
    }
    while (i < n)
        out.push({ tag: '-', text: a[i++] });
    while (j < m)
        out.push({ tag: '+', text: b[j++] });
    return out;
}
/** Keep changed lines + `context` lines around them; collapse long unchanged runs to a "…". */
function collapse(lines, context) {
    if (!lines.some((l) => l.tag !== ' '))
        return [];
    const keep = new Array(lines.length).fill(false);
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].tag !== ' ') {
            for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++)
                keep[k] = true;
        }
    }
    const out = [];
    let gap = false;
    for (let i = 0; i < lines.length; i++) {
        if (keep[i]) {
            out.push(lines[i]);
            gap = false;
        }
        else if (!gap) {
            out.push({ tag: ' ', text: '…' });
            gap = true;
        }
    }
    return out;
}
