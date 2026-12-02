import { useId } from 'react';
import { Textarea } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';

export function IndependentReviewFields({ review, focus, owner, disabled, onReview, onFocus, onOwner }: {
  review: boolean;
  focus: string;
  owner: boolean;
  disabled?: boolean;
  onReview: (checked: boolean) => void;
  onFocus: (focus: string) => void;
  onOwner: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="grid gap-3">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="independent_review" checked={review} disabled={disabled} onChange={(event) => onReview(event.target.checked)} />
        {t('tsk.review.independent')}
      </label>
      {review ? <div className="grid gap-1.5">
        <label htmlFor={id} className="text-sm">{t('tsk.review.focus')}</label>
        <Textarea id={id} name="review_focus" rows={3} value={focus} disabled={disabled} onChange={(event) => onFocus(event.target.value)} />
      </div> : null}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="owner_accept_required" checked={owner} disabled={disabled} onChange={(event) => onOwner(event.target.checked)} />
        {t('tsk.reviewPolicy.owner')}
      </label>
    </div>
  );
}
