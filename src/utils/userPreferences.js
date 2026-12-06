import { normalizeTitleLanguage } from './animeEntry';
import { normalizeCompletionCleanupPrompt } from './completionCleanup';

export const DEFAULT_LIBRARY_PREFERENCES = Object.freeze({
  rememberViewAndSort: true,
  viewMode: 'GRID',
  sortKey: 'ADDED_AT',
  sortOrder: 'DESC',
});

export function normalizeUserPreferences(settings) {
  const library = settings?.libraryPreferences;
  return {
    titleLanguage: normalizeTitleLanguage(settings?.titleLanguage),
    closeBehavior: settings?.closeBehavior === 'exit' ? 'exit' : 'tray',
    watchMarkingMode: settings?.watchMarkingMode === 'manual' ? 'manual' : 'automatic',
    completionCleanupPrompt: normalizeCompletionCleanupPrompt(settings?.completionCleanupPrompt),
    groupHistoryEpisodes: settings?.groupHistoryEpisodes !== false,
    libraryPreferences: {
      rememberViewAndSort: library?.rememberViewAndSort !== false,
      viewMode: library?.viewMode === 'LIST' ? 'LIST' : 'GRID',
      sortKey: ['ADDED_AT', 'TITLE', 'LAST_WATCHED', 'AIRING_DATE'].includes(library?.sortKey)
        ? library.sortKey
        : 'ADDED_AT',
      sortOrder: library?.sortOrder === 'ASC' ? 'ASC' : 'DESC',
    },
  };
}
