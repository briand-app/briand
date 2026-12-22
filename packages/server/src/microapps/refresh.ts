import { readFieldByPath, type AppDataSource } from '@briand/shared/app-data-sources';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { APP_CACHE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { hash, type MicroAppStore } from './types.js';

async function collectRefreshWork(
  store: MicroAppStore,
  owner: string,
  sources: readonly AppDataSource[],
  context: JobExecutionContext,
): Promise<Array<{ source: AppDataSource; params: Record<string, string> }>> {
  const work: Array<{ source: AppDataSource; params: Record<string, string> }> = [];
  for (const source of sources) {
    const bindings = Object.entries(source.parameters ?? {});
    if (!bindings.length) {
      work.push({ source, params: {} });
      continue;
    }
    const first = bindings[0]![1];
    if (bindings.some(([, binding]) => binding.module !== first.module || binding.path !== first.path))
      throw new JobExecutionError(
        'APP_REFRESH_SELECTION_REQUIRED',
        'This source looks up values from more than one collection. Open the app to choose them.',
        false,
      );
    const rows = await store.workspace.capture.records(owner, first.module, first.path, context);
    for (const row of rows.sort((a, b) => a.id.localeCompare(b.id))) {
      const params: Record<string, string> = {};
      for (const [name, binding] of bindings) {
        const value = readFieldByPath(row.data, binding.field);
        if (typeof value === 'string' || typeof value === 'number') params[name] = String(value);
      }
      if (Object.keys(params).length === bindings.length) work.push({ source, params });
    }
  }
  return work;
}

export async function runAppRefresh(
  store: MicroAppStore,
  raw: unknown,
  context: JobExecutionContext,
): Promise<JobOutcome> {
  if (!isRecord(raw) || typeof raw.appId !== 'string')
    throw new JobExecutionError('INVALID_APP_REFRESH', 'Choose an app to refresh.', false);
  const owner = context.lease.ownerDid;
  const app = (await store.workspace.apps(owner)).apps.find(item => item.appId === raw.appId);
  if (!app) throw new JobExecutionError('APP_NOT_FOUND', 'App not found.', false);
  const sources = app.manifest.dataSources ?? [];
  if (!sources.length)
    return { result: { appId: app.appId, message: 'This app reads current DWN records directly when opened.' } };
  if (!store.options.dataSources)
    throw new JobWaitError(
      'waiting_configuration',
      'APP_SOURCES_UNAVAILABLE',
      'Public data-source access is unavailable.',
    );

  const work = await collectRefreshWork(store, owner, sources, context);
  const cursor = Number.isSafeInteger(raw.cursor) && Number(raw.cursor) >= 0 ? Number(raw.cursor) : 0;
  const completed = new Set<string>(
    isRecord(context.lease.checkpoint) && Array.isArray(context.lease.checkpoint.completed)
      ? context.lease.checkpoint.completed
      : [],
  );
  for (const item of work.slice(cursor, cursor + 20)) {
    const key = `${app.appId}:${item.source.id}:${hash(canonicalJson(item.params))}:${hash(canonicalJson({ url: item.source.url, format: item.source.format, parameters: item.source.parameters ?? {} }))}`;
    if (completed.has(key)) continue;
    const result = await store.options.dataSources.read(item.source, item.params, context.signal);
    await store.workspace.capture.upsertModule(
      owner,
      APP_CACHE_PROTOCOL_URI,
      'cache',
      key,
      { appId: app.appId, sourceId: item.source.id, ...result },
      `${context.lease.job.id}:${hash(key).slice(0, 32)}`,
      context,
    );
    completed.add(key);
    context.checkpoint('refreshing_sources', { completed: [...completed] });
  }
  const next = cursor + 20;
  if (next < work.length)
    return {
      result: { appId: app.appId, continuing: true, processed: next, total: work.length },
      followups: [
        {
          kind: 'apps.refresh',
          title: `Continue refreshing ${app.name}`,
          input: { appId: app.appId, cursor: next },
          idempotencyKey: `refresh:${context.lease.job.id}:${next}`,
        },
      ],
    };
  await store.mutateAppRecord(owner, app.appId, `${context.lease.job.id}:refreshed`, context, latest => ({
    ...(latest ?? app),
    lastRefreshedAt: context.lease.job.createdAt,
  }));
  return { result: { appId: app.appId, refreshedAt: context.lease.job.createdAt, requests: work.length } };
}
