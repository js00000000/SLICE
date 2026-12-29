import { createContext, useContext, useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import {
  collection,
  doc,
  onSnapshot,
  getDoc,
  getDocFromCache,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { firebaseService, type ExpenseInput, type PendingWrite } from '../lib/firebaseService';
import type { Member, Group, GroupCurrency, Expense, UserSettings, SettlementRecord } from '../types';
import { calculateBalancesAndSettlements } from '../lib/settlement';
import { buildRateMap } from '../utils/currency';
import { useAuth } from './AuthContext';
import { useDialog } from './DialogContext';

interface GroupContextType {
  groupId: string | null;
  currentGroup: Group | null;
  myGroups: Group[];
  members: Member[];
  expenses: Expense[];
  completedSettlements: SettlementRecord[];
  currentMemberId: string | null;
  currentMember: Member | undefined;
  isHost: boolean;
  isSettled: boolean;
  isLoading: boolean;
  handleCreateGroup: (name: string) => Promise<void>;
  handleJoinGroup: (joinId: string) => Promise<void>;
  handleLeaveGroup: () => Promise<void>;
  handleDeleteGroup: () => Promise<void>;
  handleSelectMember: (memberId: string) => Promise<void>;
  handleCreateMember: (name: string) => Promise<void>;
  handleCreateMemberByHost: (name: string) => Promise<void>;
  handleDeleteMember: (memberId: string) => Promise<void>;
  handleUnclaimMember: (memberId: string) => Promise<void>;
  handleUpdateProfile: (data: Partial<Member>) => Promise<void>;
  handleUpdateGroupName: (newName: string) => Promise<void>;
  handleUpdateGroupCurrencySettings: (defaultCurrency: string, currencies: GroupCurrency[]) => Promise<boolean>;
  handleAddExpense: (expenseData: ExpenseInput) => Promise<void>;
  handleUpdateExpense: (expenseId: string, expenseData: Partial<ExpenseInput>) => Promise<void>;
  handleDeleteExpense: (expense: Expense) => Promise<void>;
  handleSettleGroup: () => Promise<void>;
  handleUnsettleGroup: () => Promise<void>;
  handleMarkSettlementPaid: (settlement: { from: string; to: string; amount: number }) => Promise<void>;
  handleUnmarkSettlement: (settlementId: string) => Promise<void>;
}

const GroupContext = createContext<GroupContextType | undefined>(undefined);

// Groups the user has opened via a join link but not yet actually joined (they
// still need to claim or create a member). Kept in sessionStorage so the
// membership gate lets them reach the member-selection screen and a page reload
// during selection doesn't bounce them. The real join — writing joinedGroupIds —
// happens when they claim/create a member.
const PENDING_JOINS_KEY = 'slice:pendingJoins';

function readPendingJoins(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(PENDING_JOINS_KEY) || '[]');
  } catch {
    return [];
  }
}

function hasPendingJoin(groupId: string): boolean {
  return readPendingJoins().includes(groupId);
}

function addPendingJoin(groupId: string) {
  const ids = readPendingJoins();
  if (!ids.includes(groupId)) {
    sessionStorage.setItem(PENDING_JOINS_KEY, JSON.stringify([...ids, groupId]));
  }
}

function clearPendingJoin(groupId: string) {
  sessionStorage.setItem(
    PENDING_JOINS_KEY,
    JSON.stringify(readPendingJoins().filter(id => id !== groupId))
  );
}

