/** The shared description of the Mac tools (mac-tools.json) in a form handy for the code. */

import type { WorkMode } from './renderer/work-pose.ts';
import type { MacActionCategory, MacActionVisual } from './settings.ts';
import description from '../../../shared/mac-tools.json' with { type: 'json' };

export interface MacToolSpec {
  category: MacActionCategory;
  /** Changes or opens something, not only reads */
  changes: boolean;
  /** text: returns foreign text (a letter, a page, a file); names: only foreign names */
  foreign: '' | 'names' | 'text';
  /** Who runs it */
  runs: 'swift' | 'mail' | 'safari' | 'files' | 'cloud' | 'flowly';
}

export const MAC_TOOLS = description.tools as Record<string, MacToolSpec>;

export const macTool = (name: string): MacToolSpec | undefined =>
  (Object.hasOwn(MAC_TOOLS, name) ? MAC_TOOLS[name] : undefined);

/** What the body does while the tool works. Opening something or asking the cloud is only reading */
export function workModeFor({ active, category, tool = '' }: MacActionVisual): WorkMode {
  if (!active) return 'none';
  if (category === 'ui') return 'ui';
  const { changes, runs } = macTool(tool) ?? {};
  const writes = category === 'reminders' || (changes && runs !== 'cloud' && !tool.endsWith('_open'));
  return writes ? 'write' : 'read';
}

/**
 * Fingerprint of the description: at connection it shows that the app and the server know the same tools.
 * The server computes it the same way in mac_tools.py (FNV-1a, 32 bits): short and equal in any language.
 */
export function macToolsFingerprint(tools: Record<string, MacToolSpec> = MAC_TOOLS): string {
  const text = Object.entries(tools)
    .map(([name, t]) => [name, t.category, t.changes ? 'changes' : 'reads', t.foreign, t.runs].join('|'))
    .sort()
    .join('\n');
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
