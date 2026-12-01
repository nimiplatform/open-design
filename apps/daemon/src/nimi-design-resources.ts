import path from 'node:path';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';

const directories = ['skills', 'design-templates', 'design-systems', 'craft', 'prompt-templates', 'plugins/_official'] as const;

function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

// A composed OpenDesign brief can refer to a bundled resource by absolute
// path or by catalogue name. Only these package-owned trees are readable.
export async function designResource(root: string, name: string): Promise<string | null> {
  const normalized = name.replaceAll('\\', '/');
  if (!path.isAbsolute(name) && !directories.some(dir => normalized === dir || normalized.startsWith(dir + '/'))) return null;
  const candidate = path.resolve(root, normalized);
  const directory = directories.find(dir => inside(path.resolve(root, dir), candidate));
  if (!directory) return null;
  const [base, target] = await Promise.all([realpath(path.resolve(root, directory)), realpath(candidate)]);
  if (!inside(base, target)) throw new Error('Design resource points outside the bundled catalogue');
  return target;
}

export async function listDesignResources(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.map(entry => entry.name + (entry.isDirectory() ? '/' : '')).sort();
}

export async function readDesignResource(filename: string, maxBytes: number) {
  const info = await stat(filename);
  if (!info.isFile() || info.size > maxBytes) throw new Error('Design resource exceeds this tool’s file limit');
  return readFile(filename);
}
