/**
 * Live tool-execution telemetry & rate-limited Ops HUD cache for Shadow's Pi-TUI.
 *
 * Tracks:
 *  - Parallel active tool calls (`Map<callKey, LiveTool>`) so concurrent batches don't clobber each other
 *  - Live `shell_output` tail (last non-empty sanitized line) so long commands show live progress
 *  - Live `tool_call_partial` streaming argument progress before a large edit/write executes
 *  - Rate-limited `opsHud()` reads (max once per 2s) so rendering never opens SQLite 300×/sec
 */
import { sanitizeTerminalEscapes } from '../util/scrub.js';

export interface LiveToolEntry {
  key: string;
  name: string;
  argPreview: string;
  shellTail?: string;
}

function compactOneLine(text: string, max = 64): string {
  const flat = sanitizeTerminalEscapes(text, false).replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export class LiveToolTracker {
  private readonly active = new Map<string, LiveToolEntry>();
  private partialName: string | null = null;
  private partialBytes = 0;
  private thinking = false;
  private seq = 0;

  setThinking(active: boolean): void {
    this.thinking = active;
  }

  onToolCallPartial(name: string, bytesDelta: number): void {
    const clean = sanitizeTerminalEscapes(name, false);
    if (this.partialName !== clean) {
      this.partialName = clean;
      this.partialBytes = Math.max(0, bytesDelta);
    } else {
      this.partialBytes += Math.max(0, bytesDelta);
    }
  }

  onToolStart(callId: string | undefined, name: string, argPreview: string): void {
    this.thinking = false;
    this.partialName = null;
    this.partialBytes = 0;
    const key = callId || `${name}#${++this.seq}`;
    this.active.set(key, {
      key,
      name: sanitizeTerminalEscapes(name, false),
      argPreview: sanitizeTerminalEscapes(argPreview, false),
    });
  }

  onToolEnd(callId: string | undefined, name: string): void {
    if (callId && this.active.delete(callId)) return;
    // Fallback: drop the oldest active entry with matching tool name.
    const clean = sanitizeTerminalEscapes(name, false);
    for (const [k, v] of this.active) {
      if (v.name === clean) {
        this.active.delete(k);
        return;
      }
    }
  }

  onShellOutput(chunk: string): boolean {
    if (!chunk) return false;
    // Attach the most recent non-empty line to the active run_shell entry (or newest active tool).
    const lines = chunk.split(/\r?\n/);
    let lastNonEmpty = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      const cleaned = compactOneLine(lines[i]!, 48);
      if (cleaned) {
        lastNonEmpty = cleaned;
        break;
      }
    }
    if (!lastNonEmpty) return false;
    let target: LiveToolEntry | undefined;
    for (const entry of this.active.values()) {
      if (entry.name === 'run_shell' || entry.name === 'bash') target = entry;
    }
    if (!target) {
      const all = [...this.active.values()];
      target = all[all.length - 1];
    }
    if (!target || target.shellTail === lastNonEmpty) return false;
    target.shellTail = lastNonEmpty;
    return true;
  }

  clear(): void {
    this.active.clear();
    this.partialName = null;
    this.partialBytes = 0;
    this.thinking = false;
  }

  get activeCount(): number {
    return this.active.size;
  }

  format(): string | null {
    if (this.active.size === 1) {
      const [only] = this.active.values();
      if (!only) return null;
      const base = only.argPreview ? `${only.name}: ${only.argPreview}` : only.name;
      return only.shellTail ? `${base} · ${only.shellTail}` : base;
    }
    if (this.active.size > 1) {
      const entries = [...this.active.values()];
      const names = entries.slice(0, 3).map((e) => e.name).join(', ');
      const extra = entries.length > 3 ? ` +${entries.length - 3}` : '';
      const shell = entries.find((e) => e.shellTail)?.shellTail;
      return `${entries.length} tools (${names}${extra})${shell ? ` · ${shell}` : ''}`;
    }
    if (this.partialName) {
      const kb = this.partialBytes >= 1024 ? ` ${(this.partialBytes / 1024).toFixed(1)}KB` : '';
      return `preparing ${this.partialName}${kb}…`;
    }
    if (this.thinking) return 'thinking…';
    return null;
  }
}

/**
 * Rate-limited Ops HUD reader: prevents synchronous SQLite open/query/close on every
 * component render (previously called 5× per frame = ~300 SQLite queries/sec while streaming).
 */
export class OpsHudCache {
  private value = '';
  private lastReadAt = -Infinity;

  constructor(
    private readonly reader: (() => string) | undefined,
    private readonly ttlMs = 2_000,
  ) {}

  read(now = Date.now(), force = false): string {
    if (!this.reader) return '';
    if (!force && now - this.lastReadAt < this.ttlMs) return this.value;
    this.lastReadAt = now;
    try {
      this.value = this.reader() ?? '';
    } catch {
      this.value = '';
    }
    return this.value;
  }

  invalidate(): void {
    this.lastReadAt = -Infinity;
  }
}
