import { readStorage } from './storage'

export const themeKey = 'yypz-theme'
export const themes = [
  { id: 'lovable', label: '宣纸' },
  { id: 'linear', label: '霜瓷' },
  { id: 'uber', label: '玄墨' },
  { id: 'ember', label: '暖炭' },
] as const
export type Theme = (typeof themes)[number]['id']

export function isTheme(value: string | null): value is Theme {
  return themes.some(item => item.id === value)
}

export function savedTheme(): Theme {
  const value = readStorage(themeKey)
  return isTheme(value) ? value : 'lovable'
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme
}
