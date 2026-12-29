import type { RecentFolder } from "./api";

export const isPathLike = (query: string): boolean => query.startsWith("/") || query.startsWith("~");

function subsequence(query: string, text: string): boolean {
  let i = 0;
  for (const char of text.toLocaleLowerCase()) if (char === query[i]) i++;
  return i === query.length;
}

/** Basename matches precede path matches; recency breaks ties. */
export function rankFolders(query: string, folders: RecentFolder[], limit = Infinity): RecentFolder[] {
  const q = query.trim().toLocaleLowerCase();
  return folders.map((folder, index) => ({ folder, index, name: subsequence(q, folder.name), path: subsequence(q, folder.dir) }))
    .filter((item) => !q || item.name || item.path)
    .sort((a, b) => (q ? Number(b.name) - Number(a.name) : 0) || Date.parse(b.folder.lastUsed) - Date.parse(a.folder.lastUsed) || a.index - b.index)
    .slice(0, limit).map(({ folder }) => folder);
}
