import assert from 'node:assert/strict';
import test from 'node:test';
import type { PersonalApp, PersonalAppSuggestion } from '@briand/shared/personal-apps';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { buildShareAppUrls } from '@briand/web/share-app-urls';
import { deriveReceiptAppIdeas, EVENTS_MODULE_URI, TASKS_MODULE_URI } from '@briand/web/app-ideas';
import {
  appBuildSteps,
  appLibraryStatus,
  describeVerification,
  extractPublicationState,
  jobStep,
} from '@briand/web/job-progress';

const WATCHLIST_MODULE_URI = 'https://enbox.id/modules/stock-watchlists/v1';

const sampleApp = (overrides: Partial<PersonalApp> = {}): PersonalApp => ({
  schemaVersion: 1,
  appId: 'app-events-1',
  name: 'Conference Schedule',
  description: 'Events schedule',
  status: 'published',
  currentVersion: 'v-1',
  publishedVersion: 'v-1',
  publishedUrl: 'https://events-1.on.briand.app',
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
  manifest: {
    schemaVersion: 1,
    appId: 'app-events-1',
    name: 'Conference Schedule',
    description: 'Events schedule',
    runtimeVersion: 1,
    bindings: [{ module: EVENTS_MODULE_URI, fingerprint: 'fp', paths: ['event'], permissions: ['read', 'write'] }],
    dataSources: [],
  },
  ...overrides,
});

test('buildShareAppUrls enforces canonical HTTPS, preserves base path, appends ?demo=1, and rejects internal/wallet links', () => {
  const basic = buildShareAppUrls('https://my-app.on.briand.app');
  assert.deepEqual(basic, {
    hostname: 'my-app.on.briand.app',
    ownWalletUrl: 'https://my-app.on.briand.app/',
    sampleDataUrl: 'https://my-app.on.briand.app/?demo=1',
  });

  const subPath = buildShareAppUrls('https://apps.briand.app/a/demo-123/?invite=secret&foo=bar#hash');
  assert.deepEqual(subPath, {
    hostname: 'apps.briand.app',
    ownWalletUrl: 'https://apps.briand.app/a/demo-123/',
    sampleDataUrl: 'https://apps.briand.app/a/demo-123/?demo=1',
  });

  const noDemo = buildShareAppUrls('https://my-app.on.briand.app', { supportsDemo: false });
  assert.equal(noDemo?.ownWalletUrl, 'https://my-app.on.briand.app/');
  assert.equal(noDemo?.sampleDataUrl, undefined);

  const rejected = [
    undefined,
    '',
    'http://my-app.on.briand.app',
    'https://localhost:5173/app',
    'https://127.0.0.1/app',
    'https://wallet.enbox.id/connect',
    'https://mint.enbox.id/v1/invites/redeem',
    'https://briand.app/api/background/apps/1/artifact',
    'https://briand.app/jobs/job-123',
    'https://briand.app/connect/approve',
    'https://briand.app/invite/abc',
    'https://briand.app/invites/abc',
    'https://user:pass@my-app.on.briand.app/',
    'javascript:alert(1)',
  ];
  for (const url of rejected) {
    assert.equal(buildShareAppUrls(url), undefined, `Expected rejection for: ${String(url)}`);
  }
});

