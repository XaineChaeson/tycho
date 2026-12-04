// Links from a frozen project view must keep the commit when opening the global reader.
export function wikiPagePath(vaultId: string, pageId: string, commit: string | null | undefined): string {
  const path = `/wiki?vault=${encodeURIComponent(vaultId)}&page=${encodeURIComponent(pageId)}`;
  return commit ? `${path}&commit=${encodeURIComponent(commit)}` : path;
}
