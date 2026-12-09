import { useSearchParams } from 'react-router';

export function useFileDeskUrl(project: string) {
  const [params] = useSearchParams();
  const lead = params.get('lead');
  return (filters: { file?: string; q?: string } = {}) => {
    const search = new URLSearchParams(filters);
    if (lead) search.set('lead', lead);
    return '/agents/' + encodeURIComponent(project) + '/files' + (search.size ? '?' + search : '');
  };
}
