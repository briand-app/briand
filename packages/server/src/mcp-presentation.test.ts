import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resultText, statusSentence } from './mcp/presentation.js';

test('an agent hears what each waiting job needs from the user, and can relay an app question', () => {
  assert.equal(statusSentence({ status: 'waiting_permission' }), 'Waiting for the user to refresh Briand’s access to their Enbox wallet.');
  assert.match(statusSentence({ status: 'waiting_permission', result: { permissionRequest: { modules: ['https://example.com/unknown'] } } }), /let Briand use/);
  assert.equal(statusSentence({ status: 'waiting_review', kind: 'apps.build', result: { question: 'Which exchange should prices come from?' } }),
    'The app builder asks: “Which exchange should prices come from?”');
  assert.equal(statusSentence({ status: 'waiting_review', kind: 'apps.build', result: { question: 'Share?', sharingApprovals: ['key'], sharing: [{ field: 'symbol', collection: 'Watchlist', host: 'quotes.example.com' }] } }),
    'Waiting for the user to decide in Briand whether this app may send symbol to quotes.example.com.');
  assert.match(statusSentence({ status: 'waiting_configuration', error: { message: 'The operator must configure Cloudflare Pages publication.' } }), /^Paused until Briand’s operator/);

  const asked = resultText({ status: 'waiting_review', jobId: 'job-1', question: 'Which exchange?', approvalUrl: 'https://briand.example/?view=activity&job=job-1' });
  assert.match(asked, /Ask the user this, then call job_respond with jobId "job-1", action "answer"/);
  assert.doesNotMatch(asked, /link to approve/);
  assert.doesNotMatch(asked, /"jobId"/, 'UI/job tool text does not echo raw JSON envelope');
  assert.match(resultText({ status: 'waiting_review', jobId: 'job-2', approvalUrl: 'https://briand.example/?view=activity&job=job-2' }), /link to approve in Briand/);
});