test('deriveReceiptAppIdeas suggests up to 2 schema-driven editable ideas without private values and respects existing/dismissed apps', () => {
  const suggestion: PersonalAppSuggestion = {
    schemaVersion: 1,
    suggestionId: 'sug-events-1',
    name: 'Event schedule',
    description: 'View events',
    modules: [EVENTS_MODULE_URI],
    recordCount: 3,
    status: 'available',
    createdAt: '2026-12-16T00:00:00Z',
  };

  // Events schema supports startsAt/startsOn + location/place -> offers My itinerary + Event map (max 2)
  const eventsResult = deriveReceiptAppIdeas({
    modules: [EVENTS_MODULE_URI],
    apps: [],
    suggestions: [suggestion],
    dismissedIds: [],
  });
  assert.equal(eventsResult.existingApp, undefined);
  assert.deepEqual(
    eventsResult.ideas.map(i => i.label),
    ['My itinerary', 'Event map'],
  );
  assert.equal(eventsResult.ideas[0]?.suggestionId, 'sug-events-1');
  assert.equal(eventsResult.ideas[1]?.suggestionId, undefined);

  // Tasks -> Today and upcoming
  const tasksResult = deriveReceiptAppIdeas({
    modules: [TASKS_MODULE_URI],
    apps: [],
    suggestions: [],
    dismissedIds: [],
  });
  assert.deepEqual(
    tasksResult.ideas.map(i => i.label),
    ['Today and upcoming'],
  );
  assert.equal(tasksResult.ideas[0]?.suggestionId, undefined);

  // Existing usable app covering Events -> prefers opening existing app and suppresses new ideas
  const existingResult = deriveReceiptAppIdeas({
    modules: [EVENTS_MODULE_URI],
    apps: [sampleApp()],
    suggestions: [suggestion],
    dismissedIds: [],
  });
  assert.equal(existingResult.existingApp?.appId, 'app-events-1');
  assert.deepEqual(existingResult.ideas, []);

  // Dismissed server suggestion -> suppresses automatic ideas
  const dismissedResult = deriveReceiptAppIdeas({
    modules: [EVENTS_MODULE_URI],
    apps: [],
    suggestions: [suggestion],
    dismissedIds: ['sug-events-1'],
  });
  assert.deepEqual(dismissedResult.ideas, []);

  // Generic module fallback -> single explorer idea
  const genericResult = deriveReceiptAppIdeas({
    modules: [WATCHLIST_MODULE_URI],
    apps: [],
    suggestions: [],
    dismissedIds: [],
  });
  assert.equal(genericResult.ideas.length, 1);
  assert.match(genericResult.ideas[0]!.label, /explorer/i);
});

