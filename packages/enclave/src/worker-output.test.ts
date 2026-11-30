import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatWorkerReportText,
  isIncompleteOrToolMarkupWorkerOutput,
  parseDsmlToolCalls,
} from '@briand/shared/worker-triggers';

// Legacy worker proposals (still reviewable in the Inbox) and DeepSeek replies
// both pass through these parsers.

test('formatWorkerReportText salvages complete and truncated JSON report envelopes', () => {
  const truncatedThoughtOnly =
    '{"thought":"Workspace and DWN are empty and search is capped at 1 slip — so the predicted side of the brief does not exist anywhere I can reach';
  const cleanedThought = formatWorkerReportText(truncatedThoughtOnly);
  assert.ok(!cleanedThought.body.startsWith('{'));
  assert.match(cleanedThought.body, /Workspace and DWN are empty/);

  const truncatedFinalAnswer =
    '{"thought":"Finished gathering 5 tickers.","finalAnswer":{"title":"Evening Market Recap (GOOG, AAPL, TGT, XYZ, KDP)","summary":"## Evening Market Recap\\n- **GOOG**: Closed up 1.4%\\n- **AAPL**: Held 200-DMA support';
  const cleanedFinal = formatWorkerReportText(truncatedFinalAnswer);
  assert.equal(cleanedFinal.title, 'Evening Market Recap (GOOG, AAPL, TGT, XYZ, KDP)');
  assert.match(cleanedFinal.body, /## Evening Market Recap/);
  assert.match(cleanedFinal.body, /\*\*GOOG\*\*: Closed up 1\.4%/);
});

test('DeepSeek DSML tool calls are parsed, and tool markup or bare planning thoughts never count as a finished report', () => {
  const dsmlSample = `<｜DSML｜ calls>\n<｜DSML｜ invoke name="web_search">\n<｜DSML｜ parameter name="query" string="true">BRK.B Berkshire NFLX Netflix stock quote premarket November 13 2026</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`;
  const parsedDsml = parseDsmlToolCalls(dsmlSample);
  assert.ok(parsedDsml);
  assert.equal(parsedDsml.toolCalls.length, 1);
  assert.equal(parsedDsml.toolCalls[0].name, 'web_search');
  assert.equal(
    parsedDsml.toolCalls[0].arguments.query,
    'BRK.B Berkshire NFLX Netflix stock quote premarket November 13 2026',
  );
  assert.equal(isIncompleteOrToolMarkupWorkerOutput(dsmlSample), true);
  assert.equal(
    isIncompleteOrToolMarkupWorkerOutput(
      "I'll research each watchlist ticker in batched searches, starting with the most news-sensitive names.",
    ),
    true,
  );
});
