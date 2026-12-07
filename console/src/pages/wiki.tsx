// The knowledge base (Wiki): the Git-backed pages every project reads, written straight through,
// with the change log that shows what landed and one revert per entry. It is a place of its own,
// told apart from the skills page; the vault, page and commit an address names are read from the
// query so a message's badge, or a refresh on it, lands on that version of that page.
import { useSearchParams } from 'react-router';
import { PageBar, PageBody, PageLead } from '@/components/page';
import { WikiWorkspace } from '@/components/wiki-workspace';
import { useI18n } from '@/lib/i18n';

export function WikiPage() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const vaultId = params.get('vault');
  const pageId = params.get('page');
  const commit = params.get('commit');
  return (
    <>
      <PageBar title={t('nav.wiki')} />
      <PageBody width="full">
        <PageLead>{t('know.wiki.pageLead')}</PageLead>
        <WikiWorkspace vaultId={vaultId} pageId={pageId} commit={commit} />
      </PageBody>
    </>
  );
}
