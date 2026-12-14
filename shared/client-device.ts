// A registration is evidence about the sender. It grants no project or placement rights.
export interface DesktopClient {
  readonly install_id: string;
  readonly host_id: string;
  readonly name: string;
  readonly platform: string;
  readonly created_at: string;
  readonly last_seen_at: string | null;
  readonly execution_opt_in: boolean;
  readonly machine_uid: string | null;
  readonly node_id: string | null;
  readonly revoked_at: string | null;
}

export type VerifiedMessageOrigin =
  | { readonly kind: 'desktop'; readonly verified: true; readonly host_id: string;
      readonly install_id: string; readonly machine_uid: string | null; readonly node_id: string | null }
  | { readonly kind: 'web_browser' | 'channel'; readonly verified: true; readonly machine_uid: null };
export type ForwardedOrigin = VerifiedMessageOrigin | { readonly kind: 'mixed' | 'revoked_or_superseded' } | null;
