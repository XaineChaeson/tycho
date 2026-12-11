// Canonical Console v1.0 navigation destinations for the Ctrl+K command palette.
import { Activity, Bell, BookOpen, HardDriveDownload, Layers, ShieldCheck, CalendarClock, Wrench, Cpu, Inbox, Radio, Server, Settings, SlidersHorizontal, type LucideIcon } from 'lucide-react';
import { t } from '@shared/i18n.ts';
import type { MessageKey } from '@/lib/i18n';

export interface Place { to: string; readonly title: string; titleKey: MessageKey; icon: LucideIcon }

function place(to: string, titleKey: MessageKey, icon: LucideIcon): Place {
  return {
    to,
    titleKey,
    icon,
    get title() {
      return t(titleKey);
    },
  };
}

export const WORK_PLACES: readonly Place[] = [
  place('/dispatch', 'v1.shell.navDispatch', Activity),
  place('/inbox', 'v1.shell.navInbox', Inbox),
  place('/schedule', 'v1.shell.navSchedule', CalendarClock),
  place('/skills', 'nav.skills', Wrench),
  place('/wiki', 'v1.shell.navWiki', BookOpen),
  place('/compute', 'v1.shell.navCompute', Cpu),
  place('/system', 'v1.shell.navSystem', Settings),
];

export const SYSTEM_SECTIONS = [
  place('/system', 'v1b3.system.tabHealth', Activity),
  place('/system/channels', 'v1b3.system.tabChannels', Radio),
  place('/system/security', 'w3b.system.security', ShieldCheck),
  place('/system/notifications', 'systemNav.notifications', Bell),
  place('/system/maintenance', 'systemNav.maintenance', HardDriveDownload),
  place('/system/settings', 'v1b3.system.tabSettings', SlidersHorizontal),
];

export const SETUP_PLACES: readonly Place[] = [
  place('/compute?edit=slots', 'v1b3.compute.tabSlots', SlidersHorizontal),
  place('/compute?tab=machines', 'v1b3.compute.tabMachines', Server),
  place('/compute?tab=pools', 'v1b3.compute.tabPools', Layers),
  ...SYSTEM_SECTIONS.slice(1),
];

export const PLACES: readonly Place[] = [...WORK_PLACES, ...SETUP_PLACES];
