import { dirname, resolve } from 'node:path';
import { resolveAppModelVariants } from '@briand/shared/app-model-variants';
import { DEFAULT_APP_VISUAL_QA_MODEL } from './inference.js';

/**
 * Pure Gateway configuration loader. Kept free of side effects (no dotenv) so tests and
 * alternative entrypoints can build a config from an explicit environment.
 */
export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env) {
  const defaultModel = env.OPENROUTER_MODEL || 'deepseek/deepseek-v4.1-flash-1214';
  const defaultAppCodeModel = 'thinkingmachines/inkling-2-small';
  const appPlanningFallback = env.OPENROUTER_APP_MODEL || defaultModel;
  const appCodeFallback = env.OPENROUTER_APP_MODEL || defaultAppCodeModel;
  const models = {
    chat: env.OPENROUTER_CHAT_MODEL || defaultModel,
    catalog: env.OPENROUTER_CATALOG_MODEL || defaultModel,
    appPlanning: env.OPENROUTER_APP_PLANNING_MODEL || appPlanningFallback,
    appCode: env.OPENROUTER_APP_CODE_MODEL || appCodeFallback,
    appVisualQa:
      env.ENBOX_APP_VISUAL_QA === 'off'
        ? null
        : (env.OPENROUTER_APP_VISUAL_QA_MODEL || DEFAULT_APP_VISUAL_QA_MODEL),
    specialist: env.OPENROUTER_SPECIALIST_MODEL || defaultModel,
    webSearch: env.OPENROUTER_SEARCH_MODEL || defaultModel,
  };
  const usageDatabase = env.ENBOX_USAGE_DB || resolve('.data/usage.sqlite');
  const entitlementsDatabase =
    env.ENBOX_ENTITLEMENTS_DB ||
    (usageDatabase === ':memory:' ? ':memory:' : resolve(dirname(usageDatabase), 'enbox-entitlements.sqlite'));
  const fleetDbPath = env.ENBOX_FLEET_DB || resolve('.data/fleet.sqlite');
  const feedbackDatabase =
    env.ENBOX_FEEDBACK_DB ||
    (fleetDbPath === ':memory:' ? ':memory:' : resolve(dirname(fleetDbPath), 'enbox-feedback.sqlite'));
  return {
    runtimeRole: (env.ENBOX_RUNTIME_ROLE || 'gateway') as 'gateway' | 'worker-machine' | 'app-builder',
    port: Number(env.PORT || 3001),
    host: env.HOST || '127.0.0.1',
    origin: env.APP_ORIGIN,
    production: env.NODE_ENV === 'production',
    apiKey: env.OPEN_ROUTER || env.OPENROUTER_API_KEY || '',
    openRouterProvisioningKey: env.OPENROUTER_PROVISIONING_KEY || '',
    openRouterBuckets: Number(env.ENBOX_OPENROUTER_BUCKETS || 16),
    model: defaultModel,
    models,
    safetyModel: env.ENBOX_SAFETY_MODEL || 'openai/gpt-oss-safeguard-20b',
    safetyFallbackModel: env.ENBOX_SAFETY_FALLBACK_MODEL || defaultModel,
    appModelVariants: resolveAppModelVariants(env.ENBOX_APP_AB_VARIANTS),
    webSearch: env.ENBOX_WEB_SEARCH !== 'off',
    attachmentModel: env.ENBOX_ATTACHMENT_MODEL || 'google/gemini-3.1-flash-lite',
    imageModel: env.ENBOX_IMAGE_MODEL || 'google/gemini-3.1-flash-image',
    speechModel: env.ENBOX_SPEECH_MODEL || 'mistralai/voxtral-mini-transcribe-3-0',
    ttsModel: env.ENBOX_TTS_MODEL || 'mistralai/voxtral-mini-tts-3-0',
    ttsVoice: env.ENBOX_TTS_VOICE || '',
    embeddingModel:
      env.ENBOX_EMBEDDING_MODEL === 'off'
        ? null
        : (env.ENBOX_EMBEDDING_MODEL || 'openai/text-embedding-3-small'),
    vapidPublicKey: (env.ENBOX_VAPID_PUBLIC_KEY || '').trim(),
    vapidPrivateKey: (env.ENBOX_VAPID_PRIVATE_KEY || '').trim(),
    vapidSubject: (env.ENBOX_VAPID_SUBJECT || '').trim() || 'mailto:notifications@briand.app',
    usageDatabase,
    entitlementsDatabase,
    entitlementsEnforced: env.ENBOX_ENTITLEMENTS_ENFORCED === 'true',
    mintUrl: (env.ENBOX_MINT_URL || 'https://mint.enbox.id').replace(/\/+$/, ''),
    adminToken: env.BRIAND_ADMIN_TOKEN || '',
    mintAdminToken: env.MINT_ADMIN_TOKEN || '',
    dwnEastUrl: (env.ENBOX_DWN_EAST_URL || 'https://cf-east.dwn.enbox.id').replace(/\/+$/, ''),
    dwnWestUrl: (env.ENBOX_DWN_WEST_URL || 'https://cf-west.dwn.enbox.id').replace(/\/+$/, ''),
    dwnEastAdminToken: env.DWN_EAST_ADMIN_TOKEN || '',
    dwnWestAdminToken: env.DWN_WEST_ADMIN_TOKEN || '',
    fleetDbPath,
    feedbackDatabase,
    oauthDbPath: env.ENBOX_OAUTH_DB || resolve('.data/oauth.sqlite'),
    lotsRootDir: env.ENBOX_LOTS_ROOT_DIR || resolve('.data/lots'),
    cfWorkersControlUrl: (env.BRIAND_CF_WORKERS_URL || '').replace(/\/+$/, ''),
    stateSyncUrl: (env.BRIAND_STATE_URL || '').trim(),
    // Local development only: run worker machines as in-process runtimes when BRIAND_CF_WORKERS_URL is not configured.
    allowLocalWorkers: env.ENBOX_ALLOW_LOCAL_WORKERS === '1',
    oauthMasterKey: env.ENBOX_OAUTH_MASTER_KEY || '',
    walletConnectUrl: env.ENBOX_WALLET_CONNECT_URL || 'https://wallet.enbox.id/connect/app',
    walletOrigins: env.ENBOX_WALLET_ORIGINS || 'https://wallet.enbox.id,https://orange-enbox-wallet.pages.dev',
    publicIssuerUrl: env.ENBOX_PUBLIC_ISSUER_URL || '',
    appHostingAccountId: env.CLOUDFLARE_ACCOUNT_ID || '',
    appHostingToken: env.CLOUDFLARE_API_TOKEN || '',
    appHostingProject: env.ENBOX_APPS_PAGES_PROJECT || '',
    appHostingUrl: (env.BRIAND_APPS_HOST_URL || '').replace(/\/+$/, ''),
    appHostingPublicDomain: (env.ENBOX_APPS_PUBLIC_DOMAIN || '').trim().toLowerCase(),
    codeSandboxUrl: (env.BRIAND_CODE_SANDBOX_URL || '').trim().replace(/\/+$/, ''),
    workerIdleTimeoutSeconds: (() => {
      const parsed = Number(env.ENBOX_WORKER_IDLE_SECONDS);
      return Number.isFinite(parsed) && parsed >= 5 ? Math.floor(parsed) : undefined;
    })(),
  };
}

export type GatewayConfig = ReturnType<typeof loadGatewayConfig>;
