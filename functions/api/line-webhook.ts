export const onRequestPost: PagesFunction<{
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  APP_URL?: string;
  LINE_BOT_USER_ID?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
}> = async (context) => {
  const { request, env } = context;

  // 1. 取得 LINE Webhook 傳來的原始 Body 文字 (驗證簽章必須使用原始文字)
  const bodyText = await request.text();

  // 2. 取得 LINE 傳來的簽章標頭
  const signature = request.headers.get("x-line-signature");

  if (!signature) {
    return new Response("Missing signature", { status: 401 });
  }

  if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    console.error("Missing environment variables: LINE_CHANNEL_SECRET or LINE_CHANNEL_ACCESS_TOKEN");
    return new Response("Server configuration error", { status: 500 });
  }

  // 3. 驗證數位簽章 (確認此請求來自 LINE 官方伺服器而非惡意假冒)
  const isValid = await verifyLineSignature(bodyText, env.LINE_CHANNEL_SECRET, signature);
  if (!isValid) {
    return new Response("Invalid signature", { status: 403 });
  }

  // 4. 解析 Webhook 事件
  let payload: {
    events?: LineWebhookEvent[];
  };
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return new Response("Invalid JSON payload", { status: 400 });
  }

  const events = payload.events || [];
  const appUrl = env.APP_URL || "https://preview.slice-75o.pages.dev";

  for (const event of events) {
    // 4.1 當機器人被邀請加入群組時 (join)
    if (event.type === "join" && event.source?.type === "group" && event.source.groupId) {
      const replyToken = event.replyToken;
      const lineGroupId = event.source.groupId;

      const bindUrl = `${appUrl}/group-bind?lineGroupId=${lineGroupId}`;
      const welcomeText = `🎉 感謝邀請 SLICE 記帳機器人！\n\n為了在此群組同步結算明細，請點選以下連結將此 LINE 群組與您的 SLICE 網頁群組進行綁定：\n\n👉 ${bindUrl}\n\n（綁定後，當主辦人點擊「結算群組」時，我就會把結算明細發送到這裡喔！）`;

      await replyLineMessages(replyToken, [{ type: "text", text: welcomeText }], env.LINE_CHANNEL_ACCESS_TOKEN);
      continue;
    }

    // 4.2 當機器人退出或被移出群組時 (leave)
    if (event.type === "leave" && event.source?.type === "group" && event.source.groupId) {
      const lineGroupId = event.source.groupId;

      if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
        try {
          await unbindLineGroupIdFromFirestore(
            env.FIREBASE_PROJECT_ID,
            env.FIREBASE_CLIENT_EMAIL,
            env.FIREBASE_PRIVATE_KEY,
            lineGroupId
          );
        } catch (dbErr) {
          console.error("Failed to unbind lineGroupId in webhook:", dbErr);
        }
      } else {
        console.warn("Missing FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, or FIREBASE_PRIVATE_KEY. Skipping DB unbind.");
      }
      continue;
    }

    // 4.3 群組聊天室訊息：僅在標記 (Mentioned) 機器人時回應服務選單（完全隔離，不影響個人私訊）
    if (event.source?.type === "group") {
      if (event.type === "message" && event.message?.type === "text" && event.replyToken) {
        const isMentionedById = env.LINE_BOT_USER_ID && event.message.mention?.mentionees?.some(
          m => m.userId === env.LINE_BOT_USER_ID
        );

        if (!isMentionedById) {
          continue;
        }

        const servicesFlex = createServicesFlexMessage(appUrl, event.source.groupId || null);
        await replyLineMessages(event.replyToken, [
          {
            type: "flex",
            altText: "【SLICE】服務選單與說明",
            contents: servicesFlex,
          }
        ], env.LINE_CHANNEL_ACCESS_TOKEN);
      }
      continue;
    }

    // 4.4 1 對 1 個人私訊 (user)：處理帳號綁定、群組綁定/切換、與記帳流程
    if (event.source?.type === "user" && event.source.userId && event.replyToken) {
      if (
        (event.type === "message" && event.message?.type === "text") ||
        event.type === "postback"
      ) {
        try {
          await handlePersonalChatEvent(event, env, appUrl);
        } catch (err) {
          console.error("Error handling personal chat event:", err);
          await replyLineMessages(
            event.replyToken,
            [{ type: "text", text: "抱歉，處理時發生錯誤，請稍後再試。" }],
            env.LINE_CHANNEL_ACCESS_TOKEN
          );
        }
      }
    }
  }

  // 5. 成功處理後，必須回傳 HTTP 200 OK
  return new Response("OK", { status: 200 });
};

// ============================================================================
// Types
// ============================================================================

interface LineWebhookEvent {
  type: string;
  replyToken?: string;
  source?: {
    type: string;
    groupId?: string;
    userId?: string;
  };
  message?: {
    type: string;
    text?: string;
    mention?: {
      mentionees?: Array<{
        index: number;
        length: number;
        type: string;
        userId?: string;
      }>;
    };
  };
  postback?: {
    data: string;
  };
}

interface EnvConfig {
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  APP_URL?: string;
  LINE_BOT_USER_ID?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
}

interface PaymentEntry {
  memberId: string;
  amount: number;
}

interface DraftExpense {
  step:
    | "description"
    | "amount"
    | "currency"
    | "paid_by"
    | "multi_payer_select"
    | "multi_payer_amount"
    | "split_among"
    | "custom_split_amount"
    | "confirm";
  groupId: string;
  description?: string;
  amount?: number;
  currency?: string;
  isMultiplePayers?: boolean;
  paidBy?: string;
  payments?: PaymentEntry[];
  pendingPayerId?: string;
  isCustomSplit?: boolean;
  splitAmong?: string[];
  splits?: PaymentEntry[];
  customSplitIndex?: number;
  updatedAt?: string;
}

interface GroupDoc {
  id: string;
  name: string;
  createdBy: string;
  settledAt?: unknown;
  defaultCurrency?: string;
  currencies?: Array<{ code: string; rate: number }>;
}

interface MemberDoc {
  id: string;
  name: string;
  userId?: string | null;
}

// ============================================================================
// Personal Chat (1-on-1) Handler
// ============================================================================

