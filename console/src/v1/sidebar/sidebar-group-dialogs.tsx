// Dialogs for creating, renaming, and safely dissolving sidebar groups without deleting agents.
import { useEffect, useId, useState } from 'react';
import { MAX_CATEGORY_LENGTH } from '@shared/agent-identity.ts';
import { Dialog, DialogActions, DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/bits';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { SidebarProject } from '@/lib/queries';
import { focusInvoker } from '../use-navigation-drawer';
import { V1Button, V1ConfirmDialog } from '../primitives.tsx';

export type SidebarGroupDialogState =
  | { kind: 'create'; trigger: HTMLElement }
  | { kind: 'create-and-assign'; agent: SidebarProject }
  | { kind: 'rename'; from: string };

export function SidebarGroupNameDialog({
  state,
  existingCategories,
  container,
  onClose,
  onCreateGroup,
  onAssignNewGroup,
  onRenameGroup,
}: {
  state: SidebarGroupDialogState | null;
  existingCategories: readonly string[];
  container?: HTMLElement | null;
  onClose: () => void;
  onCreateGroup: (name: string) => Promise<void>;
  onAssignNewGroup: (agent: SidebarProject, category: string) => Promise<void>;
  onRenameGroup: (from: string, to: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const inputId = useId();
  const listId = useId();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setValue(state.kind === 'rename' ? state.from : '');
    setError(null);
    setBusy(false);
  }, [state]);

  async function submit(): Promise<void> {
    if (!state || busy) return;
    const trimmed = value.trim();
    if (!trimmed) {
      setError(t('v1.sidebar.errGroupEmpty'));
      return;
    }
    if (state.kind === 'rename' && trimmed === state.from) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (state.kind === 'create') {
        await onCreateGroup(trimmed);
      } else if (state.kind === 'create-and-assign') {
        await onAssignNewGroup(state.agent, trimmed);
      } else {
        await onRenameGroup(state.from, trimmed);
      }
      onClose();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  }

  const title = !state
    ? ''
    : state.kind === 'rename'
      ? t('v1.sidebar.renameGroup')
      : state.kind === 'create-and-assign'
        ? t('nav.newCategoryTitle')
        : t('v1.sidebar.newGroup');

  const description = !state
    ? undefined
    : state.kind === 'rename'
      ? t('v1.sidebar.renameGroupDesc', { name: state.from })
      : state.kind === 'create-and-assign'
        ? t('nav.newCategoryDesc', { name: state.agent.name })
        : t('v1.sidebar.newGroupDesc');

  const submitLabel = !state
    ? ''
    : state.kind === 'rename'
      ? t('common.save')
      : t('v1.sidebar.createGroupBtn');

  return (
    <Dialog open={state !== null} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      {state ? (
        <DialogContent
          container={container}
          onCloseAutoFocus={event => {
            if (state.kind === 'create') {
              event.preventDefault();
              focusInvoker(state.trigger, t('v1.shell.openNav'));
            }
          }}
          title={title}
          description={description}
          className="max-w-[380px]"
        >
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Field label={t('v1.sidebar.groupNameLabel')} htmlFor={inputId}>
              <Input
                id={inputId}
                autoFocus
                autoComplete="off"
                maxLength={MAX_CATEGORY_LENGTH}
                list={state.kind === 'create-and-assign' && existingCategories.length > 0 ? listId : undefined}
                placeholder={t('v1.sidebar.groupNamePlaceholder')}
                value={value}
                disabled={busy}
                onChange={(event) => { setError(null); setValue(event.target.value); }}
              />
              {state.kind === 'create-and-assign' && existingCategories.length > 0 ? (
                <datalist id={listId}>
                  {existingCategories.map((cat) => <option key={cat} value={cat} />)}
                </datalist>
              ) : null}
            </Field>
            {error ? <p role="alert" className="text-xs text-[var(--state-failed)]">{error}</p> : null}
            <DialogActions>
              <V1Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onClose}>
                {t('common.cancel')}
              </V1Button>
              <V1Button type="submit" size="sm" variant="primary" disabled={busy || !value.trim()}>
                {busy ? t('common.saving') : submitLabel}
              </V1Button>
            </DialogActions>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

export function DissolveGroupDialog({
  target,
  onClose,
  onConfirmDissolve,
}: {
  target: { category: string; count: number } | null;
  onClose: () => void;
  onConfirmDissolve: (category: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBusy(false);
    setError(null);
  }, [target]);

  async function confirm(): Promise<void> {
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirmDissolve(target.category);
      onClose();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  }

  return (
    <V1ConfirmDialog
      open={target !== null}
      title={target ? t('v1.sidebar.deleteGroupTitle', { name: target.category }) : ''}
      description={
        target
          ? target.count > 0
            ? t('v1.sidebar.deleteGroupDesc', { count: target.count })
            : t('v1.sidebar.deleteGroupEmptyDesc', { name: target.category })
          : ''
      }
      confirmLabel={t('v1.sidebar.deleteGroupConfirm')}
      busy={busy}
      error={error}
      onConfirm={confirm}
      onClose={onClose}
    />
  );
}
