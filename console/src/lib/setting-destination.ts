type SettingOwner = 'settings' | 'security' | 'channels' | 'slots' | 'notifications' | 'maintenance' | 'shell';

const RETIRED_PRESETS = 'dispatch.presets';

// Older Hosts can still return this row as an advanced setting.
export function visibleSetting(item: { key: string; visibility?: string }): boolean {
  return item.key !== RETIRED_PRESETS && item.visibility !== 'internal';
}

export function channelForSetting(key: string) {
  if (key.startsWith('im.wecom.') || ['wecom.botId', 'wecom.owner', 'wecom.url'].includes(key)) return 'wecom';
  if (key.startsWith('im.weixin.')) return 'weixin';
  if (key.startsWith('gateway.') || ['http.publicUrl', 'http.reverseProxyPort'].includes(key)) return 'gateway';
}

export function settingOwner(key: string): SettingOwner {
  if (key === 'ui.locale') return 'shell';
  if (['dispatch_slots', 'config.agentAutoApply'].includes(key)) return 'slots';
  if (key.startsWith('push.')) return 'notifications';
  if (key === 'backup.dir') return 'maintenance';
  if (key === 'login.sessionDays' || key === 'login.temporarySessionMs') return 'security';
  if (channelForSetting(key)) return 'channels';
  return 'settings';
}

export function settingDestination(key: string, search?: string | URLSearchParams): string {
  const params = new URLSearchParams(search);
  if (key === RETIRED_PRESETS) {
    params.delete('setting');
    return '/system/settings' + (params.size ? '?' + params : '');
  }
  const owner = settingOwner(key);
  params.set('setting', key);
  if (owner === 'shell') return '/system?' + params;
  if (owner === 'slots') {
    params.delete('pool');
    params.delete('machine');
    params.delete('tab');
    params.set('edit', owner);
    return '/compute?' + params;
  }
  return '/system/' + owner + '?' + params;
}
