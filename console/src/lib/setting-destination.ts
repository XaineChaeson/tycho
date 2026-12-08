type SettingOwner = 'settings' | 'security' | 'channels' | 'slots';

export function settingOwner(key: string): SettingOwner {
  if (key === 'dispatch.presets' || key === 'dispatch.slots') return 'slots';
  if (key === 'login.sessionDays' || key === 'login.temporarySessionMs') return 'security';
  if (key.startsWith('gateway.') || key.startsWith('im.wecom.') || key.startsWith('im.weixin.')
    || ['http.publicUrl', 'http.reverseProxyPort', 'wecom.owner', 'wecom.botId'].includes(key)) return 'channels';
  return 'settings';
}

export function settingDestination(key: string, search?: string | URLSearchParams): string {
  const params = new URLSearchParams(search);
  const owner = settingOwner(key);
  params.set('setting', key);
  if (owner === 'slots') {
    params.delete('pool');
    params.delete('machine');
    params.set('tab', owner);
    return '/compute?' + params;
  }
  return '/system/' + owner + '?' + params;
}
