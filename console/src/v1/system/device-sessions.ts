import { api } from '@/lib/api';
import { PAGE, POLL_MS } from '@/lib/queries';

export interface ConsoleDevice {
  id: string;
  device: string;
  entry: 'inside' | 'outside';
  method: 'link' | 'device' | 'wecom' | 'weixin' | 'passphrase' | (string & {}) | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
}

interface Devices {
  sessions: ConsoleDevice[];
  session_days: number;
  temporary_ms: number;
}

export const SESSIONS = '/api/console-sessions';
export const deviceSessionsQuery = {
  queryKey: [PAGE, 'console-sessions'],
  queryFn: () => api<Devices>(SESSIONS),
  refetchInterval: POLL_MS,
};
