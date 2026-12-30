import assert from 'node:assert/strict';
import test from 'node:test';
import type { PersonalApp } from '@briand/shared/personal-apps';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { deriveReceiptAppIdeas, EVENTS_MODULE_URI, TASKS_MODULE_URI } from '@briand/web/app-ideas';
import { appBuildSteps, appLibraryStatus, describeVerification, jobStep } from '@briand/web/job-progress';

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

test('deriveReceiptAppIdeas suggests up to 2 schema-driven editable ideas without private values and respects existing apps', () => {
  // Events schema supports startsAt/startsOn + location/place -> offers My itinerary + Event map (max 2)
  const eventsResult = deriveReceiptAppIdeas({
    modules: [EVENTS_MODULE_URI],
    apps: [],
  });
  assert.equal(eventsResult.existingApp, undefined);
  assert.deepEqual(
    eventsResult.ideas.map(i => i.label),
    ['My itinerary', 'Event map'],
  );

  // Tasks -> Today and upcoming
  const tasksResult = deriveReceiptAppIdeas({
    modules: [TASKS_MODULE_URI],
    apps: [],
  });
  assert.deepEqual(
    tasksResult.ideas.map(i => i.label),
    ['Today and upcoming'],
  );

  // Existing usable app covering Events -> prefers opening existing app and suppresses new ideas
  const existingResult = deriveReceiptAppIdeas({
    modules: [EVENTS_MODULE_URI],
    apps: [sampleApp()],
  });
  assert.equal(existingResult.existingApp?.appId, 'app-events-1');
  assert.deepEqual(existingResult.ideas, []);

  // Generic module fallback -> single explorer idea
  const genericResult = deriveReceiptAppIdeas({
    modules: [WATCHLIST_MODULE_URI],
    apps: [],
  });
  assert.equal(genericResult.ideas.length, 1);
  assert.match(genericResult.ideas[0]!.label, /explorer/i);
});

test('job-progress renders truthful steps, repair attempts, verification badges, and leaves historical unlabelled apps untouched', () => {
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
    repairSteps.some(s => s.id === 'questions' || s.id === 'sources'),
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

  const verifiedBadge = describeVerification({
    status: 'verified',
    structuralPassed: true,
    requiredViews: [{ id: 'desktop-overview', completed: true }],
    timedOut: false,
  });
  assert.equal(verifiedBadge?.tone, 'ok');
  assert.equal(verifiedBadge?.label, 'Verified preview');

  const interruptedBadge = describeVerification({
    status: 'unavailable',
    structuralPassed: false,
    requiredViews: [],
    timedOut: true,
  });
  assert.equal(interruptedBadge?.tone, 'warn');
  assert.equal(interruptedBadge?.label, 'Verification timed out');

  // Legacy historical app without verification summary stays clean ("Preview ready" in confidential-only mode)
  const legacyApp = sampleApp({ verification: undefined });
  assert.equal(describeVerification(legacyApp.verification), undefined);
  assert.equal(appLibraryStatus(legacyApp, undefined), 'Preview ready');

  const previewApp = sampleApp({
    status: 'preview',
    publishedVersion: undefined,
    publishedUrl: undefined,
  });
  assert.equal(appLibraryStatus(previewApp, undefined), 'Preview ready');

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
});
