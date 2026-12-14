export type { DesktopClient, ForwardedOrigin } from '@shared/client-device.ts';

export interface PendingDevice {
  id: string;
  entry: 'inside' | 'outside';
  device: string;
  created_at: number;
  expires_at: number;
}
