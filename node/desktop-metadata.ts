// A directory or link with one of these names is still an object whose ownership matters.
import type { Dirent } from 'node:fs';

export function isDesktopMetadata(entry: Dirent): boolean {
  return entry.isFile() && (entry.name === '.DS_Store' || entry.name.startsWith('._') || /^(Thumbs\.db|desktop\.ini)$/i.test(entry.name));
}