async function handlePersonalChatEvent(
  event: LineWebhookEvent,
  env: EnvConfig,
  appUrl: string
): Promise<void> {
  const replyToken = event.replyToken!;
  const lineUserId = event.source!.userId!;

  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    await replyLineMessages(
      replyToken,
      [{ type: "text", text: "系統尚未設定資料庫連線，請聯絡管理員。" }],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  const projectId = env.FIREBASE_PROJECT_ID;
  const fsToken = await getFirestoreAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);

  // 1. 檢查 LINE 帳號是否已綁定 SLICE 帳號
  const lineUserDoc = await firestoreGetDoc(projectId, fsToken, `lineUsers/${lineUserId}`);
  const firebaseUid = lineUserDoc?.firebaseUid as string | undefined;

  if (!lineUserDoc || !firebaseUid) {
    const token = crypto.randomUUID().replace(/-/g, "");
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await firestoreSetDoc(projectId, fsToken, `lineBindTokens/${token}`, {
      lineUserId,
      used: false,
      expiresAt,
      createdAt: new Date(),
    });

    const bindUrl = `${appUrl}/line-bind?token=${token}`;
    await replyLineMessages(
      replyToken,
      [
        {
          type: "flex",
          altText: "【SLICE】請先綁定您的 SLICE 帳號",
          contents: createAccountBindFlexMessage(bindUrl),
        },
      ],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  const activeGroupId = (lineUserDoc.activeGroupId as string | null | undefined) ?? null;
  const draftExpense = (lineUserDoc.draftExpense as DraftExpense | null | undefined) ?? null;

  const text = event.type === "message" ? (event.message?.text || "").trim() : "";
  const postbackParams = event.type === "postback" && event.postback?.data
    ? new URLSearchParams(event.postback.data)
    : null;
  const action = postbackParams?.get("action") || "";

  // 2. 全域指令：取消記帳
  if (action === "cancel_expense" || /^(取消|cancel)$/i.test(text)) {
    await firestorePatchDoc(projectId, fsToken, `lineUsers/${lineUserId}`, {
      draftExpense: null,
      updatedAt: new Date(),
    }, ["draftExpense", "updatedAt"]);

    const activeInfo = activeGroupId
      ? await loadGroupAndMember(projectId, fsToken, activeGroupId, firebaseUid)
      : null;

    await replyLineMessages(
      replyToken,
      [
        {
          type: "flex",
          altText: "【SLICE】已取消操作",
          contents: createPersonalMenuFlex(
            activeInfo?.group ?? null,
            activeInfo?.member ?? null,
            appUrl,
            "已取消目前操作。"
          ),
        },
      ],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  // 3. 全域指令：列出 / 切換群組
  if (
    action === "list_groups" ||
    /^(切換群組|群組|綁定群組|switch|groups)$/i.test(text)
  ) {
    await showGroupSelector(projectId, fsToken, lineUserId, firebaseUid, activeGroupId, replyToken, env.LINE_CHANNEL_ACCESS_TOKEN, appUrl);
    return;
  }

  // 4. Postback：選擇綁定群組
  if (action === "select_group") {
    const targetGroupId = postbackParams?.get("groupId");
    if (!targetGroupId) {
      await replyText(replyToken, "無效的群組選擇，請重試。", env.LINE_CHANNEL_ACCESS_TOKEN);
      return;
    }

    const info = await loadGroupAndMember(projectId, fsToken, targetGroupId, firebaseUid);
    if (!info || !info.member) {
      await replyText(replyToken, "找不到此群組，或您尚未在該群組認領成員身分。", env.LINE_CHANNEL_ACCESS_TOKEN);
      return;
    }

    await firestorePatchDoc(projectId, fsToken, `lineUsers/${lineUserId}`, {
      activeGroupId: targetGroupId,
      draftExpense: null,
      updatedAt: new Date(),
    }, ["activeGroupId", "draftExpense", "updatedAt"]);

    await replyLineMessages(
      replyToken,
      [
        {
          type: "flex",
          altText: `【SLICE】已綁定群組：${info.group.name}`,
          contents: createPersonalMenuFlex(
            info.group,
            info.member,
            appUrl,
            `✅ 已切換並綁定至「${info.group.name}」（身分：${info.member.name}）`
          ),
        },
      ],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  // 5. 全域指令：顯示主選單
  if (action === "menu" || /^(選單|菜單|menu|help|說明)$/i.test(text)) {
    const activeInfo = activeGroupId
      ? await loadGroupAndMember(projectId, fsToken, activeGroupId, firebaseUid)
      : null;

    await replyLineMessages(
      replyToken,
      [
        {
          type: "flex",
          altText: "【SLICE】個人記帳選單",
          contents: createPersonalMenuFlex(activeInfo?.group ?? null, activeInfo?.member ?? null, appUrl),
        },
      ],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  // 6. 開始新增支出
  if (action === "start_expense" || /^(記帳|新增|\+|add)$/i.test(text)) {
    if (!activeGroupId) {
      await showGroupSelector(
        projectId,
        fsToken,
        lineUserId,
        firebaseUid,
        null,
        replyToken,
        env.LINE_CHANNEL_ACCESS_TOKEN,
        appUrl,
        "請先選擇一個要記帳的 SLICE 群組："
      );
      return;
    }

    const info = await loadGroupAndMember(projectId, fsToken, activeGroupId, firebaseUid);
    if (!info || !info.member) {
      await showGroupSelector(
        projectId,
        fsToken,
        lineUserId,
        firebaseUid,
        null,
        replyToken,
        env.LINE_CHANNEL_ACCESS_TOKEN,
        appUrl,
        "原本綁定的群組已失效，請重新選擇群組："
      );
      return;
    }

    if (info.group.settledAt) {
      await replyLineMessages(
        replyToken,
        [
          {
            type: "flex",
            altText: "此群組已結算鎖定",
            contents: createPersonalMenuFlex(
              info.group,
              info.member,
              appUrl,
              `⚠️「${info.group.name}」目前已結算鎖定，無法新增支出。請切換其他群組或至網頁取消結算。`
            ),
          },
        ],
        env.LINE_CHANNEL_ACCESS_TOKEN
      );
      return;
    }

    const newDraft: DraftExpense = {
      step: "description",
      groupId: activeGroupId,
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(projectId, fsToken, lineUserId, newDraft);

    await replyLineMessages(
      replyToken,
      [
        {
          type: "text",
          text: `📝 記帳群組：【${info.group.name}】\n\n步驟 1/4：請輸入消費項目名稱\n（例如：晚餐、計程車）`,
          quickReply: { items: [cancelQuickReplyItem()] },
        },
      ],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  // 7. 處理進行中的記帳流程 (ExpenseModal 對話狀態機)
  if (draftExpense) {
    await handleDraftExpenseStep(
      draftExpense,
      text,
      action,
      postbackParams,
      projectId,
      fsToken,
      lineUserId,
      firebaseUid,
      replyToken,
      env.LINE_CHANNEL_ACCESS_TOKEN,
      appUrl
    );
    return;
  }

  // 8. 預設回覆：若尚未綁定群組則引導選擇群組，否則顯示個人主選單
  if (!activeGroupId) {
    await showGroupSelector(
      projectId,
      fsToken,
      lineUserId,
      firebaseUid,
      null,
      replyToken,
      env.LINE_CHANNEL_ACCESS_TOKEN,
      appUrl,
      "歡迎使用 SLICE 個人記帳助手！請先選擇您要記帳的群組："
    );
    return;
  }

  const activeInfo = await loadGroupAndMember(projectId, fsToken, activeGroupId, firebaseUid);
  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: "【SLICE】個人記帳選單",
        contents: createPersonalMenuFlex(activeInfo?.group ?? null, activeInfo?.member ?? null, appUrl),
      },
    ],
    env.LINE_CHANNEL_ACCESS_TOKEN
  );
}

// ============================================================================
// Conversational Expense Flow (mirrors ExpenseModal.tsx)
// ============================================================================

async function handleDraftExpenseStep(
  draft: DraftExpense,
  text: string,
  action: string,
  postbackParams: URLSearchParams | null,
  projectId: string,
  fsToken: string,
  lineUserId: string,
  firebaseUid: string,
  replyToken: string,
  channelAccessToken: string,
  appUrl: string
): Promise<void> {
  const info = await loadGroupAndMember(projectId, fsToken, draft.groupId, firebaseUid);
  if (!info || !info.member) {
    await saveDraft(projectId, fsToken, lineUserId, null);
    await replyText(replyToken, "找不到綁定的群組或成員資料，已重設記帳流程，請重新選擇群組。", channelAccessToken);
    return;
  }

  if (info.group.settledAt) {
    await saveDraft(projectId, fsToken, lineUserId, null);
    await replyText(replyToken, `「${info.group.name}」已結算鎖定，無法新增支出。`, channelAccessToken);
    return;
  }

  const { group, members, member: currentMember } = info;
  const defaultCurrency = group.defaultCurrency || "TWD";
  const groupCurrencies =
    group.currencies && group.currencies.length > 0
      ? group.currencies
      : [{ code: defaultCurrency, rate: 1 }];

  // Step 1: Description
  if (draft.step === "description") {
    if (!text) {
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: "請輸入文字作為消費項目名稱（例如：晚餐、咖啡）：",
            quickReply: { items: [cancelQuickReplyItem()] },
          },
        ],
        channelAccessToken
      );
      return;
    }
    const trimmed = text.slice(0, 100);
    const nextDraft: DraftExpense = {
      ...draft,
      step: "amount",
      description: trimmed,
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(projectId, fsToken, lineUserId, nextDraft);

    await replyLineMessages(
      replyToken,
      [
        {
          type: "text",
          text: `✅ 項目：${trimmed}\n\n步驟 2/4：請輸入消費金額（數字）：`,
          quickReply: { items: [cancelQuickReplyItem()] },
        },
      ],
      channelAccessToken
    );
    return;
  }

  // Step 2: Amount
  if (draft.step === "amount") {
    const parsedAmount = parseFloat(text.replace(/,/g, ""));
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: "請輸入大於 0 的有效數字金額（例如：350 或 12.5）：",
            quickReply: { items: [cancelQuickReplyItem()] },
          },
        ],
        channelAccessToken
      );
      return;
    }

    if (groupCurrencies.length > 1) {
      const nextDraft: DraftExpense = {
        ...draft,
        step: "currency",
        amount: parsedAmount,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);

      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: `✅ 金額：${parsedAmount}\n\n請選擇這筆消費的幣別：`,
            quickReply: {
              items: [
                ...groupCurrencies.slice(0, 12).map((c) => ({
                  type: "action",
                  action: {
                    type: "postback",
                    label: c.code === defaultCurrency ? `${c.code} (預設)` : c.code,
                    data: `action=set_currency&code=${encodeURIComponent(c.code)}`,
                    displayText: c.code,
                  },
                })),
                cancelQuickReplyItem(),
              ],
            },
          },
        ],
        channelAccessToken
      );
      return;
    }

    const nextDraft: DraftExpense = {
      ...draft,
      step: "paid_by",
      amount: parsedAmount,
      currency: defaultCurrency,
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(projectId, fsToken, lineUserId, nextDraft);
    await replyPaidByFlex(replyToken, nextDraft, members, currentMember, channelAccessToken);
    return;
  }

  // Step 2b: Currency (when multi-currency)
  if (draft.step === "currency") {
    const code = action === "set_currency" ? postbackParams?.get("code") || "" : text;
    const matched = groupCurrencies.find((c) => c.code.toLowerCase() === code.toLowerCase());
    if (!matched) {
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: `請選擇群組支援的幣別（${groupCurrencies.map((c) => c.code).join("、")}）：`,
            quickReply: {
              items: [
                ...groupCurrencies.slice(0, 12).map((c) => ({
                  type: "action",
                  action: {
                    type: "postback",
                    label: c.code,
                    data: `action=set_currency&code=${encodeURIComponent(c.code)}`,
                    displayText: c.code,
                  },
                })),
                cancelQuickReplyItem(),
              ],
            },
          },
        ],
        channelAccessToken
      );
      return;
    }

    const nextDraft: DraftExpense = {
      ...draft,
      step: "paid_by",
      currency: matched.code,
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(projectId, fsToken, lineUserId, nextDraft);
    await replyPaidByFlex(replyToken, nextDraft, members, currentMember, channelAccessToken);
    return;
  }

  // Step 3: Paid By (Single or Multiple)
  if (draft.step === "paid_by") {
    if (action === "set_payer") {
      const memberId = postbackParams?.get("memberId");
      if (!memberId || !members.some((m) => m.id === memberId)) {
        await replyPaidByFlex(replyToken, draft, members, currentMember, channelAccessToken);
        return;
      }
      const nextDraft: DraftExpense = {
        ...draft,
        step: "split_among",
        isMultiplePayers: false,
        paidBy: memberId,
        payments: [{ memberId, amount: draft.amount! }],
        splitAmong: [],
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replySplitAmongFlex(replyToken, nextDraft, members, channelAccessToken);
      return;
    }

    if (action === "start_multi_payer" && members.length >= 2) {
      const nextDraft: DraftExpense = {
        ...draft,
        step: "multi_payer_select",
        isMultiplePayers: true,
        payments: [],
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replyMultiPayerSelectFlex(replyToken, nextDraft, members, channelAccessToken);
      return;
    }

    await replyPaidByFlex(replyToken, draft, members, currentMember, channelAccessToken);
    return;
  }

  // Step 3b: Multi-payer member selection
  if (draft.step === "multi_payer_select") {
    if (action === "pick_multi_payer") {
      const memberId = postbackParams?.get("memberId") || "";
      const picked = members.find((m) => m.id === memberId);
      if (!picked) {
        await replyMultiPayerSelectFlex(replyToken, draft, members, channelAccessToken);
        return;
      }
      const totalPaid = (draft.payments || []).reduce((s, p) => s + p.amount, 0);
      const remaining = Math.max(0, +(draft.amount! - totalPaid).toFixed(2));
      const nextDraft: DraftExpense = {
        ...draft,
        step: "multi_payer_amount",
        pendingPayerId: memberId,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: `請輸入「${picked.name}」先墊付的金額：\n（總金額 ${draft.amount} ${draft.currency}，尚餘 ${remaining}）`,
            quickReply: {
              items: [
                ...(remaining > 0
                  ? [{
                      type: "action",
                      action: {
                        type: "message",
                        label: `填入剩餘 (${remaining})`.slice(0, 20),
                        text: String(remaining),
                      },
                    }]
                  : []),
                cancelQuickReplyItem(),
              ],
            },
          },
        ],
        channelAccessToken
      );
      return;
    }

    if (action === "multi_payer_done") {
      const payments = (draft.payments || []).filter((p) => p.amount > 0);
      const totalPaid = payments.reduce((s, p) => s + p.amount, 0);
      if (payments.length > 0 && Math.abs(totalPaid - draft.amount!) < 0.01) {
        const nextDraft: DraftExpense = {
          ...draft,
          step: "split_among",
          paidBy: payments[0].memberId,
          payments,
          splitAmong: [],
          updatedAt: new Date().toISOString(),
        };
        await saveDraft(projectId, fsToken, lineUserId, nextDraft);
        await replySplitAmongFlex(replyToken, nextDraft, members, channelAccessToken);
        return;
      }
    }

    await replyMultiPayerSelectFlex(replyToken, draft, members, channelAccessToken);
    return;
  }

  // Step 3c: Multi-payer amount input
  if (draft.step === "multi_payer_amount") {
    const val = parseFloat(text.replace(/,/g, ""));
    if (!Number.isFinite(val) || val < 0) {
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: "請輸入有效的數字金額（大於等於 0）：",
            quickReply: { items: [cancelQuickReplyItem()] },
          },
        ],
        channelAccessToken
      );
      return;
    }

    const existing = draft.payments || [];
    const filtered = existing.filter((p) => p.memberId !== draft.pendingPayerId);
    const updatedPayments = val > 0 && draft.pendingPayerId
      ? [...filtered, { memberId: draft.pendingPayerId, amount: val }]
      : filtered;

    const totalPaid = updatedPayments.reduce((s, p) => s + p.amount, 0);
    if (updatedPayments.length > 0 && Math.abs(totalPaid - draft.amount!) < 0.01) {
      const nextDraft: DraftExpense = {
        ...draft,
        step: "split_among",
        paidBy: updatedPayments[0].memberId,
        payments: updatedPayments,
        pendingPayerId: undefined,
        splitAmong: [],
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replySplitAmongFlex(replyToken, nextDraft, members, channelAccessToken);
      return;
    }

    const nextDraft: DraftExpense = {
      ...draft,
      step: "multi_payer_select",
      payments: updatedPayments,
      pendingPayerId: undefined,
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(projectId, fsToken, lineUserId, nextDraft);
    await replyMultiPayerSelectFlex(replyToken, nextDraft, members, channelAccessToken);
    return;
  }

  // Step 4: Split Among (Equal or Custom)
  if (draft.step === "split_among") {
    if (action === "split_all") {
      const allIds = members.map((m) => m.id);
      const splits = calculateEvenSplit(draft.amount!, allIds);
      const nextDraft: DraftExpense = {
        ...draft,
        step: "confirm",
        isCustomSplit: false,
        splitAmong: allIds,
        splits,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replyConfirmExpenseFlex(replyToken, nextDraft, group, members, channelAccessToken);
      return;
    }

    if (action === "toggle_split") {
      const memberId = postbackParams?.get("memberId") || "";
      if (members.some((m) => m.id === memberId)) {
        const current = draft.splitAmong || [];
        const updated = current.includes(memberId)
          ? current.filter((id) => id !== memberId)
          : [...current, memberId];
        const nextDraft: DraftExpense = {
          ...draft,
          splitAmong: updated,
          updatedAt: new Date().toISOString(),
        };
        await saveDraft(projectId, fsToken, lineUserId, nextDraft);
        await replySplitAmongFlex(replyToken, nextDraft, members, channelAccessToken);
        return;
      }
    }

    if (action === "split_next") {
      const selected = draft.splitAmong || [];
      if (selected.length === 0) {
        await replySplitAmongFlex(replyToken, draft, members, channelAccessToken, "⚠️ 請至少選擇一位分帳成員");
        return;
      }
      const splits = calculateEvenSplit(draft.amount!, selected);
      const nextDraft: DraftExpense = {
        ...draft,
        step: "confirm",
        isCustomSplit: false,
        splits,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replyConfirmExpenseFlex(replyToken, nextDraft, group, members, channelAccessToken);
      return;
    }

    if (action === "start_custom_split") {
      const nextDraft: DraftExpense = {
        ...draft,
        step: "custom_split_amount",
        isCustomSplit: true,
        splits: [],
        customSplitIndex: 0,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await promptCustomSplitMember(replyToken, nextDraft, members, channelAccessToken);
      return;
    }

    await replySplitAmongFlex(replyToken, draft, members, channelAccessToken);
    return;
  }

  // Step 4b: Custom Split sequential input
  if (draft.step === "custom_split_amount") {
    if (action === "restart_custom_split") {
      const nextDraft: DraftExpense = {
        ...draft,
        splits: [],
        customSplitIndex: 0,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await promptCustomSplitMember(replyToken, nextDraft, members, channelAccessToken);
      return;
    }
    if (action === "switch_to_equal_split") {
      const nextDraft: DraftExpense = {
        ...draft,
        step: "split_among",
        isCustomSplit: false,
        splits: [],
        splitAmong: [],
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await replySplitAmongFlex(replyToken, nextDraft, members, channelAccessToken);
      return;
    }

    const val = parseFloat(text.replace(/,/g, ""));
    if (!Number.isFinite(val) || val < 0) {
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: "請輸入有效的數字金額（大於等於 0，不參與分帳請輸入 0）：",
            quickReply: { items: [cancelQuickReplyItem()] },
          },
        ],
        channelAccessToken
      );
      return;
    }

    const idx = draft.customSplitIndex ?? 0;
    const targetMember = members[idx];
    const currentSplits = (draft.splits || []).filter((s) => s.memberId !== targetMember.id);
    if (val > 0) {
      currentSplits.push({ memberId: targetMember.id, amount: val });
    }

    const nextIdx = idx + 1;
    if (nextIdx < members.length) {
      const nextDraft: DraftExpense = {
        ...draft,
        splits: currentSplits,
        customSplitIndex: nextIdx,
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(projectId, fsToken, lineUserId, nextDraft);
      await promptCustomSplitMember(replyToken, nextDraft, members, channelAccessToken);
      return;
    }

    // All members entered — validate total matches amount
    const totalSplit = currentSplits.reduce((s, item) => s + item.amount, 0);
    if (currentSplits.length === 0 || Math.abs(totalSplit - draft.amount!) >= 0.01) {
      const diff = (draft.amount! - totalSplit).toFixed(2);
      await replyLineMessages(
        replyToken,
        [
          {
            type: "text",
            text: `⚠️ 自訂分帳總和 (${totalSplit.toFixed(2)}) 與消費金額 (${draft.amount}) 不符（差額 ${diff}）。`,
            quickReply: {
              items: [
                {
                  type: "action",
                  action: {
                    type: "postback",
                    label: "🔄 重新輸入自訂金額",
                    data: "action=restart_custom_split",
                  },
                },
                {
                  type: "action",
                  action: {
                    type: "postback",
                    label: "✅ 改用平分",
                    data: "action=switch_to_equal_split",
                  },
                },
                cancelQuickReplyItem(),
              ],
            },
          },
        ],
        channelAccessToken
      );
      return;
    }

    const nextDraft: DraftExpense = {
      ...draft,
      step: "confirm",
      splits: currentSplits,
      splitAmong: currentSplits.map((s) => s.memberId),
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(projectId, fsToken, lineUserId, nextDraft);
    await replyConfirmExpenseFlex(replyToken, nextDraft, group, members, channelAccessToken);
    return;
  }

  // Step 5: Confirm & Save Expense
  if (draft.step === "confirm") {
    if (action === "confirm_expense") {
      const expensePayload = {
        description: draft.description!,
        amount: draft.amount!,
        currency: draft.currency || defaultCurrency,
        paidBy: draft.paidBy || currentMember.id,
        payments: draft.payments || [{ memberId: draft.paidBy || currentMember.id, amount: draft.amount! }],
        splitAmong: draft.splitAmong || [],
        splits: draft.splits || calculateEvenSplit(draft.amount!, draft.splitAmong || []),
        createdBy: currentMember.id,
        createdAt: new Date(),
      };

      await firestoreAddDoc(projectId, fsToken, `groups/${group.id}/expenses`, expensePayload);
      await saveDraft(projectId, fsToken, lineUserId, null);

      await replyLineMessages(
        replyToken,
        [
          {
            type: "flex",
            altText: `【SLICE】已新增支出：${expensePayload.description} ${expensePayload.amount}`,
            contents: createExpenseSavedFlex(draft, group, members, appUrl),
          },
        ],
        channelAccessToken
      );
      return;
    }

    await replyConfirmExpenseFlex(replyToken, draft, group, members, channelAccessToken);
  }
}

// ============================================================================
// Group & Member Loading Helpers
// ============================================================================

async function loadGroupAndMember(
  projectId: string,
  fsToken: string,
  groupId: string,
  firebaseUid: string
): Promise<{ group: GroupDoc; members: MemberDoc[]; member: MemberDoc | null } | null> {
  const groupData = await firestoreGetDoc(projectId, fsToken, `groups/${groupId}`);
  if (!groupData) return null;

  const memberDocs = await firestoreListCollection(projectId, fsToken, `groups/${groupId}/members`);
  const members: MemberDoc[] = memberDocs.map((m) => ({
    id: m.id,
    name: (m.data.name as string) || "Unnamed",
    userId: (m.data.userId as string | null | undefined) ?? null,
  }));

  const currentMember = members.find((m) => m.userId === firebaseUid) ?? null;

  const group: GroupDoc = {
    id: groupId,
    name: (groupData.name as string) || "SLICE Group",
    createdBy: (groupData.createdBy as string) || "",
    settledAt: groupData.settledAt,
    defaultCurrency: groupData.defaultCurrency as string | undefined,
    currencies: groupData.currencies as Array<{ code: string; rate: number }> | undefined,
  };

  return { group, members, member: currentMember };
}

async function showGroupSelector(
  projectId: string,
  fsToken: string,
  lineUserId: string,
  firebaseUid: string,
  activeGroupId: string | null,
  replyToken: string,
  channelAccessToken: string,
  appUrl: string,
  introText?: string
): Promise<void> {
  const userDoc = await firestoreGetDoc(projectId, fsToken, `users/${firebaseUid}`);
  const joinedIds = Array.isArray(userDoc?.joinedGroupIds) ? (userDoc!.joinedGroupIds as string[]) : [];

  const createdDocs = await firestoreRunQuery(projectId, fsToken, {
    from: [{ collectionId: "groups" }],
    where: {
      fieldFilter: {
        field: { fieldPath: "createdBy" },
        op: "EQUAL",
        value: { stringValue: firebaseUid },
      },
    },
  });

  const groupIdSet = new Set<string>(joinedIds);
  for (const d of createdDocs) {
    groupIdSet.add(d.id);
  }

  const groups: GroupDoc[] = [];
  for (const gid of groupIdSet) {
    const gData = await firestoreGetDoc(projectId, fsToken, `groups/${gid}`);
    if (gData) {
      groups.push({
        id: gid,
        name: (gData.name as string) || "SLICE Group",
        createdBy: (gData.createdBy as string) || "",
        settledAt: gData.settledAt,
      });
    }
  }

  if (groups.length === 0) {
    await replyLineMessages(
      replyToken,
      [
        {
          type: "text",
          text: `您目前還沒有加入任何 SLICE 群組。\n請先前往 SLICE 建立或加入群組後，再回來選擇群組：\n👉 ${appUrl}`,
        },
      ],
      channelAccessToken
    );
    return;
  }

  // Clear any stale draft when switching groups
  await firestorePatchDoc(projectId, fsToken, `lineUsers/${lineUserId}`, {
    draftExpense: null,
    updatedAt: new Date(),
  }, ["draftExpense", "updatedAt"]);

  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: "【SLICE】選擇要綁定的群組",
        contents: createGroupSelectorFlex(groups.slice(0, 10), activeGroupId, introText),
      },
    ],
    channelAccessToken
  );
}

async function saveDraft(
  projectId: string,
  fsToken: string,
  lineUserId: string,
  draft: DraftExpense | null
): Promise<void> {
  await firestorePatchDoc(projectId, fsToken, `lineUsers/${lineUserId}`, {
    draftExpense: draft,
    updatedAt: new Date(),
  }, ["draftExpense", "updatedAt"]);
}

function calculateEvenSplit(amount: number, splitAmong: string[]): PaymentEntry[] {
  const count = splitAmong.length;
  if (count === 0) return [];
  const totalCents = Math.round(amount * 100);
  const baseCents = Math.floor(totalCents / count);
  const remainderCents = totalCents % count;
  return splitAmong.map((memberId, index) => ({
    memberId,
    amount: (baseCents + (index < remainderCents ? 1 : 0)) / 100,
  }));
}

// ============================================================================
// Flex Message Builders & Prompts
// ============================================================================

function cancelQuickReplyItem() {
  return {
    type: "action",
    action: {
      type: "postback",
      label: "❌ 取消記帳",
      data: "action=cancel_expense",
      displayText: "取消",
    },
  };
}

function createAccountBindFlexMessage(bindUrl: string) {
  return {
    type: "bubble",
    size: "mega",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#FF6B35",
      contents: [
        {
          type: "text",
          text: "綁定 SLICE 帳號",
          weight: "bold",
          color: "#FFFFFF",
          size: "lg",
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: [
        {
          type: "text",
          text: "請先將此 LINE 帳號與您的 SLICE 帳號綁定，即可在個人聊天室直接記帳到指定群組！",
          size: "sm",
          color: "#1A1A2E",
          wrap: true,
        },
        {
          type: "text",
          text: "（此連結有效時間為 15 分鐘）",
          size: "xs",
          color: "#888888",
        },
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#1A1A2E",
          action: {
            type: "uri",
            label: "前往綁定 SLICE 帳號",
            uri: bindUrl,
          },
        },
      ],
    },
  };
}

function createPersonalMenuFlex(
  activeGroup: GroupDoc | null,
  currentMember: MemberDoc | null,
  appUrl: string,
  bannerText?: string
) {
  const bodyContents: Record<string, unknown>[] = [];
  if (bannerText) {
    bodyContents.push({
      type: "text",
      text: bannerText,
      size: "sm",
      color: "#1A1A2E",
      weight: "bold",
      wrap: true,
    });
    bodyContents.push({ type: "separator", margin: "md" });
  }

  if (activeGroup) {
    bodyContents.push({
      type: "text",
      text: "目前綁定群組",
      size: "xs",
      color: "#888888",
      margin: bannerText ? "md" : "none",
    });
    bodyContents.push({
      type: "text",
      text: `📌 ${activeGroup.name}`,
      size: "md",
      weight: "bold",
      color: "#1A1A2E",
      wrap: true,
    });
    if (currentMember) {
      bodyContents.push({
        type: "text",
        text: `成員身分：${currentMember.name}`,
        size: "xs",
        color: "#FF6B35",
        weight: "bold",
      });
    }
  } else {
    bodyContents.push({
      type: "text",
      text: "尚未綁定任何記帳群組，請先點擊下方「選擇 / 切換群組」。",
      size: "sm",
      color: "#555555",
      wrap: true,
    });
  }

  const footerButtons: Record<string, unknown>[] = [];
  if (activeGroup) {
    footerButtons.push({
      type: "button",
      style: "primary",
      color: "#FF6B35",
      height: "sm",
      action: {
        type: "postback",
        label: "➕ 記一筆支出",
        data: "action=start_expense",
        displayText: "記帳",
      },
    });
  }
  footerButtons.push({
    type: "button",
    style: "secondary",
    height: "sm",
    action: {
      type: "postback",
      label: activeGroup ? "🔄 切換綁定群組" : "📌 選擇綁定群組",
      data: "action=list_groups",
      displayText: "切換群組",
    },
  });
  footerButtons.push({
    type: "button",
    style: "link",
    height: "sm",
    action: {
      type: "uri",
      label: "開啟 SLICE 網頁版",
      uri: activeGroup ? `${appUrl}/group/${activeGroup.id}` : appUrl,
    },
  });

  return {
    type: "bubble",
    size: "mega",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#1A1A2E",
      contents: [
        {
          type: "text",
          text: "SLICE 個人記帳助手",
          weight: "bold",
          color: "#FFFFFF",
          size: "lg",
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: bodyContents,
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: footerButtons,
    },
  };
}

function createGroupSelectorFlex(groups: GroupDoc[], activeGroupId: string | null, introText?: string) {
  const buttons = groups.map((g) => {
    const isCurrent = g.id === activeGroupId;
    const label = `${isCurrent ? "✓ " : ""}${g.name}`.slice(0, 20);
    return {
      type: "button",
      style: isCurrent ? "primary" : "secondary",
      color: isCurrent ? "#FF6B35" : undefined,
      height: "sm",
      action: {
        type: "postback",
        label,
        data: `action=select_group&groupId=${encodeURIComponent(g.id)}`,
        displayText: `選擇群組：${g.name}`,
      },
    };
  });

  return {
    type: "bubble",
    size: "mega",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#FF6B35",
      contents: [
        {
          type: "text",
          text: "選擇記帳群組",
          weight: "bold",
          color: "#FFFFFF",
          size: "lg",
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "text",
          text: introText || "請點擊要綁定到此個人聊天室的 SLICE 群組：",
          size: "sm",
          color: "#1A1A2E",
          wrap: true,
        },
        ...(groups.length >= 10
          ? [{ type: "text", text: "（僅顯示前 10 個群組）", size: "xs", color: "#888888" }]
          : []),
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: buttons,
    },
  };
}

async function replyPaidByFlex(
  replyToken: string,
  draft: DraftExpense,
  members: MemberDoc[],
  currentMember: MemberDoc,
  channelAccessToken: string
): Promise<void> {
  // Put currentMember first
  const ordered = [
    currentMember,
    ...members.filter((m) => m.id !== currentMember.id),
  ].slice(0, 10);

  const buttons: Record<string, unknown>[] = ordered.map((m) => ({
    type: "button",
    style: m.id === currentMember.id ? "primary" : "secondary",
    color: m.id === currentMember.id ? "#FF6B35" : undefined,
    height: "sm",
    action: {
      type: "postback",
      label: (m.id === currentMember.id ? `${m.name} (我)` : m.name).slice(0, 20),
      data: `action=set_payer&memberId=${encodeURIComponent(m.id)}`,
      displayText: `付款人：${m.name}`,
    },
  }));

  if (members.length >= 2) {
    buttons.push({
      type: "button",
      style: "link",
      height: "sm",
      action: {
        type: "postback",
        label: "👥 多人付款",
        data: "action=start_multi_payer",
        displayText: "多人付款",
      },
    });
  }

  buttons.push({
    type: "button",
    style: "link",
    color: "#888888",
    height: "sm",
    action: {
      type: "postback",
      label: "❌ 取消",
      data: "action=cancel_expense",
      displayText: "取消",
    },
  });

  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: "步驟 3/4：請選擇付款人",
        contents: {
          type: "bubble",
          size: "mega",
          header: {
            type: "box",
            layout: "vertical",
            backgroundColor: "#1A1A2E",
            contents: [
              {
                type: "text",
                text: "步驟 3/4：誰付的錢？",
                weight: "bold",
                color: "#FFFFFF",
                size: "md",
              },
            ],
          },
          body: {
            type: "box",
            layout: "vertical",
            spacing: "xs",
            contents: [
              {
                type: "text",
                text: `${draft.description} • ${draft.amount} ${draft.currency}`,
                size: "sm",
                weight: "bold",
                color: "#FF6B35",
              },
              {
                type: "text",
                text: "請選擇付款人：",
                size: "sm",
                color: "#555555",
              },
            ],
          },
          footer: {
            type: "box",
            layout: "vertical",
            spacing: "xs",
            contents: buttons,
          },
        },
      },
    ],
    channelAccessToken
  );
}

