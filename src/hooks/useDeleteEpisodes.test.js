import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useDeleteEpisodes } from './useDeleteEpisodes';

vi.mock('../i18n', () => ({
  default: {
    t: (key, opts = {}) => `${key}:${JSON.stringify(opts)}`,
  },
}));

describe('useDeleteEpisodes mixed selection count', () => {
  it('counts only episodes that actually have deletable files in the modal title', () => {
    const setConfirmModal = vi.fn();
    const { result } = renderHook(() =>
      useDeleteEpisodes({
        folderPath: 'D:/Anime',
        deletableEpisodeEntries: [
          {
            epNum: 2,
            files: [{ path: 'D:/Anime/Show/02.mkv', name: '02.mkv', isDownloading: false }],
          },
        ],
        animeFilesDataFiles: [{ path: 'D:/Anime/Show/02.mkv', name: '02.mkv' }],
        anime: { malId: 1, title: 'Show' },
        animeId: '1',
        performSync: vi.fn(),
        showInfoModal: vi.fn(),
        showToast: vi.fn(),
        setConfirmModal,
        setSelectedDeleteEpisodes: vi.fn(),
        closeDeleteSelectionMode: vi.fn(),
      }),
    );

    act(() => {
      // User selected episodes 1, 2, 3, 4 via Select All, but only ep 2 has a local file.
      result.current.requestDeleteEpisodes([1, 2, 3, 4], { mode: 'selected' });
    });

    expect(setConfirmModal).toHaveBeenCalledTimes(1);
    const modalArg = setConfirmModal.mock.calls[0][0];
    expect(modalArg.title).toBe('pages.deleteEpisodes.titleSingle:{"ep":2}');
    expect(modalArg.files).toEqual(['02.mkv']);
  });
});
