import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useI18n } from '@/lib/i18n';
import type { Project } from '@/lib/types';
import { Dialog, DialogContent } from './ui/dialog';
import { NewProjectForm } from './new-project-form';

export function NewProjectDialog({
  open,
  onOpenChange,
  title,
  description,
  onCreated,
  container,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  container?: HTMLElement | null;
  onCloseAutoFocus?: (event: Event) => void;
  onCreated?: (project: Project) => void;
}) {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const navigate = useNavigate();
  return (
    <Dialog open={open} onOpenChange={next => {if (!saving) onOpenChange(next);}}>
      {open ? (
        <DialogContent container={container} onCloseAutoFocus={onCloseAutoFocus} title={title ?? t('nav.newProject')} description={description ?? t('proj.new.description')}>
          <NewProjectForm saving={saving} setSaving={setSaving}
            onMade={(project) => {
              onOpenChange(false);
              if (onCreated) onCreated(project);
              else void navigate(`/agents/${encodeURIComponent(project.id)}/chat`);
            }}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
