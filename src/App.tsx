import { useEffect, useState, useRef } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { doc, getDoc } from 'firebase/firestore';
import { db } from './lib/firebase';
import { firebaseService } from './lib/firebaseService';
import { LoadingView } from './components/LoadingView';
import { AppSkeleton } from './components/AppSkeleton';
import { LoginView } from './components/LoginView';
import { AuthGuard } from './components/ProtectedRoute';
import { APP_NAME } from './constants';

// Import Pages
import { GroupSelectionPage } from './pages/GroupSelectionPage';
import { MemberSelectionPage } from './pages/MemberSelectionPage';
import { DashboardPage } from './pages/DashboardPage';
import { ExpensesPage } from './pages/ExpensesPage';
import { SettlementsPage } from './pages/SettlementsPage';
import { GroupManagementPage } from './pages/GroupManagementPage';
import { JoinGroupPage } from './pages/JoinGroupPage';
import { LandingPage } from './pages/LandingPage';
import { LegalPage } from './pages/LegalPage';
import { ComparePage } from './pages/ComparePage';
import { AboutPage } from './pages/AboutPage';
import { GuidePage } from './pages/GuidePage';
import { GroupBindPage } from './pages/GroupBindPage';
import { LineBindPage } from './pages/LineBindPage';
import { LineExpensePage } from './pages/LineExpensePage';
import { COMPARE_SLUGS } from './data/compareData';
import { GUIDE_SLUGS } from './data/guideData';

// Parse a known /compare/:slug route to its slug, or null. Unknown competitors
// fall through to the SPA's not-found handling (redirect to "/").
const getCompareSlug = (pathname: string): string | null => {
  const m = pathname.match(/^\/compare\/([^/]+)\/?$/);
  return m && COMPARE_SLUGS.includes(m[1]) ? m[1] : null;
};

// Parse a known /guide/:slug route to its slug, or null. Unknown scenarios fall
// through to the SPA's not-found handling (redirect to "/").
const getGuideSlug = (pathname: string): string | null => {
  const m = pathname.match(/^\/guide\/([^/]+)\/?$/);
  return m && GUIDE_SLUGS.includes(m[1]) ? m[1] : null;
};

// Import Hooks
import { useAuth } from './contexts/AuthContext';
import { useGroup } from './contexts/GroupContext';
import { isWebview } from './utils/webview';
import { WebviewWarningModal } from './components/WebviewWarningModal';
import { InstallPrompt } from './components/InstallPrompt';

const isValidRoute = (pathname: string): boolean => {
  if (pathname === '/' || pathname === '') return true;
  if (pathname === '/privacy' || pathname === '/terms') return true;
  if (pathname === '/group-bind') return true;
  if (pathname === '/line-bind') return true;
  if (pathname === '/line-expense') return true;
  if (getCompareSlug(pathname)) return true;
  if (pathname === '/about') return true;
  if (getGuideSlug(pathname)) return true;
  if (/^\/join\/[^/]+\/?$/.test(pathname)) return true;
  if (/^\/group\/[^/]+\/?$/.test(pathname)) return true;
  if (/^\/group\/[^/]+\/expenses\/?$/.test(pathname)) return true;
  if (/^\/group\/[^/]+\/settlements\/?$/.test(pathname)) return true;
  if (/^\/group\/[^/]+\/members\/?$/.test(pathname)) return true;
  return false;
};

