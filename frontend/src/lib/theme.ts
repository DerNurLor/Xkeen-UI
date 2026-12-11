import type { EmojiFont, ThemeAccent, ThemeContrast, ThemeMode, ThemeMotion, ThemeRadius, ThemeScale } from './types'

export const THEME_STORAGE_KEY = 'theme'
export const THEME_MEDIA_QUERY = '(prefers-color-scheme: dark)'

export function getStoredTheme(): ThemeMode {
  const theme = window.localStorage.getItem(THEME_STORAGE_KEY)
  return theme === 'light' || theme === 'dark' || theme === 'auto' ? theme : 'auto'
}

export function applyTheme(theme: ThemeMode) {
  const isDark = theme === 'dark' || (theme === 'auto' && window.matchMedia(THEME_MEDIA_QUERY).matches)
  const root = document.documentElement
  root.classList.toggle('dark', isDark)
  root.dataset.themeMode = isDark ? 'dark' : 'light'
  root.style.colorScheme = isDark ? 'dark' : 'only light'
  window.localStorage.setItem(THEME_STORAGE_KEY, theme)
}

const THEME_ACCENT_STORAGE_KEY = 'themeAccent'
const THEME_SCALE_STORAGE_KEY = 'themeScale'
const THEME_RADIUS_STORAGE_KEY = 'themeRadius'
const THEME_CONTRAST_STORAGE_KEY = 'themeContrast'
const THEME_MOTION_STORAGE_KEY = 'themeMotion'

const themeAccents: ThemeAccent[] = ['blue', 'cyan', 'violet', 'emerald', 'rose', 'amber']
const themeScales: ThemeScale[] = ['compact', 'comfortable', 'large']
const themeRadii: ThemeRadius[] = ['sharp', 'soft', 'round']
const themeContrasts: ThemeContrast[] = ['normal', 'high']
const themeMotions: ThemeMotion[] = ['system', 'full', 'reduced']

function storedOption<T extends string>(key: string, values: readonly T[], fallback: T): T {
  const value = window.localStorage.getItem(key) as T | null
  return value && values.includes(value) ? value : fallback
}

export function getStoredThemePreferences() {
  return {
    themeAccent: storedOption(THEME_ACCENT_STORAGE_KEY, themeAccents, 'blue'),
    themeScale: storedOption(THEME_SCALE_STORAGE_KEY, themeScales, 'comfortable'),
    themeRadius: storedOption(THEME_RADIUS_STORAGE_KEY, themeRadii, 'soft'),
    themeContrast: storedOption(THEME_CONTRAST_STORAGE_KEY, themeContrasts, 'normal'),
    themeMotion: storedOption(THEME_MOTION_STORAGE_KEY, themeMotions, 'system'),
  } satisfies {
    themeAccent: ThemeAccent
    themeScale: ThemeScale
    themeRadius: ThemeRadius
    themeContrast: ThemeContrast
    themeMotion: ThemeMotion
  }
}

export function applyThemePreferences(preferences: ReturnType<typeof getStoredThemePreferences>) {
  const root = document.documentElement
  root.dataset.themeAccent = preferences.themeAccent
  root.dataset.themeScale = preferences.themeScale
  root.dataset.themeRadius = preferences.themeRadius
  root.dataset.themeContrast = preferences.themeContrast
  root.dataset.themeMotion = preferences.themeMotion
  window.localStorage.setItem(THEME_ACCENT_STORAGE_KEY, preferences.themeAccent)
  window.localStorage.setItem(THEME_SCALE_STORAGE_KEY, preferences.themeScale)
  window.localStorage.setItem(THEME_RADIUS_STORAGE_KEY, preferences.themeRadius)
  window.localStorage.setItem(THEME_CONTRAST_STORAGE_KEY, preferences.themeContrast)
  window.localStorage.setItem(THEME_MOTION_STORAGE_KEY, preferences.themeMotion)
}

export const EMOJI_FONT_STORAGE_KEY = 'emojiFont'

export function getStoredEmojiFont(): EmojiFont {
  return window.localStorage.getItem(EMOJI_FONT_STORAGE_KEY) === 'notocoloremoji' ? 'notocoloremoji' : 'twemoji'
}

const EMOJI_FONT_FAMILIES: Record<EmojiFont, string> = {
  twemoji: "'TwemojiMozilla'",
  notocoloremoji: "'Noto Color Emoji'",
}

export function applyEmojiFont(font: EmojiFont) {
  document.documentElement.style.setProperty('--emoji-font-family', EMOJI_FONT_FAMILIES[font] ?? EMOJI_FONT_FAMILIES.twemoji)
  window.localStorage.setItem(EMOJI_FONT_STORAGE_KEY, font)
}
