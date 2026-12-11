// Keep credentials in uncontrolled inputs until the owner's submit. They never enter query mutations.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { ActionCardKind } from '@shared/config-parity.ts';
import { settingsQuery } from '@/lib/queries';
import { useActionCardCopy } from './action-card-copy';

import { form, control, label, type FormProps, type ActionCardRenderer } from './action-card-fields';
import { AccountForm } from './action-card-account';
import { AdmitForm, PoolCreateForm, RotateForm, SecretForm, SessionForm } from './action-card-direct';
import { DeleteForm, IsolationForm } from './action-card-risk';
import { ConnectionFlow, NativeFlow } from './action-card-flow';

function PassphraseForm({submit}: FormProps) {
  const copy = useActionCardCopy();
  const [op, setOp] = useState('set');
  return <form className={form} onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    submit(op === 'clear' ? {op} : {op, passphrase:data.get('passphrase')});
  }}>
    <label className={label}>{copy('passphraseAction')}<select className={control} value={op} onChange={e => setOp(e.target.value)}>
      <option value="set">{copy('setPassphrase')}</option><option value="clear">{copy('clearPassphrase')}</option>
    </select></label>
    {op === 'set' && <label className={label}>{copy('newPassphrase')}
      <input className={control} type="password" name="passphrase" autoComplete="new-password" required/></label>}
    <button type="submit">{copy(op === 'set' ? 'setPassphrase' : 'clearPassphrase')}</button>
  </form>;
}

function SecuritySettingForm({card, submit}: FormProps) {
  const copy = useActionCardCopy();
  const settings = useQuery(settingsQuery);
  const target = typeof card.params.key === 'string' ? card.params.key : '';
  const [key, setKey] = useState(target);
  const setting = settings.data?.settings.find(s => s.key === key);
  return <form className={form} onSubmit={event => {
    event.preventDefault();
    if (!setting) return;
    const raw = new FormData(event.currentTarget).get('value');
    const value = typeof setting.value === 'number' ? Number(raw) : typeof setting.value === 'boolean' ? raw === 'true' : raw;
    submit({key, value});
  }}>
    <label className={label}>{copy('setting')}<select className={control} value={key} required disabled={!!target} onChange={e => setKey(e.target.value)}>
      <option value="">{copy('chooseSetting')}</option>
      {settings.data?.settings.filter(s => !target || s.key === target).map(s => <option key={s.key} value={s.key}>{s.title}</option>)}
    </select></label>
    {setting && <label key={key} className={label}>{copy('newValue')}
      {typeof setting.value === 'boolean' || setting.choices ? <select name="value" className={control} defaultValue={String(setting.value)}>
        {setting.choices ? setting.choices.map(v => <option key={v}>{v}</option>) :
          <><option value="true">{copy('enabled')}</option><option value="false">{copy('disabled')}</option></>}
      </select> : <input name="value" className={control} type={typeof setting.value === 'number' ? 'number' : 'text'} defaultValue={String(setting.value)}/>}
      <span className="text-xs text-[var(--fg-secondary)]">{setting.help}</span></label>}
    {settings.error && <p role="alert">{copy('loadFailed')}</p>}
    <button type="submit" disabled={!setting}>{copy('saveSetting')}</button>
  </form>;
}

export const ACTION_CARD_RENDERERS: Record<ActionCardKind, ActionCardRenderer> = {
  account_credential_rotate: SecretForm,
  wecom_secret_set: SecretForm,
  admit_device_or_machine: AdmitForm,
  manage_console_sessions: SessionForm,
  pool_create_with_token: PoolCreateForm,
  pool_token_manage: RotateForm,
  inbound_key_rotate: RotateForm,
  machine_isolation_trust: IsolationForm,
  destructive_delete: DeleteForm,
  oauth_login_claude: NativeFlow,
  oauth_login_codex: NativeFlow,
  machine_executor_sign_in: NativeFlow,
  weixin_auth: ConnectionFlow,
  github_auth: ConnectionFlow,
  security_setting_change: SecuritySettingForm,
  passphrase_manage: PassphraseForm,
  account_create_api_key: AccountForm,
};