export function GroupProvider({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { confirm } = useDialog();
  const [groupId, setGroupId] = useState<string | null>(null);
  const [currentGroup, setCurrentGroup] = useState<Group | null>(null);
  const [myGroups, setMyGroups] = useState<Group[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [completedSettlements, setCompletedSettlements] = useState<SettlementRecord[]>([]);
  const [currentMemberId, setCurrentMemberId] = useState<string | null>(null);
  const [membershipReady, setMembershipReady] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [joinedGroupIds, setJoinedGroupIds] = useState<string[]>([]);
  const [userSettingsLoaded, setUserSettingsLoaded] = useState(false);

  // Sync state with URL
  useEffect(() => {
    const pathParts = location.pathname.split('/');
    const idFromUrl = (pathParts[1] === 'group' && pathParts[2]) ? pathParts[2] : null;
    
    if (idFromUrl !== groupId) {
      setGroupId(idFromUrl);
    }
  }, [location.pathname, groupId]);

  // User Settings Hook
  useEffect(() => {
    if (!user) {
      setJoinedGroupIds([]);
      setUserSettingsLoaded(false);
      setMyGroups([]);
      return;
    }

    setUserSettingsLoaded(false);
    const settingsRef = doc(db, 'users', user.uid);
    const unsubSettings = onSnapshot(settingsRef, (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data() as UserSettings;
        const ids = data.joinedGroupIds || [];
        setJoinedGroupIds(ids);
        if (ids.length > 0) {
          // Fetch each joined group by id with a per-doc get(). A collection
          // query here would be a `list`, which the rules restrict to
          // owner-scoped queries (createdBy == uid) to prevent group
          // enumeration — so a single `documentId() in [...]` query would be
          // rejected outright the moment `ids` includes a group the user
          // JOINED but didn't create. Individual get()s are allowed for any
          // group the user can already name (which is exactly joinedGroupIds).
          // Cap matches the previous 30-id `in` limit.
          const targetIds = ids.slice(0, 30);
          const readAll = async (fromCacheOnly: boolean) => {
            const snaps = await Promise.all(
              targetIds.map(id => {
                const ref = doc(db, 'groups', id);
                const p = fromCacheOnly ? getDocFromCache(ref) : getDoc(ref);
                // Per-doc catch so one uncached/deleted group never drops the rest.
                return p.catch(() => null);
              })
            );
            return snaps
              .filter((snap): snap is NonNullable<typeof snap> => !!snap && snap.exists())
              .map(snap => ({ id: snap.id, ...snap.data() } as Group));
          };

          // Always populate from local cache first so offline (and slow-network)
          // group lists render immediately without waiting on getDoc() RPCs.
          readAll(true).then(cachedGroups => {
            if (cachedGroups.length > 0) {
              setMyGroups(cachedGroups);
            }
            if (!navigator.onLine) return;
            return readAll(false).then(freshGroups => {
              if (freshGroups.length > 0) {
                setMyGroups(freshGroups);
              }
            });
          }).catch(err => console.error("Fetch my groups error:", err));
        } else {
          setMyGroups([]);
        }
      } else {
        setJoinedGroupIds([]);
        setMyGroups([]);
      }
      setUserSettingsLoaded(true);
    });

    return () => unsubSettings();
  }, [user]);

  // Keep the cached myGroups list in sync with the live group doc. myGroups is
  // fetched once via getDocs off the user-settings snapshot, so a rename (which
  // only touches /groups/{groupId}, not /users/{uid}) would otherwise leave a
  // stale name in the group-selection list. currentGroup is driven by the group
  // doc's onSnapshot, so patch the matching entry whenever it changes.
  useEffect(() => {
    if (!currentGroup) return;
    setMyGroups(prev =>
      prev.map(g => (g.id === currentGroup.id ? { ...g, ...currentGroup } : g))
    );
  }, [currentGroup]);

  // Keep latest joinedGroupIds accessible without re-subscribing the group
  // data effect every time the array reference changes (which would tear down
  // and re-create listeners on unrelated settings updates, and would also
  // race with leave/delete flows that mutate joinedGroupIds before navigating).
  const joinedGroupIdsRef = useRef<string[]>(joinedGroupIds);
  joinedGroupIdsRef.current = joinedGroupIds;

  // Groups joined during this session. Held in a ref that the /users/{uid}
  // snapshot never resets — unlike joinedGroupIds, which is briefly set to []
  // when the snapshot for a fresh (e.g. just-signed-in anonymous) user fires
  // before the join write has propagated. The membership gate consults this so
  // a group we just joined is always allowed through regardless of snapshot
  // timing.
  const recentlyJoinedRef = useRef<Set<string>>(new Set());

  // Group Data Hook
  useEffect(() => {
    if (!user || !groupId) {
      if (user && !groupId) setIsLoading(false);
      setMembers([]);
      setExpenses([]);
      setCompletedSettlements([]);
      setCurrentGroup(null);
      setCurrentMemberId(null);
      return;
    }

    // Wait for user settings to load before deciding membership. Without this
    // gate we'd race the snapshot listener and could redirect the host away
    // from a group they just created.
    if (!userSettingsLoaded) {
      setIsLoading(true);
      return;
    }

    // Block non-members: only users whose joinedGroupIds includes this group
    // may access /group/:groupId. Joining must go through /join/:joinId.
    // - recentlyJoinedRef covers groups joined this session whose membership the
    //   snapshot hasn't surfaced (or has momentarily reset) yet.
    // - hasPendingJoin covers users who opened a join link but haven't claimed a
    //   member yet — they're allowed to reach the member-selection screen.
    if (
      !joinedGroupIdsRef.current.includes(groupId) &&
      !recentlyJoinedRef.current.has(groupId) &&
      !hasPendingJoin(groupId)
    ) {
      toast.error(t('common.error_group_not_found'));
      navigate('/', { replace: true });
      return;
    }

    setIsLoading(true);
    const unsubGroup = onSnapshot(doc(db, 'groups', groupId), (docSnap) => {
      if (docSnap.exists()) {
        setCurrentGroup({ id: docSnap.id, ...docSnap.data() } as Group);
      } else {
        if (window.location.pathname.startsWith(`/group/${groupId}`)) {
          toast.error(t('common.error_group_not_found'));
        }
        navigate('/', { replace: true });
      }
    }, (error) => {
      console.error("Group fetch error:", error);
      if (window.location.pathname.startsWith(`/group/${groupId}`)) {
        toast.error(t('common.error_group_not_found'));
      }
      navigate('/', { replace: true });
    });

    const unsubMembers = onSnapshot(collection(db, 'groups', groupId, 'members'), (snapshot) => {
      const membersData = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data({ serverTimestamps: 'estimate' }) } as Member));
      membersData.sort((a, b) => (a.createdAt?.toMillis() || 0) - (b.createdAt?.toMillis() || 0));
      setMembers(membersData);

      const myMember = membersData.find(m => m.userId === user.uid);
      if (myMember) setCurrentMemberId(myMember.id);
      else setCurrentMemberId(null);
      setIsLoading(false);
    }, (error) => {
      console.error("Members fetch error:", error);
      setIsLoading(false);
    });

    return () => {
      unsubGroup();
      unsubMembers();
    };
  }, [user, groupId, userSettingsLoaded, navigate, t]);

  // Expenses and settlements subscriptions — only start after membershipReady is true.
  // This ensures the /claimedUserIds/{uid} index entry exists before subscribing,
  // preventing a permission-denied error on first load for existing members.
  useEffect(() => {
    if (!membershipReady || !groupId) {
      setExpenses([]);
      setCompletedSettlements([]);
      return;
    }

    // includeMetadataChanges: re-fire when a locally queued (offline) write is
    // acknowledged so the per-expense pending-sync badge clears. 'estimate'
    // gives pending serverTimestamp() fields a local value, so expenses created
    // offline sort and display their date correctly instead of reading null.
    const unsubExpenses = onSnapshot(collection(db, 'groups', groupId, 'expenses'), { includeMetadataChanges: true }, (snapshot) => {
      const expensesData = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data({ serverTimestamps: 'estimate' }),
        hasPendingWrites: doc.metadata.hasPendingWrites,
      } as Expense));
      expensesData.sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0));
      setExpenses(expensesData);
    }, (error) => {
      console.error("Expenses fetch error:", error);
    });

    const unsubSettlements = onSnapshot(collection(db, 'groups', groupId, 'settlements'), (snapshot) => {
      const settlementsData = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data({ serverTimestamps: 'estimate' }) } as SettlementRecord));
      settlementsData.sort((a, b) => (b.completedAt?.toMillis() || 0) - (a.completedAt?.toMillis() || 0));
      setCompletedSettlements(settlementsData);
    }, (error) => {
      console.error("Settlements fetch error:", error);
    });

    return () => {
      unsubExpenses();
      unsubSettlements();
    };
  }, [membershipReady, groupId]);

  const handleCreateGroup = async (name: string) => {
    if (!user || !name.trim()) return;
    setIsLoading(true);
    try {
      const hostName = user.displayName || (i18n.resolvedLanguage?.startsWith('zh') ? '主持人' : 'Host');
      const gid = await firebaseService.createGroup(user.uid, name, hostName);
      navigate(`/group/${gid}`);
    } catch (error) { 
      console.error("Create group error:", error); 
      toast.error(t('common.error'));
      setIsLoading(false); 
    }
  };

  const handleJoinGroup = async (joinId: string) => {
    if (!user || !joinId.trim()) return;
    setIsLoading(true);
    try {
      const resolvedGroupId = await firebaseService.resolveJoinId(joinId);
      if (!resolvedGroupId) {
        throw new Error('group_not_found');
      }
      // Don't auto-join. Mark a pending join so the membership gate lets the
      // user reach the member-selection screen; the actual join (writing
      // joinedGroupIds) happens when they claim or create a member.
      addPendingJoin(resolvedGroupId);
      navigate(`/group/${resolvedGroupId}`);
    } catch (error) {
      console.error("Join group error:", error);
      const msg = (error as Error).message === 'group_not_found' ? t('common.error_group_not_found') : t('common.error');
      toast.error(msg);
      setIsLoading(false);
      throw error;
    }
  };

  const handleLeaveGroup = async () => {
    if (!user || !groupId || !currentMemberId) return;
    
    // 1. Balance check
    const { balances } = calculateBalancesAndSettlements(members, expenses, completedSettlements, buildRateMap(currentGroup));
    const myBalance = balances[currentMemberId] || 0;
    
    if (Math.abs(myBalance) > 0.01) {
      const balanceStr = myBalance > 0 
        ? t('members.receivable', { amount: myBalance.toFixed(0) }) 
        : t('members.owe', { amount: Math.abs(myBalance).toFixed(0) });
      toast.error(t('groups.leave_group_error_unsettled', { balance: balanceStr }));
      return;
    }

    const isConfirmed = await confirm(t('groups.leave_group_msg', { name: currentGroup?.name }), {
      title: t('groups.leave_group'),
      confirmLabel: t('groups.leave_group'),
      cancelLabel: t('common.cancel')
    });

    if (isConfirmed) {
      setIsLoading(true);
      // Navigate first so the group data effect's cleanup runs before the
      // membership-related state mutates underneath us.
      navigate('/', { replace: true });
      try {
        await firebaseService.leaveGroup(user.uid, groupId, currentMemberId);
        toast.success(t('groups.leave_group_success'));
      } catch (error) {
        console.error("Leave group error:", error);
        toast.error(t('common.error'));
      } finally {
        setIsLoading(false);
      }
    }
  };

  const handleDeleteGroup = async () => {
    if (!user || !groupId || !currentMemberId) return;
    const currentMember = members.find(m => m.id === currentMemberId);
    if (!currentMember?.isHost) return;
    
    const isConfirmed = await confirm(t('groups.delete_group_msg', { name: currentGroup?.name }), {
      title: t('groups.delete_group'),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel')
    });

    if (isConfirmed) {
      setIsLoading(true);
      // Navigate away first so the group-doc snapshot listener (which sees the
      // deletion via local mutation echo before the network round-trip) doesn't
      // fire a misleading "group not found" toast.
      navigate('/', { replace: true });
      try {
        await firebaseService.deleteGroup(
          user.uid,
          groupId,
          expenses.map(e => e.id),
          members.map(m => m.id),
          completedSettlements.map(s => s.id),
          members.filter(m => m.userId != null).map(m => m.userId as string),
          currentGroup?.joinId ?? null,
        );
        toast.success(t('groups.delete_group_success'));
      } catch (error) {
        console.error("Delete group error:", error);
        toast.error(t('common.error'));
      } finally {
        setIsLoading(false);
      }
    }
  };

  // Claiming or creating a member is the moment the user actually joins: persist
  // membership (joinedGroupIds) so the group shows in their list and survives
  // reloads, and drop the pending-join marker. recentlyJoinedRef keeps the gate
  // open across the /users/{uid} snapshot reset that follows the write.
  const finalizeJoin = async (gid: string) => {
    recentlyJoinedRef.current.add(gid);
    await firebaseService.joinGroup(user!.uid, gid);
    clearPendingJoin(gid);
  };

  const handleSelectMember = async (memberId: string) => {
    if (!user || !groupId) return;
    const member = members.find(m => m.id === memberId);
    if (member && member.userId && member.userId !== user.uid) {
      toast.error(t('members.claimed'));
      return;
    }
    try {
      await firebaseService.claimMember(groupId, memberId, user.uid);
      await finalizeJoin(groupId);
    } catch (error) {
      console.error("Select member error:", error);
      toast.error(t('common.error'));
    }
  };

  const handleCreateMember = async (name: string) => {
    const trimmedName = name.trim().slice(0, 20);
    if (!user || !groupId || !trimmedName) return;
    try {
      await firebaseService.createMember(groupId, trimmedName, user.uid);
      await finalizeJoin(groupId);
    } catch (error) {
      console.error("Create member error:", error);
      toast.error(t('common.error'));
    }
  };

  const handleCreateMemberByHost = async (name: string) => {
    const trimmedName = name.trim().slice(0, 20);
    if (!user || !groupId || !trimmedName) return;
    const currentMember = members.find(m => m.userId === user.uid);
    if (!currentMember?.isHost) {
      toast.error(t('common.error_host_only'));
      return;
    }
    await firebaseService.createMember(groupId, trimmedName, null);
  };

  const handleDeleteMember = async (memberId: string) => {
    if (!user || !groupId) return;
    const currentMember = members.find(m => m.userId === user.uid);
    if (!currentMember?.isHost) {
      toast.error(t('common.error_host_only'));
      return;
    }
    const memberToDelete = members.find(m => m.id === memberId);
    await firebaseService.deleteMember(groupId, memberId, memberToDelete?.userId);
  };

  const handleUnclaimMember = async (memberId: string) => {
    if (!user || !groupId) return;
    const currentMember = members.find(m => m.userId === user.uid);
    if (!currentMember?.isHost) {
      toast.error(t('common.error_host_only'));
      return;
    }
    const memberToUnclaim = members.find(m => m.id === memberId);
    if (!memberToUnclaim?.userId) return;
    await firebaseService.unclaimMember(groupId, memberId, memberToUnclaim.userId);
  };

  const handleUpdateProfile = async (data: Partial<Member>) => {
    if (!user || !groupId || !currentMemberId) return;
    const payload = { ...data };
    if (payload.name) {
      payload.name = payload.name.trim().slice(0, 20);
    }
    await firebaseService.updateMember(groupId, currentMemberId, payload);
    toast.success(t('profile.settings_updated'));
  };

  const handleUpdateGroupName = async (newName: string) => {
    if (!user || !groupId || !newName.trim()) return;
    const currentMember = members.find(m => m.userId === user.uid);
    if (!currentMember?.isHost) {
      toast.error(t('common.error_host_only'));
      return;
    }
    await firebaseService.updateGroupName(groupId, newName);
  };

  const currentMember = members.find(m => m.id === currentMemberId);
  const isHost = !!currentMember?.isHost;

  // Backfill the joinId field and its /joinIds/{token} lookup doc for groups
  // created before either existed (old invite links only resolve once the
  // lookup doc is in place). Only the host has write access per Firestore rules.
  useEffect(() => {
    if (!currentGroup || !isHost) return;
    firebaseService.ensureJoinId(currentGroup.id, currentGroup.joinId).catch(err => {
      console.error("Backfill joinId error:", err);
    });
  }, [currentGroup, isHost]);

  // Ensure the /claimedUserIds/{uid} index entry exists before subscribing to expenses
  // and settlements. For existing members this is a backfill (idempotent setDoc);
  // for new members the entry already exists from the claimMember batch.
  // membershipReady gates the expenses/settlements subscriptions below.
  useEffect(() => {
    if (!user || !groupId || !currentMemberId) {
      setMembershipReady(false);
      return;
    }
    // Re-arm the gate for this group. Resetting to false synchronously here (not
    // just in the guard above) is what makes the expenses/settlements effect tear
    // down and re-subscribe once THIS group's index entry is confirmed. Without
    // it, navigating directly A→B keeps a stale membershipReady=true and a
    // permission-denied listener from the racing subscription never retries.
    setMembershipReady(false);
    // While offline, don't block expenses/settlements on a server getDoc()
    // inside ensureGroupMembership — proceed straight to the cached listeners.
    if (!navigator.onLine) {
      setMembershipReady(true);
      return;
    }
    let cancelled = false;
    firebaseService.ensureGroupMembership(groupId, currentMemberId, user.uid)
      .then(() => { if (!cancelled) setMembershipReady(true); })
      .catch(err => {
        console.error("Backfill claimedUserIds error:", err);
        if (!cancelled) setMembershipReady(true); // still attempt subscription — rule may already pass
      });
    return () => { cancelled = true; };
  }, [user, groupId, currentMemberId]);
  const isSettled = !!currentGroup?.settledAt;

  const handleUpdateGroupCurrencySettings = async (defaultCurrency: string, currencies: GroupCurrency[]): Promise<boolean> => {
    if (!user || !groupId) return false;
    const member = members.find(m => m.userId === user.uid);
    if (!member?.isHost) {
      toast.error(t('common.error_host_only'));
      return false;
    }
    // Rate edits retroactively change conversions, so a settled group is locked.
    if (isSettled) {
      toast.error(t('settle.locked_msg'));
      return false;
    }
    try {
      await firebaseService.updateGroupCurrencySettings(groupId, defaultCurrency, currencies);
      return true;
    } catch (err) {
      console.error("Update group currency settings error:", err);
      toast.error(t('common.error'));
      return false;
    }
  };

  // Expense writes are applied to the local cache immediately and queued by
  // Firestore while offline, so handlers resolve without waiting for the
  // server. A write the server later rejects (e.g. rules on offline replay) is
  // rolled back locally by the SDK; surface that to the user here.
  const watchSync = async (write: PendingWrite) => {
    write.committed.catch(err => {
      console.error('Expense sync failed:', err);
      toast.error(t('offline.sync_failed'));
    });
    // Wait only for the on-device write (ms, works offline) so the change is
    // durable before the UI closes/navigates.
    await write.applied;
  };

  const handleAddExpense = async (expenseData: ExpenseInput) => {
    if (!user || !groupId || !currentMemberId) return;
    if (isSettled) {
      toast.error(t('settle.locked_msg'));
      return;
    }
    await watchSync(firebaseService.addExpense(groupId, currentMemberId, expenseData));
  };

  const handleUpdateExpense = async (expenseId: string, expenseData: Partial<ExpenseInput>) => {
    if (!user || !groupId) return;
    if (isSettled) {
      toast.error(t('settle.locked_msg'));
      return;
    }
    await watchSync(firebaseService.updateExpense(groupId, expenseId, expenseData));
  };

  const handleDeleteExpense = async (expense: Expense) => {
    if (!user || !groupId) return;
    if (isSettled) {
      toast.error(t('settle.locked_msg'));
      return;
    }
    const isConfirmed = await confirm(t('expenses.delete_msg'));
    if (isConfirmed) {
      await watchSync(firebaseService.deleteExpense(groupId, expense.id));
      toast.success(t(navigator.onLine ? 'expenses.deleted' : 'offline.deleted_offline'));
    }
  };

  const handleSettleGroup = async () => {
    if (!user || !groupId) return;
    if (!isHost) {
      toast.error(t('common.error_host_only'));
      return;
    }
    if (isSettled) return;
    const isConfirmed = await confirm(t('settle.confirm_msg'), {
      title: t('settle.confirm_title'),
      confirmLabel: t('settle.action'),
      cancelLabel: t('common.cancel'),
    });
    if (!isConfirmed) return;
    try {
      await firebaseService.settleGroup(groupId, user.uid);
      toast.success(t('settle.settled_toast'));
    } catch (error) {
      console.error('Settle group error:', error);
      toast.error(t('common.error'));
    }
  };

  const handleUnsettleGroup = async () => {
    if (!user || !groupId) return;
    if (!isHost) {
      toast.error(t('common.error_host_only'));
      return;
    }
    if (!isSettled) return;
    const isConfirmed = await confirm(t('settle.undo_msg'), {
      title: t('settle.undo_title'),
      confirmLabel: t('settle.undo_action'),
      cancelLabel: t('common.cancel'),
    });
    if (!isConfirmed) return;
    try {
      await firebaseService.unsettleGroup(groupId);
      toast.success(t('settle.unsettled_toast'));
    } catch (error) {
      console.error('Unsettle group error:', error);
      toast.error(t('common.error'));
    }
  };

  const markingSettlementRef = useRef(false);
  const handleMarkSettlementPaid = async (settlement: { from: string; to: string; amount: number }) => {
    if (markingSettlementRef.current) return;
    if (!user || !groupId || !currentMemberId) return;
    if (settlement.from !== currentMemberId && settlement.to !== currentMemberId) {
      toast.error(t('settle.mark_paid_not_party'));
      return;
    }
    const fromName = members.find(m => m.id === settlement.from)?.name || '';
    const toName = members.find(m => m.id === settlement.to)?.name || '';
    const isConfirmed = await confirm(
      t('settle.mark_paid_msg', {
        from: fromName,
        to: toName,
        amount: settlement.amount.toFixed(0),
      }),
      {
        title: t('settle.mark_paid_title'),
        confirmLabel: t('settle.mark_paid_action'),
        cancelLabel: t('common.cancel'),
      },
    );
    if (!isConfirmed) return;
    markingSettlementRef.current = true;
    try {
      await firebaseService.markSettlementPaid(groupId, {
        from: settlement.from,
        to: settlement.to,
        amount: settlement.amount,
        completedBy: user.uid,
        completedByMemberId: currentMemberId,
      });
      toast.success(t('settle.mark_paid_toast'));
    } catch (error) {
      console.error('Mark settlement paid error:', error);
      toast.error(t('common.error'));
    } finally {
      markingSettlementRef.current = false;
    }
  };

  const handleUnmarkSettlement = async (settlementId: string) => {
    if (!user || !groupId) return;
    const record = completedSettlements.find(s => s.id === settlementId);
    if (!record) return;
    if (record.completedBy !== user.uid && !isHost) {
      toast.error(t('settle.unmark_not_allowed'));
      return;
    }
    const isConfirmed = await confirm(t('settle.unmark_msg'), {
      title: t('settle.unmark_title'),
      confirmLabel: t('settle.unmark_action'),
      cancelLabel: t('common.cancel'),
    });
    if (!isConfirmed) return;
    try {
      await firebaseService.unmarkSettlement(groupId, settlementId);
      toast.success(t('settle.unmark_toast'));
    } catch (error) {
      console.error('Unmark settlement error:', error);
      toast.error(t('common.error'));
    }
  };

  const value = {
    groupId, currentGroup, myGroups, members, expenses, completedSettlements,
    currentMemberId, currentMember,
    isHost, isSettled,
    isLoading,
    handleCreateGroup, handleJoinGroup, handleLeaveGroup, handleDeleteGroup,
    handleSelectMember, handleCreateMember, handleCreateMemberByHost, handleDeleteMember, handleUnclaimMember, handleUpdateProfile,
    handleUpdateGroupName, handleUpdateGroupCurrencySettings, handleAddExpense, handleUpdateExpense, handleDeleteExpense,
    handleSettleGroup, handleUnsettleGroup,
    handleMarkSettlementPaid, handleUnmarkSettlement,
  };

  return (
    <GroupContext.Provider value={value}>
      {children}
    </GroupContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useGroup() {
  const context = useContext(GroupContext);
  if (context === undefined) {
    throw new Error('useGroup must be used within a GroupProvider');
  }
  return context;
}

