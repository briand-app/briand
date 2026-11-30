import type { PersonalAppManifest } from './personal-apps.js';
import type { ProtocolBundle, ProtocolPathDescriptor } from './record-schema.js';

export type RuntimeModuleBundle = ProtocolBundle & { paths: Array<ProtocolPathDescriptor & { parentModule?: string }> };
/** Byte budget for a signed build request, including custom module schemas and generated source. */
export const MAX_APP_BUILD_BYTES = 4 * 1024 * 1024;

export interface AppBuildPackage {
  manifest: PersonalAppManifest;
  modules: RuntimeModuleBundle[];
  source: { tsx: string; css: string };
  /** Compiler checks for planned bridge calls before publishing, outside the exported app. */
  requiredWrites?: Array<{ module: string; path: string; operation: 'create' | 'update' }>;
  /** Compiler check that the app uses useWallet() to own its splash/connect experience. */
  requireWalletUi?: boolean;
}
export interface AppPreviewScreenshot {
  id: string;
  caption: string;
  width: number;
  height: number;
  viewport?: 'desktop' | 'mobile';
  mimeType: 'image/jpeg';
  data: string;
}

export interface AppArtifact {
  appId: string;
  versionId: string;
  digest: string;
  files: Array<{ path: string; sha256: string; size: number; data: string }>;
  sourceArchive: string;
  /** Captured demo-mode screenshots kept outside `files` and `digest` so versions stay deterministic. */
  previews?: AppPreviewScreenshot[];
}
