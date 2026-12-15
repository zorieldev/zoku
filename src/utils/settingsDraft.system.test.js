import { describe, expect, it } from 'vitest';
import { applySettingsPatch, projectSettings } from './settingsDraft';

describe('settingsDraft system & discord fields', () => {
  it('projects defaults cleanly', () => {
    expect(projectSettings({})).toMatchObject({
      startWithWindows: false,
      startMinimized: true,
      discordRpcEnabled: true,
      discordRpcPrivacyMode: false,
    });
  });

  it('respects explicit persisted flags', () => {
    expect(
      projectSettings({
        startWithWindows: true,
        startMinimized: false,
        discordRpcEnabled: false,
        discordRpcPrivacyMode: true,
      }),
    ).toMatchObject({
      startWithWindows: true,
      startMinimized: false,
      discordRpcEnabled: false,
      discordRpcPrivacyMode: true,
    });
  });

  it('applies patches without dropping sibling settings', () => {
    const base = {
      closeBehavior: 'tray',
      startWithWindows: false,
      startMinimized: true,
      discordRpcEnabled: true,
      discordRpcPrivacyMode: false,
    };

    const updated = applySettingsPatch(
      base,
      {
        startWithWindows: true,
        discordRpcPrivacyMode: true,
      },
      '',
    );

    expect(updated).toMatchObject({
      closeBehavior: 'tray',
      startWithWindows: true,
      startMinimized: true,
      discordRpcEnabled: true,
      discordRpcPrivacyMode: true,
    });
  });
});
