import { useState, useEffect } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Helmet } from 'react-helmet-async';
import { Link2, CheckCircle2, AlertTriangle, Loader2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { firebaseService } from '../lib/firebaseService';
import { AppHeader } from '../components/AppHeader';
import { APP_NAME } from '../constants';

type BindStatus = 'loading' | 'success' | 'error';

export function LineBindPage() {
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const token = searchParams.get('token');

  const [status, setStatus] = useState<BindStatus>(() => (token ? 'loading' : 'error'));
  const [errorKey, setErrorKey] = useState<string>(() => (token ? '' : 'line_bind.error_missing_token'));

  useEffect(() => {
    document.title = `${t('line_bind.title')} - ${APP_NAME}`;
  }, [t]);

  useEffect(() => {
    if (!token || !user) return;
    let cancelled = false;

    const bind = async () => {
      try {
        const idToken = await user.getIdToken();
        await firebaseService.consumeLineBindToken(token, idToken);
        if (!cancelled) {
          setStatus('success');
        }
      } catch (err) {
        console.error('Failed to bind LINE bot account:', err);
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : '';
          if (msg === 'TOKEN_EXPIRED') {
            setErrorKey('line_bind.error_expired');
          } else if (msg === 'TOKEN_USED') {
            setErrorKey('line_bind.error_used');
          } else {
            setErrorKey('line_bind.error_invalid');
          }
          setStatus('error');
        }
      }
    };

    bind();
    return () => {
      cancelled = true;
    };
  }, [token, user]);

  const isZh = i18n.resolvedLanguage?.startsWith('zh');

  return (
    <div className="min-h-screen bg-page-bg text-main-text selection:bg-brand-light font-plus-jakarta flex flex-col pb-10">
      <Helmet>
        <title>{t('line_bind.title')} - {APP_NAME}</title>
      </Helmet>

      <AppHeader
        showProfile={false}
        currentMemberName={user?.displayName || user?.email || (isZh ? '使用者' : 'User')}
      />

      <main className="w-full max-w-md mx-auto p-5 py-8 space-y-6 flex-1 flex flex-col justify-start">
        <div className="stagger-item space-y-1 py-2 text-center" style={{ animationDelay: '0ms' }}>
          <div className="w-12 h-12 rounded-full bg-brand-light border-2 border-main-text flex items-center justify-center mx-auto mb-3 shadow-[2px_2px_0px_#1A1A2E]">
            <Link2 className="w-6 h-6 text-accent-orange stroke-[2.5]" />
          </div>
          <h1 className="text-2xl font-nunito font-black text-main-text tracking-tight">
            {t('line_bind.title')}
          </h1>
          <p className="text-xs text-gray-500 font-medium px-4">
            {t('line_bind.subtitle')}
          </p>
        </div>

        <div className="stagger-item bg-white rounded-[24px] border-3 border-main-text p-6 shadow-[4px_4px_0px_#1A1A2E] text-center space-y-4" style={{ animationDelay: '60ms' }}>
          {status === 'loading' && (
            <div className="py-6 flex flex-col items-center gap-3">
              <Loader2 className="w-8 h-8 animate-spin text-accent-orange" />
              <p className="text-sm font-bold text-main-text">{t('line_bind.binding')}</p>
            </div>
          )}

          {status === 'success' && (
            <div className="py-4 space-y-4">
              <div className="w-12 h-12 rounded-full bg-success-light border-2 border-main-text flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-7 h-7 text-success-green stroke-[2.5]" />
              </div>
              <div className="space-y-1.5">
                <h2 className="font-nunito font-black text-lg text-main-text">
                  {t('line_bind.success_title')}
                </h2>
                <p className="text-sm text-gray-600 font-medium">
                  {t('line_bind.success_desc')}
                </p>
              </div>
              <button
                onClick={() => navigate('/')}
                className="w-full py-3.5 bg-accent-orange text-white rounded-xl font-nunito font-black text-base border-2 border-main-text shadow-[3px_3px_0px_#1A1A2E] active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#1A1A2E] transition-all cursor-pointer"
              >
                {t('line_bind.go_home')}
              </button>
            </div>
          )}

          {status === 'error' && (
            <div className="py-4 space-y-4">
              <div className="w-12 h-12 rounded-full bg-red-50 border-2 border-main-text flex items-center justify-center mx-auto">
                <AlertTriangle className="w-7 h-7 text-red-500 stroke-[2.5]" />
              </div>
              <div className="space-y-1.5">
                <h2 className="font-nunito font-black text-lg text-main-text">
                  {t('line_bind.error_title')}
                </h2>
                <p className="text-sm text-gray-600 font-medium">
                  {t(errorKey)}
                </p>
              </div>
              <button
                onClick={() => navigate('/')}
                className="w-full py-3.5 bg-white text-main-text rounded-xl font-nunito font-black text-base border-2 border-main-text shadow-[3px_3px_0px_#1A1A2E] active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#1A1A2E] transition-all cursor-pointer"
              >
                {t('line_bind.go_home')}
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
