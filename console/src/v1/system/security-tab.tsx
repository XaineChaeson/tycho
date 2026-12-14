import { useQuery } from '@tanstack/react-query';
import { MonitorSmartphone } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { PassphraseSetup } from '@/components/passphrase-setup';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { settingsQuery } from '@/lib/queries';
import { settingOwner } from '@/lib/setting-destination';
import { humanizeDisplayPath, V1Button } from '../primitives';
import { AdmitForm } from './admission';
import { DeviceManager } from './device-manager';
import { SettingList } from './setting-list';
import { BoundDesktopDevicesSection } from '../desktop-device/bound-devices-section.tsx';

export function SystemSecurityTab() {
  const { t } = useI18n();
  const [admitting, setAdmitting] = useState(false);
  const [params] = useSearchParams();
  const marked = params.get('setting');
  const {data, error} = useQuery(settingsQuery);
  return <div data-slot="v1-system-security" className="grid min-w-0 gap-6">
    <section className="grid gap-4 border-y border-border py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t('systemSections.newDeviceHint')}</p>
        <V1Button variant="primary" size="sm" aria-expanded={admitting} aria-controls="admit-device"
          onClick={() => setAdmitting(!admitting)}>
          <MonitorSmartphone aria-hidden="true" className="size-4" />{t('w3b.system.admit')}
        </V1Button>
      </div>
      {admitting && <div id="admit-device"><AdmitForm /></div>}
    </section>
    <DeviceManager />
    <BoundDesktopDevicesSection />
    <details key={marked} open={Boolean(marked && settingOwner(marked) === 'security')} className="border-t border-border pt-4">
      <summary className="cursor-pointer text-sm font-semibold">{t('systemSections.loginPolicy')}</summary>
      <PassphraseSetup />
      {error && <p role="alert">{humanizeDisplayPath(messageOf(error))}</p>}
      {data && <SettingList settings={data.settings.filter(item => settingOwner(item.key) === 'security')}
        groupOf={() => t('w3b.system.sessionPolicy')} />}
    </details>
  </div>;
}
