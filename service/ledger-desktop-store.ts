import type { DesktopClient } from '../shared/client-device.ts';
import type { Db } from './db.ts';

export function desktopStore(db: Db) {
  return {
    get(hostId: string, installId: string): DesktopClient | undefined {
      const row = db.get<Omit<DesktopClient,'execution_opt_in'> & { execution_opt_in: number }>(
        `SELECT host_id,install_id,name,platform,created_at,last_seen_at,execution_opt_in,machine_uid,node_id,revoked_at
         FROM desktop_client WHERE host_id=? AND install_id=?`, hostId, installId);
      return row && { ...row, execution_opt_in: row.execution_opt_in === 1 };
    },
  };
}
