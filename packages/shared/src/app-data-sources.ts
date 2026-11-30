export interface AppDataSourceParameter {
  /** Public lookup value sourced from an authorized module record. */
  module: string;
  path: string;
  field: string;
  /** A public documentation example used to verify the integration at build time. */
  sample: string;
}
export interface AppDataSource {
  id: string;
  label: string;
  /** Short plain-English explanation of what this service is used for in the app. */
  purpose?: string;
  /** HTTPS URL with optional {parameter} placeholders outside the authority. */
  url: string;
  format: 'json' | 'text';
  parameters?: Record<string, AppDataSourceParameter>;
  /** Public response example, shown only in an explicitly labelled preview. */
  sampleData?: unknown;
  /** Explicit sharing approval is required again for each wallet using the app. */
  requiresConsent?: boolean;
}
export interface AppDataSourceResult {
  data: unknown;
  fetchedAt: string;
  sourceUrl: string;
  stale?: boolean;
  demo?: boolean;
}
