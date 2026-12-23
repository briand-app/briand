export function escapeHtml(value: unknown): string;
export function generateAppBranding(input: {
  manifest?: { name?: string; appId?: string };
  css?: string;
}): {
  name: string;
  palette: { accent: string; accentDark: string; ink: string; lightBg: string; darkBg: string };
  iconSvg: string;
};
