import { createHash } from 'node:crypto';
import { canonicalJson } from '@briand/shared/record-schema';
import { ROUTINE_CADENCES, ROUTINE_KINDS, type RoutineCadence, type RoutineKind } from '@briand/shared/routines';
import { JobExecutionError } from '../../background-job-runner.js';
import type { InferenceTool } from '../../inference.js';
import { knownTimeZone } from '../../record-repair.js';
import { EXPLICIT_DELETE_CLAUSE_RE, isExplicitDeleteRequest } from '../intent.js';
import { type ChatTurnContext, defineChatTool } from '../types.js';

function buildRoutinesListTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'routines_list',
    'List the user’s scheduled proactive routines (briefings and condition watches) and recent briefing headlines.',
    {},
    [],
    async () => {
      const { routines, briefings, unreadCount } = ctx.workspace.routines.list(ctx.owner);
      return {
        result: {
          routines,
          unreadCount,
          recentBriefings: briefings.slice(0, 8).map(b => ({
            id: b.id,
            routineId: b.routineId,
            routineName: b.routineName,
            kind: b.kind,
            triggered: b.triggered,
            headline: b.headline,
            summary: b.summary,
            createdAt: b.createdAt,
            readAt: b.readAt,
          })),
        },
      };
    },
  );
}

function buildRoutineSaveTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'routine_save',
    'Create or update a proactive scheduled briefing or condition watch routine (e.g. "Every weekday at 8am, review my Events and Tasks and write me a brief"). Never call this for one-time summaries or questions about existing briefings. Routines read data, optionally check the web, deliver Inbox briefings + push notifications, and can optionally stage Inbox review cards — they never auto-write collections silently.',
    {
      routineId: {
        type: 'string',
        maxLength: 160,
        description: 'Existing routine ID when updating an existing routine.',
      },
      name: { type: 'string', minLength: 1, maxLength: 80, description: 'Short routine title.' },
      kind: {
        type: 'string',
        enum: [...ROUTINE_KINDS],
        description: '"briefing" always posts a summary; "watch" alerts only when the condition matches.',
      },
      prompt: {
        type: 'string',
        minLength: 5,
        maxLength: 2000,
        description: 'Instructions for what the routine should check and summarize.',
      },
      cadence: { type: 'string', enum: [...ROUTINE_CADENCES], description: 'How often the routine runs.' },
      hourLocal: {
        type: 'integer',
        minimum: 0,
        maximum: 23,
        description: 'Local hour (0–23) for daily/weekdays/weekly routines.',
      },
      timeZone: { type: 'string', maxLength: 64, description: 'IANA time zone (e.g. America/New_York).' },
      modules: {
        type: 'array',
        maxItems: 6,
        items: { type: 'string', maxLength: 2048 },
        description: 'Optional collection module URIs to inspect.',
      },
      allowWebSearch: { type: 'boolean', description: 'Allow read-only web search/fetch during runs.' },
      stageReviews: {
        type: 'boolean',
        description: 'Allow proposing Inbox review cards (never auto-writes).',
      },
      notifyPush: { type: 'boolean', description: 'Send a Web Push notification when triggered.' },
      enabled: { type: 'boolean', description: 'Whether the schedule is active.' },
    },
    ['name', 'kind', 'prompt', 'cadence'],
    async args => {
      if (ctx.context.lease.job.origin?.channel === 'mcp') {
        return {
          result: {
            status: 'routine_forbidden',
            message: 'Connected tools cannot create or modify scheduled routines.',
          },
        };
      }
      const routineId = typeof args.routineId === 'string' && args.routineId.trim() ? args.routineId.trim() : undefined;
      const kind = (ROUTINE_KINDS as readonly string[]).includes(String(args.kind))
        ? (args.kind as RoutineKind)
        : 'briefing';
      const cadence = (ROUTINE_CADENCES as readonly string[]).includes(String(args.cadence))
        ? (args.cadence as RoutineCadence)
        : 'daily';
      const timeZone = knownTimeZone(args.timeZone) ?? knownTimeZone(ctx.input.timeZone);
      const baseFields = {
        name: String(args.name),
        kind,
        prompt: String(args.prompt),
        cadence,
        ...(args.hourLocal !== undefined ? { hourLocal: Number(args.hourLocal) } : {}),
        ...(timeZone ? { timeZone } : {}),
        ...(Array.isArray(args.modules) ? { modules: args.modules as string[] } : {}),
      };
      const updatePayload = routineId
        ? {
            ...baseFields,
            ...(typeof args.allowWebSearch === 'boolean' ? { allowWebSearch: args.allowWebSearch } : {}),
            ...(typeof args.stageReviews === 'boolean' ? { stageReviews: args.stageReviews } : {}),
            ...(typeof args.notifyPush === 'boolean' ? { notifyPush: args.notifyPush } : {}),
            ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
          }
        : undefined;
      const createPayload = routineId
        ? undefined
        : {
            ...baseFields,
            allowWebSearch: args.allowWebSearch === true,
            stageReviews: args.stageReviews === true,
            notifyPush: args.notifyPush !== false,
            enabled: args.enabled !== false,
          };
      const opHash = createHash('sha256')
        .update(
          canonicalJson({ action: 'save', routineId: routineId ?? null, payload: updatePayload ?? createPayload }),
        )
        .digest('hex')
        .slice(0, 24);
      const exactPrior = ctx.state.routineWrites?.[opHash];
      if (exactPrior) {
        return {
          result: {
            ...exactPrior.result,
            status: 'already_saved',
            message: 'This routine update was already saved earlier in this turn.',
          },
        };
      }
      try {
        const saved = routineId
          ? ctx.workspace.routines.update(ctx.owner, routineId, updatePayload!)
          : ctx.workspace.routines.create(ctx.owner, createPayload!);
        const resultPayload = { status: routineId ? 'updated' : 'created', routine: saved };
        (ctx.state.routineWrites ??= {})[opHash] = {
          action: 'save',
          routineId: saved.id,
          result: resultPayload,
        };
        ctx.persist?.('routine_written');
        return { result: resultPayload };
      } catch (error) {
        if (error instanceof JobExecutionError) {
          return { result: { status: 'error', code: error.code, message: error.message } };
        }
        throw error;
      }
    },
  );
}

