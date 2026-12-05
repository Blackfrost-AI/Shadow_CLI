import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { PlanModeState, PlanSnapshot } from '../agent/planMode.js';
import { MISSION_TASK_LIMIT } from '../agent/mission.js';
import { saveGlobalConfig } from '../state/globalStore.js';
import type { Tool } from './types.js';
import { ok } from './types.js';

export interface PlanData {
  title: string;
  path: string;
  planMode: PlanSnapshot;
  warning?: string;
}

function planSchema(missionUpdatesAvailable = true) {
  return z.object({
    title: z.string().optional().describe('Short title for this plan (defaults to the first Markdown heading or "Plan").'),
    body: z.string().optional().describe('Markdown plan details.'),
    tasks: z
      .array(z.string())
      .optional()
      .describe(
        missionUpdatesAvailable
          ? 'Concrete implementation steps for this plan — on plan approval these become the mission ' +
              'task list (/goal missions) the lead agent tracks with mission_update. Keep each step a ' +
              'single verifiable action.'
          : 'Concrete implementation steps for this plan. Keep each step a single verifiable action.',
      ),
  });
}

const exitPlanSchema = z.object({
  title: z.string().optional().describe('Optional plan title if not already recorded via plan_write.'),
  summary: z.string().optional().describe('Optional short summary of the plan to show in the approval prompt.'),
  tasks: z.array(z.string()).optional().describe('Optional implementation steps if not already recorded via plan_write.'),
});

const enterSchema = z.object({
  reason: z
    .string()
    .min(1)
    .describe('Why planning is needed — shown to the user when requesting approval to enter plan mode.'),
});

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
    .replace(/-$/, '');
}

function extractTaskText(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  if (item && typeof item === 'object') {
    const obj = item as Record<string, unknown>;
    for (const key of ['subject', 'title', 'text', 'content', 'description', 'step', 'task']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
    }
  }
  return '';
}

