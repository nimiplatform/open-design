import path from 'node:path';
import { kindFor, readProjectFile, sanitizeName, writeProjectFile } from '../projects.js';
import { callDesignHost } from '../nimi-host-client.js';

type ProjectMetadata = Parameters<typeof readProjectFile>[3];
export type DesignMediaRequest = {
  projectsRoot: string; projectId: string; metadata?: ProjectMetadata;
  surface: 'image' | 'video' | 'audio'; prompt?: string; output?: string; aspect?: string; quality?: string;
  resolution?: string; length?: number; duration?: number; voice?: string; language?: string;
  audioKind?: 'music' | 'speech' | 'sfx'; loop?: boolean; promptInfluence?: number; image?: string; images?: string[];
  onBytesWritten?: (file: { bytes: Buffer; name: string; mime: string; kind: string; mtime: number }) => void | Promise<void>;
};

export async function generateNimiProjectMedia(args: DesignMediaRequest, signal: AbortSignal) {
  const refs = [];
  for (const name of new Set([args.image, ...(args.images ?? [])].filter((s): s is string => Boolean(s)))) {
    const file = await readProjectFile(args.projectsRoot, args.projectId, name, args.metadata);
    signal.throwIfAborted();
    refs.push({ base64: file.buffer.toString('base64'), mime: file.mime });
  }
  const { surface, prompt, aspect, quality, resolution, length, duration, voice, language, audioKind, loop, promptInfluence } = args;
  const result = await callDesignHost('media.generate', { surface, prompt, aspect, quality, resolution, length, duration, voice, language, audioKind, loop, promptInfluence, refs }, signal) as { base64: string; mime: string };
  const bytes = Buffer.from(result.base64, 'base64');
  signal.throwIfAborted();
  const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'video/mp4': '.mp4', 'video/webm': '.webm' };
  const ext = extensions[result.mime];
  if (!ext) throw new Error('Unsupported design artifact format: ' + result.mime);
  const base = sanitizeName(args.output || (audioKind || surface) + '-' + Date.now());
  const name = path.parse(base).name + ext;
  const saved = await writeProjectFile(args.projectsRoot, args.projectId, name, bytes, {}, args.metadata);
  signal.throwIfAborted();
  const file = { bytes, name, kind: kindFor(name), mime: result.mime, mtime: saved.mtime };
  try {
    await args.onBytesWritten?.(file);
  } catch (error) {
    // The project file is already saved. Losing the preview must not invite another paid run.
    console.warn('[media] Could not attach the saved design to the conversation', error);
  }
  return { name, kind: file.kind, mime: file.mime, mtime: file.mtime, size: bytes.length, model: 'Nimi', surface, providerNote: 'Nimi', providerId: 'nimi', providerError: null, usedStubFallback: false, intentionalStub: false, warnings: [] };
}
