// A Wiki vault's write governance: which directories commit straight away and which wait for the
// owner (service/wiki.ts `pathPolicy` — the longest matching prefix wins, the default covers the
// rest). Under it, the changes that were committed by those rules, newest first, each one revertible
// with a single click (`POST /api/wiki/vaults/:id/revert`).
import { Plus, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { WIKI_WRITE_POLICY_LABELS, type WikiProposal, type WikiWritePolicy } from '@shared/wiki.ts';
import { Empty, Mono, Note, Problem, Rows, Time } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Confirm } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { messageOf, patch, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { WikiVaultSummary } from '@/lib/types';
import { cn } from '@/lib/utils';

interface PolicyRule {
  prefix: string;
  policy: WikiWritePolicy;
}

// How many of a vault's committed changes the stream shows. Enough to see what has been moving,
// bounded so one vault with years of history does not become one page.
const CHANGE_STREAM_LIMIT = 30;

const POLICY_OPTIONS: readonly { value: WikiWritePolicy; label: string }[] = [
  { value: 'propose', label: WIKI_WRITE_POLICY_LABELS.propose },
  { value: 'auto_commit', label: WIKI_WRITE_POLICY_LABELS.auto_commit },
];

function ruleKeyOf(rule: PolicyRule, index: number): string {
  return `${index}:${rule.prefix}`;
}

export function VaultPolicyPanel({
  vault,
  proposals,
  onChanged,
  onNotice,
}: {
  vault: WikiVaultSummary;
  proposals: readonly WikiProposal[];
  onChanged: () => void;
  onNotice: (message: string) => void;
}) {
  const { t } = useI18n();
  const [defaultPolicy, setDefaultPolicy] = useState<WikiWritePolicy>(vault.defaultWritePolicy ?? 'propose');
  const [rules, setRules] = useState<PolicyRule[]>(vault.writeRules ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reverting, setReverting] = useState<WikiProposal | null>(null);
  const [revertBusy, setRevertBusy] = useState(false);
  const [revertError, setRevertError] = useState<string | null>(null);

  useEffect(() => {
    setDefaultPolicy(vault.defaultWritePolicy ?? 'propose');
    setRules(vault.writeRules ?? []);
    setError(null);
  }, [vault.id, vault.defaultWritePolicy, vault.writeRules]);

  // One rule per prefix: two rows naming the same directory would leave which one wins to the
  // length of the string, which is not something the owner can see.
  const duplicated = useMemo(() => {
    const seen = new Set<string>();
    for (const rule of rules) {
      const prefix = rule.prefix.trim();
      if (prefix === '') continue;
      if (seen.has(prefix)) return true;
      seen.add(prefix);
    }
    return false;
  }, [rules]);
  const blank = rules.some((rule) => rule.prefix.trim() === '');
  const dirty = defaultPolicy !== (vault.defaultWritePolicy ?? 'propose')
    || JSON.stringify(rules) !== JSON.stringify(vault.writeRules ?? []);

  const committed = useMemo(
    () => proposals
      .filter((proposal) => proposal.status === 'applied' && proposal.applied_commit !== null)
      .sort((a, b) => (b.decided_at ?? b.created_at).localeCompare(a.decided_at ?? a.created_at))
      .slice(0, CHANGE_STREAM_LIMIT),
    [proposals],
  );

  function updateRule(index: number, next: Partial<PolicyRule>): void {
    setRules((current) => current.map((rule, at) => (at === index ? { ...rule, ...next } : rule)));
    setError(null);
  }

  async function savePolicy(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (blank || duplicated) return;
    setBusy(true);
    setError(null);
    try {
      await patch(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`, {
        defaultWritePolicy: defaultPolicy,
        writeRules: rules.map((rule) => ({ prefix: rule.prefix.trim(), policy: rule.policy })),
      });
      onNotice(t('know.wiki.policySavedNotice'));
      onChanged();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function revert(): Promise<void> {
    if (!reverting?.applied_commit) return;
    setRevertBusy(true);
    setRevertError(null);
    try {
      await post(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/revert`, { commit: reverting.applied_commit });
      onNotice(t('know.wiki.changeRevertedNotice', { commit: reverting.applied_commit.slice(0, 8) }));
      setReverting(null);
      onChanged();
    } catch (err) {
      setRevertError(messageOf(err));
    } finally {
      setRevertBusy(false);
    }
  }

  return (
    <div className="grid max-w-4xl gap-8 p-5 sm:p-6">
      <section aria-label={t('know.wiki.policyTitle')} className="grid gap-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.policyTitle')}</h3>
          <Note className="mt-0.5 text-xs">{t('know.wiki.policyDesc')}</Note>
        </div>

        <form onSubmit={(e) => void savePolicy(e)} className="grid gap-4 rounded-lg border border-border bg-raised/35 p-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="text-xs text-muted-foreground">{t('know.wiki.policyDefaultLabel')}</span>
            <Segmented
              label={t('know.wiki.policyDefaultLabel')}
              value={defaultPolicy}
              options={POLICY_OPTIONS}
              disabled={busy}
              onChange={(value) => { setDefaultPolicy(value); setError(null); }}
            />
            <Badge tone={defaultPolicy === 'auto_commit' ? 'running' : 'plain'}>
              {defaultPolicy === 'auto_commit' ? t('know.wiki.policyAutoWarn') : t('know.wiki.policyProposeNote')}
            </Badge>
          </div>

          <div className="grid gap-2 border-t border-border/70 pt-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-foreground">{t('know.wiki.policyRulesTitle')}</span>
              <Note className="text-xs">{t('know.wiki.policyRulesHint')}</Note>
            </div>
            {rules.length === 0 ? (
              <Note className="text-xs">{t('know.wiki.policyRulesEmpty')}</Note>
            ) : (
              <ul className="grid gap-2">
                {rules.map((rule, index) => (
                  <li key={ruleKeyOf(rule, index)} className="flex flex-wrap items-center gap-2">
                    <Input
                      aria-label={t('know.wiki.policyRulePrefixAria', { index: index + 1 })}
                      placeholder={t('know.wiki.policyRulePrefixPlaceholder')}
                      value={rule.prefix}
                      disabled={busy}
                      onChange={(event) => updateRule(index, { prefix: event.target.value })}
                      className="h-8 max-w-xs font-mono text-xs"
                    />
                    <Segmented
                      label={t('know.wiki.policyRulePolicyAria', { index: index + 1 })}
                      value={rule.policy}
                      options={POLICY_OPTIONS}
                      disabled={busy}
                      onChange={(value) => updateRule(index, { policy: value })}
                    />
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('know.wiki.policyRuleRemove', { prefix: rule.prefix || t('know.wiki.policyRuleUntitled') })}
                      disabled={busy}
                      onClick={() => { setRules((current) => current.filter((_, at) => at !== index)); setError(null); }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => { setRules((current) => [...current, { prefix: '', policy: defaultPolicy }]); setError(null); }}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {t('know.wiki.policyRuleAdd')}
              </Button>
            </div>
            {blank ? <Note className="text-xs text-waiting-foreground">{t('know.wiki.policyBlankRule')}</Note> : null}
            {duplicated ? <Note className="text-xs text-waiting-foreground">{t('know.wiki.policyDuplicateRule')}</Note> : null}
          </div>

          <div className="flex items-center justify-end">
            <Button type="submit" size="sm" variant="primary" disabled={busy || !dirty || blank || duplicated}>
              {busy ? t('know.saving') : t('know.wiki.policySaveBtn')}
            </Button>
          </div>
          {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
        </form>
      </section>

      <section aria-label={t('know.wiki.changesTitle')} className="grid gap-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.changesTitle')}</h3>
          <Note className="mt-0.5 text-xs">{t('know.wiki.changesDesc')}</Note>
        </div>
        {committed.length === 0 ? (
          <Empty title={t('know.wiki.changesEmpty')} />
        ) : (
          <Rows>
            <ul className="divide-y divide-border">
              {committed.map((proposal) => (
                <li key={proposal.id} className="grid gap-1.5 px-3.5 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="success">{t('know.wiki.changeAppliedBadge')}</Badge>
                    <span className="min-w-0 flex-1 text-sm font-medium text-foreground wrap-anywhere">{proposal.title}</span>
                    <Mono className="text-[11px] text-muted-foreground">{proposal.path}</Mono>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <span>{t('know.wiki.changeCommit')}</span>
                      <Mono className="text-[11px]">{(proposal.applied_commit ?? '').slice(0, 8)}</Mono>
                    </span>
                    <span>{proposal.proposed_by}</span>
                    <span>
                      {t('know.wiki.changeCommittedPrefix')}
                      <Time at={proposal.decided_at} />
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="ml-auto h-7 text-xs"
                      onClick={() => { setRevertError(null); setReverting(proposal); }}
                    >
                      <Undo2 className="size-3.5" aria-hidden="true" />
                      {t('know.wiki.changeRevertBtn')}
                    </Button>
                  </div>
                  {proposal.rationale ? (
                    <p className="text-muted-foreground wrap-anywhere">{proposal.rationale}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </Rows>
        )}
        {committed.length === CHANGE_STREAM_LIMIT ? (
          <Note className={cn('text-xs')}>{t('know.wiki.changesTruncated', { limit: CHANGE_STREAM_LIMIT })}</Note>
        ) : null}
      </section>

      <Confirm
        open={reverting !== null}
        title={reverting ? t('know.wiki.changeRevertConfirmTitle', { commit: (reverting.applied_commit ?? '').slice(0, 8), title: reverting.title }) : ''}
        description={t('know.wiki.changeRevertConfirmDesc')}
        confirm={t('know.wiki.changeRevertConfirmBtn')}
        danger
        busy={revertBusy}
        error={reverting ? revertError : null}
        onConfirm={() => void revert()}
        onCancel={() => { setReverting(null); setRevertError(null); }}
      />
    </div>
  );
}
