import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDsmlToolCalls, stripDsmlMarkup, visibleBeforeDsml } from '@briand/shared/dsml';

test('parseDsmlToolCalls extracts DeepSeek DSML tool invocations and typed parameters', () => {
  const dsmlSample = `Checking quotes.<｜DSML｜ calls>\n<｜DSML｜ invoke name="web_search">\n<｜DSML｜ parameter name="query" string="true">BRK.B Berkshire NFLX Netflix stock quote</｜DSML｜ parameter>\n<｜DSML｜ parameter name="limit" string="false">5</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`;
  const parsed = parseDsmlToolCalls(dsmlSample);
  assert.ok(parsed);
  assert.equal(parsed.thought, 'Checking quotes.');
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, 'web_search');
  assert.equal(parsed.toolCalls[0].arguments.query, 'BRK.B Berkshire NFLX Netflix stock quote');
  assert.equal(parsed.toolCalls[0].arguments.limit, 5);
  assert.equal(parseDsmlToolCalls('Ordinary assistant response with no tool tags.'), null);
});

test('stripDsmlMarkup removes DSML calls and leaves ordinary user-facing prose intact', () => {
  const raw = `Here is the summary.<|DSML|function_calls><|DSML|invoke name="records_save"><|DSML|parameter name="items" string="false">[]</|DSML|parameter></|DSML|invoke></|DSML|function_calls>`;
  assert.equal(stripDsmlMarkup(raw), 'Here is the summary.');
  assert.equal(stripDsmlMarkup('Plain text.'), 'Plain text.');
});

test('visibleBeforeDsml hides complete and partial trailing DSML markers while streaming', () => {
  assert.equal(visibleBeforeDsml('Hello world<｜DS'), 'Hello world');
  assert.equal(visibleBeforeDsml('Hello world<|DSML|calls><|DSML|invoke name="x">'), 'Hello world');
  assert.equal(visibleBeforeDsml('2 < 5 and x > 1'), '2 < 5 and x > 1');
});

test('parseDsmlToolCalls unescapes thought fragments in one pass and blocks prototype-polluting parameter names', () => {
  const dsmlWithEscapes =
    '{"thought":"Line1\\nLiteral\\\\nSlash\\/Quote\\"Tab\\tBack\\bForm\\fEnd"}<|DSML|calls>' +
    '<|DSML|invoke name="records_save">' +
    '<|DSML|parameter name="title" string="true">Safe</|DSML|parameter>' +
    '<|DSML|parameter name="__proto__" string="false">{"polluted":true}</|DSML|parameter>' +
    '<|DSML|parameter name="constructor" string="true">evil</|DSML|parameter>' +
    '<|DSML|parameter name="prototype" string="true">evil</|DSML|parameter>' +
    '</|DSML|invoke></|DSML|calls>';
  const parsed = parseDsmlToolCalls(dsmlWithEscapes);
  assert.ok(parsed);
  assert.equal(parsed.thought, 'Line1\nLiteral\\nSlash/Quote"Tab\tBack\bForm\fEnd');
  assert.deepEqual(parsed.toolCalls, [{ name: 'records_save', arguments: { title: 'Safe' } }]);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(Object.hasOwn(parsed.toolCalls[0].arguments, '__proto__'), false);
  assert.equal(Object.hasOwn(parsed.toolCalls[0].arguments, 'constructor'), false);
  assert.equal(Object.hasOwn(parsed.toolCalls[0].arguments, 'prototype'), false);
});
