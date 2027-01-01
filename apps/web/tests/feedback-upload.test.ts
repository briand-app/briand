import assert from 'node:assert/strict';
import module from 'node:module';
import { describe, it } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { AnyTraceRecord, FeedbackFailureContext, FeedbackUploadPayload } from '@briand/shared/traces';
import type { ConversationBundleSources } from '../src/trace-bundle';

const { createElement } = React;
(globalThis as Record<string, unknown>).React = React;

// Allow Node (`node --import tsx --test`) to load `.tsx` components that import `.css` files.
if (typeof (module as { registerHooks?: unknown }).registerHooks === 'function') {
  (
    module as unknown as {
      registerHooks(hooks: {
        load(
          url: string,
          context: Record<string, unknown>,
          nextLoad: (url: string, context: Record<string, unknown>) => unknown,
        ): unknown;
      }): void;
    }
  ).registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: '' };
      }
      return nextLoad(url, context);
    },
  });
}

const { ApiError, clearInferenceSessionToken, setApiOwnerProvider, setInferenceSessionToken } = await import(
  '../src/api'
);
const { isConfidentialRequestAllowed, isPrivateRelayHttpPath, setConfidentialApiOriginForTesting } = await import(
  '../src/confidential/config'
);
const { confidentialTransport } = await import('../src/confidential/transport');
const { browserData } = await import('../src/enbox');
const {
  buildConversationBundle,
  buildUploadFeedbackPayload,
  countUploadMemoriesAndCandidateRecords,
  createFallbackBundleSources,
  fetchConversationBundleData,
  MAX_FEEDBACK_FULL_BUNDLE_BYTES,
  MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES,
  SAFE_DIAGNOSTIC_TOOL_NAMES,
  utf8ByteLength,
} = await import('../src/trace-bundle');
const {
  default: FeedbackDialog,
  deriveFeedbackSource,
  formatFeedbackUploadError,
  submitFeedbackToBriand,
} = await import('../src/shell/FeedbackDialog');

const OWNER_DID = 'did:dht:canaryowner9876543210abcdef';

