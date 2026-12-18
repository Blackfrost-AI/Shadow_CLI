interface ShellScan {
  /** Every simple command found, as its unquoted words (quotes removed, escapes resolved). */
  commands: string[][];
  /** True when the top-level command list ends with a lone `&` (job backgrounded). */
  trailingAmp: boolean;
}

/**
 * Minimal quote-aware POSIX shell lexer — only what is needed to find COMMAND-POSITION words.
 * Text inside '…', "…" and heredoc bodies is data, never a command; `$(…)` and backticks
 * (including inside double quotes) open a nested command context. Not a full parser: on
 * malformed input (unterminated quotes) it flushes what it has, which can only under-report.
 */
export function scanShell(cmd: string): ShellScan {
  type Code = { kind: 'top' | 'subst' | 'bt'; words: string[]; cur: string; has: boolean; depth: number };
  type Frame = Code | { kind: 'dq' };
  const commands: string[][] = [];
  const stack: Frame[] = [{ kind: 'top', words: [], cur: '', has: false, depth: 0 }];
  let trailingAmp = false;
  const heredocs: { delim: string; strip: boolean }[] = [];

  const code = (): Code => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const f = stack[k]!;
      if (f.kind !== 'dq') return f;
    }
    return stack[0] as Code;
  };
  const endWord = (c: Code): void => {
    if (c.has) c.words.push(c.cur);
    c.cur = '';
    c.has = false;
  };
  const endCommand = (c: Code): void => {
    endWord(c);
    if (c.words.length) commands.push(c.words);
    c.words = [];
  };
  const append = (c: Code, s: string): void => {
    c.cur += s;
    c.has = true;
    if (c.kind === 'top') trailingAmp = false;
  };

  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const ch = cmd[i]!;
    const nx = cmd[i + 1];
    const top = stack[stack.length - 1]!;

    if (top.kind === 'dq') {
      const c = code();
      if (ch === '\\' && i + 1 < n) { append(c, nx!); i += 2; continue; }
      if (ch === '"') { stack.pop(); c.has = true; i++; continue; }
      if (ch === '$' && nx === '(') { stack.push({ kind: 'subst', words: [], cur: '', has: false, depth: 0 }); i += 2; continue; }
      if (ch === '`') { stack.push({ kind: 'bt', words: [], cur: '', has: false, depth: 0 }); i++; continue; }
      append(c, ch);
      i++;
      continue;
    }

    const c = top;
    if (ch === '\\') {
      if (nx === '\n') { i += 2; continue; } // line continuation
      if (i + 1 < n) append(c, nx!);
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = cmd.indexOf("'", i + 1);
      const end = close === -1 ? n : close;
      append(c, cmd.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (ch === '"') { c.has = true; if (c.kind === 'top') trailingAmp = false; stack.push({ kind: 'dq' }); i++; continue; }
    if (ch === '$' && nx === '(') {
      if (c.kind === 'top') trailingAmp = false;
      stack.push({ kind: 'subst', words: [], cur: '', has: false, depth: 0 });
      i += 2;
      continue;
    }
    if (ch === '`') {
      if (c.kind === 'bt') { endCommand(c); stack.pop(); code().has = true; i++; continue; }
      if (c.kind === 'top') trailingAmp = false;
      stack.push({ kind: 'bt', words: [], cur: '', has: false, depth: 0 });
      i++;
      continue;
    }
    if (ch === ')') {
      if (c.kind === 'subst' && c.depth === 0) { endCommand(c); stack.pop(); code().has = true; i++; continue; }
      if (c.depth > 0) c.depth--;
      endCommand(c);
      i++;
      continue;
    }
    if (ch === '(') { c.depth++; endCommand(c); if (c.kind === 'top') trailingAmp = false; i++; continue; }
    if (ch === '#' && !c.has) {
      while (i < n && cmd[i] !== '\n') i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') { endWord(c); i++; continue; }
    if (ch === '<' && nx === '<' && cmd[i + 2] !== '<') {
      // Heredoc: capture the delimiter; its body (after the next newline) is data.
      let j = i + 2;
      let strip = false;
      if (cmd[j] === '-') { strip = true; j++; }
      while (cmd[j] === ' ' || cmd[j] === '\t') j++;
      let delim = '';
      while (j < n && !/[\s;&|<>()]/.test(cmd[j]!)) {
        const d = cmd[j]!;
        if (d !== '"' && d !== "'" && d !== '\\') delim += d;
        j++;
      }
      if (delim) heredocs.push({ delim, strip });
      endWord(c);
      i = j;
      continue;
    }
    if (ch === '&') {
      const prev = cmd[i - 1];
      if (prev === '>' || prev === '<' || nx === '>') { append(c, ch); i++; continue; } // 2>&1, &>file
      if (nx === '&') { endCommand(c); if (c.kind === 'top') trailingAmp = false; i += 2; continue; }
      endCommand(c);
      if (c.kind === 'top') trailingAmp = true;
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      endCommand(c);
      if (c.kind === 'top' && ch !== '\n') trailingAmp = false;
      i++;
      if (ch === '\n' && heredocs.length) {
        // Skip each pending heredoc body up to and including its delimiter line.
        while (heredocs.length && i < n) {
          const { delim, strip } = heredocs[0]!;
          const eol = cmd.indexOf('\n', i);
          const lineEnd = eol === -1 ? n : eol;
          const line = cmd.slice(i, lineEnd);
          i = lineEnd + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === delim) heredocs.shift();
        }
        heredocs.length = 0;
      }
      continue;
    }
    append(c, ch);
    i++;
  }
  // Flush any unterminated nested contexts, innermost first.
  for (let k = stack.length - 1; k >= 0; k--) {
    const f = stack[k]!;
    if (f.kind !== 'dq') endCommand(f);
  }
  return { commands, trailingAmp };
}
