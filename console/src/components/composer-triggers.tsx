import { ChevronDown, ChevronRight, FileText, X } from 'lucide-react';
import { useState } from 'react';
import { t as translate } from '@shared/i18n.ts';
import { quotaUsedUp, usageLine } from '@shared/labels.ts';
import { formatFileSize } from '@/components/project-files';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { Account, AccountsAndMachines } from '@/lib/types';

export const LARGE_PASTE_THRESHOLD = 16 * 1024;

export function createPastedLogFile(text: string): File {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return new File([text], `pasted-log-${stamp}.txt`, { type: 'text/plain' });
}

export interface PastedSnippet {
  id: string;
  text: string;
  bytes: number;
  lines: number;
  preview: string;
}

export function createPastedSnippet(text: string): PastedSnippet {
  const bytes = new Blob([text]).size;
  const lineList = text.split(/\r?\n/);
  const preview = lineList.slice(0, 3).join('\n').slice(0, 180);
  return {
    id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text,
    bytes,
    lines: lineList.length,
    preview,
  };
}

export function formatTextWithSnippets(text: string, snippets: readonly PastedSnippet[]): string {
  const trimmed = text.trim();
  if (snippets.length === 0) return text;
  const blocks = snippets.map((snippet, index) => {
    const label = snippets.length > 1
      ? translate('proj.composer.pastedLabelIndexed', { index: index + 1 })
      : translate('proj.composer.pastedLabelSingle');
    const header = translate('proj.composer.pastedBlockHeader', {
      label,
      lines: snippet.lines,
      size: formatFileSize(snippet.bytes),
    });
    return `${header}\n\`\`\`\n${snippet.text}\n\`\`\``;
  });
  return trimmed ? `${trimmed}\n\n${blocks.join('\n\n')}` : blocks.join('\n\n');
}

export function PastedSnippetChips({
  snippets,
  disabled = false,
  onRemove,
}: {
  snippets: readonly PastedSnippet[];
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  const { t } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  if (snippets.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 border-b border-border/60 px-3 pt-2 pb-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {snippets.map((snippet, index) => {
          const open = expandedId === snippet.id;
          return (
            <div
              key={snippet.id}
              className="inline-flex max-w-full items-center gap-1 rounded-lg border border-border bg-muted/60 py-0.5 pr-1 pl-2 text-xs"
            >
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setExpandedId(open ? null : snippet.id)}
                className="inline-flex items-center gap-1 text-left text-foreground hover:text-primary"
              >
                {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                <FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="font-medium">
                  {snippets.length > 1
                    ? t('proj.composer.snippetTitleIndexed', { index: index + 1 })
                    : t('proj.composer.snippetTitle')}
                </span>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {t('proj.composer.snippetMeta', { lines: snippet.lines, size: formatFileSize(snippet.bytes) })}
                </span>
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('proj.composer.removeSnippetAria', { index: index + 1 })}
                className="size-5 rounded-md"
                disabled={disabled}
                onClick={() => onRemove(snippet.id)}
              >
                <X className="size-3" />
              </Button>
            </div>
          );
        })}
      </div>
      {expandedId ? (() => {
        const snippet = snippets.find((item) => item.id === expandedId);
        if (!snippet) return null;
        return (
          <pre className="max-h-36 overflow-auto rounded-md border border-border bg-code p-2 font-mono text-2xs leading-4 whitespace-pre-wrap text-muted-foreground">
            {snippet.text.slice(0, 2000)}
            {snippet.text.length > 2000 ? `\n${t('proj.composer.snippetTruncated')}` : ''}
          </pre>
        );
      })() : null}
    </div>
  );
}

export type ComposerTriggerKind = '$' | '@' | '/';

export interface DetectedTrigger {
  kind: ComposerTriggerKind;
  query: string;
  start: number;
  end: number;
}

export function detectComposerTrigger(text: string, caret: number): DetectedTrigger | null {
  const clamped = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, clamped);
  let start = clamped;
  while (start > 0 && !/\s/.test(before[start - 1]!)) {
    start -= 1;
  }
  const token = before.slice(start, clamped);
  if (token.length === 0) return null;
  const first = token[0];
  if (first !== '$' && first !== '@' && first !== '/') return null;
  return {
    kind: first,
    query: token.slice(1),
    start,
    end: clamped,
  };
}

export function replaceTriggerText(
  text: string,
  trigger: DetectedTrigger,
  insertion: string,
): { text: string; caret: number } {
  const head = text.slice(0, trigger.start);
  const tail = text.slice(trigger.end);
  const nextText = `${head}${insertion}${tail}`;
  return { text: nextText, caret: head.length + insertion.length };
}

function accountQuotaStatus(account: Account): string {
  const status = account.status;
  if (!status) return translate('proj.composer.quotaAvailable');
  if (status.rejected) return translate('proj.composer.quotaRelogin');
  if (status.rest) return translate('proj.composer.quotaResting');
  if (status.usage.length > 0) {
    const summary = status.usage.map((item) => usageLine(item)).join(' / ');
    return quotaUsedUp(status.usage) ? translate('proj.composer.quotaExhausted', { summary }) : summary;
  }
  return status.active_runs > 0
    ? translate('proj.composer.quotaRunning', { count: status.active_runs })
    : translate('proj.composer.quotaAvailable');
}

export function formatAccountUsageSummary(data: AccountsAndMachines | undefined): string {
  if (!data || data.accounts.length === 0) {
    return translate('proj.composer.usageEmpty');
  }
  const parts = data.accounts.map((account) => {
    const state = accountQuotaStatus(account);
    const queued = account.queued_tasks > 0 ? translate('proj.composer.usageQueuedPart', { count: account.queued_tasks }) : '';
    return translate('proj.composer.usageAccountPart', {
      name: account.name,
      executor: account.executor,
      state,
      queued,
    });
  });
  return translate('proj.composer.usageHeader', { summary: parts.join(translate('proj.composer.usageSep')) });
}
