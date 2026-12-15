import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EpisodeList } from './EpisodeList';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key) => key,
    i18n: { language: 'es' },
  }),
}));

describe('EpisodeList batch selection guards', () => {
  const baseProps = {
    mainAnime: { malId: 1, title: 'Frieren', status: 'Finished Airing', watchedEpisodes: [] },
    episodes: [1, 2, 3],
    episodeFileMap: new Map([
      [1, [{ name: '01.mkv', path: 'D:/Anime/Frieren/01.mkv', isDownloading: false }]],
      [2, [{ name: '02.mkv', path: 'D:/Anime/Frieren/02.mkv', isDownloading: false }]],
    ]),
    torrentData: [],
    playingEp: null,
    handlePlayEpisode: vi.fn(),
    handleContextMenu: vi.fn(),
    setTorrentModalItems: vi.fn(),
    setTorrentModalOpen: vi.fn(),
    canManageFiles: true,
    selectedEpisodes: [1, 2],
    deletableEpisodeNumbers: [1, 2],
    onReplaceEpisodeSelection: vi.fn(),
    onClearEpisodeSelection: vi.fn(),
    onBatchToggleWatched: vi.fn(),
    onBatchDeleteEpisodes: vi.fn(),
  };

  it('ignores Escape while a modal dialog is open and preserves selection on right-click in selectionMode', () => {
    const onClearEpisodeSelection = vi.fn();
    const onReplaceEpisodeSelection = vi.fn();
    const handleContextMenu = vi.fn();

    render(
      <div>
        <EpisodeList
          {...baseProps}
          onClearEpisodeSelection={onClearEpisodeSelection}
          onReplaceEpisodeSelection={onReplaceEpisodeSelection}
          handleContextMenu={handleContextMenu}
        />
      </div>,
    );

    const selectBtn = screen.getByRole('button', { name: 'pages.animeDetails.episodes.selectBtn' });
    fireEvent.click(selectBtn);
    expect(selectBtn).toHaveAttribute('aria-pressed', 'true');

    // Simulate an open portaled ConfirmModal
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(selectBtn).toHaveAttribute('aria-pressed', 'true');
    expect(onClearEpisodeSelection).not.toHaveBeenCalled();

    document.body.removeChild(dialog);

    // Display order is descending: [3, 2, 1].
    // Right-click on unselected row 3 opens menu for [3] without wiping [1, 2]
    const checkboxes = screen.getAllByRole('checkbox');
    const unselectedRow = checkboxes[0].parentElement;
    fireEvent.pointerDown(unselectedRow, { pointerType: 'mouse', button: 2, pointerId: 1 });
    fireEvent.pointerUp(unselectedRow, { pointerType: 'mouse', button: 2, pointerId: 1 });
    expect(handleContextMenu).toHaveBeenCalledWith(expect.anything(), [3], { preserveSelection: true });

    // Right-click on selected row 2 opens menu for the full batch [1, 2] with preserveSelection
    const selectedRow = checkboxes[1].parentElement;
    fireEvent.pointerDown(selectedRow, { pointerType: 'mouse', button: 2, pointerId: 2 });
    fireEvent.pointerUp(selectedRow, { pointerType: 'mouse', button: 2, pointerId: 2 });

    expect(onReplaceEpisodeSelection).not.toHaveBeenCalled();
    expect(handleContextMenu).toHaveBeenLastCalledWith(expect.anything(), [1, 2], { preserveSelection: true });

    // Now Escape without an open dialog exits selectionMode cleanly
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(selectBtn).toHaveAttribute('aria-pressed', 'false');
    expect(onClearEpisodeSelection).toHaveBeenCalledTimes(1);
  });
});
