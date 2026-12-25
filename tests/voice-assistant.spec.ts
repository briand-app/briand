import { test, expect, type Page } from '@playwright/test';
import { openNavigation } from './background-api-mock';
import { setupVoiceFixture } from './voice-mock';
import { SpeechChunker, markdownToSpeechText, splitSpeechChunks } from '../apps/web/src/voice-speech';

function setupAssistant(page: Page, options: Parameters<typeof setupVoiceFixture>[1] = {}) {
  return setupVoiceFixture(page, {
    ttsReady: true,
    transcript: 'What is on my schedule tomorrow?',
    transcriptDuration: 1.4,
    answer: 'You have a **design sync** at 10 AM and [lunch notes](https://example.com/lunch).',
    ...options,
  });
}

test('Read Aloud cleans markdown, streams TTS via /api/inference/speak, and respects Settings voice choice', async ({
  page,
}) => {
  const mock = await setupAssistant(page, { playbackMs: 600 });
  await page.goto('/');

  // Send a normal chat message first
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Check my schedule');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('design sync');

  const readBtn = page.getByRole('button', { name: 'Read aloud', exact: true });
  await expect(readBtn).toBeVisible();
  await readBtn.click();

  // Wait until actually speaking ("Stop") and verify active message highlight + cleaned markdown payload
  const stopBtn = page.getByRole('button', { name: 'Stop reading aloud', exact: true });
  await expect(stopBtn).toContainText('Stop');
  await expect(page.locator('.message-assistant.is-reading')).toHaveCount(1);
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(1);
  const speakReq = mock.requests.find(r => r.path === '/api/inference/speak');
  expect(speakReq!.body.voice).toBe('en_paul_neutral');
  expect(speakReq!.body.text).toContain('design sync');
  expect(speakReq!.body.text).toContain('lunch notes');
  expect(speakReq!.body.text).not.toContain('**');
  expect(speakReq!.body.text).not.toContain('https://');

  await stopBtn.click();
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__voiceMock.stoppedPlaybackCount)).toBeGreaterThanOrEqual(1);

  // Open Settings, switch voice to Jane, preview it, then return to Chat and confirm Read Aloud uses Jane
  await openNavigation(page);
  await page.getByRole('button', { name: 'Settings and identity' }).click();
  const voiceSelect = page.getByLabel('Briand voice');
  await expect(voiceSelect).toBeVisible();
  await voiceSelect.selectOption('gb_jane_neutral');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(2);
  const previewReq = mock.requests.filter(r => r.path === '/api/inference/speak').at(-1);
  expect(previewReq!.body.voice).toBe('gb_jane_neutral');

  await openNavigation(page);
  await page
    .getByRole('button', { name: /Check my schedule/ })
    .first()
    .click();
  await page.getByRole('button', { name: 'Read aloud', exact: true }).click();
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(3);
  const secondReadReq = mock.requests.filter(r => r.path === '/api/inference/speak').at(-1);
  expect(secondReadReq!.body.voice).toBe('gb_jane_neutral');
});

