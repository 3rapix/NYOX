export interface NyxoThemeTokens {
  bg: string;
  surface: string;
  surfaceElevated: string;
  surfaceHover: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textSubtle: string;
  accent: string;
  accentHover: string;
  accentFg: string;
  accentSoft: string;
  radiusCard: string;
  radiusControl: string;
}

export const DEFAULT_NYXO_THEME: NyxoThemeTokens = {
  bg: '#000000',
  surface: '#0a0a0a',
  surfaceElevated: '#141414',
  surfaceHover: '#1f1f1f',
  border: 'rgba(255, 255, 255, 0.12)',
  borderStrong: 'rgba(255, 255, 255, 0.26)',
  text: '#ffffff',
  textMuted: '#a3a3a3',
  textSubtle: '#737373',
  accent: '#ffffff',
  accentHover: '#e5e5e5',
  accentFg: '#000000',
  accentSoft: 'rgba(255, 255, 255, 0.12)',
  radiusCard: '16px',
  radiusControl: '10px',
};

const TOKEN_CSS_VAR_MAP: Record<keyof NyxoThemeTokens, string> = {
  bg: '--nyxo-bg',
  surface: '--nyxo-surface',
  surfaceElevated: '--nyxo-surface-2',
  surfaceHover: '--nyxo-surface-hover',
  border: '--nyxo-border',
  borderStrong: '--nyxo-border-strong',
  text: '--nyxo-text',
  textMuted: '--nyxo-text-muted',
  textSubtle: '--nyxo-text-subtle',
  accent: '--nyxo-accent',
  accentHover: '--nyxo-accent-hover',
  accentFg: '--nyxo-accent-fg',
  accentSoft: '--nyxo-accent-soft',
  radiusCard: '--nyxo-radius-card',
  radiusControl: '--nyxo-radius-control',
};

export function applyThemeToDocument(
  overrides?: Partial<NyxoThemeTokens>
): void {
  if (typeof document === 'undefined') return;
  const merged = { ...DEFAULT_NYXO_THEME, ...overrides };
  const root = document.documentElement;
  for (const key of Object.keys(TOKEN_CSS_VAR_MAP) as Array<keyof NyxoThemeTokens>) {
    root.style.setProperty(TOKEN_CSS_VAR_MAP[key], merged[key]);
  }
}