async function replyMultiPayerSelectFlex(
  replyToken: string,
  draft: DraftExpense,
  members: MemberDoc[],
  channelAccessToken: string
): Promise<void> {
  const payments = draft.payments || [];
  const totalPaid = payments.reduce((s, p) => s + p.amount, 0);
  const remaining = +(draft.amount! - totalPaid).toFixed(2);

  const summaryLines = payments.length > 0
    ? payments.map((p) => {
        const name = members.find((m) => m.id === p.memberId)?.name || p.memberId;
        return `• ${name}：${p.amount} ${draft.currency}`;
      }).join("\n")
    : "尚未輸入任何付款人";

  const buttons: Record<string, unknown>[] = members.slice(0, 9).map((m) => {
    const existing = payments.find((p) => p.memberId === m.id);
    const label = existing ? `${m.name} (${existing.amount})` : m.name;
    return {
      type: "button",
      style: "secondary",
      height: "sm",
      action: {
        type: "postback",
        label: label.slice(0, 20),
        data: `action=pick_multi_payer&memberId=${encodeURIComponent(m.id)}`,
        displayText: `設定 ${m.name} 付款金額`,
      },
    };
  });

  if (payments.length > 0 && Math.abs(remaining) < 0.01) {
    buttons.push({
      type: "button",
      style: "primary",
      color: "#FF6B35",
      height: "sm",
      action: {
        type: "postback",
        label: "✅ 下一步：選擇分帳成員",
        data: "action=multi_payer_done",
        displayText: "下一步",
      },
    });
  }

  buttons.push({
    type: "button",
    style: "link",
    color: "#888888",
    height: "sm",
    action: {
      type: "postback",
      label: "❌ 取消",
      data: "action=cancel_expense",
      displayText: "取消",
    },
  });

  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: "多人付款設定",
        contents: {
          type: "bubble",
          size: "mega",
          header: {
            type: "box",
            layout: "vertical",
            backgroundColor: "#1A1A2E",
            contents: [
              {
                type: "text",
                text: "👥 多人付款設定",
                weight: "bold",
                color: "#FFFFFF",
                size: "md",
              },
            ],
          },
          body: {
            type: "box",
            layout: "vertical",
            spacing: "sm",
            contents: [
              {
                type: "text",
                text: `總金額：${draft.amount} ${draft.currency}`,
                size: "sm",
                weight: "bold",
                color: "#1A1A2E",
              },
              {
                type: "text",
                text: summaryLines,
                size: "xs",
                color: "#555555",
                wrap: true,
              },
              {
                type: "text",
                text: remaining === 0 ? "✅ 金額已吻合！" : `尚餘差額：${remaining} ${draft.currency}`,
                size: "xs",
                weight: "bold",
                color: remaining === 0 ? "#0A7A4A" : "#FF6B35",
              },
            ],
          },
          footer: {
            type: "box",
            layout: "vertical",
            spacing: "xs",
            contents: buttons,
          },
        },
      },
    ],
    channelAccessToken
  );
}

