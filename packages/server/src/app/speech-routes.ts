import express, { type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { isRecord as object } from '@briand/shared/record-schema';
import { EntitlementError, type EntitlementLedger } from '../entitlement-ledger.js';
import { TurnError } from '../http-error.js';
import type { InferenceAuth } from '../inference-auth.js';
import { SpeechSynthesisError, type SpeechOutputFormat, type SpeechSynthesisProvider } from '../speech-synthesis.js';
import type { SpeechAudioFormat, SpeechTranscriptionProvider } from '../speech-transcription.js';
import type { UsageLedger } from '../usage-ledger.js';
import { withUsageScope } from '../usage-meter.js';
import { requireExactFields, requireText } from './types.js';

export interface SpeechRouteControl {
  activeInFlightCount: () => number;
  abortAll: () => void;
  abortRpc?: (owner: string, rpcId: string) => void;
}

export function mountSpeechRoutes(
  app: express.Express,
  deps: {
    auth: InferenceAuth;
    entitlementLedger?: EntitlementLedger;
    usageLedger?: UsageLedger;
    speechTranscriber?: Pick<SpeechTranscriptionProvider, 'transcribe'>;
    speechSynthesizer?: Pick<SpeechSynthesisProvider, 'model' | 'defaultVoice' | 'voices' | 'synthesize'>;
  },
): SpeechRouteControl {
  const { auth, entitlementLedger, usageLedger, speechTranscriber, speechSynthesizer } = deps;
  const speechPending = new Map<string, Set<AbortController>>();
  const ttsPending = new Map<string, Set<AbortController>>();
  const activeByRpcKey = new Map<string, () => void>();

  const mapPendingCount = (map: Map<string, Set<AbortController>>) => {
    let total = 0;
    for (const controllers of map.values()) total += controllers.size;
    return total;
  };
  const activeInFlightCount = () => mapPendingCount(speechPending) + mapPendingCount(ttsPending);

  const checkLlmEntitlement = (ownerId: string | null | undefined, res: Response): boolean => {
    if (!entitlementLedger || !ownerId) return true;
    const spentMicros = usageLedger?.accountSpentMicros(ownerId) ?? 0;
    try {
      entitlementLedger.assertLlmAllowed(ownerId, spentMicros);
      return true;
    } catch (err) {
      if (err instanceof EntitlementError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return false;
      }
      throw err;
    }
  };

  const admitInFlight = (options: {
    pendingMap: Map<string, Set<AbortController>>;
    isConfigured: () => boolean;
    unauthMessage: string;
    unconfiguredMessage: string;
    maxPerAccount: number;
    perAccountStatus: 409 | 429;
    perAccountMessage: string;
    retryAfterSeconds?: number;
    allowReplace?: boolean;
    maxGlobal: number;
    busyMessage: string;
    ownerLocalKey: string;
    controllerLocalKey: string;
  }): express.RequestHandler => {
    return (req, res, next) => {
      const owner = auth.account(req);
      if (!owner) return next(new TurnError(401, options.unauthMessage));
      if (!options.isConfigured()) return next(new TurnError(503, options.unconfiguredMessage));
      try {
        if (!checkLlmEntitlement(owner, res)) return;
      } catch (err) {
        return next(err);
      }
      const existing = options.pendingMap.get(owner);
      if ((existing?.size ?? 0) >= options.maxPerAccount) {
        if (options.allowReplace && req.query.replace === '1' && existing) {
          options.pendingMap.delete(owner);
          for (const prev of existing) prev.abort();
        } else {
          if (options.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(options.retryAfterSeconds));
          return next(new TurnError(options.perAccountStatus, options.perAccountMessage));
        }
      }
      if (mapPendingCount(options.pendingMap) >= options.maxGlobal) {
        return next(new TurnError(503, options.busyMessage));
      }
      const controller = new AbortController();
      const bucket = options.pendingMap.get(owner) ?? new Set<AbortController>();
      bucket.add(controller);
      options.pendingMap.set(owner, bucket);
      res.locals[options.ownerLocalKey] = owner;
      res.locals[options.controllerLocalKey] = controller;
      const rpcId = req.get('x-briand-loopback-rpc-id')?.trim();
      const rpcKey = rpcId ? `${owner}\0${rpcId}` : undefined;
      const release = () => {
        if (rpcKey && activeByRpcKey.get(rpcKey) === abortAndRelease) activeByRpcKey.delete(rpcKey);
        const set = options.pendingMap.get(owner);
        if (!set) return;
        set.delete(controller);
        if (set.size === 0) options.pendingMap.delete(owner);
      };
      const abortAndRelease = () => {
        release();
        if (!controller.signal.aborted) controller.abort();
      };
      if (rpcKey) activeByRpcKey.set(rpcKey, abortAndRelease);
      res.once('finish', release);
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
        release();
      });
      next();
    };
  };

  // Admit authenticated dictation before allocating the larger JSON body.
  // Audio bytes stay transient in RAM and are never logged or persisted.
  app.post(
    '/api/inference/transcribe',
    admitInFlight({
      pendingMap: speechPending,
      isConfigured: () => Boolean(speechTranscriber),
      unauthMessage: 'Authenticate this browser before using voice dictation.',
      unconfiguredMessage: 'Voice dictation is not configured.',
      maxPerAccount: 1,
      perAccountStatus: 409,
      perAccountMessage: 'A voice recording is already being transcribed for this account.',
      allowReplace: true,
      maxGlobal: 4,
      busyMessage: 'Voice transcription is busy. Please retry shortly.',
      ownerLocalKey: 'speechOwner',
      controllerLocalKey: 'speechController',
    }),
    express.json({ limit: '9mb' }),
    async (req, res) => {
      if (!object(req.body)) throw new TurnError(400, 'The transcription request must be an object.');
      requireExactFields(req.body, ['audio', 'format', 'language']);
      const language = req.body.language === undefined ? undefined : requireText(req.body.language, 'Language', 16);
      const input = {
        audio: requireText(req.body.audio, 'Audio data', 9 * 1024 * 1024),
        format: requireText(req.body.format, 'Audio format', 16) as SpeechAudioFormat,
        ...(language ? { language } : {}),
      };
      const controller = res.locals.speechController as AbortController;
      const result = await withUsageScope(
        { accountId: res.locals.speechOwner as string, operationId: randomUUID(), purpose: 'speech' },
        () => speechTranscriber!.transcribe(input, { signal: controller.signal }),
      );
      res.json(result);
    },
  );

  // Admit authenticated text-to-speech synthesis and stream audio bytes straight through.
  // Up to 2 concurrent chunks per account allow zero-gap prefetch while chunk N plays.
  app.post(
    '/api/inference/speak',
    admitInFlight({
      pendingMap: ttsPending,
      isConfigured: () => Boolean(speechSynthesizer),
      unauthMessage: 'Authenticate this browser before using voice playback.',
      unconfiguredMessage: 'Voice playback is not configured.',
      maxPerAccount: 2,
      perAccountStatus: 429,
      perAccountMessage: 'Too many voice clips are synthesizing at once.',
      retryAfterSeconds: 1,
      maxGlobal: 8,
      busyMessage: 'Voice synthesis is busy. Please retry shortly.',
      ownerLocalKey: 'ttsOwner',
      controllerLocalKey: 'ttsController',
    }),
    express.json({ limit: '32kb' }),
    async (req, res) => {
      if (!object(req.body)) throw new TurnError(400, 'The speech request must be an object.');
      requireExactFields(req.body, ['text', 'voice', 'format', 'speed']);
      const spokenText = requireText(req.body.text, 'Speech text', 4000);
      const voice = req.body.voice === undefined ? undefined : requireText(req.body.voice, 'Voice', 64);
      const rawFormat = req.body.format === undefined ? undefined : requireText(req.body.format, 'Audio format', 16);
      if (rawFormat !== undefined && rawFormat !== 'mp3' && rawFormat !== 'pcm') {
        throw new TurnError(400, 'Unsupported audio format.');
      }
      const format = rawFormat as SpeechOutputFormat | undefined;
      let speed: number | undefined;
      if (req.body.speed !== undefined) {
        if (
          typeof req.body.speed !== 'number' ||
          !Number.isFinite(req.body.speed) ||
          req.body.speed < 0.25 ||
          req.body.speed > 4
        ) {
          throw new TurnError(400, 'Speech speed must be between 0.25 and 4.');
        }
        speed = req.body.speed;
      }
      const controller = res.locals.ttsController as AbortController;
      const result = await withUsageScope(
        { accountId: res.locals.ttsOwner as string, operationId: randomUUID(), purpose: 'speech' },
        () =>
          speechSynthesizer!.synthesize(
            {
              text: spokenText,
              ...(voice ? { voice } : {}),
              ...(format ? { format } : {}),
              ...(speed !== undefined ? { speed } : {}),
            },
            { signal: controller.signal },
          ),
      );
      const reader = result.audio.getReader();
      let wroteAudio = false;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          if (!part.value || part.value.byteLength === 0) continue;
          if (res.destroyed || res.writableEnded || controller.signal.aborted) break;
          if (!wroteAudio) {
            wroteAudio = true;
            res.status(200);
            res.setHeader('Content-Type', result.contentType);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('X-Accel-Buffering', 'no');
          }
          if (!res.write(Buffer.from(part.value))) {
            if (res.destroyed || res.writableEnded || controller.signal.aborted) {
              if (!res.destroyed && !res.writableEnded) res.destroy();
              break;
            }
            await new Promise<void>(resolve => {
              const onDone = () => {
                res.off('drain', onDone);
                res.off('close', onDone);
                res.off('error', onDone);
                controller.signal.removeEventListener('abort', onDone);
                resolve();
              };
              res.once('drain', onDone);
              res.once('close', onDone);
              res.once('error', onDone);
              controller.signal.addEventListener('abort', onDone, { once: true });
            });
            if (controller.signal.aborted && !res.destroyed && !res.writableEnded) {
              res.destroy();
              break;
            }
          }
        }
        if (!wroteAudio) {
          if (controller.signal.aborted) return;
          throw new SpeechSynthesisError('unavailable');
        }
        if (!res.destroyed && !res.writableEnded) res.end();
      } catch (error) {
        if (!res.headersSent) throw error;
        res.destroy();
      } finally {
        void reader.cancel().catch(() => {});
        try {
          reader.releaseLock();
        } catch {}
      }
    },
  );

  return {
    activeInFlightCount,
    abortRpc: (owner: string, rpcId: string) => {
      const trimmed = rpcId.trim();
      if (trimmed) activeByRpcKey.get(`${owner}\0${trimmed}`)?.();
    },
    abortAll: () => {
      activeByRpcKey.clear();
      for (const map of [speechPending, ttsPending]) {
        for (const controllers of map.values()) for (const controller of controllers) controller.abort();
      }
    },
  };
}
