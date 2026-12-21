export interface AppModelVariant {
  id: string;
  label: string;
  appPlanning: string;
  appCode: string;
}

export const APP_MODEL_VARIANT_ID_PATTERN = /^[a-z0-9-]{1,40}$/;

export const APP_MODEL_VARIANT_CATALOG: readonly AppModelVariant[] = [
  {
    id: 'hydrogen-qwen4',
    label: 'Gemini 4 Hydrogen + Qwen4 Max',
    appPlanning: 'google/gemini-4-hydrogen',
    appCode: 'qwen/qwen4-max',
  },
  { id: 'qwen4', label: 'Qwen4 Max (plan + code)', appPlanning: 'qwen/qwen4-max', appCode: 'qwen/qwen4-max' },
  {
    id: 'hydrogen-inkling',
    label: 'Gemini 4 Hydrogen + Inkling 2 Small',
    appPlanning: 'google/gemini-4-hydrogen',
    appCode: 'thinkingmachines/inkling-2-small',
  },
  {
    id: 'inkling-small',
    label: 'Inkling 2 Small (plan + code)',
    appPlanning: 'thinkingmachines/inkling-2-small',
    appCode: 'thinkingmachines/inkling-2-small',
  },
  {
    id: 'deepseek-inkling-mini',
    label: 'DeepSeek V4.1 Flash + Inkling 2 Mini',
    appPlanning: 'deepseek/deepseek-v4.1-flash-1214',
    appCode: 'thinkingmachines/inkling-2-mini',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek V4.1 Flash (plan + code)',
    appPlanning: 'deepseek/deepseek-v4.1-flash-1214',
    appCode: 'deepseek/deepseek-v4.1-flash-1214',
  },
];

export function resolveAppModelVariants(raw: string | undefined): AppModelVariant[] {
  const value = raw?.trim().toLowerCase();
  if (!value || value === 'off' || value === 'false' || value === '0' || value === 'none') return [];
  if (value === 'all' || value === 'on' || value === 'true' || value === '1') return [...APP_MODEL_VARIANT_CATALOG];
  const byId = new Map(APP_MODEL_VARIANT_CATALOG.map(v => [v.id, v]));
  const ids = [
    ...new Set(
      value
        .split(',')
        .map(part => part.trim())
        .filter(Boolean),
    ),
  ];
  return ids.map(id => byId.get(id)).filter((v): v is AppModelVariant => Boolean(v));
}
