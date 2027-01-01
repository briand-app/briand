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
  MAX_FEEDBACK_FULL_BUNDLE_BYTES,
  MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES,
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
  it('renders both Download JSON and Send to Briand, defaults includeFullDiagnostics=false, and shows E2EE disclosure', () => {
    const sources = makeRichSources();
    const html = renderToStaticMarkup(
      createElement(FeedbackDialog, {
        owner: OWNER_DID,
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
    assert.match(html, /Error codes, job stages, models, timings — no messages or memories/);
    assert.match(html, /Also include redacted conversation &amp; trace details/);
    assert.match(html, /Leaves enclave in plaintext; API keys\/secrets redacted; helps debug complex issues/);
    assert.match(
      html,
      /Sending uploads your note and selected diagnostics to Briand’s servers outside your encrypted enclave, while Download JSON stays 100% local on your device\./,
    );

    // Verify checkbox defaults: Checkbox 1 checked, Checkbox 2 unchecked!
    const checkboxMatches = [...html.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)].map(m => m[0]);
    assert.equal(checkboxMatches.length, 2);
    assert.match(checkboxMatches[0]!, /\bchecked=""/);
    assert.doesNotMatch(checkboxMatches[1]!, /\bchecked=""/);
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
