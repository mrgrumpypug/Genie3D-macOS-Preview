export type LibrarySort = 'recent' | 'oldest' | 'name-asc' | 'name-desc';

export const LIBRARY_SORT_OPTIONS: { value: LibrarySort; label: string }[] = [
  { value: 'name-asc', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
  { value: 'recent', label: 'Most recent' },
  { value: 'oldest', label: 'Oldest first' },
];

export function sortLibraryItems<T extends { name: string; modifiedAt: number }>(items: T[], sort: LibrarySort): T[] {
  return [...items].sort((a, b) => {
    if (sort === 'name-asc') return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    if (sort === 'name-desc') return b.name.localeCompare(a.name, undefined, { sensitivity: 'base' });
    return sort === 'oldest' ? a.modifiedAt - b.modifiedAt : b.modifiedAt - a.modifiedAt;
  });
}

export function filterLibraryItems<T extends { name: string }>(items: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  return items.filter(item => item.name.toLowerCase().includes(needle));
}
