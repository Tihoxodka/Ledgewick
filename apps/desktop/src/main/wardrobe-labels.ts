import { readFileSync } from 'node:fs';

/**
 * What the menu calls the clothes of the person's own models: wardrobe.json in the folder of the models, {"clothes/coat": "Raincoat"}.
 * Without the file, or without a line in it, the menu shows the name from the model.
 */
export function wardrobeLabels(file: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1].trim() !== ''));
  } catch {
    return {};
  }
}
