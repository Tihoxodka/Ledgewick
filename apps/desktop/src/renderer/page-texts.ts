import { type Key, t, useGender, useLanguage, useSystem } from '../i18n/index.ts';
import type { WordingApi } from '../settings.ts';

declare global {
  interface Window { wording: WordingApi }
}

const attributes = { title: 'title', placeholder: 'placeholder', label: 'aria-label' };

/** Fills a page with its texts: data-text, data-title, data-placeholder and data-label hold the keys */
export function fillPage(page: Document = document) {
  page.documentElement.lang = t('language');
  for (const el of page.querySelectorAll<HTMLElement>('[data-text]')) el.textContent = t(el.dataset.text as Key);
  for (const [name, attribute] of Object.entries(attributes)) {
    for (const el of page.querySelectorAll<HTMLElement>(`[data-${name}]`)) el.setAttribute(attribute, t(el.dataset[name] as Key));
  }
}

/** Fills the page and keeps it as the main process says: another language, another character */
export function followWording() {
  const use = ({ language, gender, system }: WordingApi['now']) => {
    useSystem(system);
    useLanguage(language);
    useGender(gender);
    fillPage();
  };
  use(window.wording.now);
  window.wording.onChange(use);
}
