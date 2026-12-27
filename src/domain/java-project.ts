import { invalidWindowsName, normalizeRelPath } from '@/shared/lib/paths';

export function isJarTarget(path: string) {
  const parts = normalizeRelPath(path).split('/');
  return !parts.some(invalidWindowsName) && /^.+\.jar$/i.test(parts.at(-1)!);
}
