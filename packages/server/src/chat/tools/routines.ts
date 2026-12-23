import { ROUTINE_CADENCES, ROUTINE_KINDS, type RoutineCadence, type RoutineKind } from '@briand/shared/routines';
import { JobExecutionError } from '../../background-job-runner.js';
import type { InferenceTool } from '../../inference.js';
import { knownTimeZone } from '../../record-repair.js';
import { requestedRoutineDelete, requestedRoutineSave } from '../intent.js';
import { type ChatTurnContext, defineChatTool, userTurnText } from '../types.js';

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
      if (!requestedRoutineSave(userTurnText(ctx), Boolean(routineId))) {
        return {
          result: {
            status: 'no_routine_requested',
            message: routineId
              ? 'Only update, pause, or resume an existing routine when the user explicitly asks to change it; omit routineId to create a new routine, or answer directly if they only asked a question.'
              : 'No new recurring routine was requested. Answer the user directly (or read existing briefings with routines_list) and ask for clarification before scheduling a routine.',
          },
        };
      }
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
      try {
        const saved = routineId
          ? ctx.workspace.routines.update(ctx.owner, routineId, {
              ...baseFields,
              ...(typeof args.allowWebSearch === 'boolean' ? { allowWebSearch: args.allowWebSearch } : {}),
              ...(typeof args.stageReviews === 'boolean' ? { stageReviews: args.stageReviews } : {}),
              ...(typeof args.notifyPush === 'boolean' ? { notifyPush: args.notifyPush } : {}),
              ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
            })
          : ctx.workspace.routines.create(ctx.owner, {
              ...baseFields,
              allowWebSearch: args.allowWebSearch === true,
              stageReviews: args.stageReviews === true,
              notifyPush: args.notifyPush !== false,
              enabled: args.enabled !== false,
            });
        return { result: { status: routineId ? 'updated' : 'created', routine: saved } };
      } catch (error) {
        if (error instanceof JobExecutionError) {
          return { result: { status: 'error', code: error.code, message: error.message } };
        }
        throw error;
      }
    },
  );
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
      if (!requestedRoutineDelete(userTurnText(ctx))) {
        return {
          result: {
            status: 'no_routine_requested',
            message: 'Only delete a routine when the user explicitly asks to remove or cancel it.',
          },
        };
      }
      try {
        const deleted = ctx.workspace.routines.delete(ctx.owner, String(args.routineId).trim());
        return { result: { status: deleted ? 'deleted' : 'not_found' } };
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
