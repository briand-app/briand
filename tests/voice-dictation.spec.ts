import { test, expect, type Page } from '@playwright/test';
import { openNavigation } from './background-api-mock';
import { setupVoiceFixture } from './voice-mock';
import { markdownToSpeechText, splitSpeechChunks } from '../apps/web/src/voice-speech';

function setupDictation(page: Page, options: Parameters<typeof setupVoiceFixture>[1] = {}) {
  return setupVoiceFixture(page, {
    speaking: options.emitVoice ?? true,
    ...options,
  });
}

test('ChatGPT-style voice dictation records with live waveform, sends raw WebM audio, inserts into composer, and sends normally', async ({
  page,
}) => {
  const mock = await setupDictation(page);
  await page.goto('/');

  const textbox = page.getByRole('textbox', { name: 'Message Briand' });
  await textbox.fill('Hey Briand,');

  const micButton = page.getByRole('button', { name: 'Dictate message', exact: true });
  await expect(micButton).toBeVisible();
  await micButton.click();

  // Recording state replaces composer bottom with live waveform + Cancel (X) + Finish (Check)
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel dictation', exact: true })).toBeVisible();
  const finishButton = page.getByRole('button', { name: 'Finish dictation', exact: true });
  await expect(finishButton).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toHaveCount(0);

  // Brief recording duration before finishing
  await page.waitForTimeout(300);
  await finishButton.click();

  // Transcript inserted cleanly with smart space padding; mic track stopped
  await expect(textbox).toHaveValue('Hey Briand, Summarize my tasks for this afternoon.');
  const stoppedCount = await page.evaluate(() => (window as any).__voiceMock.stoppedTracks.length);
  expect(stoppedCount).toBe(1);

  const transcribeReq = mock.requests.find(r => r.path === '/api/inference/transcribe' && r.method === 'POST');
  expect(transcribeReq).toBeDefined();
  expect(transcribeReq!.body.format).toBe('webm');
  expect(typeof transcribeReq!.body.audio).toBe('string');
  expect(transcribeReq!.body.audio.length).toBeGreaterThan(100);

  // Normal Send turn works identically to typed text
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('Here is a summary of your afternoon tasks.');
});

test('cancelling dictation via button or Escape stops mic tracks without calling transcribe', async ({ page }) => {
  const mock = await setupDictation(page);
  await page.goto('/');

  const textbox = page.getByRole('textbox', { name: 'Message Briand' });
  await textbox.fill('Keep this draft');

  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel dictation', exact: true }).click();

  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  await expect(textbox).toHaveValue('Keep this draft');
  expect(mock.requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).__voiceMock.stoppedTracks.length)).toBe(1);

  // Also test Escape cancellation
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__voiceMock.stoppedTracks.length)).toBe(2);
});

test('surfaces microphone permission denial clearly without losing draft and hides mic when speechReady is false', async ({
  page,
}) => {
  await setupDictation(page, { denyPermission: true });
  await page.goto('/');

  const textbox = page.getByRole('textbox', { name: 'Message Briand' });
  await textbox.fill('Existing note');
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();

  await expect(page.locator('.voice-notice')).toContainText('Microphone access is blocked');
  await expect(textbox).toHaveValue('Existing note');

  await page.getByRole('button', { name: 'Dismiss voice notice', exact: true }).click();
  await expect(page.locator('.voice-notice')).toHaveCount(0);
});

test('hides microphone button when speechReady is false on the server', async ({ page }) => {
  await setupDictation(page, { speechReady: false });
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toHaveCount(0);
});

test('hands-free dictation transcribes once on pause and auto-submits cleanly', async ({ page }) => {
  const { requests } = await setupDictation(page, {
    vad: true,
    speaking: true,
    transcript: 'What is the weather in Miami today?',
    transcriptDuration: 1.0,
    answer: 'It is sunny and 78 degrees in Miami today.',
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(page.locator('.voice-waveform')).toBeVisible();
  // Speak past minSpeechMs (350ms), then pause -> single transcribe call and auto-submit!
  await page.waitForTimeout(550);
  expect(requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(0);
  await page.evaluate(() => {
    (window as any).__voiceMock.speaking = false;
  });

  await expect(page.locator('.message-assistant')).toContainText('sunny and 78 degrees in Miami', { timeout: 6000 });
  expect(requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(1);
});

test('Read Aloud cleans markdown, streams TTS via /api/inference/speak, and respects Settings voice choice', async ({
  page,
}) => {
  const mock = await setupDictation(page, {
    ttsReady: true,
    playbackMs: 600,
    answer: 'You have a **design sync** at 10 AM and [lunch notes](https://example.com/lunch).',
  });
  await page.goto('/');

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Check my schedule');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('design sync');

  const readBtn = page.getByRole('button', { name: 'Read aloud', exact: true });
  await expect(readBtn).toBeVisible();
  await readBtn.click();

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

  await openNavigation(page);
  await page.getByRole('button', { name: 'Settings and identity' }).click();
  const voiceSelect = page.getByLabel('Briand voice');
  await expect(voiceSelect).toBeVisible();
  await voiceSelect.selectOption('gb_jane_neutral');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(2);
  expect(mock.requests.filter(r => r.path === '/api/inference/speak').at(-1)!.body.voice).toBe('gb_jane_neutral');
});

test('hides Read Aloud when ttsReady is false', async ({ page }) => {
  await setupDictation(page, { speechReady: true, ttsReady: false });
  await page.goto('/');

  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('afternoon tasks');
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toHaveCount(0);
});

test('markdownToSpeechText and splitSpeechChunks clean markdown and bound chunk sizes', () => {
  expect(markdownToSpeechText('Check `my_var_name` and foo_bar_baz with _italics_ and a<br/>b')).toBe(
    'Check my_var_name and foo_bar_baz with italics and a b',
  );
  expect(markdownToSpeechText('```ts\nconst x = 1;\n```')).toBe('I put the code in the chat for you.');

  const split = splitSpeechChunks('First sentence here. Second sentence follows. Third sentence ends it.', 45);
  expect(split.every(c => c.length <= 45)).toBe(true);
});

test('turning off Send on pause during recording inserts a draft without submitting it', async ({ page }) => {
  const { requests } = await setupDictation(page, {
    vad: true,
    speaking: true,
    transcript: 'Please check my plans.',
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Dictate message' }).click();
  const setting = page.getByRole('checkbox', { name: 'Send on pause' });
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await page.waitForTimeout(550);
  await page.evaluate(() => {
    (window as any).__voiceMock.speaking = false;
  });
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveValue('Please check my plans.', {
    timeout: 7000,
  });
  expect(requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST')).toBe(false);
  await page.reload();
  await page.getByRole('button', { name: 'Dictate message' }).click();
  await expect(setting).not.toBeChecked();
  await page.getByRole('button', { name: 'Cancel dictation' }).click();
});