test('job-progress renders truthful steps, repair attempts, held publication, and leaves historical unlabelled apps untouched', () => {
  const repairingJob: BackgroundJob = {
    id: 'job-1',
    kind: 'apps.build',
    status: 'running',
    title: 'Build your app',
    stage: 'repairing_source',
    attempts: 1,
    maxAttempts: 3,
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-16T00:00:10Z',
    nextAttemptAt: '2026-12-16T00:00:00Z',
    progress: { appName: 'My itinerary', repairs: 1, maxRepairs: 3 },
  };
  assert.equal(jobStep(repairingJob), 'Fixing a problem it found (attempt 1 of 3)');
  const repairSteps = appBuildSteps(repairingJob);
  assert.deepEqual(
    repairSteps.map(s => s.id),
    ['plan', 'write', 'test', 'repair', 'save'],
  );
  assert.equal(
    repairSteps.find(s => s.id === 'test')?.state,
    'warning',
    'Testing must NOT look green/done while source repair is fixing a failure',
  );
  assert.equal(repairSteps.find(s => s.id === 'repair')?.state, 'current');
  assert.equal(
    repairSteps.some(s => s.id === 'questions' || s.id === 'sources' || s.id === 'visual' || s.id === 'publish'),
    false,
  );

  // Format repair occurs BEFORE compilation/testing -> Testing must remain pending, never done!
  const formatRepairJob: BackgroundJob = {
    ...repairingJob,
    stage: 'repairing_source_format',
    progress: { appName: 'My itinerary', formatRepairs: 1, maxFormatRepairs: 2 },
  };
  const formatSteps = appBuildSteps(formatRepairJob);
  assert.deepEqual(
    formatSteps.map(s => s.id),
    ['plan', 'write', 'repair', 'test', 'save'],
  );
  assert.equal(formatSteps.find(s => s.id === 'repair')?.state, 'current');
  assert.equal(
    formatSteps.find(s => s.id === 'test')?.state,
    'pending',
    'Format repair must never mark Testing complete before compilation',
  );

  // Restored fallback candidate after failed visual polish retains failed visual review notice!
  const restoredFallbackBadge = describeVerification({
    status: 'verified',
    structuralPassed: true,
    requiredViews: [{ id: 'desktop-overview', completed: true }],
    requestedCheckIds: ['create-event'],
    executedCheckIds: ['create-event'],
    passedCheckIds: ['create-event'],
    failedChecks: [],
    timedOut: false,
    visualQaStatus: 'failed',
  });
  assert.equal(restoredFallbackBadge?.tone, 'ok');
  assert.equal(restoredFallbackBadge?.label, 'Verified (1/1 checks)');
  assert.match(restoredFallbackBadge?.detail ?? '', /visual polish reverted/i);

  const heldBuild: BackgroundJob = {
    ...repairingJob,
    status: 'succeeded',
    stage: 'completed',
    progress: {
      appName: 'My itinerary',
      publicationState: 'held',
      verification: {
        status: 'workflow_unverified',
        structuralPassed: true,
        requiredViews: [{ id: 'desktop-overview', completed: true }],
        requestedCheckIds: ['create-event'],
        executedCheckIds: ['create-event'],
        passedCheckIds: [],
        failedChecks: [{ id: 'create-event', kind: 'target_not_found', summary: 'No Add button found' }],
        timedOut: false,
      },
    },
    result: { publicationRequested: false, publicationState: 'held' },
  };
  assert.equal(extractPublicationState(heldBuild), 'held');
  assert.equal(describeVerification(heldBuild.progress?.verification)?.label, 'Workflow not verified');
  const heldSteps = appBuildSteps(heldBuild);
  assert.equal(heldSteps.find(s => s.id === 'test')?.state, 'warning');
  assert.equal(
    heldSteps.some(s => s.id === 'publish'),
    false,
  );

  // Legacy historical app without verification summary stays clean ("Published", never "unverified")
  const legacyApp = sampleApp({ verification: undefined });
  assert.equal(describeVerification(legacyApp.verification), undefined);
  assert.equal(appLibraryStatus(legacyApp, undefined), 'Published');

  const unverifiedApp = sampleApp({
    status: 'preview',
    publishedVersion: undefined,
    publishedUrl: undefined,
    verification: heldBuild.progress!.verification,
  });
  assert.equal(appLibraryStatus(unverifiedApp, undefined), 'Workflow not verified');

  // Mixed Events + Tasks save with Events dismissed must filter Events BEFORE ranking ideas -> offers Tasks only
  const mixedDismissed = deriveReceiptAppIdeas({
    modules: [EVENTS_MODULE_URI, TASKS_MODULE_URI],
    apps: [],
    suggestions: [
      {
        schemaVersion: 1,
        suggestionId: 'sug-events',
        name: 'Events app',
        description: 'Plan events',
        modules: [EVENTS_MODULE_URI],
        recordCount: 2,
        status: 'available',
        createdAt: '2026-12-16T00:00:00Z',
      },
      {
        schemaVersion: 1,
        suggestionId: 'sug-tasks',
        name: 'Tasks app',
        description: 'Track tasks',
        modules: [TASKS_MODULE_URI],
        recordCount: 2,
        status: 'available',
        createdAt: '2026-12-16T00:00:00Z',
      },
    ],
    dismissedIds: ['sug-events'],
  });
  assert.deepEqual(
    mixedDismissed.ideas.map(i => i.id),
    ['tasks-today-upcoming'],
    'Dismissing Events in a combined Events+Tasks save must suppress Event chips and still offer Tasks',
  );

  // Format repair FOLLOWING a failed source repair must keep Testing in warning (never done)
  const formatAfterSourceRepair: BackgroundJob = {
    ...repairingJob,
    stage: 'repairing_source_format',
    progress: { appName: 'My itinerary', repairs: 1, maxRepairs: 3, formatRepairs: 1, maxFormatRepairs: 2 },
  };
  const formatAfterSteps = appBuildSteps(formatAfterSourceRepair);
  assert.equal(
    formatAfterSteps.find(s => s.id === 'test')?.state,
    'warning',
    'Format repair after a failed source repair must not mark Testing green/done',
  );
  assert.equal(formatAfterSteps.find(s => s.id === 'repair')?.state, 'current');

  // Visual review skipped during saving must NOT appear as green/done
  const savingVisualSkipped: BackgroundJob = {
    ...repairingJob,
    stage: 'saving_app',
    progress: {
      appName: 'My itinerary',
      verification: {
        status: 'verified',
        structuralPassed: true,
        requiredViews: [{ id: 'desktop-overview', completed: true }],
        requestedCheckIds: [],
        executedCheckIds: [],
        passedCheckIds: [],
        failedChecks: [],
        timedOut: false,
        visualQaStatus: 'skipped',
      },
    },
  };
  const skippedVisualSteps = appBuildSteps(savingVisualSkipped);
  assert.equal(
    skippedVisualSteps.some(s => s.id === 'visual' && s.state === 'done'),
    false,
    'Skipped visual review must never render as complete/done during saving',
  );
});