async function replySplitAmongFlex(
  replyToken: string,
  draft: DraftExpense,
  members: MemberDoc[],
  channelAccessToken: string,
  warningText?: string
): Promise<void> {
  const selected = draft.splitAmong || [];
  const buttons: Record<string, unknown>[] = [
    {
      type: "button",
      style: "primary",
      color: "#FF6B35",
      height: "sm",
      action: {
        type: "postback",
        label: `✅ 全體平分 (${members.length}人)`,
        data: "action=split_all",
        displayText: "全體平分",
      },
    },
    ...members.slice(0, 8).map((m) => {
      const isChecked = selected.includes(m.id);
      return {
        type: "button",
        style: isChecked ? "primary" : "secondary",
        color: isChecked ? "#1A1A2E" : undefined,
        height: "sm",
        action: {
          type: "postback",
          label: `${isChecked ? "☑ " : "☐ "}${m.name}`.slice(0, 20),
          data: `action=toggle_split&memberId=${encodeURIComponent(m.id)}`,
        },
      };
    }),
  ];

  if (selected.length > 0) {
    buttons.push({
      type: "button",
      style: "primary",
      color: "#0A7A4A",
      height: "sm",
      action: {
        type: "postback",
        label: `➡️ 下一步 (已選 ${selected.length} 人)`,
        data: "action=split_next",
        displayText: "下一步",
      },
    });
  }

  buttons.push({
    type: "button",
    style: "link",
    height: "sm",
    action: {
      type: "postback",
      label: "✏️ 自訂分帳金額",
      data: "action=start_custom_split",
      displayText: "自訂分帳金額",
    },
  });

  buttons.push({
    type: "button",
    style: "link",
    color: "#888888",
    height: "sm",
    action: {
      type: "postback",
      label: "❌ 取消",
      data: "action=cancel_expense",
      displayText: "取消",
    },
  });

  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: "步驟 4/4：請選擇分帳成員",
        contents: {
          type: "bubble",
          size: "mega",
          header: {
            type: "box",
            layout: "vertical",
            backgroundColor: "#1A1A2E",
            contents: [
              {
                type: "text",
                text: "步驟 4/4：與誰分帳？",
                weight: "bold",
                color: "#FFFFFF",
                size: "md",
              },
            ],
          },
          body: {
            type: "box",
            layout: "vertical",
            spacing: "xs",
            contents: [
              {
                type: "text",
                text: `${draft.description} • ${draft.amount} ${draft.currency}`,
                size: "sm",
                weight: "bold",
                color: "#FF6B35",
              },
              {
                type: "text",
                text: warningText || "請點選要參與平分的成員後按「下一步」，或直接「全體平分」：",
                size: "xs",
                color: warningText ? "#D32F2F" : "#555555",
                wrap: true,
              },
            ],
          },
          footer: {
            type: "box",
            layout: "vertical",
            spacing: "xs",
            contents: buttons,
          },
        },
      },
    ],
    channelAccessToken
  );
}