const ROUTINE_TARGET_RE =
  /\b(?:routine|routines|schedule|schedules|scheduled|briefing|briefings|watch|watches|reminder|reminders|alert|alerts|check-in|check-ins)\b/i;
const ROUTINE_KEEP_RE =
  /\b(?:keep|leave|except|(?:don['’]t|do\s+not|never|without)\s+(?:\w+\s+){0,2}(?:delet\w*|remov\w*|cancel\w*|drop\w*|clear\w*|eras\w*))\b/i;

function requestsRoutineDelete(text: string, name: string): boolean {
  if (!isExplicitDeleteRequest(text)) return false;
  const trimmed = name.trim();
  const nameRe =
    trimmed.length >= 3
      ? new RegExp(`(?<![a-z0-9])${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i')
      : undefined;
  const clauses = text
    .split(/[.!?;,\n]+|\b(?:and\s+then|then|and|but)\b|(?=\b(?:without|except)\b)/i)
    .map(c => c.trim())
    .filter(Boolean);
  const mentions = (c: string, byName: boolean) => (byName ? Boolean(nameRe?.test(c)) : ROUTINE_TARGET_RE.test(c));
  const kept = (byName: boolean) => clauses.some(c => ROUTINE_KEEP_RE.test(c) && mentions(c, byName));
  const deleted = (byName: boolean) =>
    clauses.some(c => !ROUTINE_KEEP_RE.test(c) && EXPLICIT_DELETE_CLAUSE_RE.test(c) && mentions(c, byName));
  return !kept(true) && (deleted(true) || (deleted(false) && !kept(false)));
}

function buildRoutineDeleteTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'routine_delete',
    'Delete one of the user’s scheduled routines.',
    {
      routineId: { type: 'string', minLength: 1, maxLength: 160 },
    },
    ['routineId'],
    async args => {
      if (ctx.context.lease.job.origin?.channel === 'mcp') {
        return {
          result: {
            status: 'routine_forbidden',
            message: 'Connected tools cannot delete scheduled routines.',
          },
        };
      }
      const routineId = String(args.routineId).trim();
      const opHash = createHash('sha256')
        .update(canonicalJson({ action: 'delete', routineId }))
        .digest('hex')
        .slice(0, 24);
      const exactPrior = ctx.state.routineWrites?.[opHash];
      if (exactPrior) {
        return {
          result: {
            ...exactPrior.result,
            status: 'already_deleted',
            message: 'This routine was already deleted earlier in this turn.',
          },
        };
      }
      const target = ctx.workspace.routines.list(ctx.owner).routines.find(r => r.id === routineId);
      if (!target) return { result: { status: 'not_found' } };
      const turnText = [ctx.input.text, ...(ctx.state.appliedSteerings ?? []).map(item => item.text)].join('\n');
      if (!requestsRoutineDelete(turnText, target.name)) {
        return {
          result: {
            status: 'routine_confirmation_required',
            message: 'Ask the user to explicitly confirm deleting this routine before calling routine_delete.',
          },
        };
      }
      try {
        const deleted = ctx.workspace.routines.delete(ctx.owner, routineId);
        const resultPayload = { status: deleted ? 'deleted' : 'not_found' };
        if (deleted) {
          (ctx.state.routineWrites ??= {})[opHash] = {
            action: 'delete',
            routineId,
            result: resultPayload,
          };
          ctx.persist?.('routine_written');
        }
        return { result: resultPayload };
      } catch (error) {
        if (error instanceof JobExecutionError) {
          return { result: { status: 'error', code: error.code, message: error.message } };
        }
        throw error;
      }
    },
  );
}

export function buildRoutineTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildRoutinesListTool(ctx), buildRoutineSaveTool(ctx), buildRoutineDeleteTool(ctx)];
}
