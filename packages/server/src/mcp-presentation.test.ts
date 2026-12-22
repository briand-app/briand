import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractWidgetScript } from './mcp/mcp-app-shell.js';
import { resultText, statusSentence } from './mcp/presentation.js';
import { safeCardUrl, SAVE_CARD_HTML } from './mcp/save-card.js';

test('an agent hears what each waiting job needs from the user, and can relay an app question', () => {
  assert.equal(
    statusSentence({ status: 'waiting_permission' }),
    'Waiting for the user to refresh Briand’s access to their Enbox wallet.',
  );
  assert.match(
    statusSentence({
      status: 'waiting_permission',
      result: { permissionRequest: { modules: ['https://example.com/unknown'] } },
    }),
    /let Briand use/,
  );
  assert.equal(
    statusSentence({
      status: 'waiting_review',
      kind: 'apps.build',
      result: { question: 'Which exchange should prices come from?' },
    }),
    'The app builder asks: “Which exchange should prices come from?”',
  );
  assert.equal(
    statusSentence({
      status: 'waiting_review',
      kind: 'apps.build',
      result: {
        question: 'Share?',
        sharingApprovals: ['key'],
        sharing: [{ field: 'symbol', collection: 'Watchlist', host: 'quotes.example.com' }],
      },
    }),
    'Waiting for the user to decide in Briand whether this app may send symbol to quotes.example.com.',
  );
  assert.equal(
    statusSentence({
      status: 'waiting_review',
      kind: 'assistant.turn',
      result: { moduleProposal: { title: 'Wine Cellar' }, question: 'Approve?' },
    }),
    'Waiting for the user to review and approve “Wine Cellar” in Briand.',
  );
  assert.match(
    statusSentence({
      status: 'waiting_configuration',
      error: { message: 'The operator must configure Cloudflare Pages publication.' },
    }),
    /^Paused until Briand’s operator/,
  );

  const asked = resultText({
    status: 'waiting_review',
    jobId: 'job-1',
    question: 'Which exchange?',
    approvalUrl: 'https://briand.example/?view=activity&job=job-1',
  });
  assert.match(asked, /Ask the user this, then call job_respond with jobId "job-1", action "answer"/);
  assert.doesNotMatch(asked, /link to approve/);
  assert.doesNotMatch(asked, /"jobId"/, 'UI/job tool text does not echo raw JSON envelope');
  assert.match(
    resultText({
      status: 'waiting_review',
      jobId: 'job-2',
      approvalUrl: 'https://briand.example/?view=activity&job=job-2',
    }),
    /link to approve in Briand/,
  );
  const proposalText = resultText({
    status: 'waiting_review',
    jobId: 'job-3',
    moduleProposal: { title: 'Wine Cellar' },
    question: 'Approve?',
    approvalUrl: 'https://briand.example/?view=activity&job=job-3',
  });
  assert.match(proposalText, /link to approve in Briand/);
  assert.doesNotMatch(proposalText, /call job_respond/);
});

test('SAVE_CARD_HTML inline script compiles cleanly and safeCardUrl enforces HTTPS and local dev URLs only', () => {
  const script = extractWidgetScript(SAVE_CARD_HTML);
  assert.doesNotThrow(() => new Function(script), 'SAVE_CARD_HTML embedded script must parse without SyntaxError');
  assert.throws(() => new Function('const bad = /^https://;'), SyntaxError);

  assert.equal(safeCardUrl('https://briand.app/?view=activity&job=1'), 'https://briand.app/?view=activity&job=1');
  assert.equal(safeCardUrl('http://localhost:5173/?view=activity&job=1'), 'http://localhost:5173/?view=activity&job=1');
  assert.equal(safeCardUrl('http://127.0.0.1:4173/?view=activity&job=1'), 'http://127.0.0.1:4173/?view=activity&job=1');
  for (const invalid of [
    '',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://example.com/?view=activity',
    'http://localhost.evil.com/?view=activity',
    'https://',
    'not a url',
    null,
    undefined,
  ]) {
    assert.equal(safeCardUrl(invalid), '', `rejects invalid URL: ${String(invalid)}`);
  }
});
