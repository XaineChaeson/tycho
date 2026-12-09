import { readFileSync } from 'node:fs';
import { DEFAULT_LOCALE, getActiveLocale, getLocalePack } from '../shared/i18n.ts';

const ROUTER_PROMPT = readFileSync(new URL('./router-prompt.md', import.meta.url), 'utf8');
const LEAD_PROMPT = readFileSync(new URL('./lead-prompt.md', import.meta.url), 'utf8');
export const basePromptForScope = (leadId: string | null = null): string => (leadId ? LEAD_PROMPT : ROUTER_PROMPT);
export const routerPromptForLocale = (leadId: string | null = null): string => {
  const base = basePromptForScope(leadId);
  const active = getActiveLocale();
  if (active === DEFAULT_LOCALE) return base;
  const pack = getLocalePack(active);
  const label = pack ? `${pack.name} (${pack.nativeName}, ${pack.id})` : active;
  return `${base}\n\n## System Language\nThe owner's console language is set to ${label}. Reply in ${pack?.name ?? active} by default unless the owner writes in another language.\n`;
};
