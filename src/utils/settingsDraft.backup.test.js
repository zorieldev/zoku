import { describe, expect, it } from 'vitest';
import { applySettingsPatch, projectSettings, validateSettingsDraft } from './settingsDraft';

describe('settingsDraft backup fields', () => {
  it('projects backupEnabled and backupFrequency with defaults', () => {
    expect(projectSettings({})).toMatchObject({
      backupEnabled: true,
      backupFrequency: 'weekly',
    });

    expect(
      projectSettings({
        backup: { enabled: false, frequency: 'monthly' },
      }),
    ).toMatchObject({
      backupEnabled: false,
      backupFrequency: 'monthly',
    });
  });

  it('applies backupEnabled and backupFrequency patches while preserving the sibling field', () => {
    const base = {
      backup: { enabled: true, frequency: 'monthly' },
      player: 'mpv',
    };

    const disabled = applySettingsPatch(base, { backupEnabled: false }, '');
    expect(disabled.backup).toEqual({ enabled: false, frequency: 'monthly' });
    expect(disabled.player).toBe('mpv');

    const switched = applySettingsPatch(disabled, { backupEnabled: true, backupFrequency: 'weekly' }, '');
    expect(switched.backup).toEqual({ enabled: true, frequency: 'weekly' });
  });

  it('validates backupFrequency against allowed values', () => {
    expect(validateSettingsDraft({ backupFrequency: 'weekly', diaryCriteria: [{ id: '1', name: 'A' }] })).toBeNull();
    expect(validateSettingsDraft({ backupFrequency: 'monthly', diaryCriteria: [{ id: '1', name: 'A' }] })).toBeNull();
    expect(validateSettingsDraft({ backupFrequency: 'daily', diaryCriteria: [{ id: '1', name: 'A' }] })).toMatchObject({
      section: 'data',
      field: 'backupFrequency',
    });
  });
});