async function promptCustomSplitMember(
  replyToken: string,
  draft: DraftExpense,
  members: MemberDoc[],
  channelAccessToken: string
): Promise<void> {
  const idx = draft.customSplitIndex ?? 0;
  const member = members[idx];
  const totalSoFar = (draft.splits || []).reduce((s, item) => s + item.amount, 0);
  const remaining = Math.max(0, +(draft.amount! - totalSoFar).toFixed(2));

  await replyLineMessages(
    replyToken,
    [
      {
        type: "text",
        text: `✏️ 自訂分帳 (${idx + 1}/${members.length})\n請輸入「${member.name}」應分攤的金額：\n（總金額 ${draft.amount} ${draft.currency}，尚餘 ${remaining}）`,
        quickReply: {
          items: [
            {
              type: "action",
              action: {
                type: "message",
                label: "0 (不分攤)",
                text: "0",
              },
            },
            ...(remaining > 0
              ? [{
                  type: "action",
                  action: {
                    type: "message",
                    label: `填入剩餘 (${remaining})`.slice(0, 20),
                    text: String(remaining),
                  },
                }]
              : []),
            cancelQuickReplyItem(),
          ],
        },
      },
    ],
    channelAccessToken
  );
}

async function replyConfirmExpenseFlex(
  replyToken: string,
  draft: DraftExpense,
  group: GroupDoc,
  members: MemberDoc[],
  channelAccessToken: string
): Promise<void> {
  const memberName = (id: string) => members.find((m) => m.id === id)?.name || id;
  const payerText = (draft.payments || [])
    .map((p) => `${memberName(p.memberId)} (${p.amount})`)
    .join("、");
  const splitText = (draft.splits || [])
    .map((s) => `${memberName(s.memberId)} (${s.amount})`)
    .join("、");

  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: `確認新增支出：${draft.description} ${draft.amount} ${draft.currency}`,
        contents: {
          type: "bubble",
          size: "mega",
          header: {
            type: "box",
            layout: "vertical",
            backgroundColor: "#FF6B35",
            contents: [
              {
                type: "text",
                text: "確認支出明細",
                weight: "bold",
                color: "#FFFFFF",
                size: "lg",
              },
            ],
          },
          body: {
            type: "box",
            layout: "vertical",
            spacing: "sm",
            contents: [
              { type: "text", text: `群組：${group.name}`, size: "xs", color: "#888888" },
              { type: "text", text: draft.description || "", size: "lg", weight: "bold", color: "#1A1A2E", wrap: true },
              { type: "text", text: `${draft.amount} ${draft.currency}`, size: "xl", weight: "bold", color: "#FF6B35" },
              { type: "separator", margin: "md" },
              { type: "text", text: `付款人：${payerText}`, size: "xs", color: "#555555", wrap: true, margin: "md" },
              { type: "text", text: `分帳：${splitText}`, size: "xs", color: "#555555", wrap: true },
            ],
          },
          footer: {
            type: "box",
            layout: "vertical",
            spacing: "sm",
            contents: [
              {
                type: "button",
                style: "primary",
                color: "#0A7A4A",
                action: {
                  type: "postback",
                  label: "✅ 確認新增",
                  data: "action=confirm_expense",
                  displayText: "確認新增",
                },
              },
              {
                type: "button",
                style: "secondary",
                action: {
                  type: "postback",
                  label: "❌ 取消",
                  data: "action=cancel_expense",
                  displayText: "取消",
                },
              },
            ],
          },
        },
      },
    ],
    channelAccessToken
  );
}

