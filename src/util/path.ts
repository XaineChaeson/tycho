import { isAbsolute, relative, sep } from 'node:path'

/** Returns true when `target` is equal to or nested inside `root` without escaping via `..`. */
export function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
