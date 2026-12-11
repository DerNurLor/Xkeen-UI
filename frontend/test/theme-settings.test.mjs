import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const themeSource = await readFile(new URL('../src/lib/theme.ts', import.meta.url), 'utf8')
const settingsSource = await readFile(new URL('../src/components/modals/Settings.tsx', import.meta.url), 'utf8')
const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8')
const stylesSource = await readFile(new URL('../src/globals.css', import.meta.url), 'utf8')
const indexSource = await readFile(new URL('../index.html', import.meta.url), 'utf8')

test('theme preferences persist and are applied at the document root', () => {
  for (const preference of ['themeAccent', 'themeScale', 'themeRadius', 'themeContrast', 'themeMotion']) {
    assert.match(themeSource, new RegExp(`root\\.dataset\\.${preference}`))
    assert.match(appSource, new RegExp(`useSettings\\(\\(s\\) => s\\.${preference}\\)`))
  }
  assert.match(appSource, /applyThemePreferences\(\{ themeAccent, themeScale, themeRadius, themeContrast, themeMotion \}\)/)
})

test('appearance settings expose accessible interactive controls', () => {
  assert.match(settingsSource, /Акцентный цвет/)
  assert.match(settingsSource, /Размер интерфейса/)
  assert.match(settingsSource, /Скругление элементов/)
  assert.match(settingsSource, /Контраст/)
  assert.match(settingsSource, /Анимации/)
  assert.match(settingsSource, /Сбросить оформление/)
  assert.match(settingsSource, /aria-label="Акцентный цвет интерфейса"/)
})

test('theme variants change accent, scale, radius, contrast and motion', () => {
  assert.match(stylesSource, /html\[data-theme-accent='violet'\]/)
  assert.match(stylesSource, /html\[data-theme-scale='large'\]/)
  assert.match(stylesSource, /html\[data-theme-radius='round'\]/)
  assert.match(stylesSource, /html\[data-theme-contrast='high'\]/)
  assert.match(stylesSource, /html\[data-theme-motion='reduced'\]/)
  assert.match(stylesSource, /@media \(prefers-reduced-motion: reduce\)/)
})

test('explicit light mode is protected from browser forced-dark recoloring', () => {
  assert.match(themeSource, /root\.dataset\.themeMode = isDark \? 'dark' : 'light'/)
  assert.match(themeSource, /root\.style\.colorScheme = isDark \? 'dark' : 'only light'/)
  assert.match(indexSource, /<meta name="color-scheme" content="light dark"/)
  assert.match(indexSource, /root\.style\.colorScheme = isDark \? 'dark' : 'only light'/)
  assert.match(stylesSource, /html\[data-theme-mode='light'\]\s*\{\s*color-scheme: only light;/)
})

test('built-in themes are not recolored by the Dark Reader extension', () => {
  assert.match(indexSource, /<meta name="darkreader-lock"\s*\/>/)
})