function createExpenseSavedFlex(
  draft: DraftExpense,
  group: GroupDoc,
  members: MemberDoc[],
  appUrl: string
) {
  const memberName = (id: string) => members.find((m) => m.id === id)?.name || id;
  const payerText = (draft.payments || []).map((p) => memberName(p.memberId)).join("、");

  return {
    type: "bubble",
    size: "mega",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#0A7A4A",
      contents: [
        {
          type: "text",
          text: "✅ 已成功記帳！",
          weight: "bold",
          color: "#FFFFFF",
          size: "lg",
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        { type: "text", text: `群組：${group.name}`, size: "xs", color: "#888888" },
        { type: "text", text: `${draft.description} — ${draft.amount} ${draft.currency}`, size: "md", weight: "bold", color: "#1A1A2E", wrap: true },
        { type: "text", text: `付款人：${payerText}（共 ${(draft.splitAmong || []).length} 人分帳）`, size: "xs", color: "#555555", wrap: true },
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#FF6B35",
          height: "sm",
          action: {
            type: "postback",
            label: "➕ 再記一筆",
            data: "action=start_expense",
            displayText: "記帳",
          },
        },
        {
          type: "button",
          style: "link",
          height: "sm",
          action: {
            type: "uri",
            label: "在 SLICE 查看明細",
            uri: `${appUrl}/group/${group.id}/expenses`,
          },
        },
      ],
    },
  };
}