test('Conversational Voice Mode records, submits voiceMode=true turn, speaks reply, switches voices, keeps dialog focus, and releases mic on close', async ({
  page,
}) => {
  const mock = await setupAssistant(page, { playbackMs: 300 });
  await page.goto('/');

  // Empty draft swaps disabled Send arrow for primary Voice Mode trigger; typing swaps back to Send
  const voiceModeBtn = page.getByRole('button', { name: 'Start voice mode', exact: true });
  await expect(voiceModeBtn).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Draft');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await expect(voiceModeBtn).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('');
  await expect(voiceModeBtn).toBeVisible();
  await voiceModeBtn.click();

  const dialog = page.getByRole('dialog', { name: 'Briand voice mode' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible();

  // Switch voice to Jane right inside Voice Mode
  await dialog.getByLabel('Briand voice').selectOption('gb_jane_neutral');

  // Commit spoken turn manually via primary Send button
  await page.waitForTimeout(300);
  await dialog.getByRole('button', { name: 'Send spoken turn', exact: true }).click();

  // Captions show clean spoken text (no raw markdown) and assistant.turn received voiceMode: true
  await expect(dialog.locator('.voice-caption-user')).toContainText('What is on my schedule tomorrow?');
  await expect(dialog.locator('.voice-caption-assistant')).toContainText('design sync');
  await expect(dialog.locator('.voice-caption-assistant')).not.toContainText('**');
  await expect(dialog.locator('.voice-caption-assistant')).not.toContainText('https://');

  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/background/jobs' && r.method === 'POST').length)
    .toBeGreaterThanOrEqual(1);
  const jobSubmit = mock.requests.find(r => r.path === '/api/background/jobs' && r.method === 'POST');
  expect(jobSubmit!.body.input.voiceMode).toBe(true);

  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(1);
  const speakReq = mock.requests.find(r => r.path === '/api/inference/speak');
  expect(speakReq!.body.voice).toBe('gb_jane_neutral');

  // After playback completes, returns to Listening… cleanly without stealing focus to the hidden composer
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible({ timeout: 5000 });
  const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
  expect(activeTag).not.toBe('TEXTAREA');

  // Closing releases mic tracks and leaves the persisted spoken turn visible in chat
  await dialog.getByRole('button', { name: 'End voice session', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__voiceMock.stoppedTracks.length)).toBeGreaterThanOrEqual(1);
  await expect(page.locator('.message-assistant')).toContainText('design sync');
});

test('SpeechChunker and markdownToSpeechText bound chunk sizes and strip code blocks, lists, and markdown cleanly', () => {
  expect(markdownToSpeechText('Check `my_var_name` and foo_bar_baz with _italics_ and a<br/>b')).toBe(
    'Check my_var_name and foo_bar_baz with italics and a b',
  );
  expect(markdownToSpeechText('```ts\nconst x = 1;\n```')).toBe('I put the code in the chat for you.');

  // Long unpunctuated text (>4000 chars) stays strictly bounded <= 420 chars per chunk
  const chunker = new SpeechChunker();
  const huge = 'word '.repeat(1100);
  const emitted = [...chunker.push(huge), ...chunker.flush()];
  expect(emitted.length).toBeGreaterThan(10);
  for (const chunk of emitted) {
    expect(chunk.length).toBeLessThanOrEqual(420);
  }

  // Closed fenced code blocks and numbered lists do not leak raw syntax or stray "1."
  const mixed = new SpeechChunker();
  const mixedOut = [
    ...mixed.push('Here is the snippet:\n```ts\nconst a = 1.\n\nconst b = 2.\n```\n'),
    ...mixed.push('1. First item to remember.\n2. Second item with [docs](https://example.com/a_(b)).'),
    ...mixed.flush(),
  ].join(' ');
  expect(mixedOut).not.toContain('const a = 1');
  expect(mixedOut).not.toContain('I put the code in the chat for you.');
  expect(mixedOut).not.toMatch(/\b1\.\s/);
  expect(mixedOut).toContain('First item to remember');
  expect(mixedOut).toContain('docs');

  const split = splitSpeechChunks('First sentence here. Second sentence follows. Third sentence ends it.', 45);
  expect(split.every(c => c.length <= 45)).toBe(true);
});

test('hides Voice Mode trigger and Read Aloud when ttsReady is false', async ({ page }) => {
  await setupAssistant(page, { speechReady: true, ttsReady: false });
  await page.goto('/');

  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start voice mode', exact: true })).toHaveCount(0);

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('design sync');
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toHaveCount(0);
});

test('Voice Mode hands-free VAD transcribes once on pause and speaks the reply directly', async ({ page }) => {
  const speakBodies: Array<{ text: string; voice: string }> = [];
  const { requests } = await setupAssistant(page, {
    vad: true,
    speaking: false,
    playbackMs: 80,
    transcript: 'How warm is Miami right now?',
    transcriptDuration: 1.0,
    answer: 'Miami is around 80 degrees and sunny.',
    onSpeak: body => speakBodies.push(body),
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Start voice mode', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Briand voice mode' });
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible();

  await page.evaluate(() => {
    (window as any).__voiceMock.speaking = true;
  });
  await expect(dialog.getByRole('heading', { name: 'Hearing you…' })).toBeVisible({ timeout: 3000 });
  await page.waitForTimeout(450);

  await page.evaluate(() => {
    (window as any).__voiceMock.speaking = false;
  });
  await expect(dialog.locator('.voice-caption-assistant')).toContainText('80 degrees and sunny', { timeout: 6000 });
  expect(requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(1);
  const jobSubmit = requests.find(r => r.path === '/api/background/jobs' && r.method === 'POST');
  expect(jobSubmit!.body.input.text).toBe('How warm is Miami right now?');
  expect(jobSubmit!.body.input.voiceMode).toBe(true);
  // Only the real answer is synthesized (no filler acknowledgement TTS)
  expect(speakBodies.every(b => b.text.includes('80 degrees'))).toBe(true);
});
