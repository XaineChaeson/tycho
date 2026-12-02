import { useId } from 'react';
import { REVIEW_POLICIES, type ReviewPolicy } from '@shared/review.ts';
import { useI18n } from '@/lib/i18n';
import { Option, Select } from '@/components/ui/select';

export function ReviewPolicyFields({
  policy, owner, disabled, onPolicy, onOwner,
}: {
  policy: ReviewPolicy | '';
  owner: boolean;
  disabled?: boolean;
  onPolicy: (value: ReviewPolicy | '') => void;
  onOwner: (value: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
      <div className="grid min-w-0 gap-1">
        <label htmlFor={id} className="text-xs text-muted-foreground">{t('tsk.reviewPolicy.label')}</label>
        <Select id={id} name="review_policy" value={policy} disabled={disabled} onChange={(event) => onPolicy(event.target.value as ReviewPolicy | '')}>
          <Option value="">{t('tsk.reviewPolicy.inherit')}</Option>
          {REVIEW_POLICIES.map((value) => <Option key={value} value={value}>{t(`tsk.reviewPolicy.${value}`)}</Option>)}
        </Select>
      </div>
      <label className="flex min-h-8 items-center gap-2 text-xs">
        <input name="owner_accept_required" type="checkbox" checked={owner} disabled={disabled} onChange={(event) => onOwner(event.target.checked)} />
        {t('tsk.reviewPolicy.owner')}
      </label>
    </div>
  );
}