// ============================================================================
// Existing LINE Signature, Reply, & Group Services Flex (Untouched behavior)
// ============================================================================

/**
 * 使用 Web Crypto API 驗證 LINE 簽章 (HMAC-SHA256)
 */
async function verifyLineSignature(body: string, channelSecret: string, signature: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(channelSecret);
  const messageData = encoder.encode(body);

  const key = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signatureBuffer = await crypto.subtle.sign("HMAC", key, messageData);

  const expectedSignature = btoa(
    String.fromCharCode(...new Uint8Array(signatureBuffer))
  );

  return expectedSignature === signature;
}

async function replyText(replyToken: string, text: string, channelAccessToken: string): Promise<void> {
  await replyLineMessages(replyToken, [{ type: "text", text }], channelAccessToken);
}

/**
 * 呼叫 LINE Messaging API 回覆多筆訊息 (支援 Text 或 Flex)
 */
async function replyLineMessages(replyToken: string, messages: Record<string, unknown>[], channelAccessToken: string): Promise<void> {
  const url = "https://api.line.me/v2/bot/message/reply";

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`,
    },
    body: JSON.stringify({
      replyToken,
      messages,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error("Failed to reply to LINE:", response.status, errorText);
  }
}

/**
 * 產生美觀的服務說明選單 Flex Message (群組用)
 */
function createServicesFlexMessage(appUrl: string, lineGroupId: string | null) {
  const footerContents: Record<string, unknown>[] = [
    {
      type: "button",
      style: "primary" as const,
      height: "sm" as const,
      color: "#1A1A2E",
      action: {
        type: "uri",
        label: "造訪 SLICE 官網",
        uri: appUrl,
      },
    },
  ];

  if (lineGroupId) {
    footerContents.push({
      type: "button",
      style: "secondary" as const,
      height: "sm" as const,
      color: "#FF6B35",
      action: {
        type: "uri",
        label: "綁定此 LINE 群組",
        uri: `${appUrl}/group-bind?lineGroupId=${lineGroupId}`,
      },
    });
  }

  return {
    type: "bubble" as const,
    size: "mega" as const,
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#FF6B35",
      contents: [
        {
          type: "text",
          text: "SLICE 記帳助手",
          weight: "bold" as const,
          color: "#FFFFFF",
          size: "lg",
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md" as const,
      contents: [
        {
          type: "text",
          text: "哈囉！我是 SLICE 記帳助理。我可以協助您在 LINE 中進行快速分帳與結算通知！",
          size: "sm",
          color: "#1A1A2E",
          wrap: true,
          weight: "bold" as const,
        },
        {
          type: "separator",
          margin: "lg" as const,
        },
        {
          type: "text",
          text: "💡 我們提供的服務：",
          weight: "bold" as const,
          size: "sm",
          color: "#FF6B35",
          margin: "md" as const,
        },
        {
          type: "box",
          layout: "vertical",
          spacing: "sm" as const,
          margin: "sm" as const,
          contents: [
            {
              type: "box",
              layout: "horizontal",
              contents: [
                {
                  type: "text",
                  text: "•",
                  size: "sm",
                  color: "#FF6B35",
                  flex: 1,
                },
                {
                  type: "text",
                  text: "群組綁定：邀請我加入群組後，點擊專屬連結可與網頁端群組綁定。",
                  size: "sm",
                  color: "#555555",
                  wrap: true,
                  flex: 11,
                },
              ],
            },
            {
              type: "box",
              layout: "horizontal",
              contents: [
                {
                  type: "text",
                  text: "•",
                  size: "sm",
                  color: "#FF6B35",
                  flex: 1,
                },
                {
                  type: "text",
                  text: "自動結算通知：主辦人於網頁點擊結算後，可手動將精美的結算付款明細推播至此 LINE 群組中。",
                  size: "sm",
                  color: "#555555",
                  wrap: true,
                  flex: 11,
                },
              ],
            },
          ],
        },
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm" as const,
      contents: footerContents,
    },
  };
}

// ============================================================================
// Firestore Admin REST API Helpers
// ============================================================================

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

function toFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === "object") {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function fromFirestoreValue(fv: FirestoreValue | undefined): unknown {
  if (!fv) return undefined;
  if ("nullValue" in fv) return null;
  if ("booleanValue" in fv) return fv.booleanValue;
  if ("integerValue" in fv) return Number(fv.integerValue);
  if ("doubleValue" in fv) return fv.doubleValue;
  if ("timestampValue" in fv) return fv.timestampValue;
  if ("stringValue" in fv) return fv.stringValue;
  if ("arrayValue" in fv) return (fv.arrayValue.values || []).map(fromFirestoreValue);
  if ("mapValue" in fv) return fromFirestoreFields(fv.mapValue.fields || {});
  return undefined;
}

function fromFirestoreFields(fields: Record<string, FirestoreValue>): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    obj[k] = fromFirestoreValue(v);
  }
  return obj;
}

async function firestoreGetDoc(
  projectId: string,
  token: string,
  docPath: string
): Promise<Record<string, unknown> | null> {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Firestore GET ${docPath} failed: ${await res.text()}`);
  }
  const doc = (await res.json()) as { fields?: Record<string, FirestoreValue> };
  return fromFirestoreFields(doc.fields || {});
}

