/** A model for a person who has none: downloaded from a fixed address, never built into the app. Ours lies in models/. */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import list from '../../../../shared/ready-models.json' with { type: 'json' };
import { importModel } from './model-import.ts';

const DOWNLOAD_MS = 180_000;

export interface ReadyModel {
  name: string;
  url: string;
  sha256: string;
  megabytes: number;
}

export const READY_MODELS: ReadyModel[] = list.models;

/** The path of the copy the app keeps. An error tells the person what went wrong */
export async function takeReadyModel(
  model: ReadyModel,
  folder: string,
  get: (url: string, signal: AbortSignal) => Promise<Response>,
): Promise<string> {
  let bytes: Buffer;
  try {
    const answer = await get(model.url, AbortSignal.timeout(DOWNLOAD_MS));
    if (!answer.ok) throw new Error(String(answer.status));
    bytes = Buffer.from(await answer.arrayBuffer());
  } catch {
    throw new Error(t('error.model-download'));
  }
  if (createHash('sha256').update(bytes).digest('hex') !== model.sha256) throw new Error(t('error.model-other'));
  const work = mkdtempSync(join(tmpdir(), 'ledgewick-model-'));
  try {
    const file = join(work, `${model.name}.vrm`);
    writeFileSync(file, bytes);
    return importModel(file, folder);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
