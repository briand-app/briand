interface ImportMetaEnv {
  readonly VITE_API_ORIGIN?: string;
  readonly VITE_PUBLIC_API_ORIGIN?: string;
  readonly VITE_WALLET_URL?: string;
  readonly [key: string]: string | boolean | undefined;
}

interface ImportMeta {
  readonly env?: ImportMetaEnv;
}
