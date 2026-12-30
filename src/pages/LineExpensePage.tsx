import { useState, useEffect } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Helmet } from 'react-helmet-async';
import { CheckCircle2, AlertTriangle, Plus, Receipt, Lock } from 'lucide-react';
import { doc, getDoc, collection, getDocs } from 'firebase/firestore';
import toast from 'react-hot-toast';
import { db } from '../lib/firebase';
import { useAuth } from '../contexts/AuthContext';
import { firebaseService, type ExpenseInput } from '../lib/firebaseService';
import { ExpenseModal } from '../components/ExpenseModal';
import { AppHeader } from '../components/AppHeader';
import { LoadingView } from '../components/LoadingView';
import { formatCurrency } from '../utils/format';
import { getDefaultCurrency } from '../utils/currency';
import { APP_NAME } from '../constants';
import type { Group, Member } from '../types';

export function LineExpensePage() {
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const groupId = searchParams.get('groupId');

  const hasValidParams = Boolean(groupId && user?.uid);
  const [loading, setLoading] = useState(hasValidParams);
  const [group, setGroup] = useState<Group | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [currentMemberId, setCurrentMemberId] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(() =>
    hasValidParams ? null : 'line_expense.error_missing_group'
  );
  const [showModal, setShowModal] = useState(false);
  const [savedExpense, setSavedExpense] = useState<ExpenseInput | null>(null);

  useEffect(() => {
    document.title = `${t('line_expense.title')} - ${APP_NAME}`;
  }, [t]);

  useEffect(() => {
    if (!groupId || !user?.uid) return;

    let cancelled = false;

    const loadGroupData = async () => {
      try {
        const groupSnap = await getDoc(doc(db, 'groups', groupId));
        if (!groupSnap.exists()) {
          if (!cancelled) {
            setErrorKey('line_expense.error_group_not_found');
            setLoading(false);
          }
          return;
        }

        const groupData = { id: groupSnap.id, ...groupSnap.data() } as Group;
        const membersSnap = await getDocs(collection(db, 'groups', groupId, 'members'));
        const loadedMembers = membersSnap.docs.map(d => ({
          id: d.id,
          ...d.data(),
        })) as Member[];

        const matchedMember = loadedMembers.find(m => m.userId === user.uid);
        if (!matchedMember) {
          if (!cancelled) {
            setErrorKey('line_expense.error_not_member');
            setLoading(false);
          }
          return;
        }

        if (!cancelled) {
          setGroup(groupData);
          setMembers(loadedMembers);
          setCurrentMemberId(matchedMember.id);
          setShowModal(!groupData.settledAt);
          setLoading(false);
        }
      } catch (err) {
        console.error('Failed to load group for LINE expense:', err);
        if (!cancelled) {
          setErrorKey('line_expense.error_load_failed');
          setLoading(false);
        }
      }
    };

    loadGroupData();
    return () => {
      cancelled = true;
    };
  }, [groupId, user?.uid]);

  const handleSave = async (data: ExpenseInput) => {
    if (!groupId || !currentMemberId) return;
    try {
      await firebaseService.addExpense(groupId, currentMemberId, data);
      toast.success(t('expenses.add_success') || t('line_expense.saved_title'));
      setSavedExpense(data);
      setShowModal(false);
    } catch (err) {
      console.error('Failed to save expense from LINE form:', err);
      toast.error(t('common.error'));
    }
  };

  const isZh = i18n.resolvedLanguage?.startsWith('zh');

  if (loading) {
    return (
      <div className="min-h-screen bg-page-bg flex items-center justify-center">
        <LoadingView />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-page-bg text-main-text selection:bg-brand-light font-plus-jakarta flex flex-col pb-10">
      <Helmet>
        <title>{t('line_expense.title')} - {APP_NAME}</title>
      </Helmet>

      <AppHeader
        showProfile={false}
        currentMemberName={
          members.find(m => m.id === currentMemberId)?.name ||
          user?.displayName ||
          user?.email ||
          (isZh ? '使用者' : 'User')
        }
      />

      <main className="w-full max-w-md mx-auto p-5 py-8 space-y-6 flex-1 flex flex-col justify-start">
        {errorKey && (
          <div className="stagger-item bg-white rounded-[24px] border-3 border-main-text p-6 shadow-[4px_4px_0px_#1A1A2E] text-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-red-50 border-2 border-main-text flex items-center justify-center mx-auto">
              <AlertTriangle className="w-7 h-7 text-red-500 stroke-[2.5]" />
            </div>
            <div className="space-y-1.5">
              <h2 className="font-nunito font-black text-lg text-main-text">
                {t('line_expense.error_title')}
              </h2>
              <p className="text-sm text-gray-600 font-medium">{t(errorKey)}</p>
            </div>
            <button
              onClick={() => navigate('/')}
              className="w-full py-3.5 bg-white text-main-text rounded-xl font-nunito font-black text-base border-2 border-main-text shadow-[3px_3px_0px_#1A1A2E] active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#1A1A2E] transition-all cursor-pointer"
            >
              {t('line_bind.go_home')}
            </button>
          </div>
        )}

        {!errorKey && group?.settledAt && (
          <div className="stagger-item bg-white rounded-[24px] border-3 border-main-text p-6 shadow-[4px_4px_0px_#1A1A2E] text-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-brand-light border-2 border-main-text flex items-center justify-center mx-auto">
              <Lock className="w-6 h-6 text-accent-orange stroke-[2.5]" />
            </div>
            <div className="space-y-1.5">
              <h2 className="font-nunito font-black text-lg text-main-text">{group.name}</h2>
              <p className="text-sm text-gray-600 font-medium">{t('settle.locked_msg')}</p>
            </div>
            <button
              onClick={() => navigate(`/group/${group.id}`)}
              className="w-full py-3.5 bg-accent-orange text-white rounded-xl font-nunito font-black text-base border-2 border-main-text shadow-[3px_3px_0px_#1A1A2E] active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#1A1A2E] transition-all cursor-pointer"
            >
              {t('line_expense.view_group')}
            </button>
          </div>
        )}

        {!errorKey && group && !group.settledAt && savedExpense && !showModal && (
          <div className="stagger-item bg-white rounded-[24px] border-3 border-main-text p-6 shadow-[4px_4px_0px_#1A1A2E] text-center space-y-5">
            <div className="w-12 h-12 rounded-full bg-success-light border-2 border-main-text flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-7 h-7 text-success-green stroke-[2.5]" />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-bold text-gray-400 uppercase tracking-wider">{group.name}</p>
              <h2 className="font-nunito font-black text-xl text-main-text">
                {t('line_expense.saved_title')}
              </h2>
              <p className="text-base font-bold text-accent-orange pt-1">
                {savedExpense.description} •{' '}
                {formatCurrency(savedExpense.amount, savedExpense.currency || getDefaultCurrency(group))}
              </p>
              <p className="text-xs text-gray-500 font-medium pt-1">
                {t('line_expense.saved_hint')}
              </p>
            </div>

            <div className="space-y-3 pt-1">
              <button
                onClick={() => {
                  setSavedExpense(null);
                  setShowModal(true);
                }}
                className="w-full py-3.5 bg-accent-orange text-white rounded-xl font-nunito font-black text-base border-2 border-main-text shadow-[3px_3px_0px_#1A1A2E] active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#1A1A2E] transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                <Plus className="w-5 h-5 stroke-[3]" />
                {t('line_expense.add_another')}
              </button>
              <button
                onClick={() => navigate(`/group/${group.id}/expenses`)}
                className="w-full py-3.5 bg-white text-main-text rounded-xl font-nunito font-black text-base border-2 border-main-text shadow-[3px_3px_0px_#1A1A2E] active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#1A1A2E] transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                <Receipt className="w-5 h-5 stroke-[2.5]" />
                {t('line_expense.view_expenses')}
              </button>
            </div>
          </div>
        )}
      </main>

      {showModal && group && currentMemberId && (
        <ExpenseModal
          members={members}
          currentMemberId={currentMemberId}
          group={group}
          initialData={null}
          onClose={() => navigate(`/group/${group.id}`)}
          onSave={handleSave}
        />
      )}
    </div>
  );
}
