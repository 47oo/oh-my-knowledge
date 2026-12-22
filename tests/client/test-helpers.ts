import { en, zh, type KnowledgeLocaleKey } from '../../src/client/locales.ts'

function interpolateLocale(
  dict: Record<KnowledgeLocaleKey, string>,
  key: KnowledgeLocaleKey,
  params?: Record<string, string | number>,
): string {
  let text: string = dict[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

/**
 * Resolve a Chinese locale key with `{param}` substitution for client component tests.
 * @param key - locale dictionary key.
 * @param params - optional interpolation values.
 * @returns localized string.
 */
export function bindZh(key: KnowledgeLocaleKey, params?: Record<string, string | number>): string {
  return interpolateLocale(zh, key, params)
}

/**
 * Resolve an English locale key with `{param}` substitution for client component tests.
 * @param key - locale dictionary key.
 * @param params - optional interpolation values.
 * @returns localized string.
 */
export function bindEn(key: KnowledgeLocaleKey, params?: Record<string, string | number>): string {
  return interpolateLocale(en, key, params)
}