export default function App() {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const {
    user, authLoading, googleLoading, lineLoading, guestLoading, isSoftLoggedOut,
    handleGoogleLogin, handleLineLogin, handleGuestLogin, handleQuickStart
  } = useAuth();
  const { currentMemberId, currentMember, isLoading } = useGroup();

  const [invalidUrlGroup, setInvalidUrlGroup] = useState<string | null>(null);
  const [checkingUrlGroup, setCheckingUrlGroup] = useState(false);
  const [showWebviewModal, setShowWebviewModal] = useState(false);

  // Latest auth snapshot, read inside the async existence check below so it can
  // bail out if the user signed in (e.g. anonymously) while the check was in
  // flight — otherwise a stale resolve could fire a "group not found" toast
  // even though the join is succeeding.
  const authStateRef = useRef({ user, isSoftLoggedOut, guestLoading, googleLoading, lineLoading });
  useEffect(() => {
    authStateRef.current = { user, isSoftLoggedOut, guestLoading, googleLoading, lineLoading };
  });

  useEffect(() => {
    if (isWebview()) {
      const isDismissed = sessionStorage.getItem('webview-warning-dismissed') === 'true';
      // Syncing from external state (UA + sessionStorage) on mount.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setShowWebviewModal(!isDismissed);
    }
  }, []);

  // Check if a group exists before letting unauthenticated users stay on protected URLs.
  // For /join/:joinId we resolve the public join token. For /group/:groupId we still
  // do an existence check (the in-app membership gate lives in GroupContext).
  useEffect(() => {
    // Wait until auth state is known. Otherwise we may start the check as an
    // anonymous user, then have the effect re-run when auth completes — the
    // early-return path below would leave `checkingUrlGroup` stuck at true.
    if (authLoading) return;

    // These synchronous updates reset the loading/validation state that this
    // effect owns before kicking off the async existence check below.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (user && !isSoftLoggedOut) {
      setInvalidUrlGroup(null);
      setCheckingUrlGroup(false);
      return;
    }

    const joinMatch = location.pathname.match(/^\/join\/([^/]+)/);
    const groupMatch = location.pathname.match(/^\/group\/([^/]+)/);
    const urlToken = joinMatch ? joinMatch[1] : groupMatch ? groupMatch[1] : null;

    if (!urlToken) {
      setInvalidUrlGroup(null);
      setCheckingUrlGroup(false);
      return;
    }

    let isMounted = true;
    setCheckingUrlGroup(true);
    /* eslint-enable react-hooks/set-state-in-effect */

    const checkGroup = async () => {
      try {
        let exists = false;
        if (joinMatch) {
          const resolvedGroupId = await firebaseService.resolveJoinId(urlToken);
          exists = resolvedGroupId !== null;
        } else {
          const docSnap = await getDoc(doc(db, 'groups', urlToken));
          exists = docSnap.exists();
        }
        // If a sign-in happened (or is happening) while this resolved, the
        // authenticated join flow now owns the outcome — don't surface a stale
        // "not found" toast.
        const auth = authStateRef.current;
        const authProgressed = (auth.user && !auth.isSoftLoggedOut) || auth.guestLoading || auth.googleLoading || auth.lineLoading;
        if (isMounted && !authProgressed) {
          if (!exists) {
            setInvalidUrlGroup(urlToken);
            toast.error(t('common.error_group_not_found'));
          } else {
            setInvalidUrlGroup(null);
          }
          setCheckingUrlGroup(false);
        } else if (isMounted) {
          setCheckingUrlGroup(false);
        }
      } catch (err) {
        console.error("Error checking group existence:", err);
        if (isMounted) {
          setCheckingUrlGroup(false);
        }
      }
    };

    checkGroup();

    return () => {
      isMounted = false;
    };
  }, [location.pathname, user, isSoftLoggedOut, authLoading, t]);

  // Manual title fallback for login and loading states. Legal/compare pages
  // are returned early below and own their own <title> via Helmet, so skip
  // them here — otherwise this effect (which still runs) would clobber it.
  useEffect(() => {
    if (
      location.pathname === '/privacy' ||
      location.pathname === '/terms' ||
      location.pathname.startsWith('/compare/') ||
      location.pathname === '/about' ||
      location.pathname.startsWith('/guide/')
    ) return;
    if (authLoading) {
      document.title = APP_NAME;
    } else if (!user || isSoftLoggedOut) {
      document.title = t('common.seo_title') || APP_NAME;
    }
  }, [user, isSoftLoggedOut, authLoading, t, location.pathname]);

  // Legal/compare pages render regardless of auth state, ahead of the loading gate.
  if (location.pathname === '/privacy') return <LegalPage kind="privacy" />;
  if (location.pathname === '/terms') return <LegalPage kind="terms" />;
  const compareSlug = getCompareSlug(location.pathname);
  if (compareSlug) return <ComparePage slug={compareSlug} />;
  if (location.pathname === '/about') return <AboutPage />;
  const guideSlug = getGuideSlug(location.pathname);
  if (guideSlug) return <GuidePage slug={guideSlug} />;

  if (authLoading || checkingUrlGroup) return (
    <div className="mobile-container">
      <Helmet>
        <title>{APP_NAME}</title>
      </Helmet>
      <LoadingView />
    </div>
  );

  if (!user || isSoftLoggedOut) {
    if (invalidUrlGroup) {
      return <Navigate to="/" replace />;
    }

    if (!isValidRoute(location.pathname)) {
      return <Navigate to="/" replace />;
    }

    const isRootPath = location.pathname === '/';

    if (isRootPath) {
      return (
        <>
          <Helmet>
            <html lang={i18n.resolvedLanguage || i18n.language || 'en'} />
            <title>{t('common.seo_title')}</title>
            <meta name="title" content={t('common.seo_title')} />
            <meta name="description" content={t('common.seo_description')} />
            <meta property="og:title" content={t('common.seo_title')} />
            <meta property="og:description" content={t('common.seo_description')} />
            <meta property="og:locale" content={i18n.resolvedLanguage?.startsWith('zh') ? 'zh_TW' : 'en_US'} />
            <meta property="twitter:title" content={t('common.seo_title')} />
            <meta property="twitter:description" content={t('common.seo_description')} />
          </Helmet>
          {showWebviewModal && (
            <WebviewWarningModal onDismiss={() => setShowWebviewModal(false)} />
          )}
          <LandingPage
            onGoogleLogin={handleGoogleLogin}
            onLineLogin={handleLineLogin}
            onQuickStart={handleQuickStart}
            isGoogleLoading={googleLoading}
            isLineLoading={lineLoading}
            isGuestLoading={guestLoading}
          />
        </>
      );
    }

    return (
      <div className="mobile-container transition-all duration-300">
        <Helmet>
          <html lang={i18n.resolvedLanguage || i18n.language || 'en'} />
          <title>{t('common.seo_title')}</title>
          <meta name="title" content={t('common.seo_title')} />
          <meta name="description" content={t('common.seo_description')} />
        </Helmet>
        {showWebviewModal && (
          <WebviewWarningModal onDismiss={() => setShowWebviewModal(false)} />
        )}
        <LoginView
          onGoogleLogin={handleGoogleLogin}
          onLineLogin={handleLineLogin}
          onGuestLogin={handleGuestLogin}
          onQuickStart={handleQuickStart}
          showQuickStart={false}
          isGoogleLoading={googleLoading}
          isLineLoading={lineLoading}
          isGuestLoading={guestLoading}
        />
      </div>
    );
  }

  return (
    <div className="mobile-container transition-all duration-300">
      <Helmet>
        <html lang={i18n.resolvedLanguage || i18n.language || 'en'} />
        <title>{APP_NAME}</title>
        <meta name="title" content={t('common.seo_title') || APP_NAME} />
        <meta name="description" content={t('common.seo_description')} />
        <meta property="og:title" content={t('common.seo_title') || APP_NAME} />
        <meta property="og:description" content={t('common.seo_description')} />
        <meta property="og:locale" content={i18n.resolvedLanguage?.startsWith('zh') ? 'zh_TW' : 'en_US'} />
        <meta property="twitter:title" content={t('common.seo_title') || APP_NAME} />
        <meta property="twitter:description" content={t('common.seo_description')} />
      </Helmet>
      {showWebviewModal && (
        <WebviewWarningModal onDismiss={() => setShowWebviewModal(false)} />
      )}
      {!showWebviewModal && !isLoading && <InstallPrompt />}

      {isLoading ? (
        <AppSkeleton />
      ) : (
        <Routes>
          <Route element={<AuthGuard />}>
            <Route path="/" element={<GroupSelectionPage />} />

            <Route path="/group/:groupId" element={
              !currentMemberId || !currentMember ? (
                <MemberSelectionPage />
              ) : (
                <DashboardPage />
              )
            } />
            <Route path="/group/:groupId/expenses" element={
              !currentMemberId || !currentMember ? (
                <MemberSelectionPage />
              ) : (
                <ExpensesPage />
              )
            } />
            <Route path="/group/:groupId/settlements" element={
              !currentMemberId || !currentMember ? (
                <MemberSelectionPage />
              ) : (
                <SettlementsPage />
              )
            } />

            <Route path="/group/:groupId/members" element={<GroupManagementPage />} />
            <Route path="/join/:joinId" element={<JoinGroupPage />} />
            <Route path="/group-bind" element={<GroupBindPage />} />
            <Route path="/line-bind" element={<LineBindPage />} />
            <Route path="/line-expense" element={<LineExpensePage />} />
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      )}
    </div>
  );
}