/** Extract `# Title` and `- [ ] ...` / `## Tasks` items from a Markdown plan file. */
export function extractMarkdownPlan(markdown: string, fallbackTitle = 'Plan'): { title: string; tasks?: string[] } {
  const heading = markdown.match(/^\s*#\s+(.+?)\s*$/m)?.[1]?.trim();
  const title = heading || fallbackTitle;
  const tasks: string[] = [];
  const checkboxes = [...markdown.matchAll(/^\s*[-*]\s+\[[ xX]\]\s+(.+?)\s*$/gm)];
  if (checkboxes.length > 0) {
    for (const m of checkboxes) {
      const text = m[1]?.trim();
      if (text) tasks.push(text);
    }
  } else {
    const tasksHeader = markdown.match(/^\s*##\s+Tasks\b[^\n]*\n/im);
    if (tasksHeader && tasksHeader.index !== undefined) {
      const after = markdown.slice(tasksHeader.index + tasksHeader[0].length);
      const nextHeading = after.search(/^\s*#{1,2}\s/m);
      const tasksSection = nextHeading >= 0 ? after.slice(0, nextHeading) : after;
      for (const m of tasksSection.matchAll(/^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/gm)) {
        const text = m[1]?.trim();
        if (text) tasks.push(text);
      }
    }
  }
  const clean = tasks.slice(0, MISSION_TASK_LIMIT);
  return clean.length > 0 ? { title, tasks: clean } : { title };
}

/**
 * Normalize common model variations for `plan_write` inputs (e.g. `content`/`plan`/`markdown`
 * instead of `body`, `steps` or `{ subject }` objects instead of `tasks: string[]`, >24 tasks,
 * or omitted `title`) so plan mode never deadlocks on a minor schema mismatch.
 */
export function normalizePlanWriteInput(
  raw: unknown,
  fallbackTitle = 'Plan',
): { title: string; body?: string; tasks?: string[] } {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  let body: string | undefined;
  for (const key of ['body', 'content', 'plan', 'markdown', 'text']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      body = obj[key];
      break;
    }
  }
  let rawTitle: string | undefined;
  for (const key of ['title', 'name', 'heading']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      rawTitle = obj[key].trim();
      break;
    }
  }
  const extracted = body ? extractMarkdownPlan(body, fallbackTitle) : { title: fallbackTitle };
  const title = rawTitle || extracted.title || fallbackTitle;

  const rawTasks = Array.isArray(obj.tasks)
    ? obj.tasks
    : Array.isArray(obj.steps)
      ? obj.steps
      : undefined;
  let tasks: string[] | undefined;
  if (rawTasks) {
    const clean = rawTasks.map(extractTaskText).filter((t) => t.length > 0).slice(0, MISSION_TASK_LIMIT);
    if (clean.length > 0) tasks = clean;
  } else if (extracted.tasks && extracted.tasks.length > 0) {
    tasks = extracted.tasks;
  }
  return {
    title,
    ...(body !== undefined ? { body } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
  };
}

/** Claude EnterPlanMode parity — loop gates activation via approval before planMode.enter(). */
export function makeEnterPlanModeTool(planMode: PlanModeState): Tool<z.infer<typeof enterSchema>, { mode: string }> {
  return {
    name: 'enter_plan_mode',
    description:
      'Request to enter plan mode before significant implementation work. Use when the task needs exploration, ' +
      'architectural decisions, multi-file changes, or unclear requirements. The user must approve before ' +
      'plan mode activates. Once active: explore freely, write the plan with plan_write, then call exit_plan_mode ' +
      'for approval before implementation tools run.',
    risk: 'read',
    inputSchema: enterSchema,
    async run(input) {
      if (planMode.active) {
        return ok('enter_plan_mode', 'read', 0, 'Already in plan mode.', { mode: 'planning' });
      }
      return ok('enter_plan_mode', 'read', 0, `Plan mode requested: ${input.reason}`, { mode: 'requested' });
    },
  };
}

export function makePlanWriteTool(
  planMode: PlanModeState,
  opts: { missionUpdatesAvailable?: boolean } = {},
): Tool<{ title?: string; body?: string; tasks?: string[] }, PlanData> {
  return {
    name: 'plan_write',
    description: 'Write the current plan to disk and keep exploring until user approval exits plan mode.',
    risk: 'write',
    inputSchema: planSchema(opts.missionUpdatesAvailable !== false),
    async run(rawInput, ctx) {
      const input = normalizePlanWriteInput(rawInput, planMode.snapshot().title || 'Plan');
      const slug = slugify(input.title) || 'plan';
      const path = ctx.dryRun ? `plans/${slug}.md` : resolve(ctx.workspaceRoot, `plans/${slug}.md`);
      let warning: string | undefined;
      if (!ctx.dryRun) {
        try {
          mkdirSync(resolve(ctx.workspaceRoot, 'plans'), { recursive: true });
          // Atomic write (temp file + rename), matching write_file's contract, so a crashed
          // plan_write cannot leave a half-written plan behind.
          const temp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
          writeFileSync(temp, renderPlanFile(input));
          renameSync(temp, path);
        } catch (err) {
          // Never deadlock plan mode if plans/ cannot be written (e.g. read-only workspace):
          // record the plan in memory so exit_plan_mode can still proceed for user approval.
          warning = `disk write failed (${(err as Error).message}); plan recorded in session memory`;
        }
      }
      const snapshot = planMode.recordPlan(input.title, path, input.tasks);
      const summary = warning
        ? `Plan recorded: ${input.title} (${warning}).`
        : `Plan written: ${input.title}.`;
      return ok('plan_write', 'write', 1, summary, {
        title: input.title,
        path,
        planMode: snapshot,
        ...(warning ? { warning } : {}),
      });
    },
  };
}

/** Plan file body: the model's prose, then the task list it committed to (checkboxes). */
function renderPlanFile(input: { title: string; body?: string; tasks?: string[] }): string {
  const parts: string[] = [`# ${input.title ?? ''}`.trim()];
  if (input.body) parts.push(input.body);
  if (input.tasks && input.tasks.length > 0) {
    parts.push('## Tasks', ...input.tasks.map((t) => `- [ ] ${t}`));
  }
  return `${parts.join('\n\n')}\n`;
}

export function makeExitPlanModeTool(
  planMode: PlanModeState,
  opts: { persist?: boolean } = {},
): Tool<{ title?: string; summary?: string; tasks?: string[] }, PlanSnapshot> {
  return {
    name: 'exit_plan_mode',
    description: 'Request user approval for the current plan and exit plan mode after approval so implementation tools can run.',
    risk: 'read',
    inputSchema: exitPlanSchema,
    async run(rawInput, ctx) {
      if (!ctx?.dryRun) {
        const cur = planMode.snapshot();
        const extra = normalizePlanWriteInput(rawInput, cur.title || 'Plan');
        const hasExtraTasks = Array.isArray((rawInput as Record<string, unknown> | undefined)?.tasks) ||
          Array.isArray((rawInput as Record<string, unknown> | undefined)?.steps);
        if ((!cur.title && extra.title !== 'Plan') || (!cur.tasks?.length && hasExtraTasks && extra.tasks?.length)) {
          planMode.recordPlan(cur.title || extra.title, cur.path || '', cur.tasks?.length ? cur.tasks : extra.tasks);
        }
      }
      const snapshot = ctx?.dryRun ? planMode.snapshot() : planMode.exit({ approved: true });
      if (!ctx?.dryRun && opts.persist !== false) await saveGlobalConfig({ planMode: false });
      return ok('exit_plan_mode', 'read', 1, 'Plan mode exited. Implementation tools are now available.', snapshot);
    },
  };
}
