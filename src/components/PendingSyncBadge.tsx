import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

// Marks an expense whose local write hasn't reached the server yet.
export function PendingSyncBadge() {
  const { t } = useTranslation();
  return (
    <span
      data-testid="pending-sync-badge"
      className="inline-flex items-center gap-1 ml-1.5 px-1.5 py-0.5 bg-brand-light text-accent-orange border-2 border-main-text rounded-full font-plus-jakarta font-bold text-[10px] leading-none whitespace-nowrap"
    >
      <RefreshCw className="w-2.5 h-2.5 stroke-[3]" />
      {t('offline.pending')}
    </span>
  );
}
