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

    // 4.4 1 對 1 個人私訊 (user)：處理帳號綁定、群組綁定/切換、與開啟記帳表單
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

interface GroupDoc {
  id: string;
  name: string;
  createdBy: string;
  settledAt?: unknown;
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

    const bindUrl = `${appUrl}/line-bind?token=${token}&openExternalBrowser=1`;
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

  const text = event.type === "message" ? (event.message?.text || "").trim() : "";
  const postbackParams = event.type === "postback" && event.postback?.data
    ? new URLSearchParams(event.postback.data)
    : null;
  const action = postbackParams?.get("action") || "";

  // 2. 列出 / 切換群組
  if (
    action === "list_groups" ||
    /^(切換群組|群組|綁定群組|switch|groups)$/i.test(text)
  ) {
    await showGroupSelector(projectId, fsToken, firebaseUid, activeGroupId, replyToken, env.LINE_CHANNEL_ACCESS_TOKEN, appUrl);
    return;
  }

  // 3. Postback：選擇綁定群組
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

    try {
      await firestorePatchDoc(projectId, fsToken, `lineUsers/${lineUserId}`, {
        activeGroupId: targetGroupId,
        updatedAt: new Date(),
      }, ["activeGroupId", "updatedAt"], true);
    } catch (err) {
      if (err instanceof Error && err.message.includes("NOT_FOUND")) {
        await replyText(replyToken, "您的 LINE 帳號綁定已解除，請重新發送訊息進行綁定。", env.LINE_CHANNEL_ACCESS_TOKEN);
        return;
      }
      throw err;
    }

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

  // 4. 記帳指令：提供直接開啟瀏覽器 ExpenseModal 表單的按鈕
  if (action === "start_expense" || /^(記帳|新增|\+|add)$/i.test(text)) {
    if (!activeGroupId) {
      await showGroupSelector(
        projectId,
        fsToken,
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

    await replyLineMessages(
      replyToken,
      [
        {
          type: "flex",
          altText: `【SLICE】開啟「${info.group.name}」記帳表單`,
          contents: createOpenExpenseFormFlex(info.group, info.member, appUrl),
        },
      ],
      env.LINE_CHANNEL_ACCESS_TOKEN
    );
    return;
  }

  // 5. 預設回覆：若尚未綁定群組則引導選擇群組，否則顯示個人主選單（含一鍵開啟表單按鈕）
  if (!activeGroupId) {
    await showGroupSelector(
      projectId,
      fsToken,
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
  if (!activeInfo || !activeInfo.member) {
    await firestorePatchDoc(
      projectId,
      fsToken,
      `lineUsers/${lineUserId}`,
      { activeGroupId: null, updatedAt: new Date() },
      ["activeGroupId", "updatedAt"],
      true
    ).catch(() => {});
    await showGroupSelector(
      projectId,
      fsToken,
      firebaseUid,
      null,
      replyToken,
      env.LINE_CHANNEL_ACCESS_TOKEN,
      appUrl,
      "原本綁定的群組已失效或您已離開該群組，請重新選擇群組："
    );
    return;
  }

  await replyLineMessages(
    replyToken,
    [
      {
        type: "flex",
        altText: "【SLICE】個人記帳選單",
        contents: createPersonalMenuFlex(activeInfo.group, activeInfo.member, appUrl),
      },
    ],
    env.LINE_CHANNEL_ACCESS_TOKEN
  );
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
  };

  return { group, members, member: currentMember };
}

async function showGroupSelector(
  projectId: string,
  fsToken: string,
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
    const claimDoc = await firestoreGetDoc(
      projectId,
      fsToken,
      `groups/${encodeURIComponent(gid)}/claimedUserIds/${encodeURIComponent(firebaseUid)}`
    );
    if (!claimDoc) continue;

    const gData = await firestoreGetDoc(projectId, fsToken, `groups/${encodeURIComponent(gid)}`);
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
          text: `您目前還沒有加入任何 SLICE 群組。\n請先前往 SLICE 建立或加入群組後，再回來選擇群組：\n👉 ${appUrl}?openExternalBrowser=1`,
        },
      ],
      channelAccessToken
    );
    return;
  }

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

// ============================================================================
// Flex Message Builders
// ============================================================================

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
  if (activeGroup && !activeGroup.settledAt) {
    footerButtons.push({
      type: "button",
      style: "primary",
      color: "#FF6B35",
      height: "sm",
      action: {
        type: "uri",
        label: "➕ 記一筆支出",
        uri: `${appUrl}/line-expense?groupId=${encodeURIComponent(activeGroup.id)}&openExternalBrowser=1`,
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
      uri: activeGroup
        ? `${appUrl}/group/${encodeURIComponent(activeGroup.id)}?openExternalBrowser=1`
        : `${appUrl}?openExternalBrowser=1`,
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

function createOpenExpenseFormFlex(group: GroupDoc, member: MemberDoc, appUrl: string) {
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
          text: "新增支出表單",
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
        { type: "text", text: `📌 群組：${group.name}`, size: "md", weight: "bold", color: "#1A1A2E", wrap: true },
        { type: "text", text: `成員身分：${member.name}`, size: "xs", color: "#FF6B35", weight: "bold" },
        { type: "text", text: "點擊下方按鈕將在瀏覽器開啟完整記帳表單。", size: "sm", color: "#555555", wrap: true, margin: "sm" },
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
            type: "uri",
            label: "📝 開啟記帳表單",
            uri: `${appUrl}/line-expense?groupId=${encodeURIComponent(group.id)}&openExternalBrowser=1`,
          },
        },
        {
          type: "button",
          style: "secondary",
          height: "sm",
          action: {
            type: "postback",
            label: "🔄 切換綁定群組",
            data: "action=list_groups",
            displayText: "切換群組",
          },
        },
      ],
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
  updateMaskFields: string[],
  requireExists = false
): Promise<void> {
  const maskParams = updateMaskFields
    .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
    .join("&");
  const existsParam = requireExists ? "&currentDocument.exists=true" : "";
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}?${maskParams}${existsParam}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) {
    if (res.status === 404 || res.status === 400) {
      const errText = await res.text();
      if (requireExists && (errText.includes("NOT_FOUND") || errText.includes("FAILED_PRECONDITION"))) {
        throw new Error(`Firestore PATCH ${docPath} NOT_FOUND`);
      }
      throw new Error(`Firestore PATCH ${docPath} failed: ${errText}`);
    }
    throw new Error(`Firestore PATCH ${docPath} failed: ${await res.text()}`);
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
