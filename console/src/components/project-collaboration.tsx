// Project Collaboration tab (Project › Collaboration):
// - Authorized Domain Wiki vaults linked to this project
// - Intra-project task artifact contracts (producer -> consumer) with delivery, blocking, and bounded clarification
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, BookOpen, FileCheck2, MessageSquareWarning, Plus, Trash2 } from 'lucide-react';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { TASK_CONTRACT_STATUS_LABELS, type TaskContract } from '@shared/collaboration.ts';
import { Empty, Field, Mono, Note, Problem, Rows, SectionTitle } from '@/components/bits';
import { PageLead } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Confirm, Dialog, DialogContent, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { del, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { projectCollaborationQuery, tasksQuery } from '@/lib/queries';
import type { Task } from '@/lib/types';

const CONTRACT_TONE: Record<string, 'plain' | 'success' | 'waiting' | 'failed' | 'ended'> = {
  pending: 'plain',
  delivered: 'success',
  blocked: 'waiting',
  clarified: 'success',
  superseded: 'ended',
};

function CreateContractSheet({
  projectId,
  projectTasks,
  onCreated,
  onClose,
}: {
  projectId: string;
  projectTasks: readonly Task[];
  onCreated: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const producerIdField = useId();
  const consumerIdField = useId();
  const nameField = useId();
  const pathField = useId();

  const [producerTaskId, setProducerTaskId] = useState(projectTasks[0]?.id ?? '');
  const [consumerTaskId, setConsumerTaskId] = useState(projectTasks[1]?.id ?? '');
  const [contractName, setContractName] = useState('');
  const [artifactPath, setArtifactPath] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (!producerTaskId || !consumerTaskId || !contractName.trim() || !artifactPath.trim()) {
      setError(t('know.bits.missingFields', {
        fields: [
          ...(!producerTaskId ? [t('proj.collab.contractProducer')] : []),
          ...(!consumerTaskId ? [t('proj.collab.contractConsumer')] : []),
          ...(!contractName.trim() ? [t('proj.collab.contractName')] : []),
          ...(!artifactPath.trim() ? [t('proj.collab.contractPath')] : []),
        ].join(t('know.listSep')),
      }));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await post(`/api/projects/${encodeURIComponent(projectId)}/contracts`, {
        producer_task_id: producerTaskId,
        consumer_task_id: consumerTaskId,
        contract_name: contractName.trim(),
        artifact_path: artifactPath.trim(),
      });
      onCreated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <SheetContent
        title={t('proj.collab.contractCreateTitle')}
        footer={(
          <>
            <Button type="submit" form="create-contract-form" variant="primary" disabled={busy}>
              {t('proj.collab.contractCreateSubmit')}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
          </>
        )}
      >
        <form id="create-contract-form" noValidate onSubmit={(e) => void handleSubmit(e)} className="grid grid-cols-1 gap-4">
          <Field label={t('proj.collab.contractProducer')} htmlFor={producerIdField}>
            <Select id={producerIdField} wrapperClassName="flex" value={producerTaskId} disabled={busy} onChange={(e) => setProducerTaskId(e.target.value)}>
              {projectTasks.map((task) => <Option key={task.id} value={task.id}>{task.title}</Option>)}
            </Select>
          </Field>
          <Field label={t('proj.collab.contractConsumer')} htmlFor={consumerIdField}>
            <Select id={consumerIdField} wrapperClassName="flex" value={consumerTaskId} disabled={busy} onChange={(e) => setConsumerTaskId(e.target.value)}>
              {projectTasks.map((task) => <Option key={task.id} value={task.id}>{task.title}</Option>)}
            </Select>
          </Field>
          <Field label={t('proj.collab.contractName')} htmlFor={nameField}>
            <Input
              id={nameField}
              required
              aria-invalid={submitted && !contractName.trim() ? 'true' : 'false'}
              placeholder={t('proj.collab.contractNamePlaceholder')}
              value={contractName}
              disabled={busy}
              onChange={(e) => setContractName(e.target.value)}
            />
          </Field>
          <Field label={t('proj.collab.contractPath')} htmlFor={pathField}>
            <Input
              id={pathField}
              required
              aria-invalid={submitted && !artifactPath.trim() ? 'true' : 'false'}
              placeholder={t('proj.collab.contractPathPlaceholder')}
              value={artifactPath}
              disabled={busy}
              onChange={(e) => setArtifactPath(e.target.value)}
            />
          </Field>
          {error ? <Problem role="alert">{error}</Problem> : null}
        </form>
      </SheetContent>
    </Sheet>
  );
}

type ContractModal =
  | { kind: 'deliver'; contract: TaskContract }
  | { kind: 'block'; contract: TaskContract }
  | { kind: 'clarify'; contract: TaskContract; clarificationId: string }
  | null;

export function ProjectCollaboration({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data, isPending, error } = useQuery(projectCollaborationQuery(projectId));
  const { data: tasksData } = useQuery(tasksQuery);

  const [createContractOpen, setCreateContractOpen] = useState(false);
  const [deleteContractTarget, setDeleteContractTarget] = useState<TaskContract | null>(null);
  const [modal, setModal] = useState<ContractModal>(null);
  const [modalText, setModalText] = useState('');
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const projectTasks = useMemo(() => {
    const top = (tasksData?.tasks ?? []).filter((task) => task.project_id === projectId);
    const children = (tasksData?.children ?? []).filter((task) => task.project_id === projectId);
    return [...top, ...children];
  }, [tasksData, projectId]);
  const taskTitle = (id: string) => data?.task_titles?.[id] ?? projectTasks.find((task) => task.id === id)?.title ?? id.slice(0, 10);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: projectCollaborationQuery(projectId).queryKey });
  };

  async function handleDeleteContract(contract: TaskContract): Promise<void> {
    setModalBusy(true);
    setModalError(null);
    try {
      await del(`/api/projects/${encodeURIComponent(projectId)}/contracts/${encodeURIComponent(contract.id)}`);
      setDeleteContractTarget(null);
      refresh();
    } catch (err) {
      setModalError(messageOf(err));
    } finally {
      setModalBusy(false);
    }
  }

  async function submitContractModal(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!modal || !modalText.trim()) return;
    setModalBusy(true);
    setModalError(null);
    try {
      const base = `/api/projects/${encodeURIComponent(projectId)}/contracts/${encodeURIComponent(modal.contract.id)}`;
      if (modal.kind === 'deliver') {
        await post(`${base}/deliver`, { artifact_path: modal.contract.artifact_path, delivery_summary: modalText.trim() });
      } else if (modal.kind === 'block') {
        await post(`${base}/block`, { question: modalText.trim() });
      } else {
        await post(`${base}/clarify`, { clarification_id: modal.clarificationId, answer: modalText.trim() });
      }
      setModal(null);
      setModalText('');
      refresh();
    } catch (err) {
      setModalError(messageOf(err));
    } finally {
      setModalBusy(false);
    }
  }

  if (isPending) return <Note>{t('common.loading')}</Note>;
  if (error) return <Problem role="alert">{error.message}</Problem>;

  const wikiVaults = data?.wiki_vaults ?? [];
  const contracts = data?.contracts ?? [];

  return (
    <div className="grid grid-cols-1 gap-8">
      <PageLead className="mb-0">{t('proj.collab.lead')}</PageLead>

      <section aria-label={t('proj.collab.wikiTitle')} className="grid gap-2.5">
        <SectionTitle
          count={wikiVaults.length}
          action={<Link to="/wiki" className="text-xs text-link no-underline hover:underline">{t('proj.collab.wikiManageLink')}</Link>}
        >
          {t('proj.collab.wikiTitle')}
        </SectionTitle>
        <Note className="-mt-1 text-xs">{t('proj.collab.wikiHint')}</Note>
        {wikiVaults.length > 0 ? (
          <Rows>
            <ul className="divide-y divide-border">
              {wikiVaults.map((vault) => (
                <li key={vault.id} className="flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-xs">
                  <BookOpen className="size-4 text-muted-foreground" aria-hidden="true" />
                  <span className="text-sm font-semibold text-foreground">{vault.name}</span>
                  {vault.access_source === 'default_all' ? (
                    <Badge tone="plain">{t('know.wiki.accessDefaultAllBadge')}</Badge>
                  ) : (
                    <Badge tone={vault.grant.can_propose ? 'waiting' : 'plain'}>
                      {vault.grant.can_propose ? t('know.wiki.grantCanProposeBadge') : t('know.wiki.grantReadOnly')}
                    </Badge>
                  )}
                  {vault.effective_path_prefixes && vault.effective_path_prefixes.length > 0 ? (
                    <Mono className="text-[11px]">{vault.effective_path_prefixes.join(', ')}</Mono>
                  ) : null}
                  <span className="text-muted-foreground">{t('know.wiki.pagesCount', { count: vault.page_count })}</span>
                  {vault.effective_commit ? <Mono className="text-[11px]">{vault.effective_commit.slice(0, 8)}</Mono> : null}
                </li>
              ))}
            </ul>
          </Rows>
        ) : (
          <Note className="text-xs">{t('proj.collab.wikiEmpty')}</Note>
        )}
      </section>

      <section aria-label={t('proj.collab.contractsTitle')} className="grid gap-3">
        <SectionTitle
          count={contracts.length}
          action={(
            <Button type="button" size="sm" variant="primary" disabled={projectTasks.length < 2} onClick={() => setCreateContractOpen(true)}>
              <Plus className="size-3.5" aria-hidden="true" />
              {t('proj.collab.createContractBtn')}
            </Button>
          )}
        >
          {t('proj.collab.contractsTitle')}
        </SectionTitle>
        <Note className="-mt-1 text-xs">{t('proj.collab.contractsHint')}</Note>
        {projectTasks.length < 2 && contracts.length === 0 ? (
          <Note className="text-xs">{t('proj.collab.contractNeedTwoTasks')}</Note>
        ) : contracts.length === 0 ? (
          <Empty icon={<ArrowLeftRight />} title={t('proj.collab.noContracts')} />
        ) : (
          <Rows>
            <ul className="divide-y divide-border">
              {contracts.map((contract) => (
                <li key={contract.id} className="grid gap-2 px-3.5 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={CONTRACT_TONE[contract.status] ?? 'plain'}>
                      {TASK_CONTRACT_STATUS_LABELS[contract.status] ?? contract.status}
                    </Badge>
                    <span className="text-sm font-semibold text-foreground">{contract.contract_name}</span>
                    <Badge tone="plain">{t('proj.collab.contractVersionBadge', { version: contract.registered_version })}</Badge>
                    <Mono className="text-[11px]">{contract.artifact_path}</Mono>
                    <div className="ml-auto flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs"
                        onClick={() => { setModal({ kind: 'deliver', contract }); setModalText(''); setModalError(null); }}
                      >
                        <FileCheck2 className="size-3.5" aria-hidden="true" />
                        {t('proj.collab.contractDeliverBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs"
                        onClick={() => { setModal({ kind: 'block', contract }); setModalText(''); setModalError(null); }}
                      >
                        <MessageSquareWarning className="size-3.5" aria-hidden="true" />
                        {t('proj.collab.contractBlockBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        className="h-7 text-xs"
                        onClick={() => setDeleteContractTarget(contract)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        {t('proj.collab.contractDeleteBtn')}
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    <span>{`${t('proj.collab.contractProducer')}: `}</span>
                    <Link to={`/task/${encodeURIComponent(contract.producer_task_id)}`} className="font-medium text-foreground underline">
                      {taskTitle(contract.producer_task_id)}
                    </Link>
                    <span>→</span>
                    <span>{`${t('proj.collab.contractConsumer')}: `}</span>
                    <Link to={`/task/${encodeURIComponent(contract.consumer_task_id)}`} className="font-medium text-foreground underline">
                      {taskTitle(contract.consumer_task_id)}
                    </Link>
                  </div>
                  {contract.delivery_summary ? (
                    <p className="text-foreground wrap-anywhere">{contract.delivery_summary}</p>
                  ) : null}
                  {contract.clarifications.length > 0 ? (
                    <div className="grid gap-1.5 rounded-lg border border-border bg-surface/60 p-2.5">
                      <div className="font-semibold text-muted-foreground">
                        {t('proj.collab.contractClarifications', { count: contract.clarifications.length })}
                      </div>
                      {contract.clarifications.map((c) => (
                        <div key={c.id} className="grid gap-1 border-t border-border/60 pt-1.5 first:border-t-0 first:pt-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground wrap-anywhere">{`Q: ${c.question}`}</span>
                            <Mono className="text-[11px]">{`v${c.contract_version}`}</Mono>
                            {!c.answer ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                className="ml-auto h-6 px-2 text-xs"
                                onClick={() => { setModal({ kind: 'clarify', contract, clarificationId: c.id }); setModalText(''); setModalError(null); }}
                              >
                                {t('proj.collab.contractClarifyBtn')}
                              </Button>
                            ) : null}
                          </div>
                          {c.answer ? (
                            <p className="text-success-foreground wrap-anywhere">{`A: ${c.answer}`}</p>
                          ) : (
                            <span className="text-waiting-foreground">{t('proj.collab.contractUnanswered')}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </Rows>
        )}
      </section>

      {createContractOpen ? (
        <CreateContractSheet
          projectId={projectId}
          projectTasks={projectTasks}
          onCreated={() => {
            setCreateContractOpen(false);
            refresh();
          }}
          onClose={() => setCreateContractOpen(false)}
        />
      ) : null}

      <Dialog open={modal !== null} onOpenChange={(open) => { if (!open && !modalBusy) setModal(null); }}>
        <DialogContent
          title={
            modal?.kind === 'deliver'
              ? t('proj.collab.contractDeliverBtn')
              : modal?.kind === 'block'
                ? t('proj.collab.contractBlockBtn')
                : t('proj.collab.contractClarifyBtn')
          }
          footer={(
            <>
              <Button type="button" variant="ghost" disabled={modalBusy} onClick={() => setModal(null)}>{t('common.cancel')}</Button>
              <Button type="submit" form="contract-action-form" variant="primary" disabled={modalBusy || !modalText.trim()}>
                {t('common.confirm')}
              </Button>
            </>
          )}
        >
          <form id="contract-action-form" onSubmit={(e) => void submitContractModal(e)} className="grid gap-3">
            <Textarea
              rows={3}
              aria-label={
                modal?.kind === 'deliver'
                  ? t('proj.collab.contractDeliverSummary')
                  : modal?.kind === 'block'
                    ? t('proj.collab.contractQuestion')
                    : t('proj.collab.contractAnswer')
              }
              placeholder={
                modal?.kind === 'deliver'
                  ? t('proj.collab.contractDeliverSummaryPlaceholder')
                  : modal?.kind === 'block'
                    ? t('proj.collab.contractQuestionPlaceholder')
                    : t('proj.collab.contractAnswerPlaceholder')
              }
              value={modalText}
              disabled={modalBusy}
              onChange={(e) => setModalText(e.target.value)}
            />
            {modalError ? <Problem role="alert">{modalError}</Problem> : null}
          </form>
        </DialogContent>
      </Dialog>

      <Confirm
        open={deleteContractTarget !== null}
        title={deleteContractTarget ? t('proj.collab.contractDeleteConfirmTitle', { name: deleteContractTarget.contract_name }) : ''}
        description={t('proj.collab.contractDeleteConfirmDesc')}
        confirm={t('common.delete')}
        danger
        busy={modalBusy}
        error={deleteContractTarget ? modalError : null}
        onConfirm={() => { if (deleteContractTarget) void handleDeleteContract(deleteContractTarget); }}
        onCancel={() => { setDeleteContractTarget(null); setModalError(null); }}
      />
    </div>
  );
}
