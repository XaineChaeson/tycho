import { useState, type ComponentProps } from 'react';
import { LoginEditor } from './login-form';
import { Button } from './ui/button';
import { useI18n } from '@/lib/i18n';

export function AuthorizedLogin({ onDefault, ...props }: ComponentProps<typeof LoginEditor> & { onDefault(): void }) {
  const { t } = useI18n();
  const [custom, setCustom] = useState(false);
  return <div className="grid gap-3">
    <details open={custom} onToggle={e => setCustom(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm">{t('w3b.compute.overrides')}</summary>
      {custom && <LoginEditor {...props} />}
    </details>
    {!custom && <Button variant="primary" disabled={props.busy || props.saving} onClick={onDefault}>{t('w3b.compute.defaultAdd')}</Button>}
  </div>;
}
