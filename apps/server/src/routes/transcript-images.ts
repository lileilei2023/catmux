import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { TranscriptImage } from '@relay/shared';

const types: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const IMAGE_LIMIT = 10 * 1024 * 1024;

export function transcriptImageBlocks(content: unknown): TranscriptImage[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const source = block?.type === 'image' && block.source;
    const format = Object.keys(types).find(key => types[key] === source?.media_type);
    if (!format || source.type !== 'base64' || typeof source.data !== 'string') return [];
    return [{ format, ...(source.data.length <= Math.ceil(IMAGE_LIMIT / 3) * 4 ? { data: source.data } : { reason: '图片超过 10 MB，无法预览' }) }];
  }).slice(0, 16);
}

export function imageFile(dbPath: string, sessionId: string, name: string): { dir: string; file: string; type: string } | null {
  const match = /^[a-f0-9]{64}\.(png|jpeg|gif|webp)$/.exec(name);
  if (!/^[\w-]+$/.test(sessionId) || !match) return null;
  const dir = join(dbPath === ':memory:' ? join(tmpdir(), 'relay-media-' + process.pid) :
    join(dirname(resolve(dbPath)), 'transcript-media'), sessionId);
  return { dir, file: join(dir, name), type: types[match[1]] };
}

export async function keepTranscriptImages(dbPath: string, sessionId: string, images: TranscriptImage[]): Promise<TranscriptImage[]> {
  return Promise.all(images.map(async ({ data, reason, format }) => {
    if (!data || !Object.hasOwn(types, format)) return { format, reason: reason ?? '记录里没有可预览的图片数据' };
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > IMAGE_LIMIT) return { format, reason: '图片超过 10 MB，无法预览' };
    const digest = createHash('sha256').update(bytes).digest('hex');
    const name = digest + '.' + format;
    const target = imageFile(dbPath, sessionId, name);
    if (!target) return { format, reason: '无法保存图片' };
    try {
      await mkdir(target.dir, { recursive: true, mode: 0o700 });
      await writeFile(target.file, bytes, { flag: 'wx', mode: 0o600 }).catch(async err => {
        if (err.code !== 'EEXIST' || !(await stat(target.file)).isFile()) throw err;
      });
      return { format, url: `/api/sessions/${encodeURIComponent(sessionId)}/transcript-media/${name}` };
    } catch { return { format, reason: '无法保存图片' }; }
  }));
}
