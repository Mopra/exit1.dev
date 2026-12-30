// Sort order of the checks list. Pure: no React, no Firestore, no network.
// Returns a sorted copy, the input array is never changed.
import type { Website } from '../types';

export type SortOption = 'custom' | 'name-asc' | 'name-desc' | 'url-asc' | 'url-desc' | 'status' | 'lastChecked' | 'createdAt' | 'responseTime' | 'type' | 'checkFrequency';

export function sortChecks(checks: Website[], sortBy: SortOption): Website[] {
  const sorted = [...checks];

  switch (sortBy) {
    case 'custom':
      return sorted.sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
    case 'name-asc':
      return sorted.sort((a, b) => a.name.localeCompare(b.name));
    case 'name-desc':
      return sorted.sort((a, b) => b.name.localeCompare(a.name));
    case 'url-asc':
      return sorted.sort((a, b) => a.url.localeCompare(b.url));
    case 'url-desc':
      return sorted.sort((a, b) => b.url.localeCompare(a.url));
    case 'status':
      return sorted.sort((a, b) => {
        const statusOrder = {
          'online': 0, 'UP': 0,
          'offline': 1, 'DOWN': 1,
          'REDIRECT': 2,
          'REACHABLE_WITH_ERROR': 3,
          'unknown': 4
        };
        const aOrder = (statusOrder as Record<string, number>)[a.status || 'unknown'] ?? 4;
        const bOrder = (statusOrder as Record<string, number>)[b.status || 'unknown'] ?? 4;
        return aOrder - bOrder;
      });
    case 'lastChecked':
      return sorted.sort((a, b) => {
        const aTime = a.lastChecked || 0;
        const bTime = b.lastChecked || 0;
        return bTime - aTime;
      });
    case 'responseTime':
      return sorted.sort((a, b) => {
        const aTime = a.responseTime || 0;
        const bTime = b.responseTime || 0;
        return aTime - bTime;
      });
    case 'type':
      return sorted.sort((a, b) => {
        const aType = a.type || 'website';
        const bType = b.type || 'website';
        return aType.localeCompare(bType);
      });
    case 'createdAt':
      return sorted.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    case 'checkFrequency':
      return sorted.sort((a, b) => (a.checkFrequency || 0) - (b.checkFrequency || 0));
    default:
      return sorted;
  }
}