function makeRichSources(overrides?: Partial<ConversationBundleSources>): ConversationBundleSources {
  const traces: AnyTraceRecord[] = [
    {
      schemaVersion: 1,
      traceId: 'job-turn-1',
      kind: 'assistant.turn',
      conversationId: 'conv-1',
      userMessageId: 'msg-user-1',
      assistantMessageId: 'msg-asst-1',
      status: 'failed',
      model: 'deepseek-v4-1-flash',
      durationMs: 4321,
      systemPrompt: 'SECRET_SYSTEM_PROMPT_DO_NOT_LEAK',
      recalledMemoryIds: ['mem-1'],
      recalledMemories: [
        {
          id: 'mem-1',
          content: 'PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE',
          kind: 'fact',
        },
      ],
      reasoningDetails: [{ text: 'PRIVATE_REASONING_THOUGHT_CHAIN' }],
      toolRuns: [
        {
          id: 'tr-1',
          name: 'records_update',
          status: 'failed',
          arguments: { secretField: 'PRIVATE_TOOL_ARG_VALUE', apiKey: 'sk-proj-toolargsecret1234567890' },
          result: { privateOutput: 'PRIVATE_TOOL_RESULT_VALUE' },
          error: 'Authorization: Bearer tok_super_secret_9876543210',
        },
      ],
      rounds: [
        {
          round: 1,
          phase: 'act',
          model: 'deepseek-v4-1-flash',
          finishReason: 'tool_calls',
          durationMs: 1200,
          usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
          reasoningDetails: [{ text: 'PRIVATE_ROUND_REASONING' }],
          assistantText: 'PRIVATE_ROUND_ASSISTANT_TEXT',
          toolCalls: [{ id: 'tc-1', name: 'web_search', arguments: '{"query":"PRIVATE_QUERY_TEXT"}' }],
          toolRuns: [
            {
              id: 'tr-2',
              name: 'records_update',
              status: 'completed',
              arguments: { note: 'PRIVATE_ROUND_ARG' },
            },
          ],
        },
      ],
      error: {
        code: 'INVALID_REVIEW_TARGET',
        message: 'Failed while updating record for did:dht:canaryowner9876543210abcdef',
      },
      createdAt: '2027-01-01T00:00:00.000Z',
    },
    {
      schemaVersion: 1,
      traceId: 'job-build-1',
      kind: 'apps.build',
      conversationId: 'conv-1',
      appId: 'app-1',
      status: 'completed',
      request: 'PRIVATE_APP_REQUEST_DETAILS',
      buildModels: { appPlanning: 'deepseek-v4-1-flash', appCode: 'inkling-2-small' },
      durationMs: 9100,
      planningAttempts: [
        {
          attempt: 1,
          startedAt: '2027-01-01T00:01:00.000Z',
          durationMs: 2000,
          model: 'deepseek-v4-1-flash',
          outcome: 'planned',
          toolRuns: [{ id: 'p-1', name: 'catalog_lookup', status: 'completed', arguments: { secret: 'PRIVATE_PLAN' } }],
        },
      ],
      codeAttempts: [],
      createdAt: '2027-01-01T00:01:00.000Z',
    },
  ];

  const linkedJobs: BackgroundJob[] = [
    {
      id: 'job-turn-1',
      kind: 'assistant.turn',
      status: 'failed',
      title: 'Reply in PRIVATE_CONVERSATION_TITLE_TAXES',
      stage: 'saving_records',
      attempts: 2,
      maxAttempts: 3,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:05.000Z',
      nextAttemptAt: '2027-01-01T00:00:05.000Z',
      completedAt: '2027-01-01T00:00:05.500Z',
      error: {
        code: 'INVALID_REVIEW_TARGET',
        message: `Rejected review for ${OWNER_DID} with key sk-proj-jobsecret1234567890`,
      },
      progress: {
        text: 'PRIVATE_PROGRESS_TEXT',
        draftText: 'PRIVATE_DRAFT_TEXT',
        steps: [
          {
            id: 'step-save',
            label: 'PRIVATE_STEP_LABEL_PASSPORT',
            status: 'failed',
            detail: 'PRIVATE_STEP_DETAIL_PASSPORT_NUMBER',
          },
        ],
      },
    },
  ];

  return {
    owner: OWNER_DID,
    conversation: {
      id: 'conv-1',
      title: 'PRIVATE_CONVERSATION_TITLE_TAXES',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:05.000Z',
    },
    safeMessages: [
      {
        id: 'msg-user-1',
        role: 'user',
        content: 'PRIVATE_USER_MESSAGE_SSN_123_45_6789',
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      {
        id: 'msg-asst-1',
        role: 'assistant',
        content: 'PRIVATE_ASSISTANT_REPLY_BANK_ACCOUNT',
        runId: 'job-turn-1',
        createdAt: '2027-01-01T00:00:04.000Z',
      },
    ],
    traces,
    linkedJobs,
    linkedApps: [{ id: 'app-row-1', appId: 'app-1', name: 'PRIVATE_APP_NAME' }],
    linkedAppVersions: [{ id: 'ver-1', appId: 'app-1', source: { tsx: 'export default () => "PRIVATE_CODE"' } }],
    linkedMemories: [
      {
        id: 'mem-1',
        content: 'PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE',
        category: 'personal',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
    ],
    linkedReviews: [
      {
        id: 'rev-row-1',
        reviewId: 'capture-rev-1',
        jobId: 'job-turn-1',
        status: 'pending',
        waitCode: 'CAPTURE_REVIEW_REQUIRED',
        candidate: {
          id: 'cand-1',
          module: 'https://enbox.id/modules/identity-documents/v1',
          path: 'document',
          operation: 'update',
          data: { holderName: 'PRIVATE_HOLDER_NAME', address: '42 Maple Secret Ave' },
          evidence: { excerpt: 'PRIVATE_REVIEW_EXCERPT' },
        },
        before: { holderName: 'PRIVATE_OLD_HOLDER_NAME' },
      },
    ],
    linkedReceipts: [{ id: 'rcpt-1', title: 'PRIVATE_RECEIPT_TITLE' }],
    ...overrides,
  };
}

describe('buildUploadFeedbackPayload sanitized vs full modes', () => {
  it('sanitized mode omits ownerDid, promptPreview, messages, memories, titles, and tool args/results while preserving safe metadata', () => {
    const sources = makeRichSources();
    const failure: FeedbackFailureContext = {
      source: 'chat-job',
      title: 'PRIVATE_FAILURE_TITLE',
      jobId: 'job-turn-1',
      jobKind: 'assistant.turn',
      jobStatus: 'failed',
      jobStage: 'saving_records',
      attempts: 2,
      maxAttempts: 3,
      errorCode: 'INVALID_REVIEW_TARGET',
      errorMessage: `Choose a valid review target (${OWNER_DID})`,
      promptPreview: 'PRIVATE_PROMPT_PREVIEW_DO_NOT_UPLOAD',
      steps: [{ id: 'step-save', label: 'PRIVATE_FAIL_STEP_LABEL', status: 'failed', detail: 'PRIVATE_FAIL_DETAIL' }],
    };

    const result = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Approve button failed with key sk-proj-notekeysecret1234567890',
      source: 'message_thumbs_down',
      appVersion: '0.4.2-sha1234',
      attachDiagnostics: true,
      includeFullDiagnostics: false,
      targetMessageId: 'msg-asst-1',
      targetTraceId: 'job-turn-1',
      failure,
    });

    const { payload, json, bytes, truncated } = result;
    assert.equal(truncated, false);
    assert.equal(bytes, utf8ByteLength(json));
    assert.ok(bytes <= MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES);

    assert.equal(payload.rating, 'down');
    assert.equal(payload.source, 'message_thumbs_down');
    assert.equal(payload.appVersion, '0.4.2-sha1234');
    assert.equal(payload.includeFullDiagnostics, false);
    assert.equal(payload.note, 'Approve button failed with key [redacted]');
    assert.ok(payload.diagnostics);
    assert.equal(payload.diagnostics.mode, 'sanitized');
    assert.equal(payload.diagnostics.fullBundle, undefined);

    // Verify ZERO private content, ownerDid, promptPreview, tool args/results, or secrets exist anywhere in JSON.
    const forbiddenCanaries = [
      'ownerDid',
      OWNER_DID,
      'PRIVATE_CONVERSATION_TITLE_TAXES',
      'PRIVATE_USER_MESSAGE_SSN_123_45_6789',
      'PRIVATE_ASSISTANT_REPLY_BANK_ACCOUNT',
      'PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE',
      'SECRET_SYSTEM_PROMPT_DO_NOT_LEAK',
      'PRIVATE_REASONING_THOUGHT_CHAIN',
      'PRIVATE_TOOL_ARG_VALUE',
      'PRIVATE_TOOL_RESULT_VALUE',
      'PRIVATE_ROUND_REASONING',
      'PRIVATE_ROUND_ASSISTANT_TEXT',
      'PRIVATE_QUERY_TEXT',
      'PRIVATE_ROUND_ARG',
      'PRIVATE_APP_REQUEST_DETAILS',
      'PRIVATE_PLAN',
      'PRIVATE_PROGRESS_TEXT',
      'PRIVATE_DRAFT_TEXT',
      'PRIVATE_STEP_LABEL_PASSPORT',
      'PRIVATE_STEP_DETAIL_PASSPORT_NUMBER',
      'PRIVATE_HOLDER_NAME',
      'PRIVATE_OLD_HOLDER_NAME',
      'PRIVATE_REVIEW_EXCERPT',
      'PRIVATE_RECEIPT_TITLE',
      'PRIVATE_FAILURE_TITLE',
      'PRIVATE_PROMPT_PREVIEW_DO_NOT_UPLOAD',
      'PRIVATE_FAIL_STEP_LABEL',
      'PRIVATE_FAIL_DETAIL',
      'sk-proj-notekeysecret1234567890',
      'sk-proj-jobsecret1234567890',
      'sk-proj-toolargsecret1234567890',
      'tok_super_secret_9876543210',
    ];
    for (const canary of forbiddenCanaries) {
      assert.equal(json.includes(canary), false, `sanitized upload must NOT contain "${canary}"`);
    }

    // Verify preserved safe diagnostic metadata.
    const summary = payload.diagnostics.summary;
    assert.equal(summary.briandVersion, '0.4.2-sha1234');
    assert.equal(summary.conversationId, 'conv-1');
    assert.equal(summary.messageId, 'msg-asst-1');
    assert.equal(summary.jobs?.length, 1);
    assert.deepEqual(summary.jobs?.[0], {
      id: 'job-turn-1',
      kind: 'assistant.turn',
      status: 'failed',
      stage: 'saving_records',
      errorCode: 'INVALID_REVIEW_TARGET',
      errorMessage: 'Rejected review for [redacted-owner] with key [redacted]',
      attempts: 2,
      durationMs: 5500,
      steps: [{ id: 'step-save', status: 'failed' }],
    });
    assert.equal(summary.traces?.length, 2);
    assert.deepEqual(summary.traces?.[0], {
      id: 'job-turn-1',
      kind: 'assistant.turn',
      model: 'deepseek-v4-1-flash',
      status: 'failed',
      errorCode: 'INVALID_REVIEW_TARGET',
      durationMs: 4321,
      toolNames: ['records_update', 'web_search'],
    });
    assert.deepEqual(summary.traces?.[1], {
      id: 'job-build-1',
      kind: 'apps.build',
      model: 'inkling-2-small',
      status: 'completed',
      durationMs: 9100,
      toolNames: ['catalog_lookup'],
    });
    assert.deepEqual(summary.reviewSummary, [
      {
        reviewId: 'capture-rev-1',
        module: 'https://enbox.id/modules/identity-documents/v1',
        path: 'document',
        operation: 'update',
        status: 'pending',
        waitCode: 'CAPTURE_REVIEW_REQUIRED',
      },
    ]);
    assert.equal(summary.clientError, 'INVALID_REVIEW_TARGET: Choose a valid review target ([redacted-owner])');
  });

  it('omits diagnostics and forces includeFullDiagnostics=false when attachDiagnostics is false', () => {
    const sources = makeRichSources();
    const { payload } = buildUploadFeedbackPayload(sources, {
      rating: 'up',
      note: 'Great response!',
      source: 'message_thumbs_up',
      attachDiagnostics: false,
      includeFullDiagnostics: true,
    });
    assert.equal(payload.includeFullDiagnostics, false);
    assert.equal(payload.diagnostics, undefined);
    assert.equal(payload.note, 'Great response!');
    assert.equal(payload.rating, 'up');
  });

  it('default full opt-in strips memories, trace recalledMemories/saves, review candidateData/before, and receipt payloads while keeping messages, traces, apps, and review/receipt metadata', () => {
    const sources = makeRichSources({
      traces: [
        {
          schemaVersion: 1,
          traceId: 'job-turn-1',
          kind: 'assistant.turn',
          conversationId: 'conv-1',
          userMessageId: 'msg-user-1',
          assistantMessageId: 'msg-asst-1',
          status: 'failed',
          model: 'deepseek-v4-1-flash',
          durationMs: 4321,
          recalledMemoryIds: ['mem-1'],
          recalledMemories: [
            {
              id: 'mem-1',
              content: 'PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE',
              kind: 'fact',
            },
          ],
          referencedRecords: [
            {
              module: 'https://enbox.id/modules/identity-documents/v1',
              path: 'document',
              recordId: 'rec-doc-1',
              title: 'PRIVATE_REFERENCED_RECORD_TITLE',
              action: 'updated',
            },
          ],
          saves: { passportNumber: 'PRIVATE_SAVES_PAYLOAD' },
          rounds: [],
          createdAt: '2027-01-01T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: 'job-capture-1',
          kind: 'capture.records',
          conversationId: 'conv-1',
          source: 'site',
          sourceId: 'msg-user-1',
          status: 'waiting_review',
          outcomes: [{ candidate: { data: { ssn: 'PRIVATE_CAPTURE_OUTCOME_DATA' } } }],
          createdAt: '2027-01-01T00:00:02.000Z',
        },
        {
          schemaVersion: 1,
          traceId: 'job-dream-1',
          kind: 'memory.dream',
          conversationId: 'conv-1',
          status: 'completed',
          mode: 'auto',
          trigger: 'manual',
          conversationsScanned: 1,
          memoriesScanned: 1,
          recordsScanned: 0,
          actions: [
            {
              type: 'merged',
              memoryId: 'mem-1',
              content: 'PRIVATE_DREAM_MERGED_MEMORY',
              previousContent: 'PRIVATE_DREAM_PREVIOUS_MEMORY',
              keywords: ['PRIVATE_DREAM_KEYWORD'],
              reason: 'Merged duplicate fact',
              applied: true,
            },
          ],
          summary: 'Merged 1 memory',
          createdAt: '2027-01-01T00:00:03.000Z',
        },
      ],
      linkedJobs: [
        {
          id: 'job-turn-1',
          kind: 'assistant.turn',
          status: 'failed',
          title: 'Reply in Taxes',
          stage: 'saving_records',
          attempts: 2,
          maxAttempts: 3,
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:05.000Z',
          nextAttemptAt: '2027-01-01T00:00:05.000Z',
          result: {
            run: {
              traceId: 'job-turn-1',
              kind: 'assistant.turn',
              recalledMemories: [{ id: 'mem-1', content: 'PRIVATE_JOB_RESULT_MEMORY' }],
              saves: { secret: 'PRIVATE_JOB_RESULT_SAVE' },
            },
          },
        },
      ],
      linkedReviews: [
        {
          id: 'rev-row-1',
          reviewId: 'capture-rev-1',
          jobId: 'job-turn-1',
          status: 'pending',
          waitCode: 'CAPTURE_REVIEW_REQUIRED',
          candidateData: { rawField: 'PRIVATE_TOPLEVEL_CANDIDATE_DATA' },
          recordChoices: [{ recordId: 'rec-1', label: 'PRIVATE_RECORD_CHOICE_LABEL' }],
          parentChoices: [{ contextId: 'ctx-1', label: 'PRIVATE_PARENT_CHOICE_LABEL', module: 'm', path: 'p' }],
          candidate: {
            id: 'cand-1',
            module: 'https://enbox.id/modules/identity-documents/v1',
            path: 'document',
            operation: 'update',
            data: { holderName: 'PRIVATE_HOLDER_NAME', address: '42 Maple Secret Ave' },
            evidence: { excerpt: 'PRIVATE_REVIEW_EXCERPT' },
          },
          before: { holderName: 'PRIVATE_OLD_HOLDER_NAME' },
        },
      ],
      linkedReceipts: [
        {
          id: 'rcpt-1',
          operationId: 'op-1',
          module: 'https://enbox.id/modules/identity-documents/v1',
          path: 'document',
          recordId: 'rec-1',
          operation: 'update',
          title: 'PRIVATE_RECEIPT_TITLE',
          detail: 'PRIVATE_RECEIPT_DETAIL',
          before: { holderName: 'PRIVATE_RECEIPT_BEFORE' },
          after: { holderName: 'PRIVATE_RECEIPT_AFTER' },
          evidence: { excerpt: 'PRIVATE_RECEIPT_EXCERPT' },
        },
      ],
    });

    const counts = countUploadMemoriesAndCandidateRecords(sources);
    assert.deepEqual(counts, {
      memoryCount: 1,
      candidateRecordCount: 2,
      routineCount: 0,
      briefingCount: 0,
      toolPayloadCount: 0,
    });

    const { payload, json } = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Full trace without memories/records sub-opt-in',
      source: 'turn_error',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      targetMessageId: 'msg-user-1',
      targetTraceId: 'job-turn-1',
    });

    assert.equal(payload.includeFullDiagnostics, true);
    assert.equal(payload.diagnostics?.mode, 'full');
    const fb = payload.diagnostics?.fullBundle;
    assert.ok(fb);
    assert.equal(fb.memories, undefined);
    assert.equal(fb.summary.memoryCount, 0);
    assert.equal(fb.includedSections.memoriesAndReceipts, false);

    // Stripped memory & candidate/saved record payload canaries must be absent everywhere in the upload JSON.
    const strippedCanaries = [
      'PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE',
      'PRIVATE_REFERENCED_RECORD_TITLE',
      'PRIVATE_SAVES_PAYLOAD',
      'PRIVATE_CAPTURE_OUTCOME_DATA',
      'PRIVATE_DREAM_MERGED_MEMORY',
      'PRIVATE_DREAM_PREVIOUS_MEMORY',
      'PRIVATE_DREAM_KEYWORD',
      'PRIVATE_JOB_RESULT_MEMORY',
      'PRIVATE_JOB_RESULT_SAVE',
      'PRIVATE_TOPLEVEL_CANDIDATE_DATA',
      'PRIVATE_RECORD_CHOICE_LABEL',
      'PRIVATE_PARENT_CHOICE_LABEL',
      'PRIVATE_HOLDER_NAME',
      '42 Maple Secret Ave',
      'PRIVATE_REVIEW_EXCERPT',
      'PRIVATE_OLD_HOLDER_NAME',
      'PRIVATE_RECEIPT_TITLE',
      'PRIVATE_RECEIPT_DETAIL',
      'PRIVATE_RECEIPT_BEFORE',
      'PRIVATE_RECEIPT_AFTER',
      'PRIVATE_RECEIPT_EXCERPT',
    ];
    for (const canary of strippedCanaries) {
      assert.equal(json.includes(canary), false, `default full upload must strip "${canary}"`);
    }

    // Messages, traces, apps, appVersions, and review/receipt metadata ARE preserved.
    assert.equal(fb.messages?.length, 2);
    assert.equal(fb.traces?.length, 3);
    assert.equal(fb.apps?.length, 1);
    assert.equal(fb.appVersions?.length, 1);
    assert.deepEqual(fb.reviews?.[0], {
      id: 'rev-row-1',
      reviewId: 'capture-rev-1',
      jobId: 'job-turn-1',
      status: 'pending',
      waitCode: 'CAPTURE_REVIEW_REQUIRED',
      candidate: {
        id: 'cand-1',
        module: 'https://enbox.id/modules/identity-documents/v1',
        path: 'document',
        operation: 'update',
      },
    });
    assert.deepEqual(fb.receipts?.[0], {
      id: 'rcpt-1',
      operationId: 'op-1',
      module: 'https://enbox.id/modules/identity-documents/v1',
      path: 'document',
      recordId: 'rec-1',
      operation: 'update',
    });

    // Local Download JSON export stays completely untouched with full memories, reviews, and ownerDid.
    const local = buildConversationBundle(sources, {
      rating: 'down',
      note: 'Local export',
      includeDiagnostics: true,
    });
    assert.equal(local.bundle.ownerDid, OWNER_DID);
    assert.equal(local.bundle.memories?.length, 1);
    assert.equal(local.json.includes('PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE'), true);
    assert.equal(local.json.includes('PRIVATE_HOLDER_NAME'), true);
  });

  it('strips record, notebook, file, memory, and run_code tool payloads across rounds, passes, planningAttempts, job.result.run, and job.result.outcomes unless includeMemoriesAndRecords is true', () => {
    const billsUri = 'https://enbox.id/modules/bills/v1';
    const sources = makeRichSources({
      traces: [
        {
          schemaVersion: 1,
          traceId: 'job-nested-1',
          kind: 'assistant.turn',
          conversationId: 'conv-1',
          status: 'completed',
          model: 'deepseek-v4-1-flash',
          durationMs: 3200,
          toolRuns: [
            {
              id: 'tr-top-read',
              name: 'module_records',
              status: 'completed',
              durationMs: 110,
              arguments: { module: billsUri, path: 'bill', limit: 20 },
              result: {
                records: [{ id: 'bill-1', data: { payee: 'PRIVATE_TOP_MODULE_RECORD_LANDLORD', amount: '3350' } }],
              },
            },
            {
              id: 'tr-top-code',
              name: 'run_code',
              status: 'completed',
              durationMs: 85,
              arguments: { code: 'const secret = "PRIVATE_RUN_CODE_ARG_DATA";', input: { salary: 'PRIVATE_SALARY' } },
              result: { exitCode: 0, stdout: 'PRIVATE_RUN_CODE_STDOUT_DATA' },
            },
          ],
          rounds: [
            {
              round: 1,
              phase: 'act',
              model: 'deepseek-v4-1-flash',
              finishReason: 'tool_calls',
              durationMs: 900,
              usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
              reasoningDetails: [],
              toolCalls: [
                {
                  id: 'tc-save-1',
                  name: 'records_save',
                  arguments: JSON.stringify({
                    module: billsUri,
                    path: 'bill',
                    candidates: [
                      {
                        id: 'cand-bill-1',
                        module: billsUri,
                        path: 'bill',
                        operation: 'save',
                        data: { payee: 'PRIVATE_ROUND_TOOLCALL_PAYEE', accountNo: 'sk-proj-roundsecret1234567890' },
                      },
                    ],
                  }),
                },
                {
                  id: 'tc-nb-write',
                  name: 'notebook_write',
                  arguments: JSON.stringify({
                    recordId: 'nb-1',
                    content: 'PRIVATE_NOTEBOOK_WRITE_TOOLCALL_CONTENT',
                  }),
                },
                {
                  id: 'tc-web-search',
                  name: 'web_search',
                  arguments: JSON.stringify({ query: 'PUBLIC_WEATHER_SEARCH_QUERY' }),
                },
              ],
              toolRuns: [
                {
                  id: 'tc-save-1',
                  name: 'records_save',
                  status: 'completed',
                  durationMs: 210,
                  arguments: {
                    module: billsUri,
                    path: 'bill',
                    candidates: [
                      {
                        id: 'cand-bill-1',
                        module: billsUri,
                        path: 'bill',
                        operation: 'save',
                        data: { payee: 'PRIVATE_ROUND_TOOLRUN_PAYEE' },
                      },
                    ],
                  },
                  result: {
                    status: 'saved',
                    savedCount: 1,
                    records: [{ recordId: 'rec-b1', data: { payee: 'PRIVATE_ROUND_TOOLRUN_SAVED_RESULT' } }],
                  },
                },
                {
                  id: 'tc-nb-read',
                  name: 'notebook_read',
                  status: 'completed',
                  durationMs: 55,
                  arguments: { recordId: 'nb-1' },
                  result: {
                    pages: [{ id: 'p-1', title: 'PRIVATE_NOTEBOOK_PAGE_TITLE', content: 'PRIVATE_NOTEBOOK_PAGE_BODY' }],
                  },
                },
                {
                  id: 'tc-web-search',
                  name: 'web_search',
                  status: 'completed',
                  durationMs: 140,
                  arguments: { query: 'PUBLIC_WEATHER_SEARCH_QUERY' },
                  result: { title: 'PUBLIC_WEATHER_RESULT' },
                },
              ],
            },
          ],
          passes: [
            {
              pass: 1,
              startedAt: '2027-01-01T00:00:00.000Z',
              endedAt: '2027-01-01T00:00:01.000Z',
              durationMs: 1000,
              status: 'waiting_review',
              toolRuns: [
                {
                  id: 'pass-tr-upd',
                  name: 'records_update',
                  status: 'completed',
                  durationMs: 90,
                  arguments: {
                    module: billsUri,
                    path: 'bill',
                    recordId: 'bill-1',
                    data: { payee: 'PRIVATE_PASS_UPDATE_ARG' },
                  },
                  result: {
                    status: 'pending_review',
                    reviewId: 'rev-pass-1',
                    records: [{ data: { payee: 'PRIVATE_PASS_UPDATE_RESULT' } }],
                  },
                },
                {
                  id: 'pass-tr-file',
                  name: 'files_search',
                  status: 'completed',
                  durationMs: 60,
                  arguments: { query: 'PRIVATE_PASS_FILE_QUERY' },
                  result: { files: [{ id: 'f-1', filename: 'PRIVATE_TAX_RETURN_PDF' }] },
                },
              ],
              rounds: [
                {
                  round: 1,
                  phase: 'research',
                  model: 'deepseek-v4-1-flash',
                  finishReason: 'tool_calls',
                  durationMs: 400,
                  usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
                  reasoningDetails: [],
                  toolCalls: [
                    {
                      id: 'pass-rc-mem',
                      name: 'memory_search',
                      arguments: JSON.stringify({ query: 'PRIVATE_PASS_ROUND_MEMORY_QUERY' }),
                    },
                  ],
                  toolRuns: [
                    {
                      id: 'pass-rc-mem',
                      name: 'memory_search',
                      status: 'completed',
                      durationMs: 30,
                      arguments: { query: 'PRIVATE_PASS_ROUND_MEMORY_QUERY' },
                      result: { memories: [{ id: 'm-9', content: 'PRIVATE_PASS_ROUND_MEMORY_RESULT' }] },
                    },
                  ],
                },
              ],
            },
          ],
          createdAt: '2027-01-01T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: 'job-plan-1',
          kind: 'apps.build',
          conversationId: 'conv-1',
          appId: 'app-1',
          status: 'completed',
          planningAttempts: [
            {
              attempt: 1,
              startedAt: '2027-01-01T00:01:00.000Z',
              durationMs: 1200,
              model: 'deepseek-v4-1-flash',
              outcome: 'planned',
              toolRuns: [
                {
                  id: 'plan-tr-rec',
                  name: 'module_records',
                  status: 'completed',
                  durationMs: 75,
                  arguments: { module: billsUri, path: 'bill' },
                  result: { records: [{ id: 'bill-2', data: { payee: 'PRIVATE_PLANNING_RECORD_SAMPLE' } }] },
                },
                {
                  id: 'plan-tr-schema',
                  name: 'app_module_details',
                  status: 'completed',
                  durationMs: 25,
                  arguments: { module: billsUri, path: 'bill' },
                  result: { label: 'PUBLIC_BILLS_SCHEMA_LABEL' },
                },
              ],
              rounds: [
                {
                  round: 1,
                  phase: 'research',
                  model: 'deepseek-v4-1-flash',
                  finishReason: 'tool_calls',
                  durationMs: 500,
                  usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
                  reasoningDetails: [],
                  toolCalls: [
                    {
                      id: 'plan-tc-files',
                      name: 'files_search',
                      arguments: JSON.stringify({ query: 'PRIVATE_PLANNING_ROUND_FILE_QUERY' }),
                    },
                  ],
                  toolRuns: [
                    {
                      id: 'plan-tc-files',
                      name: 'files_search',
                      status: 'completed',
                      durationMs: 45,
                      arguments: { query: 'PRIVATE_PLANNING_ROUND_FILE_QUERY' },
                      result: { files: [{ id: 'f-2', filename: 'PRIVATE_PLANNING_ROUND_PASSPORT_SCAN' }] },
                    },
                  ],
                },
              ],
            },
          ],
          codeAttempts: [],
          createdAt: '2027-01-01T00:01:00.000Z',
        },
      ],
      linkedJobs: [
        {
          id: 'job-nested-1',
          kind: 'assistant.turn',
          status: 'succeeded',
          title: 'Reply in Bills',
          stage: 'completed',
          attempts: 1,
          maxAttempts: 3,
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:05.000Z',
          nextAttemptAt: '2027-01-01T00:00:05.000Z',
          result: {
            outcomes: [{ candidate: { data: { payee: 'PRIVATE_JOB_RESULT_OUTCOME_PAYEE' } } }],
            run: {
              id: 'run-compact-1',
              traceId: 'job-nested-1',
              kind: 'assistant.turn',
              rounds: [
                {
                  round: 1,
                  phase: 'act',
                  model: 'deepseek-v4-1-flash',
                  finishReason: 'tool_calls',
                  durationMs: 500,
                  usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
                  reasoningDetails: [],
                  toolCalls: [],
                  toolRuns: [
                    {
                      id: 'compact-tr-save',
                      name: 'records_save',
                      status: 'completed',
                      durationMs: 120,
                      arguments: {
                        module: billsUri,
                        path: 'bill',
                        data: {
                          payee: 'PRIVATE_COMPACT_JOB_RUN_ARG_PAYEE',
                          token: 'Bearer live_compact_bearer_9988776655',
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    });

    const sensitiveCanaries = [
      'PRIVATE_TOP_MODULE_RECORD_LANDLORD',
      'PRIVATE_RUN_CODE_ARG_DATA',
      'PRIVATE_SALARY',
      'PRIVATE_RUN_CODE_STDOUT_DATA',
      'PRIVATE_ROUND_TOOLCALL_PAYEE',
      'PRIVATE_NOTEBOOK_WRITE_TOOLCALL_CONTENT',
      'PRIVATE_ROUND_TOOLRUN_PAYEE',
      'PRIVATE_ROUND_TOOLRUN_SAVED_RESULT',
      'PRIVATE_NOTEBOOK_PAGE_TITLE',
      'PRIVATE_NOTEBOOK_PAGE_BODY',
      'PRIVATE_PASS_UPDATE_ARG',
      'PRIVATE_PASS_UPDATE_RESULT',
      'PRIVATE_PASS_FILE_QUERY',
      'PRIVATE_TAX_RETURN_PDF',
      'PRIVATE_PASS_ROUND_MEMORY_QUERY',
      'PRIVATE_PASS_ROUND_MEMORY_RESULT',
      'PRIVATE_PLANNING_RECORD_SAMPLE',
      'PRIVATE_PLANNING_ROUND_FILE_QUERY',
      'PRIVATE_PLANNING_ROUND_PASSPORT_SCAN',
      'PRIVATE_JOB_RESULT_OUTCOME_PAYEE',
      'PRIVATE_COMPACT_JOB_RUN_ARG_PAYEE',
      'sk-proj-roundsecret1234567890',
      'live_compact_bearer_9988776655',
    ];

    // 1. Default full opt-in (includeMemoriesAndRecords = false) strips ALL nested record/notebook/file/memory/run_code payloads.
    const defaultFull = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Check nested tool stripping',
      source: 'turn_error',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      targetTraceId: 'job-nested-1',
    });
    for (const canary of sensitiveCanaries) {
      assert.equal(
        defaultFull.json.includes(canary),
        false,
        `default full upload must NOT leak nested payload "${canary}"`,
      );
    }

    // Safe diagnostic metadata on sensitive tools + non-sensitive tools ARE preserved.
    const fb = defaultFull.payload.diagnostics?.fullBundle;
    assert.ok(fb);
    const turnTrace = fb.traces?.[0] as unknown as Record<string, unknown>;
    const topToolRuns = turnTrace.toolRuns as Array<Record<string, unknown>>;
    assert.deepEqual(topToolRuns[0], {
      id: 'tr-top-read',
      name: 'module_records',
      status: 'completed',
      durationMs: 110,
      arguments: { module: billsUri, path: 'bill', limit: 20, omittedPayload: true },
      result: { recordCount: 1, omittedPayload: true },
    });
    assert.deepEqual(topToolRuns[1], {
      id: 'tr-top-code',
      name: 'run_code',
      status: 'completed',
      durationMs: 85,
      arguments: { omittedPayload: true },
      result: { exitCode: 0, omittedPayload: true },
    });
    const round1 = (turnTrace.rounds as Array<Record<string, unknown>>)[0]!;
    const round1Calls = round1.toolCalls as Array<Record<string, unknown>>;
    assert.equal(round1Calls[0]?.name, 'records_save');
    assert.deepEqual(JSON.parse(String(round1Calls[0]?.arguments)), {
      module: billsUri,
      path: 'bill',
      candidateCount: 1,
      candidates: [{ id: 'cand-bill-1', module: billsUri, path: 'bill', operation: 'save' }],
      omittedPayload: true,
    });
    // Non-sensitive tools remain intact.
    assert.equal(defaultFull.json.includes('PUBLIC_WEATHER_SEARCH_QUERY'), true);
    assert.equal(defaultFull.json.includes('PUBLIC_WEATHER_RESULT'), true);
    assert.equal(defaultFull.json.includes('PUBLIC_BILLS_SCHEMA_LABEL'), true);
    // job.result.outcomes is omitted while job.result.run compact round metadata survives.
    const job0Result = (fb.jobs?.[0] as Record<string, unknown>).result as Record<string, unknown>;
    assert.equal('outcomes' in job0Result, false);
    const compactRun = job0Result.run as Record<string, unknown>;
    const compactRunTool = (
      (compactRun.rounds as Array<Record<string, unknown>>)[0]!.toolRuns as Array<Record<string, unknown>>
    )[0]!;
    assert.deepEqual(compactRunTool, {
      id: 'compact-tr-save',
      name: 'records_save',
      status: 'completed',
      durationMs: 120,
      arguments: { module: billsUri, path: 'bill', omittedPayload: true },
    });

    // 2. Explicit includeMemoriesAndRecords = true preserves those nested tool payloads while still redacting secrets.
    const withSubOptIn = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Check nested tools preserved with sub-opt-in',
      source: 'turn_error',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      includeMemoriesAndRecords: true,
      targetTraceId: 'job-nested-1',
    });
    for (const preserved of [
      'PRIVATE_TOP_MODULE_RECORD_LANDLORD',
      'PRIVATE_ROUND_TOOLCALL_PAYEE',
      'PRIVATE_NOTEBOOK_WRITE_TOOLCALL_CONTENT',
      'PRIVATE_NOTEBOOK_PAGE_BODY',
      'PRIVATE_PASS_UPDATE_ARG',
      'PRIVATE_TAX_RETURN_PDF',
      'PRIVATE_PASS_ROUND_MEMORY_RESULT',
      'PRIVATE_PLANNING_RECORD_SAMPLE',
      'PRIVATE_PLANNING_ROUND_PASSPORT_SCAN',
      'PRIVATE_JOB_RESULT_OUTCOME_PAYEE',
      'PRIVATE_COMPACT_JOB_RUN_ARG_PAYEE',
    ]) {
      assert.equal(
        withSubOptIn.json.includes(preserved),
        true,
        `sub-opt-in full upload should preserve "${preserved}"`,
      );
    }
    assert.equal(withSubOptIn.json.includes('sk-proj-roundsecret1234567890'), false);
    assert.equal(withSubOptIn.json.includes('live_compact_bearer_9988776655'), false);
    assert.equal(withSubOptIn.json.includes(OWNER_DID), false);
    assert.equal(withSubOptIn.json.includes('"ownerDid"'), false);
  });

  it('uses an explicit allowlist: strips routines_list, routine_save, routine.run, and unrecognized future tools unless includeMemoriesAndRecords is true while preserving safe diagnostic tools', () => {
    assert.deepEqual([...SAFE_DIAGNOSTIC_TOOL_NAMES].sort(), ['app_module_details', 'module_directory', 'web_search']);
    const billsUri = 'https://enbox.id/modules/bills/v1';
    const sources = makeRichSources({
      linkedMemories: [],
      linkedReviews: [],
      linkedReceipts: [],
      traces: [
        {
          schemaVersion: 1,
          traceId: 'job-allowlist-1',
          kind: 'assistant.turn',
          conversationId: 'conv-1',
          status: 'completed',
          model: 'deepseek-v4-1-flash',
          durationMs: 2100,
          rounds: [
            {
              round: 1,
              phase: 'act',
              model: 'deepseek-v4-1-flash',
              finishReason: 'tool_calls',
              durationMs: 900,
              usage: { promptTokens: 120, completionTokens: 45, totalTokens: 165 },
              reasoningDetails: [],
              toolCalls: [
                { id: 'tc-routines-list', name: 'routines_list', arguments: '{}' },
                {
                  id: 'tc-routine-save',
                  name: 'routine_save',
                  arguments: JSON.stringify({
                    name: 'PRIVATE_ROUTINE_SAVE_NAME',
                    kind: 'briefing',
                    prompt: 'PRIVATE_ROUTINE_SAVE_PROMPT_WITH_SECRET sk-proj-routinesecret1234567890',
                    cadence: 'daily',
                  }),
                },
                {
                  id: 'tc-future',
                  name: 'custom_future_tool',
                  arguments: JSON.stringify({
                    module: billsUri,
                    path: 'bill',
                    operation: 'sync',
                    query: 'PRIVATE_FUTURE_CALL_QUERY',
                    mode: { leakedObject: 'PRIVATE_FUTURE_NESTED_MODE_OBJECT' },
                  }),
                },
                {
                  id: 'tc-dir',
                  name: 'module_directory',
                  arguments: JSON.stringify({ query: 'PUBLIC_DIRECTORY_QUERY_BILLS' }),
                },
                {
                  id: 'tc-search',
                  name: 'web_search',
                  arguments: JSON.stringify({ query: 'PUBLIC_WEB_SEARCH_QUERY' }),
                },
              ],
              toolRuns: [
                {
                  id: 'tc-routines-list',
                  name: 'routines_list',
                  status: 'completed',
                  durationMs: 32,
                  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
                  arguments: {},
                  result: {
                    routines: [
                      {
                        id: 'rt-1',
                        name: 'Morning Health Check',
                        prompt: 'PRIVATE_ROUTINE_INSTRUCTION_CHECK_BLOOD_PRESSURE',
                      },
                    ],
                    unreadCount: 2,
                    recentBriefings: [
                      {
                        id: 'br-1',
                        routineId: 'rt-1',
                        headline: 'PRIVATE_BRIEFING_HEADLINE_APPOINTMENT',
                        summary: 'PRIVATE_BRIEFING_SUMMARY_DR_SMITH',
                      },
                    ],
                  },
                },
                {
                  id: 'tc-routine-save',
                  name: 'routine_save',
                  status: 'completed',
                  durationMs: 41,
                  arguments: {
                    name: 'PRIVATE_ROUTINE_SAVE_NAME',
                    kind: 'briefing',
                    prompt: 'PRIVATE_ROUTINE_SAVE_PROMPT_WITH_SECRET sk-proj-routinesecret1234567890',
                    cadence: 'daily',
                  },
                  result: {
                    status: 'created',
                    routine: {
                      id: 'rt-2',
                      name: 'PRIVATE_ROUTINE_SAVE_NAME',
                      prompt: 'PRIVATE_ROUTINE_SAVE_PROMPT_WITH_SECRET sk-proj-routinesecret1234567890',
                    },
                  },
                },
                {
                  id: 'tc-future',
                  name: 'custom_future_tool',
                  status: 'failed',
                  durationMs: 77,
                  error: 'Upstream timeout',
                  arguments: {
                    module: billsUri,
                    path: 'bill',
                    operation: 'sync',
                    query: 'PRIVATE_FUTURE_ARG_TEXT',
                    mode: { leakedObject: 'PRIVATE_FUTURE_NESTED_MODE_OBJECT' },
                  },
                  result: {
                    status: 'partial',
                    items: [{ label: 'PRIVATE_FUTURE_RESULT_ITEM' }],
                    details: 'PRIVATE_FUTURE_RESULT_SUMMARY',
                  },
                },
                {
                  id: 'tc-dir',
                  name: 'module_directory',
                  status: 'completed',
                  durationMs: 12,
                  arguments: { query: 'PUBLIC_DIRECTORY_QUERY_BILLS' },
                  result: { modules: [{ module: billsUri, label: 'PUBLIC_DIRECTORY_RESULT_BILLS' }] },
                },
                {
                  id: 'tc-details',
                  name: 'app_module_details',
                  status: 'completed',
                  durationMs: 15,
                  arguments: { module: billsUri, path: 'bill' },
                  result: { label: 'PUBLIC_MODULE_DETAILS_SCHEMA' },
                },
                {
                  id: 'tc-search',
                  name: 'web_search',
                  status: 'completed',
                  durationMs: 95,
                  arguments: { query: 'PUBLIC_WEB_SEARCH_QUERY' },
                  result: { title: 'PUBLIC_WEB_SEARCH_RESULT' },
                },
              ],
            },
          ],
          createdAt: '2027-01-01T00:00:00.000Z',
        },
      ],
      linkedJobs: [
        {
          id: 'job-routine-run-1',
          kind: 'routine.run',
          status: 'succeeded',
          title: 'Run Morning Health Check',
          stage: 'completed',
          attempts: 1,
          maxAttempts: 2,
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:05.000Z',
          nextAttemptAt: '2027-01-01T00:00:05.000Z',
          result: {
            routineId: 'rt-1',
            briefingId: 'br-job-2',
            triggered: true,
            stagedReviewCount: 0,
            summary: 'PRIVATE_JOB_RESULT_BRIEFING_SUMMARY',
          },
        },
      ],
    });

    assert.deepEqual(countUploadMemoriesAndCandidateRecords(sources), {
      memoryCount: 0,
      candidateRecordCount: 0,
      routineCount: 2,
      briefingCount: 2,
      toolPayloadCount: 1,
    });

    const privateCanaries = [
      'Morning Health Check',
      'PRIVATE_ROUTINE_INSTRUCTION_CHECK_BLOOD_PRESSURE',
      'PRIVATE_BRIEFING_HEADLINE_APPOINTMENT',
      'PRIVATE_BRIEFING_SUMMARY_DR_SMITH',
      'PRIVATE_ROUTINE_SAVE_NAME',
      'PRIVATE_ROUTINE_SAVE_PROMPT_WITH_SECRET',
      'PRIVATE_FUTURE_CALL_QUERY',
      'PRIVATE_FUTURE_ARG_TEXT',
      'PRIVATE_FUTURE_NESTED_MODE_OBJECT',
      'PRIVATE_FUTURE_RESULT_ITEM',
      'PRIVATE_FUTURE_RESULT_SUMMARY',
      'PRIVATE_JOB_RESULT_BRIEFING_SUMMARY',
      'sk-proj-routinesecret1234567890',
    ];

    // 1. Sanitized mode omits all tool payloads while preserving tool names.
    const sanitized = buildUploadFeedbackPayload(sources, {
      rating: 'note',
      note: 'Sanitized check',
      source: 'topbar',
      attachDiagnostics: true,
      includeFullDiagnostics: false,
      includeMemoriesAndRecords: false,
    });
    for (const canary of privateCanaries) {
      assert.equal(sanitized.json.includes(canary), false, `sanitized mode must omit "${canary}"`);
    }
    assert.ok(sanitized.payload.diagnostics?.summary.traces?.[0]?.toolNames?.includes('routines_list'));
    assert.ok(sanitized.payload.diagnostics?.summary.traces?.[0]?.toolNames?.includes('custom_future_tool'));

    // 2. Full mode with includeMemoriesAndRecords=false strips routines_list, routine_save, routine.run, and custom_future_tool.
    const fullDefault = buildUploadFeedbackPayload(sources, {
      rating: 'note',
      note: 'Full without extra data opt-in',
      source: 'topbar',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      includeMemoriesAndRecords: false,
    });
    for (const canary of privateCanaries) {
      assert.equal(
        fullDefault.json.includes(canary),
        false,
        `full upload without extra-data opt-in must strip "${canary}"`,
      );
    }

    const fb = fullDefault.payload.diagnostics?.fullBundle;
    assert.ok(fb);
    const round1 = (
      (fb.traces?.[0] as unknown as Record<string, unknown>).rounds as Array<Record<string, unknown>>
    )[0]!;
    const toolRuns = round1.toolRuns as Array<Record<string, unknown>>;
    assert.deepEqual(toolRuns[0], {
      id: 'tc-routines-list',
      name: 'routines_list',
      status: 'completed',
      durationMs: 32,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      arguments: { omittedPayload: true },
      result: { unreadCount: 2, routineCount: 1, briefingCount: 1, omittedPayload: true },
    });
    assert.deepEqual(toolRuns[1], {
      id: 'tc-routine-save',
      name: 'routine_save',
      status: 'completed',
      durationMs: 41,
      arguments: { omittedPayload: true },
      result: { status: 'created', omittedPayload: true },
    });
    assert.deepEqual(toolRuns[2], {
      id: 'tc-future',
      name: 'custom_future_tool',
      status: 'failed',
      durationMs: 77,
      error: 'Upstream timeout',
      arguments: { module: billsUri, path: 'bill', operation: 'sync', omittedPayload: true },
      result: { status: 'partial', itemCount: 1, omittedPayload: true },
    });
    // Explicitly allowlisted safe diagnostic tools remain intact!
    assert.equal(fullDefault.json.includes('PUBLIC_DIRECTORY_QUERY_BILLS'), true);
    assert.equal(fullDefault.json.includes('PUBLIC_DIRECTORY_RESULT_BILLS'), true);
    assert.equal(fullDefault.json.includes('PUBLIC_MODULE_DETAILS_SCHEMA'), true);
    assert.equal(fullDefault.json.includes('PUBLIC_WEB_SEARCH_QUERY'), true);
    assert.equal(fullDefault.json.includes('PUBLIC_WEB_SEARCH_RESULT'), true);

    // 3. Full mode with includeMemoriesAndRecords=true preserves routine, briefing, and future tool payloads while redacting secrets.
    const fullOptedIn = buildUploadFeedbackPayload(sources, {
      rating: 'note',
      note: 'Full with extra data opt-in',
      source: 'topbar',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      includeMemoriesAndRecords: true,
    });
    for (const preserved of [
      'PRIVATE_ROUTINE_INSTRUCTION_CHECK_BLOOD_PRESSURE',
      'PRIVATE_BRIEFING_HEADLINE_APPOINTMENT',
      'PRIVATE_BRIEFING_SUMMARY_DR_SMITH',
      'PRIVATE_ROUTINE_SAVE_NAME',
      'PRIVATE_FUTURE_ARG_TEXT',
      'PRIVATE_FUTURE_RESULT_ITEM',
      'PRIVATE_JOB_RESULT_BRIEFING_SUMMARY',
    ]) {
      assert.equal(fullOptedIn.json.includes(preserved), true, `opted-in upload should preserve "${preserved}"`);
    }
    assert.equal(fullOptedIn.json.includes('sk-proj-routinesecret1234567890'), false);
    assert.equal(fullOptedIn.json.includes(OWNER_DID), false);
  });

  it('rejects foreign-conversation jobs and traces when two chats edit the same app in both sanitized and full modes', async () => {
    const origAllTraces = browserData.allTraces.bind(browserData);
    const origMemories = browserData.memories.bind(browserData);
    const origListBriandPath = browserData.listBriandPath.bind(browserData);

    const sharedAppId = 'app-shared-calendar';
    const chatA = 'conv-shared-a';
    const chatB = 'conv-shared-b';
    const jobA = 'job-build-chatA';
    const jobB = 'job-build-chatB';
    const standaloneSameAppJob = 'job-build-standalone-same-app';

    (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
      {
        schemaVersion: 1,
        traceId: 'turn-chatA',
        kind: 'assistant.turn',
        conversationId: chatA,
        userMessageId: 'msg-a-1',
        assistantMessageId: 'msg-a-2',
        status: 'completed',
        model: 'deepseek-v4-1-flash',
        queuedApps: [{ jobId: jobA, kind: 'apps.build' }],
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      {
        schemaVersion: 1,
        traceId: jobA,
        kind: 'apps.build',
        conversationId: chatA,
        messageId: 'msg-a-1',
        appId: sharedAppId,
        versionId: 'ver-chatA',
        status: 'completed',
        request: 'Build my team calendar in chatA',
        planningAttempts: [],
        codeAttempts: [],
        createdAt: '2027-01-01T00:00:05.000Z',
      },
      {
        schemaVersion: 1,
        traceId: jobB,
        kind: 'apps.build',
        conversationId: chatB,
        messageId: 'msg-b-1',
        appId: sharedAppId,
        versionId: 'ver-chatB',
        status: 'completed',
        request: 'Private other request from chatB',
        planningAttempts: [],
        codeAttempts: [],
        createdAt: '2027-01-01T00:01:00.000Z',
      },
      {
        schemaVersion: 1,
        traceId: standaloneSameAppJob,
        kind: 'apps.build',
        appId: sharedAppId,
        versionId: 'ver-standalone',
        status: 'completed',
        request: 'Standalone revision request',
        planningAttempts: [],
        codeAttempts: [],
        createdAt: '2027-01-01T00:02:00.000Z',
      },
    ];
    (browserData as unknown as { memories: () => Promise<unknown[]> }).memories = async () => [];
    (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
      async path => {
        if (path === 'app') {
          return [
            {
              id: 'app-row-shared',
              data: {
                appId: sharedAppId,
                name: 'Shared Calendar',
                status: 'preview',
                currentVersion: 'ver-chatB',
                // Latest build was from chatB; chatA's report must NOT leak jobB through app metadata.
                buildJobId: jobB,
              },
            },
          ];
        }
        if (path === 'appVersion') {
          return [
            {
              id: 'ver-row-a',
              data: { appId: sharedAppId, versionId: 'ver-chatA', source: { tsx: 'export default () => "A"' } },
            },
            {
              id: 'ver-row-b',
              data: {
                appId: sharedAppId,
                versionId: 'ver-chatB',
                source: { tsx: 'export default () => "Private B code"' },
              },
            },
          ];
        }
        return [];
      };

    const allJobs: BackgroundJob[] = [
      {
        id: jobA,
        kind: 'apps.build',
        status: 'succeeded',
        title: 'Build Shared Calendar',
        stage: 'completed',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:00:05.000Z',
        updatedAt: '2027-01-01T00:00:10.000Z',
        nextAttemptAt: '2027-01-01T00:00:10.000Z',
        appContext: { conversationId: chatA, messageId: 'msg-a-1' },
        result: { app: { appId: sharedAppId, currentVersion: 'ver-chatA' }, versionId: 'ver-chatA' },
      },
      {
        id: jobB,
        kind: 'apps.build',
        status: 'succeeded',
        title: 'Revise Shared Calendar in chatB',
        stage: 'completed',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:01:00.000Z',
        updatedAt: '2027-01-01T00:01:05.000Z',
        nextAttemptAt: '2027-01-01T00:01:05.000Z',
        appContext: { conversationId: chatB, messageId: 'msg-b-1' },
        result: { app: { appId: sharedAppId, currentVersion: 'ver-chatB' }, versionId: 'ver-chatB' },
      },
      {
        id: standaloneSameAppJob,
        kind: 'apps.build',
        status: 'succeeded',
        title: 'Standalone Shared Calendar tweak',
        stage: 'completed',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:02:00.000Z',
        updatedAt: '2027-01-01T00:02:05.000Z',
        nextAttemptAt: '2027-01-01T00:02:05.000Z',
        result: { app: { appId: sharedAppId, currentVersion: 'ver-standalone' }, versionId: 'ver-standalone' },
      },
    ];

    try {
      const chatASources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: chatA },
        conversation: {
          id: chatA,
          title: 'Chat A Calendar',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:10.000Z',
        },
        messages: [
          {
            id: 'msg-a-1',
            conversationId: chatA,
            role: 'user',
            content: 'Build my team calendar in chatA',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
          {
            id: 'msg-a-2',
            conversationId: chatA,
            role: 'assistant',
            content: 'Built your calendar app.',
            runId: 'turn-chatA',
            appBuildJobIds: [jobA],
            createdAt: '2027-01-01T00:00:04.000Z',
          },
        ],
        jobs: allJobs,
      });

      assert.deepEqual(
        chatASources.linkedJobs.map(j => j.id),
        [jobA],
      );
      assert.deepEqual(
        chatASources.traces.map(t => t.traceId),
        ['turn-chatA', jobA],
      );
      assert.equal(chatASources.linkedApps.length, 1);
      assert.equal(chatASources.linkedApps[0]?.appId, sharedAppId);
      assert.equal('buildJobId' in (chatASources.linkedApps[0] ?? {}), false);
      assert.equal('currentVersion' in (chatASources.linkedApps[0] ?? {}), false);
      assert.deepEqual(
        chatASources.linkedAppVersions.map(v => v.versionId),
        ['ver-chatA'],
      );

      const forbiddenFromOtherChats = [
        chatB,
        jobB,
        'ver-chatB',
        'Private other request from chatB',
        'Revise Shared Calendar in chatB',
        'Private B code',
        standaloneSameAppJob,
        'Standalone revision request',
        'Standalone Shared Calendar tweak',
      ];

      for (const mode of ['sanitized', 'full', 'full_with_extra'] as const) {
        const uploaded = buildUploadFeedbackPayload(chatASources, {
          rating: 'down',
          note: `Shared app check (${mode})`,
          source: 'topbar',
          attachDiagnostics: true,
          includeFullDiagnostics: mode !== 'sanitized',
          includeMemoriesAndRecords: mode === 'full_with_extra',
        });
        assert.deepEqual(
          uploaded.payload.diagnostics?.summary.jobs?.map(j => j.id),
          [jobA],
        );
        assert.deepEqual(
          uploaded.payload.diagnostics?.summary.traces?.map(t => t.id),
          ['turn-chatA', jobA],
        );
        for (const forbidden of forbiddenFromOtherChats) {
          assert.equal(
            uploaded.json.includes(forbidden),
            false,
            `${mode} upload for chatA must NEVER leak "${forbidden}"`,
          );
        }
        if (mode !== 'sanitized') {
          assert.equal(uploaded.json.includes('Build my team calendar in chatA'), true);
          assert.equal(uploaded.payload.diagnostics?.fullBundle?.apps?.length, 1);
          assert.equal(uploaded.payload.diagnostics?.fullBundle?.appVersions?.length, 1);
        }
      }
    } finally {
      (browserData as unknown as { allTraces: typeof origAllTraces }).allTraces = origAllTraces;
      (browserData as unknown as { memories: typeof origMemories }).memories = origMemories;
      (browserData as unknown as { listBriandPath: typeof origListBriandPath }).listBriandPath = origListBriandPath;
    }
  });

  it('failed revision on a shared app (no versionId) omits another chat’s appVersions and TSX source across conversation and standalone job reports in all upload modes', async () => {
    const origAllTraces = browserData.allTraces.bind(browserData);
    const origMemories = browserData.memories.bind(browserData);
    const origListBriandPath = browserData.listBriandPath.bind(browserData);

    const sharedAppId = 'app-shared-failed-rev';
    const chatA = 'conv-failed-chatA';
    const chatB = 'conv-completed-chatB';
    const failedJobA = 'job-failed-rev-chatA';
    const completedJobB = 'job-completed-rev-chatB';
    const standaloneFailedJob = 'job-standalone-failed-rev';

    let appBuildJobIdOnRecord = completedJobB;

    (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
      {
        schemaVersion: 1,
        traceId: 'turn-failed-chatA',
        kind: 'assistant.turn',
        conversationId: chatA,
        userMessageId: 'msg-fa-1',
        assistantMessageId: 'msg-fa-2',
        status: 'completed',
        model: 'deepseek-v4-1-flash',
        queuedApps: [{ jobId: failedJobA, kind: 'apps.build' }],
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      {
        schemaVersion: 1,
        traceId: failedJobA,
        kind: 'apps.build',
        conversationId: chatA,
        messageId: 'msg-fa-1',
        appId: sharedAppId,
        status: 'failed',
        request: 'Revise shared calendar in chatA',
        planningAttempts: [],
        codeAttempts: [],
        error: { code: 'APP_BUILDER_UNAVAILABLE', message: 'try again' },
        createdAt: '2027-01-01T00:01:00.000Z',
      },
      {
        schemaVersion: 1,
        traceId: completedJobB,
        kind: 'apps.build',
        conversationId: chatB,
        messageId: 'msg-fb-1',
        appId: sharedAppId,
        versionId: 'ver-other-chat',
        status: 'completed',
        request: 'Private other request',
        planningAttempts: [],
        codeAttempts: [],
        createdAt: '2027-01-01T00:00:30.000Z',
      },
      {
        schemaVersion: 1,
        traceId: standaloneFailedJob,
        kind: 'apps.build',
        appId: sharedAppId,
        status: 'failed',
        request: 'Standalone failed revision',
        planningAttempts: [],
        codeAttempts: [],
        error: { code: 'BUILD_SANDBOX_FAILED', message: 'Sandbox exited early' },
        createdAt: '2027-01-01T00:02:00.000Z',
      },
    ];
    (browserData as unknown as { memories: () => Promise<unknown[]> }).memories = async () => [];
    (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
      async path => {
        if (path === 'app') {
          return [
            {
              id: 'app-row-shared-failed',
              data: {
                schemaVersion: 1,
                appId: sharedAppId,
                name: 'Other chat dashboard',
                description: 'Private other request',
                manifest: {
                  schemaVersion: 1,
                  appId: sharedAppId,
                  name: 'Other chat dashboard',
                  description: 'Private other request',
                  runtimeVersion: 1,
                  bindings: [],
                  dataSources: [],
                },
                verification: {
                  status: 'passed',
                  summary: 'Verified other chat dashboard',
                },
                status: 'published',
                currentVersion: 'ver-other-chat',
                publishedVersion: 'ver-other-chat',
                publishedUrl: 'https://example.test/versions/ver-other-chat',
                publishedAt: '2027-01-01T00:00:35.000Z',
                publicationJobId: 'job-publish-chatB',
                buildJobId: appBuildJobIdOnRecord,
              },
            },
          ];
        }
        if (path === 'appVersion') {
          return [
            {
              id: 'ver-row-other',
              data: {
                appId: sharedAppId,
                versionId: 'ver-other-chat',
                source: { tsx: 'export default function App(){return "Private other request"}', css: 'main{}' },
              },
            },
          ];
        }
        return [];
      };

    const allJobs: BackgroundJob[] = [
      {
        id: failedJobA,
        kind: 'apps.build',
        status: 'failed',
        title: 'Revise shared calendar in chatA',
        stage: 'writing_app',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:01:00.000Z',
        updatedAt: '2027-01-01T00:01:05.000Z',
        nextAttemptAt: '2027-01-01T00:01:05.000Z',
        appContext: { conversationId: chatA, messageId: 'msg-fa-1' },
        error: { code: 'APP_BUILDER_UNAVAILABLE', message: 'try again' },
      },
      {
        id: completedJobB,
        kind: 'apps.build',
        status: 'succeeded',
        title: 'Chat B revision',
        stage: 'completed',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:00:30.000Z',
        updatedAt: '2027-01-01T00:00:35.000Z',
        nextAttemptAt: '2027-01-01T00:00:35.000Z',
        appContext: { conversationId: chatB, messageId: 'msg-fb-1' },
        result: { app: { appId: sharedAppId, currentVersion: 'ver-other-chat' }, versionId: 'ver-other-chat' },
      },
      {
        id: standaloneFailedJob,
        kind: 'apps.build',
        status: 'failed',
        title: 'Standalone failed revision',
        stage: 'writing_app',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:02:00.000Z',
        updatedAt: '2027-01-01T00:02:05.000Z',
        nextAttemptAt: '2027-01-01T00:02:05.000Z',
        error: { code: 'BUILD_SANDBOX_FAILED', message: 'Sandbox exited early' },
      },
    ];

    const forbidden = [
      completedJobB,
      chatB,
      'ver-other-chat',
      'Private other request',
      'Other chat dashboard',
      'https://example.test/versions/ver-other-chat',
      'Verified other chat dashboard',
      'job-publish-chatB',
    ];

    try {
      // Case 1: app.buildJobId still points to chat B's completed build; Case 2: app.buildJobId was
      // overwritten by chat A's own failed build (after ensureAppStartedRecord) while currentVersion is still chat B's.
      for (const latestBuildJobId of [completedJobB, failedJobA]) {
        appBuildJobIdOnRecord = latestBuildJobId;
        const sources = await fetchConversationBundleData({
          owner: OWNER_DID,
          scope: { kind: 'conversation', conversationId: chatA },
          conversation: {
            id: chatA,
            title: 'Chat A Failed Revision',
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:01:05.000Z',
          },
          messages: [
            {
              id: 'msg-fa-1',
              conversationId: chatA,
              role: 'user',
              content: 'Revise shared calendar in chatA',
              createdAt: '2027-01-01T00:00:00.000Z',
            },
            {
              id: 'msg-fa-2',
              conversationId: chatA,
              role: 'assistant',
              content: 'Revision failed.',
              runId: 'turn-failed-chatA',
              appBuildJobIds: [failedJobA],
              createdAt: '2027-01-01T00:01:05.000Z',
            },
          ],
          jobs: allJobs,
        });

        assert.deepEqual(
          sources.linkedJobs.map(j => j.id),
          [failedJobA],
        );
        assert.deepEqual(
          sources.traces.map(t => t.traceId),
          ['turn-failed-chatA', failedJobA],
        );
        assert.deepEqual(sources.linkedApps, [{ id: 'app-row-shared-failed', appId: sharedAppId }]);
        assert.deepEqual(sources.linkedAppVersions, []);

        for (const mode of ['sanitized', 'full', 'full_with_extra'] as const) {
          const uploaded = buildUploadFeedbackPayload(sources, {
            rating: 'down',
            note: `Failed revision (${mode})`,
            source: 'message_thumbs_down',
            attachDiagnostics: true,
            includeFullDiagnostics: mode !== 'sanitized',
            includeMemoriesAndRecords: mode === 'full_with_extra',
          });
          for (const canary of forbidden) {
            assert.equal(
              uploaded.json.includes(canary),
              false,
              `failed revision (${latestBuildJobId}, ${mode}) must NOT leak "${canary}"`,
            );
          }
          if (mode !== 'sanitized') {
            assert.deepEqual(uploaded.payload.diagnostics?.fullBundle?.apps, [
              { id: 'app-row-shared-failed', appId: sharedAppId },
            ]);
            assert.deepEqual(uploaded.payload.diagnostics?.fullBundle?.appVersions, []);
          }
        }
      }

      // Case 3: Standalone job report for a failed revision on the shared app must also omit other chats' versions & metadata.
      for (const latestBuildJobId of [completedJobB, standaloneFailedJob]) {
        appBuildJobIdOnRecord = latestBuildJobId;
        const jobSources = await fetchConversationBundleData({
          owner: OWNER_DID,
          scope: { kind: 'job', jobId: standaloneFailedJob, conversationId: null },
          jobs: allJobs,
          targetTraceId: standaloneFailedJob,
        });
        assert.deepEqual(
          jobSources.linkedJobs.map(j => j.id),
          [standaloneFailedJob],
        );
        assert.deepEqual(
          jobSources.traces.map(t => t.traceId),
          [standaloneFailedJob],
        );
        assert.deepEqual(jobSources.linkedApps, [{ id: 'app-row-shared-failed', appId: sharedAppId }]);
        assert.deepEqual(jobSources.linkedAppVersions, []);

        for (const mode of ['sanitized', 'full', 'full_with_extra'] as const) {
          const uploaded = buildUploadFeedbackPayload(jobSources, {
            rating: 'down',
            note: `Standalone failed revision (${mode})`,
            source: 'background_job_error',
            attachDiagnostics: true,
            includeFullDiagnostics: mode !== 'sanitized',
            includeMemoriesAndRecords: mode === 'full_with_extra',
            targetTraceId: standaloneFailedJob,
          });
          for (const canary of forbidden) {
            assert.equal(
              uploaded.json.includes(canary),
              false,
              `standalone failed revision (${latestBuildJobId}, ${mode}) must NOT leak "${canary}"`,
            );
          }
          if (mode !== 'sanitized') {
            assert.deepEqual(uploaded.payload.diagnostics?.fullBundle?.apps, [
              { id: 'app-row-shared-failed', appId: sharedAppId },
            ]);
            assert.deepEqual(uploaded.payload.diagnostics?.fullBundle?.appVersions, []);
          }
        }
      }
    } finally {
      (browserData as unknown as { allTraces: typeof origAllTraces }).allTraces = origAllTraces;
      (browserData as unknown as { memories: typeof origMemories }).memories = origMemories;
      (browserData as unknown as { listBriandPath: typeof origListBriandPath }).listBriandPath = origListBriandPath;
    }
  });

  it('legacy completed build without explicit versionId includes only app.currentVersion when buildJobId and appId match in scope; explicit versionId includes only pinned version', async () => {
    const origAllTraces = browserData.allTraces.bind(browserData);
    const origMemories = browserData.memories.bind(browserData);
    const origListBriandPath = browserData.listBriandPath.bind(browserData);

    const appId = 'app-legacy-completed';
    const convId = 'conv-legacy-completed';
    const legacyBuildJobId = 'job-legacy-build-1';
    const explicitBuildJobId = 'job-explicit-build-1';

    const appVersionRows = [
      {
        id: 'ver-row-older',
        data: {
          appId,
          versionId: 'ver-older-other-chat',
          source: { tsx: 'export default () => "Older other chat source"' },
        },
      },
      {
        id: 'ver-row-current',
        data: {
          appId,
          versionId: 'ver-legacy-current',
          source: { tsx: 'export default () => "Current legacy build source"' },
        },
      },
      {
        id: 'ver-row-pinned',
        data: {
          appId,
          versionId: 'ver-explicit-pinned',
          source: { tsx: 'export default () => "Explicit pinned source"' },
        },
      },
    ];

    (browserData as unknown as { memories: () => Promise<unknown[]> }).memories = async () => [];

    try {
      // (a) Legacy completed apps.build TRACE (no versionId, no jobs array) matching app.buildJobId & appId -> ONLY app.currentVersion.
      (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
        {
          schemaVersion: 1,
          traceId: legacyBuildJobId,
          kind: 'apps.build',
          conversationId: convId,
          messageId: 'msg-leg-1',
          appId,
          status: 'completed',
          request: 'Build my dashboard',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:00:05.000Z',
        },
      ];
      (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
        async path => {
          if (path === 'app') {
            return [
              {
                id: 'app-row-legacy',
                data: {
                  appId,
                  name: 'Legacy Dashboard',
                  status: 'preview',
                  currentVersion: 'ver-legacy-current',
                  buildJobId: legacyBuildJobId,
                },
              },
            ];
          }
          if (path === 'appVersion') return appVersionRows;
          return [];
        };

      const legacyTraceSources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: convId },
        conversation: {
          id: convId,
          title: 'Legacy Build Chat',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:10.000Z',
        },
        messages: [
          {
            id: 'msg-leg-1',
            conversationId: convId,
            role: 'user',
            content: 'Build my dashboard',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        jobs: [],
      });

      assert.deepEqual(
        legacyTraceSources.linkedAppVersions.map(v => v.versionId),
        ['ver-legacy-current'],
      );
      assert.equal(legacyTraceSources.linkedApps[0]?.currentVersion, 'ver-legacy-current');
      const legacyTraceFull = buildUploadFeedbackPayload(legacyTraceSources, {
        rating: 'down',
        note: 'Legacy trace check',
        attachDiagnostics: true,
        includeFullDiagnostics: true,
      });
      assert.equal(legacyTraceFull.json.includes('Current legacy build source'), true);
      assert.equal(legacyTraceFull.json.includes('Older other chat source'), false);
      assert.equal(legacyTraceFull.json.includes('ver-older-other-chat'), false);

      // (b) Legacy succeeded apps.build JOB (no trace row, no versionId in result) matching app.buildJobId & appId -> ONLY app.currentVersion.
      (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [];
      const legacyJobSources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: convId },
        conversation: {
          id: convId,
          title: 'Legacy Job Chat',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:10.000Z',
        },
        messages: [
          {
            id: 'msg-leg-1',
            conversationId: convId,
            role: 'user',
            content: 'Build my dashboard',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        jobs: [
          {
            id: legacyBuildJobId,
            kind: 'apps.build',
            status: 'succeeded',
            title: 'Build Legacy Dashboard',
            stage: 'completed',
            attempts: 1,
            maxAttempts: 2,
            createdAt: '2027-01-01T00:00:05.000Z',
            updatedAt: '2027-01-01T00:00:10.000Z',
            nextAttemptAt: '2027-01-01T00:00:10.000Z',
            appContext: { conversationId: convId, messageId: 'msg-leg-1' },
            result: { app: { appId } },
          },
        ],
      });
      assert.deepEqual(
        legacyJobSources.linkedAppVersions.map(v => v.versionId),
        ['ver-legacy-current'],
      );

      // (c) Completed build WITH explicit versionId includes ONLY the pinned version (never app.currentVersion if mismatched or older versions).
      (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
        {
          schemaVersion: 1,
          traceId: explicitBuildJobId,
          kind: 'apps.build',
          conversationId: convId,
          messageId: 'msg-exp-1',
          appId,
          versionId: 'ver-explicit-pinned',
          status: 'completed',
          request: 'Build pinned dashboard',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:00:05.000Z',
        },
      ];
      (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
        async path => {
          if (path === 'app') {
            return [
              {
                id: 'app-row-explicit',
                data: {
                  appId,
                  name: 'Legacy Dashboard',
                  status: 'preview',
                  currentVersion: 'ver-older-other-chat',
                  buildJobId: explicitBuildJobId,
                },
              },
            ];
          }
          if (path === 'appVersion') return appVersionRows;
          return [];
        };

      const explicitSources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: convId },
        conversation: {
          id: convId,
          title: 'Pinned Build Chat',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:10.000Z',
        },
        messages: [
          {
            id: 'msg-exp-1',
            conversationId: convId,
            role: 'user',
            content: 'Build pinned dashboard',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        jobs: [],
      });
      assert.deepEqual(
        explicitSources.linkedAppVersions.map(v => v.versionId),
        ['ver-explicit-pinned'],
      );
      const explicitFull = buildUploadFeedbackPayload(explicitSources, {
        rating: 'down',
        note: 'Explicit pinned check',
        attachDiagnostics: true,
        includeFullDiagnostics: true,
      });
      assert.equal(explicitFull.json.includes('Explicit pinned source'), true);
      assert.equal(explicitFull.json.includes('Older other chat source'), false);
      assert.equal(explicitFull.json.includes('Current legacy build source'), false);
      assert.equal(explicitFull.json.includes('ver-older-other-chat'), false);
      assert.deepEqual(explicitSources.linkedApps, [{ id: 'app-row-explicit', appId }]);
    } finally {
      (browserData as unknown as { allTraces: typeof origAllTraces }).allTraces = origAllTraces;
      (browserData as unknown as { memories: typeof origMemories }).memories = origMemories;
      (browserData as unknown as { listBriandPath: typeof origListBriandPath }).listBriandPath = origListBriandPath;
    }
  });

  it('scoped completed build keeps current app metadata, strips out-of-scope publication fields, retains in-scope publication fields, and guards unversioned rows', async () => {
    const origAllTraces = browserData.allTraces.bind(browserData);
    const origMemories = browserData.memories.bind(browserData);
    const origListBriandPath = browserData.listBriandPath.bind(browserData);

    const appId = 'app-scoped-pub-check';
    const convId = 'conv-scoped-pub-check';
    const buildJobA = 'job-scoped-build-a';
    const pubJobA = 'job-scoped-pub-a';
    const foreignBuildJob = 'job-foreign-build-b';
    const foreignPubJob = 'job-foreign-pub-b';
    const scopedVersion = 'ver-chatA-current';
    const foreignPublishedVersion = 'ver-chatB-published';

    let currentAppRowData: Record<string, unknown> = {};
    let currentTraces: AnyTraceRecord[] = [];
    let currentJobs: BackgroundJob[] = [];

    (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => currentTraces;
    (browserData as unknown as { memories: () => Promise<unknown[]> }).memories = async () => [];
    (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
      async path => {
        if (path === 'app') return [{ id: 'app-row-scoped', data: currentAppRowData }];
        if (path === 'appVersion') {
          return [
            {
              id: 'ver-row-scoped',
              data: { appId, versionId: scopedVersion, source: { tsx: 'export default () => "Chat A app"' } },
            },
            {
              id: 'ver-row-foreign-pub',
              data: {
                appId,
                versionId: foreignPublishedVersion,
                source: { tsx: 'export default () => "Foreign published source"' },
              },
            },
          ];
        }
        return [];
      };

    const baseManifest = {
      schemaVersion: 1,
      appId,
      name: 'Chat A Planner',
      description: 'Scoped planner built in chat A',
      runtimeVersion: 1,
      bindings: [],
      dataSources: [],
    };
    const baseVerification = { status: 'passed', summary: 'Chat A planner passed checks' };

    const fetchForChatA = () =>
      fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: convId },
        conversation: {
          id: convId,
          title: 'Chat A Planner',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:01:00.000Z',
        },
        messages: [
          {
            id: 'msg-sp-1',
            conversationId: convId,
            role: 'user',
            content: 'Build my planner app',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        jobs: currentJobs,
      });

    try {
      // (a) currentVersion IS in scope, while publishedVersion & buildJobId point out of scope ->
      // keep scoped current app metadata, strip out-of-scope buildJobId and ALL publication fields.
      currentTraces = [
        {
          schemaVersion: 1,
          traceId: buildJobA,
          kind: 'apps.build',
          conversationId: convId,
          messageId: 'msg-sp-1',
          appId,
          versionId: scopedVersion,
          status: 'completed',
          request: 'Build my planner app',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:00:10.000Z',
        },
      ];
      currentJobs = [];
      currentAppRowData = {
        schemaVersion: 1,
        appId,
        name: 'Chat A Planner',
        description: 'Scoped planner built in chat A',
        manifest: baseManifest,
        verification: baseVerification,
        status: 'published',
        currentVersion: scopedVersion,
        publishedVersion: foreignPublishedVersion,
        publishedUrl: 'https://example.test/versions/ver-chatB-published',
        publishedAt: '2027-01-01T00:00:05.000Z',
        publicationJobId: foreignPubJob,
        buildJobId: foreignBuildJob,
      };

      const strippedPubSources = await fetchForChatA();
      assert.equal(strippedPubSources.linkedApps.length, 1);
      const strippedApp = strippedPubSources.linkedApps[0]!;
      assert.equal(strippedApp.name, 'Chat A Planner');
      assert.equal(strippedApp.description, 'Scoped planner built in chat A');
      assert.deepEqual(strippedApp.manifest, baseManifest);
      assert.deepEqual(strippedApp.verification, baseVerification);
      assert.equal(strippedApp.currentVersion, scopedVersion);
      assert.equal('buildJobId' in strippedApp, false);
      assert.equal('publishedVersion' in strippedApp, false);
      assert.equal('publishedUrl' in strippedApp, false);
      assert.equal('publishedAt' in strippedApp, false);
      assert.equal('publicationJobId' in strippedApp, false);
      assert.deepEqual(
        strippedPubSources.linkedAppVersions.map(v => v.versionId),
        [scopedVersion],
      );

      for (const mode of ['sanitized', 'full', 'full_with_extra'] as const) {
        const uploaded = buildUploadFeedbackPayload(strippedPubSources, {
          rating: 'down',
          note: `Out-of-scope publish check (${mode})`,
          attachDiagnostics: true,
          includeFullDiagnostics: mode !== 'sanitized',
          includeMemoriesAndRecords: mode === 'full_with_extra',
        });
        for (const forbidden of [
          foreignPublishedVersion,
          'https://example.test/versions/ver-chatB-published',
          foreignPubJob,
          foreignBuildJob,
          'Foreign published source',
        ]) {
          assert.equal(uploaded.json.includes(forbidden), false, `${mode} must not leak "${forbidden}"`);
        }
        if (mode !== 'sanitized') {
          assert.equal(uploaded.json.includes('Chat A Planner'), true);
          assert.equal(uploaded.json.includes('Scoped planner built in chat A'), true);
        }
      }

      // (b) Both currentVersion AND publishedVersion ARE in scope -> keep scoped app metadata AND publication fields.
      currentJobs = [
        {
          id: buildJobA,
          kind: 'apps.build',
          status: 'succeeded',
          title: 'Build Chat A Planner',
          stage: 'completed',
          attempts: 1,
          maxAttempts: 2,
          createdAt: '2027-01-01T00:00:10.000Z',
          updatedAt: '2027-01-01T00:00:20.000Z',
          nextAttemptAt: '2027-01-01T00:00:20.000Z',
          appContext: { conversationId: convId, messageId: 'msg-sp-1' },
          result: { app: { appId, currentVersion: scopedVersion }, versionId: scopedVersion },
          publicationJob: {
            id: pubJobA,
            kind: 'apps.publish',
            status: 'succeeded',
            title: 'Publish Chat A Planner',
            stage: 'published',
            attempts: 1,
            maxAttempts: 2,
            createdAt: '2027-01-01T00:00:20.000Z',
            updatedAt: '2027-01-01T00:00:25.000Z',
            nextAttemptAt: '2027-01-01T00:00:25.000Z',
            appContext: { conversationId: convId, buildJobId: buildJobA },
          },
        },
      ];
      currentAppRowData = {
        schemaVersion: 1,
        appId,
        name: 'Chat A Planner',
        description: 'Scoped planner built in chat A',
        manifest: baseManifest,
        verification: baseVerification,
        status: 'published',
        currentVersion: scopedVersion,
        publishedVersion: scopedVersion,
        publishedUrl: 'https://example.test/versions/ver-chatA-current',
        publishedAt: '2027-01-01T00:00:25.000Z',
        publicationJobId: pubJobA,
        buildJobId: buildJobA,
      };

      const keptPubSources = await fetchForChatA();
      assert.equal(keptPubSources.linkedApps.length, 1);
      const keptApp = keptPubSources.linkedApps[0]!;
      assert.equal(keptApp.name, 'Chat A Planner');
      assert.equal(keptApp.currentVersion, scopedVersion);
      assert.equal(keptApp.buildJobId, buildJobA);
      assert.equal(keptApp.publishedVersion, scopedVersion);
      assert.equal(keptApp.publishedUrl, 'https://example.test/versions/ver-chatA-current');
      assert.equal(keptApp.publishedAt, '2027-01-01T00:00:25.000Z');
      assert.equal(keptApp.publicationJobId, pubJobA);

      // When publishedVersion IS in scope but publicationJobId is out of scope, keep publication metadata and drop only publicationJobId.
      currentAppRowData = {
        ...currentAppRowData,
        publicationJobId: foreignPubJob,
      };
      const keptPubForeignJobApp = (await fetchForChatA()).linkedApps[0]!;
      assert.equal(keptPubForeignJobApp.publishedVersion, scopedVersion);
      assert.equal(keptPubForeignJobApp.publishedUrl, 'https://example.test/versions/ver-chatA-current');
      assert.equal('publicationJobId' in keptPubForeignJobApp, false);

      // (c) Unversioned app rows: foreign buildJobId or missing buildJobId without scoped versions -> ONLY { id, appId };
      // in-scope first build (no currentVersion yet, buildJobId in scope) -> retains chat A's build metadata.
      currentTraces = [
        {
          schemaVersion: 1,
          traceId: buildJobA,
          kind: 'apps.build',
          conversationId: convId,
          messageId: 'msg-sp-1',
          appId,
          status: 'failed',
          request: 'Build my planner app',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:00:10.000Z',
        },
      ];
      currentJobs = [];

      currentAppRowData = {
        schemaVersion: 1,
        appId,
        name: 'Other chat draft',
        description: 'Private other draft',
        status: 'failed',
        buildJobId: foreignBuildJob,
      };
      assert.deepEqual((await fetchForChatA()).linkedApps, [{ id: 'app-row-scoped', appId }]);

      currentAppRowData = {
        schemaVersion: 1,
        appId,
        name: 'Unattributed app row',
        description: 'Private unattributed description',
        status: 'preview',
      };
      assert.deepEqual((await fetchForChatA()).linkedApps, [{ id: 'app-row-scoped', appId }]);

      currentAppRowData = {
        schemaVersion: 1,
        appId,
        name: 'Chat A Initial Build',
        description: 'Initial build started in chat A',
        manifest: baseManifest,
        status: 'failed',
        buildJobId: buildJobA,
        publishedUrl: 'https://example.test/stray-url',
      };
      const initialBuildSources = await fetchForChatA();
      assert.equal(initialBuildSources.linkedApps.length, 1);
      assert.equal(initialBuildSources.linkedApps[0]?.name, 'Chat A Initial Build');
      assert.equal(initialBuildSources.linkedApps[0]?.buildJobId, buildJobA);
      assert.equal('publishedUrl' in (initialBuildSources.linkedApps[0] ?? {}), false);
    } finally {
      (browserData as unknown as { allTraces: typeof origAllTraces }).allTraces = origAllTraces;
      (browserData as unknown as { memories: typeof origMemories }).memories = origMemories;
      (browserData as unknown as { listBriandPath: typeof origListBriandPath }).listBriandPath = origListBriandPath;
    }
  });

  it('successful revision of an app previously published by another chat omits foreign publication snapshots and out-of-scope parentVersion across all upload modes while retaining in-scope parentVersion and in-scope top-level publication metadata', async () => {
    const origAllTraces = browserData.allTraces.bind(browserData);
    const origMemories = browserData.memories.bind(browserData);
    const origListBriandPath = browserData.listBriandPath.bind(browserData);

    const appId = 'app-revised-shared-pub';
    const chatA = 'conv-rev-chatA';
    const chatB = 'conv-rev-chatB';
    const buildJobA1 = 'job-rev-chatA-1';
    const buildJobA2 = 'job-rev-chatA-2';
    const buildJobB = 'job-rev-chatB';
    const foreignPubJobId = 'job-pub-other-chat';
    const foreignVersion = 'ver-other-chat';
    const foreignPublishedUrl = 'https://example.test/versions/ver-other-chat';
    const foreignPublishedAt = '2026-12-15T09:15:00.000Z';
    const chatAV1 = 'ver-chatA-v1';
    const chatAV2 = 'ver-chatA-v2';

    const foreignEmbeddedAppSnapshot = {
      schemaVersion: 1,
      appId,
      name: 'Chat A Revised Planner',
      description: 'Updated in chat A',
      status: 'published',
      currentVersion: chatAV1,
      publishedVersion: foreignVersion,
      publishedUrl: foreignPublishedUrl,
      publishedAt: foreignPublishedAt,
      publicationJobId: foreignPubJobId,
    };

    (browserData as unknown as { memories: () => Promise<unknown[]> }).memories = async () => [];

    try {
      // Part 1: Chat A successfully revises an app previously published by Chat B.
      // Chat A's job.result.app, job.progress.app, nested publicationJob snapshot, and embedded
      // trace toolRun.result.job carry Chat B's publication fields, and appVersions[0] has parentVersion: 'ver-other-chat'.
      const chatABuildJob: BackgroundJob = {
        id: buildJobA1,
        kind: 'apps.build',
        status: 'succeeded',
        title: 'Revise shared planner in chat A',
        stage: 'completed',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:01:00.000Z',
        updatedAt: '2027-01-01T00:01:10.000Z',
        nextAttemptAt: '2027-01-01T00:01:10.000Z',
        appContext: { conversationId: chatA, messageId: 'msg-ra-1' },
        result: {
          app: { ...foreignEmbeddedAppSnapshot },
          versionId: chatAV1,
        },
        progress: {
          appName: 'Chat A Revised Planner',
          app: { ...foreignEmbeddedAppSnapshot },
        } as unknown as BackgroundJob['progress'],
        publicationJob: {
          id: 'job-nested-pub-snapshot',
          kind: 'apps.publish',
          status: 'succeeded',
          title: 'Nested snapshot',
          stage: 'published',
          attempts: 1,
          maxAttempts: 2,
          createdAt: '2027-01-01T00:01:10.000Z',
          updatedAt: '2027-01-01T00:01:11.000Z',
          nextAttemptAt: '2027-01-01T00:01:11.000Z',
          appContext: { conversationId: chatA, buildJobId: buildJobA1 },
          result: {
            app: { ...foreignEmbeddedAppSnapshot },
          },
        },
      };

      (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
        {
          schemaVersion: 1,
          traceId: 'turn-rev-chatA',
          kind: 'assistant.turn',
          conversationId: chatA,
          userMessageId: 'msg-ra-1',
          assistantMessageId: 'msg-ra-2',
          status: 'completed',
          model: 'deepseek-v4-1-flash',
          queuedApps: [{ jobId: buildJobA1, kind: 'apps.build' }],
          rounds: [
            {
              round: 1,
              phase: 'act',
              model: 'deepseek-v4-1-flash',
              finishReason: 'tool_calls',
              durationMs: 250,
              usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
              reasoningDetails: [],
              toolCalls: [{ id: 'tc-ab-1', name: 'app_build', arguments: JSON.stringify({ appId }) }],
              toolRuns: [
                {
                  id: 'tc-ab-1',
                  name: 'app_build',
                  status: 'completed',
                  durationMs: 40,
                  arguments: { appId },
                  result: {
                    status: 'already_queued',
                    jobId: buildJobA1,
                    job: {
                      id: buildJobA1,
                      kind: 'apps.build',
                      status: 'succeeded',
                      result: { app: { ...foreignEmbeddedAppSnapshot }, versionId: chatAV1 },
                    },
                  },
                },
              ],
            },
          ],
          createdAt: '2027-01-01T00:01:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: buildJobA1,
          kind: 'apps.build',
          conversationId: chatA,
          messageId: 'msg-ra-1',
          appId,
          versionId: chatAV1,
          status: 'completed',
          request: 'Add dark mode in chat A',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:01:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: buildJobB,
          kind: 'apps.build',
          conversationId: chatB,
          messageId: 'msg-rb-1',
          appId,
          versionId: foreignVersion,
          status: 'completed',
          request: 'Private chat B request',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:00:10.000Z',
        },
      ];
      (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
        async path => {
          if (path === 'app') {
            return [
              {
                id: 'app-row-rev-shared',
                data: {
                  ...foreignEmbeddedAppSnapshot,
                  buildJobId: buildJobA1,
                },
              },
            ];
          }
          if (path === 'appVersion') {
            return [
              {
                id: 'ver-row-chatA-v1',
                data: {
                  appId,
                  versionId: chatAV1,
                  parentVersion: foreignVersion,
                  source: { tsx: 'export default () => "Chat A v1"', css: 'main{}' },
                },
              },
              {
                id: 'ver-row-chatB',
                data: {
                  appId,
                  versionId: foreignVersion,
                  source: { tsx: 'export default () => "Chat B private"', css: 'main{}' },
                },
              },
            ];
          }
          return [];
        };

      const chatASources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: chatA },
        conversation: {
          id: chatA,
          title: 'Chat A Revised Planner',
          createdAt: '2027-01-01T00:01:00.000Z',
          updatedAt: '2027-01-01T00:01:15.000Z',
        },
        messages: [
          {
            id: 'msg-ra-1',
            conversationId: chatA,
            role: 'user',
            content: 'Add dark mode in chat A',
            createdAt: '2027-01-01T00:01:00.000Z',
          },
          {
            id: 'msg-ra-2',
            conversationId: chatA,
            role: 'assistant',
            content: 'Updated your planner in chat A.',
            runId: 'turn-rev-chatA',
            appBuildJobIds: [buildJobA1],
            createdAt: '2027-01-01T00:01:10.000Z',
          },
        ],
        jobs: [chatABuildJob],
      });

      assert.equal(chatASources.linkedAppVersions.length, 1);
      assert.equal(chatASources.linkedAppVersions[0]?.versionId, chatAV1);
      assert.equal('parentVersion' in (chatASources.linkedAppVersions[0] ?? {}), false);

      const forbiddenForeignFields = [
        foreignVersion,
        foreignPublishedUrl,
        foreignPublishedAt,
        foreignPubJobId,
        buildJobB,
        chatB,
        'Chat B private',
      ];

      for (const mode of ['sanitized', 'full', 'full_with_extra'] as const) {
        const uploaded = buildUploadFeedbackPayload(chatASources, {
          rating: 'down',
          note: `Revised published app check (${mode})`,
          source: 'message_thumbs_down',
          attachDiagnostics: true,
          includeFullDiagnostics: mode !== 'sanitized',
          includeMemoriesAndRecords: mode === 'full_with_extra',
        });
        for (const forbidden of forbiddenForeignFields) {
          assert.equal(uploaded.json.includes(forbidden), false, `${mode} serialized POST must omit "${forbidden}"`);
        }
        if (mode !== 'sanitized') {
          const fb = uploaded.payload.diagnostics?.fullBundle;
          assert.equal(fb?.apps?.[0]?.currentVersion, chatAV1);
          assert.equal(fb?.appVersions?.[0]?.versionId, chatAV1);
          assert.equal('parentVersion' in (fb?.appVersions?.[0] ?? {}), false);
        }
      }

      // Fallback sources (when fetchConversationBundleData did not run) must also strip embedded job publication snapshots.
      const fallbackSources = createFallbackBundleSources({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: chatA },
        conversation: {
          id: chatA,
          title: 'Chat A Revised Planner',
          createdAt: '2027-01-01T00:01:00.000Z',
          updatedAt: '2027-01-01T00:01:15.000Z',
        },
        messages: [
          {
            id: 'msg-ra-1',
            conversationId: chatA,
            role: 'user',
            content: 'Add dark mode in chat A',
            createdAt: '2027-01-01T00:01:00.000Z',
          },
        ],
        jobs: [chatABuildJob],
      });
      for (const includeMemoriesAndRecords of [false, true]) {
        const fallbackUpload = buildUploadFeedbackPayload(fallbackSources, {
          rating: 'down',
          note: 'Fallback bundle check',
          attachDiagnostics: true,
          includeFullDiagnostics: true,
          includeMemoriesAndRecords,
        });
        for (const forbidden of [foreignVersion, foreignPublishedUrl, foreignPublishedAt, foreignPubJobId]) {
          assert.equal(
            fallbackUpload.json.includes(forbidden),
            false,
            `fallback full upload (extra=${includeMemoriesAndRecords}) must omit "${forbidden}"`,
          );
        }
      }

      // Part 2: When a parent version IS in scope (same chat's v1 -> v2) and v2 is published in scope,
      // parentVersion IS retained on v2 and valid top-level apps publication metadata IS retained.
      const scopedPubUrl = 'https://example.test/versions/ver-chatA-v2';
      const scopedPubAt = '2027-01-01T00:03:00.000Z';
      const scopedPubJobId = 'job-pub-chatA-v2';
      (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
        {
          schemaVersion: 1,
          traceId: buildJobA1,
          kind: 'apps.build',
          conversationId: chatA,
          messageId: 'msg-ra-1',
          appId,
          versionId: chatAV1,
          status: 'completed',
          request: 'Build v1 in chat A',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:01:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: buildJobA2,
          kind: 'apps.build',
          conversationId: chatA,
          messageId: 'msg-ra-3',
          appId,
          versionId: chatAV2,
          status: 'completed',
          request: 'Revise to v2 in chat A',
          planningAttempts: [],
          codeAttempts: [],
          createdAt: '2027-01-01T00:02:00.000Z',
        },
      ];
      (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
        async path => {
          if (path === 'app') {
            return [
              {
                id: 'app-row-rev-shared',
                data: {
                  schemaVersion: 1,
                  appId,
                  name: 'Chat A Revised Planner',
                  status: 'published',
                  currentVersion: chatAV2,
                  publishedVersion: chatAV2,
                  publishedUrl: scopedPubUrl,
                  publishedAt: scopedPubAt,
                  publicationJobId: scopedPubJobId,
                  buildJobId: buildJobA2,
                },
              },
            ];
          }
          if (path === 'appVersion') {
            return [
              {
                id: 'ver-row-chatA-v1',
                data: {
                  appId,
                  versionId: chatAV1,
                  parentVersion: foreignVersion,
                  source: { tsx: 'export default () => "Chat A v1"', css: 'main{}' },
                },
              },
              {
                id: 'ver-row-chatA-v2',
                data: {
                  appId,
                  versionId: chatAV2,
                  parentVersion: chatAV1,
                  source: { tsx: 'export default () => "Chat A v2"', css: 'main{}' },
                },
              },
            ];
          }
          return [];
        };

      const inScopeParentSources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: chatA },
        conversation: {
          id: chatA,
          title: 'Chat A Revised Planner',
          createdAt: '2027-01-01T00:01:00.000Z',
          updatedAt: '2027-01-01T00:03:00.000Z',
        },
        messages: [
          {
            id: 'msg-ra-1',
            conversationId: chatA,
            role: 'user',
            content: 'Build v1 in chat A',
            createdAt: '2027-01-01T00:01:00.000Z',
          },
          {
            id: 'msg-ra-3',
            conversationId: chatA,
            role: 'user',
            content: 'Revise to v2 in chat A',
            createdAt: '2027-01-01T00:02:00.000Z',
          },
        ],
        jobs: [
          {
            id: buildJobA2,
            kind: 'apps.build',
            status: 'succeeded',
            title: 'Revise to v2 in chat A',
            stage: 'completed',
            attempts: 1,
            maxAttempts: 2,
            createdAt: '2027-01-01T00:02:00.000Z',
            updatedAt: '2027-01-01T00:02:10.000Z',
            nextAttemptAt: '2027-01-01T00:02:10.000Z',
            appContext: { conversationId: chatA, messageId: 'msg-ra-3' },
            result: {
              app: {
                appId,
                currentVersion: chatAV2,
                publishedVersion: chatAV2,
                publishedUrl: scopedPubUrl,
              },
              versionId: chatAV2,
            },
            publicationJob: {
              id: scopedPubJobId,
              kind: 'apps.publish',
              status: 'succeeded',
              title: 'Publish v2',
              stage: 'published',
              attempts: 1,
              maxAttempts: 2,
              createdAt: '2027-01-01T00:02:50.000Z',
              updatedAt: '2027-01-01T00:03:00.000Z',
              nextAttemptAt: '2027-01-01T00:03:00.000Z',
              appContext: { conversationId: chatA, buildJobId: buildJobA2 },
            },
          },
        ],
      });

      const v1Row = inScopeParentSources.linkedAppVersions.find(v => v.versionId === chatAV1);
      const v2Row = inScopeParentSources.linkedAppVersions.find(v => v.versionId === chatAV2);
      assert.ok(v1Row);
      assert.ok(v2Row);
      assert.equal('parentVersion' in v1Row, false);
      assert.equal(v2Row.parentVersion, chatAV1);

      const fullWithInScopeParent = buildUploadFeedbackPayload(inScopeParentSources, {
        rating: 'down',
        note: 'Same-chat v1 -> v2 check',
        attachDiagnostics: true,
        includeFullDiagnostics: true,
        includeMemoriesAndRecords: false,
      });
      const fb = fullWithInScopeParent.payload.diagnostics?.fullBundle;
      assert.equal(fb?.apps?.[0]?.publishedVersion, chatAV2);
      assert.equal(fb?.apps?.[0]?.publishedUrl, scopedPubUrl);
      assert.equal(fb?.apps?.[0]?.publishedAt, scopedPubAt);
      assert.equal(fb?.apps?.[0]?.publicationJobId, scopedPubJobId);
      const uploadedV2 = fb?.appVersions?.find(v => v.versionId === chatAV2);
      assert.equal(uploadedV2?.parentVersion, chatAV1);
      assert.equal(fullWithInScopeParent.json.includes(foreignVersion), false);
    } finally {
      (browserData as unknown as { allTraces: typeof origAllTraces }).allTraces = origAllTraces;
      (browserData as unknown as { memories: typeof origMemories }).memories = origMemories;
      (browserData as unknown as { listBriandPath: typeof origListBriandPath }).listBriandPath = origListBriandPath;
    }
  });

  it('explicit includeMemoriesAndRecords sub-opt-in includes memories and review/receipt record payloads redacted and capped', () => {
    const dataUrl = `data:image/png;base64,${'A'.repeat(256)}`;
    const sources = makeRichSources({
      linkedMemories: [
        {
          id: 'mem-1',
          content: `PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE with key sk-proj-memsecret1234567890 and ${OWNER_DID} and ${dataUrl}`,
          category: 'personal',
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
      ],
      linkedReviews: [
        {
          id: 'rev-row-1',
          reviewId: 'capture-rev-1',
          jobId: 'job-turn-1',
          status: 'pending',
          candidate: {
            id: 'cand-1',
            module: 'https://enbox.id/modules/identity-documents/v1',
            path: 'document',
            operation: 'update',
            data: {
              holderName: 'PRIVATE_HOLDER_NAME',
              token: 'Bearer live_review_bearer_9988776655',
            },
          },
          before: { holderName: 'PRIVATE_OLD_HOLDER_NAME' },
        },
      ],
      linkedReceipts: [
        {
          id: 'rcpt-1',
          operationId: 'op-1',
          module: 'https://enbox.id/modules/identity-documents/v1',
          path: 'document',
          recordId: 'rec-1',
          after: { holderName: 'PRIVATE_RECEIPT_AFTER', key: 'ghp_1234567890abcdefghij1234567890' },
        },
      ],
    });

    const { payload, json, bytes } = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Opted into memories & candidate records',
      source: 'turn_error',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      includeMemoriesAndRecords: true,
      targetTraceId: 'job-turn-1',
    });

    assert.equal(payload.includeFullDiagnostics, true);
    assert.equal(payload.diagnostics?.mode, 'full');
    assert.equal(payload.diagnostics?.fullBundle?.includedSections.memoriesAndReceipts, true);
    assert.equal(payload.diagnostics?.fullBundle?.memories?.length, 1);
    assert.equal(payload.diagnostics?.fullBundle?.summary.memoryCount, 1);
    assert.equal(json.includes('PRIVATE_MEMORY_HOME_ADDRESS_42_MAPLE'), true);
    assert.equal(json.includes('PRIVATE_HOLDER_NAME'), true);
    assert.equal(json.includes('PRIVATE_OLD_HOLDER_NAME'), true);
    assert.equal(json.includes('PRIVATE_RECEIPT_AFTER'), true);
    // Secrets, ownerDid, and binary data URLs remain redacted/stripped.
    assert.equal(json.includes('sk-proj-memsecret1234567890'), false);
    assert.equal(json.includes('live_review_bearer_9988776655'), false);
    assert.equal(json.includes('ghp_1234567890abcdefghij1234567890'), false);
    assert.equal(json.includes(OWNER_DID), false);
    assert.equal(json.includes('"ownerDid"'), false);
    assert.equal(json.includes('data:image/png;base64'), false);
    assert.ok(bytes <= MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES);

    // Oversized memories & candidate records still respect <= 900 KiB fullBundle / <= 1 MiB total.
    const hugeMemories = Array.from({ length: 40 }, (_, i) => ({
      id: `mem-big-${i}`,
      content: `memory-${i}-${'M'.repeat(28_000)}`,
      category: 'personal',
      updatedAt: '2027-01-01T00:00:00.000Z',
    }));
    const hugeReviews = Array.from({ length: 20 }, (_, i) => ({
      id: `rev-big-${i}`,
      reviewId: `rev-big-${i}`,
      jobId: 'job-turn-1',
      status: 'pending',
      candidate: {
        id: `cand-big-${i}`,
        module: 'https://enbox.id/modules/identity-documents/v1',
        path: 'document',
        data: { blobText: 'R'.repeat(30_000) },
      },
    }));
    const capped = buildUploadFeedbackPayload(
      makeRichSources({ linkedMemories: hugeMemories, linkedReviews: hugeReviews }),
      {
        rating: 'down',
        note: 'Huge memories + candidate records',
        source: 'topbar',
        attachDiagnostics: true,
        includeFullDiagnostics: true,
        includeMemoriesAndRecords: true,
        targetTraceId: 'job-turn-1',
      },
    );
    assert.equal(capped.truncated, true);
    assert.equal(capped.payload.diagnostics?.fullBundle?.truncated, true);
    assert.ok(utf8ByteLength(JSON.stringify(capped.payload.diagnostics?.fullBundle)) <= MAX_FEEDBACK_FULL_BUNDLE_BYTES);
    assert.ok(capped.bytes <= MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES);
  });

  it('job-only scope excludes unrelated open conversation, messages, memories, jobs, and traces (even sharing appId) in both sanitized and full modes', async () => {
    const origAllTraces = browserData.allTraces.bind(browserData);
    const origMemories = browserData.memories.bind(browserData);
    const origListBriandPath = browserData.listBriandPath.bind(browserData);

    const unrelatedConvId = 'conv-unrelated-orlando';
    const unrelatedJobId = 'job-turn-orlando';
    const standaloneJobId = 'job-standalone-app-build';
    const otherAppBuildJobId = 'job-old-build-same-app';

    (browserData as unknown as { allTraces: () => Promise<AnyTraceRecord[]> }).allTraces = async () => [
      {
        schemaVersion: 1,
        traceId: unrelatedJobId,
        kind: 'assistant.turn',
        conversationId: unrelatedConvId,
        userMessageId: 'msg-orlando-1',
        status: 'failed',
        model: 'deepseek-v4-1-flash',
        recalledMemoryIds: ['mem-orlando'],
        recalledMemories: [{ id: 'mem-orlando', content: 'UNRELATED_ORLANDO_MEMORY' }],
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      {
        schemaVersion: 1,
        traceId: otherAppBuildJobId,
        kind: 'apps.build',
        conversationId: unrelatedConvId,
        appId: 'app-broken',
        status: 'completed',
        request: 'UNRELATED_CONV_APP_REQUEST',
        planningAttempts: [],
        codeAttempts: [],
        createdAt: '2027-01-01T00:00:30.000Z',
      },
      {
        schemaVersion: 1,
        traceId: standaloneJobId,
        kind: 'apps.build',
        appId: 'app-broken',
        status: 'failed',
        planningAttempts: [],
        codeAttempts: [],
        error: { code: 'BUILD_SANDBOX_FAILED', message: 'Sandbox exited early' },
        createdAt: '2027-01-01T00:01:00.000Z',
      },
    ];
    (browserData as unknown as { memories: () => Promise<unknown[]> }).memories = async () => [
      {
        id: 'mem-orlando',
        content: 'UNRELATED_ORLANDO_MEMORY',
        category: 'travel',
        updatedAt: '2027-01-01T00:00:00.000Z',
        conversationId: unrelatedConvId,
      },
    ];
    (browserData as unknown as { listBriandPath: (path: string) => Promise<unknown[]> }).listBriandPath =
      async path => {
        if (path === 'review') {
          return [
            {
              id: 'rev-unrelated',
              data: {
                reviewId: 'rev-unrelated',
                jobId: unrelatedJobId,
                status: 'pending',
                candidate: {
                  module: 'https://enbox.id/modules/events/v1',
                  path: 'event',
                  data: { title: 'UNRELATED_ORLANDO_EVENT' },
                  evidence: { conversationId: unrelatedConvId, messageId: 'msg-orlando-1' },
                },
              },
            },
          ];
        }
        if (path === 'receipt') {
          return [
            {
              id: 'rcpt-unrelated',
              data: {
                operationId: 'op-unrelated',
                title: 'UNRELATED_ORLANDO_RECEIPT',
                evidence: { conversationId: unrelatedConvId, messageId: 'msg-orlando-1' },
              },
            },
          ];
        }
        return [];
      };

    const allJobs: BackgroundJob[] = [
      {
        id: unrelatedJobId,
        kind: 'assistant.turn',
        status: 'failed',
        title: 'Reply in Orlando Trip Itinerary',
        stage: 'answering',
        attempts: 3,
        maxAttempts: 3,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:05.000Z',
        nextAttemptAt: '2027-01-01T00:00:05.000Z',
        progress: { conversation: { id: unrelatedConvId, title: 'Orlando Trip Itinerary' } },
      },
      {
        id: otherAppBuildJobId,
        kind: 'apps.build',
        status: 'succeeded',
        title: 'Earlier build in Orlando chat',
        stage: 'completed',
        attempts: 1,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:00:30.000Z',
        updatedAt: '2027-01-01T00:00:35.000Z',
        nextAttemptAt: '2027-01-01T00:00:35.000Z',
        result: { app: { appId: 'app-broken' } },
      },
      {
        id: standaloneJobId,
        kind: 'apps.build',
        status: 'failed',
        title: 'Broken standalone app build',
        stage: 'writing_app',
        attempts: 2,
        maxAttempts: 2,
        createdAt: '2027-01-01T00:01:00.000Z',
        updatedAt: '2027-01-01T00:01:10.000Z',
        nextAttemptAt: '2027-01-01T00:01:10.000Z',
        error: { code: 'BUILD_SANDBOX_FAILED', message: 'App build failed after repairs.' },
      },
    ];

    try {
      // Even if a caller accidentally passes unrelated conversation + messages alongside job scope, job scope wins.
      const jobSources = await fetchConversationBundleData({
        owner: OWNER_DID,
        scope: { kind: 'job', jobId: standaloneJobId, conversationId: null },
        conversation: {
          id: unrelatedConvId,
          title: 'Orlando Trip Itinerary',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
        messages: [
          {
            id: 'msg-orlando-1',
            conversationId: unrelatedConvId,
            role: 'user',
            content: 'Save these itinerary items for Orlando.',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        jobs: allJobs,
        targetTraceId: standaloneJobId,
        failure: {
          source: 'background-job',
          title: 'Broken standalone app build',
          jobId: standaloneJobId,
          jobKind: 'apps.build',
          jobStatus: 'failed',
          errorCode: 'BUILD_SANDBOX_FAILED',
          errorMessage: 'App build failed after repairs.',
        },
      });

      assert.equal(jobSources.conversation, undefined);
      assert.deepEqual(jobSources.safeMessages, []);
      assert.deepEqual(jobSources.linkedMemories, []);
      assert.deepEqual(jobSources.linkedReviews, []);
      assert.deepEqual(jobSources.linkedReceipts, []);
      assert.deepEqual(
        jobSources.linkedJobs.map(j => j.id),
        [standaloneJobId],
      );
      assert.deepEqual(
        jobSources.traces.map(t => t.traceId),
        [standaloneJobId],
      );

      // Fallback sources also strictly respect job-only scope.
      const fallback = createFallbackBundleSources({
        owner: OWNER_DID,
        scope: { kind: 'job', jobId: standaloneJobId, conversationId: null },
        conversation: {
          id: unrelatedConvId,
          title: 'Orlando Trip Itinerary',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
        messages: [
          {
            id: 'msg-orlando-1',
            conversationId: unrelatedConvId,
            role: 'user',
            content: 'Save these itinerary items for Orlando.',
            createdAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        jobs: allJobs,
        targetTraceId: standaloneJobId,
      });
      assert.equal(fallback.conversation, undefined);
      assert.deepEqual(fallback.safeMessages, []);
      assert.deepEqual(
        fallback.linkedJobs.map(j => j.id),
        [standaloneJobId],
      );

      // Verify ZERO unrelated data in BOTH sanitized and full uploads (including with includeMemoriesAndRecords=true).
      for (const mode of ['sanitized', 'full', 'full_with_memories'] as const) {
        const uploaded = buildUploadFeedbackPayload(jobSources, {
          rating: 'down',
          note: 'Standalone build failed',
          source: 'background_job_error',
          attachDiagnostics: true,
          includeFullDiagnostics: mode !== 'sanitized',
          includeMemoriesAndRecords: mode === 'full_with_memories',
          targetTraceId: standaloneJobId,
          failure: {
            source: 'background-job',
            title: 'Broken standalone app build',
            jobId: standaloneJobId,
            jobKind: 'apps.build',
            jobStatus: 'failed',
            errorCode: 'BUILD_SANDBOX_FAILED',
            errorMessage: 'App build failed after repairs.',
          },
        });
        assert.equal(uploaded.payload.diagnostics?.summary.conversationId, undefined);
        assert.deepEqual(
          uploaded.payload.diagnostics?.summary.jobs?.map(j => j.id),
          [standaloneJobId],
        );
        assert.deepEqual(
          uploaded.payload.diagnostics?.summary.traces?.map(t => t.id),
          [standaloneJobId],
        );
        for (const forbidden of [
          unrelatedConvId,
          unrelatedJobId,
          otherAppBuildJobId,
          'Orlando Trip Itinerary',
          'Save these itinerary items for Orlando.',
          'UNRELATED_ORLANDO_MEMORY',
          'UNRELATED_CONV_APP_REQUEST',
          'UNRELATED_ORLANDO_EVENT',
          'UNRELATED_ORLANDO_RECEIPT',
        ]) {
          assert.equal(uploaded.json.includes(forbidden), false, `${mode} job upload must not leak "${forbidden}"`);
        }
      }
    } finally {
      (browserData as unknown as { allTraces: typeof origAllTraces }).allTraces = origAllTraces;
      (browserData as unknown as { memories: typeof origMemories }).memories = origMemories;
      (browserData as unknown as { listBriandPath: typeof origListBriandPath }).listBriandPath = origListBriandPath;
    }
  });

  it('full mode omits ownerDid, strips inline binary data URLs, and redacts API keys, Bearer tokens, JWTs, and PEM keys', () => {
    const pemKey =
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----';
    const fakeJwt = 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJhY2NfMTIzNDU2Nzg5MCJ9.sig_0123456789abcdef';
    const dataUrl = `data:image/png;base64,${'A'.repeat(256)}`;
    const sources = makeRichSources({
      safeMessages: [
        {
          id: 'msg-secret-1',
          role: 'user',
          ownerDid: OWNER_DID,
          content: `Key sk-proj-abc1234567890xyz and ghp_1234567890abcdefghij1234567890 Bearer live_bearer_9988776655443322 JWT ${fakeJwt} PEM ${pemKey} IMG ${dataUrl} DID ${OWNER_DID}`,
          createdAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    });

    const { payload, json } = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Full trace attached',
      source: 'turn_error',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      targetMessageId: 'msg-secret-1',
      targetTraceId: 'job-turn-1',
    });

    assert.equal(payload.includeFullDiagnostics, true);
    assert.equal(payload.diagnostics?.mode, 'full');
    assert.ok(payload.diagnostics?.fullBundle);
    assert.equal('ownerDid' in payload.diagnostics.fullBundle, false);
    assert.equal(json.includes('"ownerDid"'), false);
    assert.equal(json.includes(OWNER_DID), false);
    assert.equal(json.includes('sk-proj-abc1234567890xyz'), false);
    assert.equal(json.includes('ghp_1234567890abcdefghij1234567890'), false);
    assert.equal(json.includes('live_bearer_9988776655443322'), false);
    assert.equal(json.includes(fakeJwt), false);
    assert.equal(json.includes('BEGIN PRIVATE KEY'), false);
    assert.equal(json.includes('data:image/png;base64'), false);
    assert.equal(json.includes('[binary-omitted]'), true);

    // Local export bundle remains completely intact and unchanged.
    const local = buildConversationBundle(sources, {
      rating: 'down',
      note: 'Local export',
      includeDiagnostics: true,
    });
    assert.equal(local.bundle.ownerDid, OWNER_DID);
  });

  it('enforces the <= 900 KiB cap cleanly on fullBundle and sets truncated: true for multi-trace and single-trace bloat', () => {
    // Case A: Many large traces and messages (> 1.6 MiB raw).
    const bigPayload = 'x'.repeat(24_000);
    const traces: AnyTraceRecord[] = Array.from({ length: 60 }, (_, idx) => ({
      schemaVersion: 1,
      traceId: `trace-${idx}`,
      kind: 'assistant.turn',
      conversationId: 'conv-big',
      status: 'completed',
      model: 'deepseek-v4-1-flash',
      durationMs: 1000 + idx,
      systemPrompt: `prompt-${idx}-${bigPayload}`,
      createdAt: `2027-01-01T00:${String(idx).padStart(2, '0')}:00.000Z`,
    }));
    const safeMessages = Array.from({ length: 40 }, (_, idx) => ({
      id: `msg-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `message-${idx}-${'y'.repeat(12_000)}`,
      createdAt: `2027-01-01T00:${String(idx).padStart(2, '0')}:00.000Z`,
    }));
    const bigSources = makeRichSources({
      conversation: {
        id: 'conv-big',
        title: 'Big conversation',
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T01:00:00.000Z',
      },
      traces,
      safeMessages,
    });

    const multi = buildUploadFeedbackPayload(bigSources, {
      rating: 'down',
      note: 'Huge conversation report',
      source: 'topbar',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      targetTraceId: 'trace-59',
      targetMessageId: 'msg-39',
    });

    assert.equal(multi.truncated, true);
    assert.equal(multi.payload.diagnostics?.fullBundle?.truncated, true);
    const multiFullBytes = utf8ByteLength(JSON.stringify(multi.payload.diagnostics?.fullBundle));
    assert.ok(
      multiFullBytes <= MAX_FEEDBACK_FULL_BUNDLE_BYTES,
      `Expected fullBundle <= ${MAX_FEEDBACK_FULL_BUNDLE_BYTES} bytes, got ${multiFullBytes}`,
    );
    assert.ok(multi.bytes <= MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES);
    // Target trace and newest items were preserved while oldest traces were dropped.
    const remainingTraceIds = (multi.payload.diagnostics?.fullBundle?.traces ?? []).map(t => t.traceId);
    assert.equal(remainingTraceIds.includes('trace-59'), true);
    assert.equal(remainingTraceIds.includes('trace-0'), false);

    // Case B: Single oversized 1.2 MiB trace -> string truncation brings it cleanly under 900 KiB.
    const singleHugeSources = makeRichSources({
      traces: [
        {
          schemaVersion: 1,
          traceId: 'trace-giant',
          kind: 'assistant.turn',
          conversationId: 'conv-giant',
          status: 'failed',
          model: 'deepseek-v4-1-flash',
          systemPrompt: 'Z'.repeat(1_250_000),
          createdAt: '2027-01-01T00:00:00.000Z',
        },
      ],
      safeMessages: [],
      linkedJobs: [],
    });
    const single = buildUploadFeedbackPayload(singleHugeSources, {
      rating: 'down',
      note: 'Giant trace',
      source: 'turn_error',
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      targetTraceId: 'trace-giant',
    });
    assert.equal(single.truncated, true);
    assert.equal(single.payload.diagnostics?.fullBundle?.truncated, true);
    const singleFullBytes = utf8ByteLength(JSON.stringify(single.payload.diagnostics?.fullBundle));
    assert.ok(singleFullBytes <= MAX_FEEDBACK_FULL_BUNDLE_BYTES);
    assert.ok(single.bytes <= MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES);
  });
});

describe('FeedbackDialog UI, confidential allowlist, and /v1/feedback upload wiring', () => {
  it('renders both Download JSON and Send to Briand, lists all full-bundle categories with live counts before consent, defaults full opt-in OFF, and shows accurate E2EE disclosure', () => {
    const sources = makeRichSources();
    const html = renderToStaticMarkup(
      createElement(FeedbackDialog, {
        owner: OWNER_DID,
        scope: { kind: 'conversation', conversationId: 'conv-1' },
        conversation: sources.conversation,
        messages: [],
        jobs: sources.linkedJobs,
        briandVersion: '0.4.2-sha1234',
        initialRating: 'down',
        source: 'message_thumbs_down',
        targetMessageId: 'msg-asst-1',
        targetTraceId: 'job-turn-1',
        initialSources: sources,
        onClose: () => {},
      }),
    );

    assert.match(html, /Send feedback/);
    assert.match(html, /Download JSON/);
    assert.match(html, /Send to Briand/);
    assert.match(html, /Attach sanitized diagnostics/);
    assert.match(html, /Error codes, job stages, models, timings — no messages, memories, or saved record data/);
    assert.match(html, /Also include redacted conversation, traces, jobs, apps &amp; review metadata/);
    // All non-zero included categories are disclosed with live counts before consent!
    assert.match(html, /2 messages · 2 traces · 1 job · 1 review · 1 receipt · 1 app · 1 app version/);
    assert.match(
      html,
      /Excludes recalled memories, saved record candidate data, routines\/briefings, and private tool payloads unless opted in below/,
    );
    assert.match(html, /outside your encrypted enclave/);
    assert.match(html, /Download JSON stays 100% local on your device/);

    // Verify checkbox defaults: Checkbox 1 checked, Checkbox 2 unchecked, Checkbox 3 hidden until Checkbox 2 is checked.
    const checkboxMatches = [...html.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)].map(m => m[0]);
    assert.equal(checkboxMatches.length, 2);
    assert.match(checkboxMatches[0]!, /\bchecked=""/);
    assert.doesNotMatch(checkboxMatches[1]!, /\bchecked=""/);

    // Job-scoped dialog displays job-only copy and omits conversation messages.
    const jobOnlySources: ConversationBundleSources = {
      owner: OWNER_DID,
      safeMessages: [],
      traces: [sources.traces[1]!],
      linkedJobs: [sources.linkedJobs[0]!],
      linkedApps: [],
      linkedAppVersions: [],
      linkedMemories: [],
      linkedReviews: [],
      linkedReceipts: [],
    };
    const jobHtml = renderToStaticMarkup(
      createElement(FeedbackDialog, {
        owner: OWNER_DID,
        scope: { kind: 'job', jobId: 'job-turn-1', conversationId: null },
        jobs: sources.linkedJobs,
        initialRating: 'down',
        source: 'background_job_error',
        targetTraceId: 'job-turn-1',
        failure: {
          source: 'background-job',
          jobId: 'job-turn-1',
          jobKind: 'apps.build',
          jobStatus: 'failed',
          errorCode: 'BUILD_SANDBOX_FAILED',
          errorMessage: 'App build failed.',
        },
        initialSources: jobOnlySources,
        onClose: () => {},
      }),
    );
    assert.match(jobHtml, /Also include redacted job traces, apps &amp; review metadata/);
    assert.match(jobHtml, /1 trace · 1 job/);
    assert.doesNotMatch(jobHtml, /0 messages/);
  });

  it('submits exact payload to POST /v1/feedback via gatewayApi without waking TDX VM or sending X-Enbox-Owner', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    assert.equal(isConfidentialRequestAllowed('https://private-api.briand.app/v1/feedback', 'POST'), true);
    assert.equal(isConfidentialRequestAllowed('https://private-api.briand.app/api/feedback', 'POST'), false);
    assert.equal(isPrivateRelayHttpPath('/v1/feedback'), true);

    const sources = makeRichSources();
    const { payload } = buildUploadFeedbackPayload(sources, {
      rating: 'down',
      note: 'Record update review failed on Approve',
      source: 'message_thumbs_down',
      appVersion: '0.4.2-sha1234',
      attachDiagnostics: true,
      includeFullDiagnostics: false,
      targetMessageId: 'msg-asst-1',
      targetTraceId: 'job-turn-1',
    });

    const origFetch = globalThis.fetch;
    const origGetSnapshot = browserData.getSnapshot.bind(browserData);
    const origLocalAccess = browserData.localAccess.bind(browserData);
    const origEncryptedFetch = confidentialTransport.encryptedFetch.bind(confidentialTransport);

    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: Headers | undefined;
    let capturedBody: FeedbackUploadPayload | undefined;
    let encryptedCalls = 0;

    (browserData as unknown as { getSnapshot: () => unknown }).getSnapshot = () => ({
      phase: 'connected',
      did: OWNER_DID,
      delegateDid: 'did:jwk:delegate-feedback-upload',
    });
    (browserData as unknown as { localAccess: () => Promise<unknown> }).localAccess = async () => ({
      connectedDid: OWNER_DID,
      delegateDid: 'did:jwk:delegate-feedback-upload',
    });
    (confidentialTransport as unknown as { encryptedFetch: () => Promise<Response> }).encryptedFetch = async () => {
      encryptedCalls += 1;
      throw new Error('TDX VM encrypted channel must not be required for /v1/feedback');
    };
    setInferenceSessionToken('jwt-gateway-feedback-test');
    setApiOwnerProvider(() => OWNER_DID);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/status')) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            principal: 'did:jwk:delegate-feedback-upload',
            ownerDid: OWNER_DID,
            canManageWorkspace: true,
            expiresAt: '2099-01-01T00:00:00.000Z',
            inferenceReady: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      capturedUrl = url;
      capturedMethod = init?.method ?? 'GET';
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as FeedbackUploadPayload;
      return new Response(
        JSON.stringify({
          ok: true,
          id: 'fb_abcdef0123456789abcdef01',
          receivedAt: '2027-01-01T05:00:00.000Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const res = await submitFeedbackToBriand(payload, OWNER_DID);
      assert.deepEqual(res, {
        ok: true,
        id: 'fb_abcdef0123456789abcdef01',
        receivedAt: '2027-01-01T05:00:00.000Z',
      });
      assert.equal(encryptedCalls, 0);
      assert.ok(capturedUrl.endsWith('/v1/feedback'), `Expected /v1/feedback URL, got ${capturedUrl}`);
      assert.equal(capturedUrl.includes('/api/v1/feedback'), false);
      assert.equal(capturedMethod, 'POST');
      assert.equal(capturedHeaders?.get('authorization'), 'Bearer jwt-gateway-feedback-test');
      assert.equal(capturedHeaders?.get('x-enbox-owner'), null);
      assert.deepEqual(capturedBody, payload);
    } finally {
      globalThis.fetch = origFetch;
      (browserData as unknown as { getSnapshot: typeof origGetSnapshot }).getSnapshot = origGetSnapshot;
      (browserData as unknown as { localAccess: typeof origLocalAccess }).localAccess = origLocalAccess;
      (confidentialTransport as unknown as { encryptedFetch: typeof origEncryptedFetch }).encryptedFetch =
        origEncryptedFetch;
      clearInferenceSessionToken();
      setApiOwnerProvider(() => undefined);
      setConfidentialApiOriginForTesting(undefined);
    }
  });

  it('derives clean sources and formats 429, 413, 401, and network errors clearly', () => {
    assert.equal(deriveFeedbackSource({ source: 'topbar' }), 'topbar');
    assert.equal(deriveFeedbackSource({ failure: { source: 'chat-job', errorMessage: 'boom' } }), 'turn_error');
    assert.equal(
      deriveFeedbackSource({ failure: { source: 'background-job', errorMessage: 'boom' } }),
      'background_job_error',
    );
    assert.equal(deriveFeedbackSource({ failure: { source: 'error-banner', errorMessage: 'boom' } }), 'error_banner');
    assert.equal(deriveFeedbackSource({ targetMessageId: 'msg-1', initialRating: 'down' }), 'message_thumbs_down');
    assert.equal(deriveFeedbackSource({ targetMessageId: 'msg-1', initialRating: 'up' }), 'message_thumbs_up');

    assert.match(
      formatFeedbackUploadError(new ApiError('Too many', 429, [], 'RATE_LIMITED')),
      /several feedback reports/i,
    );
    assert.match(
      formatFeedbackUploadError(new ApiError('Too big', 413, [], 'PAYLOAD_TOO_LARGE')),
      /exceeds the upload size limit/i,
    );
    assert.match(formatFeedbackUploadError(new ApiError('Unauthorized', 401)), /session expired/i);
    assert.match(formatFeedbackUploadError(new Error('Briand could not be reached.')), /could not be reached/i);
  });
});
