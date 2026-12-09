import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useFileReferenceTarget, type FileReferenceSource } from '@/components/file-reference-action';

export function FileReferenceHandoff({ project, ready }: { project: string; ready: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const target = useFileReferenceTarget();
  const taken = useRef<string | null>(null);
  useEffect(() => {
    const state = location.state as { referenceProject?: string; referenceSource?: FileReferenceSource } | null;
    if (!ready || !target || taken.current === location.key || state?.referenceProject !== project || !state.referenceSource) return;
    taken.current = location.key;
    void navigate(location.pathname + location.search, { replace: true, state: null });
    void target.attach(state.referenceSource);
  }, [location, navigate, project, ready, target]);
  return null;
}
