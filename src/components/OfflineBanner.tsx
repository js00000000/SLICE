import { useEffect, useRef } from 'react';
import { WifiOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

// Slim strip shown under the app header while the device is offline. Expenses
// added/edited/deleted offline are queued by Firestore and sync on reconnect.
export function OfflineBanner() {
  const { t } = useTranslation();
  const isOnline = useOnlineStatus();
  const wasOfflineRef = useRef(!isOnline);

  useEffect(() => {
    if (!isOnline) {
      wasOfflineRef.current = true;
      toast.dismiss('back-online');
    } else if (wasOfflineRef.current) {
      wasOfflineRef.current = false;
      toast.success(t('offline.back_online'), { id: 'back-online' });
    }
  }, [isOnline, t]);

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="offline-banner"
      className="border-t-2 border-main-text bg-brand-light px-4 py-2"
    >
      <div className="max-w-md mx-auto flex items-center justify-center gap-2 text-main-text">
        <WifiOff className="w-4 h-4 shrink-0 text-accent-orange stroke-[2.5]" />
        <span className="font-plus-jakarta font-bold text-xs leading-snug">
          {t('offline.banner')}
        </span>
      </div>
    </div>
  );
}