async function firestoreSetDoc(
  projectId: string,
  token: string,
  docPath: string,
  obj: Record<string, unknown>
): Promise<void> {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) {
    throw new Error(`Firestore SET ${docPath} failed: ${await res.text()}`);
  }
}

async function firestorePatchDoc(
  projectId: string,
  token: string,
  docPath: string,
  obj: Record<string, unknown>,
  updateMaskFields: string[]
): Promise<void> {
  const maskParams = updateMaskFields
    .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
    .join("&");
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}?${maskParams}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) {
    throw new Error(`Firestore PATCH ${docPath} failed: ${await res.text()}`);
  }
}

async function firestoreAddDoc(
  projectId: string,
  token: string,
  collectionPath: string,
  obj: Record<string, unknown>
): Promise<void> {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${collectionPath}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) {
    throw new Error(`Firestore ADD ${collectionPath} failed: ${await res.text()}`);
  }
}

async function firestoreListCollection(
  projectId: string,
  token: string,
  collectionPath: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${collectionPath}?pageSize=100`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Firestore LIST ${collectionPath} failed: ${await res.text()}`);
  }
  const body = (await res.json()) as {
    documents?: Array<{ name: string; fields?: Record<string, FirestoreValue> }>;
  };
  return (body.documents || []).map((d) => ({
    id: d.name.split("/").pop() || "",
    data: fromFirestoreFields(d.fields || {}),
  }));
}

async function firestoreRunQuery(
  projectId: string,
  token: string,
  structuredQuery: Record<string, unknown>
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) {
    throw new Error(`Firestore runQuery failed: ${await res.text()}`);
  }
  const results = (await res.json()) as Array<{
    document?: { name: string; fields?: Record<string, FirestoreValue> };
  }>;
  return results
    .filter((r) => r.document)
    .map((r) => ({
      id: r.document!.name.split("/").pop() || "",
      data: fromFirestoreFields(r.document!.fields || {}),
    }));
}

function base64url(buffer: ArrayBuffer): string {
  const binary = String.fromCharCode(...new Uint8Array(buffer));
  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function stringToBase64url(str: string): string {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  return base64url(data.buffer);
}

async function getFirestoreAccessToken(clientEmail: string, privateKeyPem: string): Promise<string> {
  const cleanKey = privateKeyPem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");

  const binaryKey = Uint8Array.from(atob(cleanKey), c => c.charCodeAt(0));

  const key = await crypto.subtle.importKey(
    "pkcs8",
    binaryKey.buffer,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: { name: "SHA-256" },
    },
    false,
    ["sign"]
  );

  const header = {
    alg: "RS256",
    typ: "JWT",
  };

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };

  const tokenString = `${stringToBase64url(JSON.stringify(header))}.${stringToBase64url(JSON.stringify(payload))}`;
  const encoder = new TextEncoder();
  const tokenData = encoder.encode(tokenString);

  const signatureBuffer = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    tokenData
  );

  const signedJwt = `${tokenString}.${base64url(signatureBuffer)}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${signedJwt}`,
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to exchange JWT for access token: ${errorText}`);
  }

  const data: { access_token: string } = await res.json();
  return data.access_token;
}

async function unbindLineGroupIdFromFirestore(
  projectId: string,
  clientEmail: string,
  privateKey: string,
  lineGroupId: string
): Promise<void> {
  const token = await getFirestoreAccessToken(clientEmail, privateKey);
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`;

  const queryPayload = {
    structuredQuery: {
      from: [{ collectionId: "groups" }],
      where: {
        fieldFilter: {
          field: { fieldPath: "lineGroupId" },
          op: "EQUAL",
          value: { stringValue: lineGroupId }
        }
      }
    }
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(queryPayload)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Firestore query failed: ${errText}`);
  }

  const results = await res.json() as Array<{ document?: { name: string } }>;

  for (const result of results) {
    if (!result.document) continue;
    const docPath = result.document.name;

    const patchUrl = `https://firestore.googleapis.com/v1/${docPath}?updateMask.fieldPaths=lineGroupId`;

    const patchBody = {
      fields: {}
    };

    const patchRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(patchBody)
    });

    if (!patchRes.ok) {
      const patchErr = await patchRes.text();
      console.error(`Failed to patch group ${docPath}:`, patchErr);
    }
  }
}
