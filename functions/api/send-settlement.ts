import { firestoreGetDoc, getFirestoreAccessToken, verifyFirebaseIdToken } from "./_firebase";

export const onRequestPost: PagesFunction<{
  LINE_CHANNEL_ACCESS_TOKEN: string;
  APP_URL?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
}> = async (context) => {
  const { request, env } = context;

  if (
    !env.LINE_CHANNEL_ACCESS_TOKEN ||
    !env.FIREBASE_PROJECT_ID ||
    !env.FIREBASE_CLIENT_EMAIL ||
    !env.FIREBASE_PRIVATE_KEY
  ) {
    console.error("Missing required server environment variables for send-settlement");
    return new Response("Server configuration error", { status: 500 });
  }

  // 0. 驗證呼叫者的 Firebase ID Token
  const authHeader = request.headers.get("Authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) {
    return new Response("Unauthorized", { status: 401 });
  }

  let callerUid: string;
  try {
    callerUid = await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID);
  } catch (err) {
    console.warn("Invalid Firebase ID token on send-settlement:", err);
    return new Response("Unauthorized", { status: 401 });
  }

  // 1. 解析來自 SLICE 前端的請求資料
  let body: {
    groupName: string;
    groupId: string;
    settlements: Array<{ fromName: string; toName: string; amount: number }>;
    currencySymbol?: string;
    totalSpend?: number;
  };

  try {
    body = await request.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  const { groupName, groupId, settlements, currencySymbol = "$", totalSpend } = body;

  if (!groupName || !groupId || !Array.isArray(settlements)) {
    return new Response("Missing required parameters", { status: 400 });
  }

  // 1b. 從 Firestore 驗證群組存在、呼叫者為主辦人 (createdBy)、並使用伺服器端的 lineGroupId
  const fsToken = await getFirestoreAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
  const groupDoc = await firestoreGetDoc(
    env.FIREBASE_PROJECT_ID,
    fsToken,
    `groups/${encodeURIComponent(groupId)}`
  );
  if (!groupDoc) {
    return new Response("Group not found", { status: 404 });
  }
  if (groupDoc.createdBy !== callerUid) {
    return new Response("Forbidden: only group host can send settlement notifications", { status: 403 });
  }
  const lineGroupId = typeof groupDoc.lineGroupId === "string" ? groupDoc.lineGroupId : "";
  if (!lineGroupId) {
    return new Response("Group is not bound to a LINE group", { status: 400 });
  }

  const appUrl = env.APP_URL || "https://preview.slice-75o.pages.dev";

  // 2. 構建 LINE Flex Message JSON 結構
  const flexMessage = createSettlementFlexMessage(groupName, groupId, settlements, currencySymbol, appUrl, totalSpend);

  // 3. 呼叫 LINE Push Message API 發送訊息到群組
  const lineResponse = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      to: lineGroupId,
      messages: [
        {
          type: "flex",
          altText: `【SLICE】${groupName} 帳單結算通知`,
          contents: flexMessage,
        },
      ],
    }),
  });

  if (!lineResponse.ok) {
    const errorText = await lineResponse.text();
    console.error("Failed to send LINE Push Message:", lineResponse.status, errorText);
    return new Response(`LINE API Error: ${errorText}`, { status: 502 });
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

/**
 * 產生美觀的 LINE Flex Message 氣泡圖
 */
function createSettlementFlexMessage(
  groupName: string,
  groupId: string,
  settlements: Array<{ fromName: string; toName: string; amount: number }>,
  currencySymbol: string,
  appUrl: string,
  totalSpend?: number
) {
  // 建立結算明細區塊的內容
  const settlementRows = settlements.map((s) => ({
    type: "box",
    layout: "horizontal",
    margin: "md",
    contents: [
      {
        type: "text",
        size: "sm",
        wrap: true,
        flex: 1,
        contents: [
          {
            type: "span",
            text: s.fromName,
            color: "#555555",
          },
          {
            type: "span",
            text: " ➔ ",
            color: "#FF6B35",
            weight: "bold" as const,
          },
          {
            type: "span",
            text: s.toName,
            color: "#555555",
          },
        ],
      },
      {
        type: "text",
        text: `${currencySymbol} ${s.amount.toFixed(0)}`,
        size: "sm",
        weight: "bold" as const,
        color: "#1A1A2E",
        flex: 0,
        align: "end" as const,
      },
    ],
  }));

  // 如果沒有任何需要結算的帳目
  if (settlements.length === 0) {
    settlementRows.push({
      type: "box",
      layout: "horizontal",
      margin: "md",
      contents: [
        {
          type: "text",
          text: "🎉 所有帳目已結清，無須付款！",
          size: "sm",
          color: "#0A7A4A",
          align: "center" as const,
        },
      ],
    });
  }

  // 構建 Body 區塊內容列表
  const bodyContents: any[] = [
    {
      type: "text",
      text: groupName,
      weight: "bold" as const,
      size: "xl",
      color: "#1A1A2E",
    },
  ];

  if (totalSpend !== undefined) {
    bodyContents.push({
      type: "text",
      text: `總支出：${currencySymbol} ${Math.round(totalSpend).toLocaleString('zh-TW')}`,
      size: "sm",
      weight: "bold" as const,
      color: "#FF6B35",
      margin: "sm",
    });
  }

  bodyContents.push(
    {
      type: "text",
      text: "主辦人已完成帳單結算，建議付款明細如下：",
      size: "xs",
      color: "#aaaaaa",
      wrap: true,
      margin: "sm",
    },
    {
      type: "separator",
      margin: "md",
    },
    {
      type: "box",
      layout: "vertical",
      margin: "md",
      contents: settlementRows,
    }
  );

  return {
    type: "bubble",
    size: "mega" as const,
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#FF6B35",
      contents: [
        {
          type: "text",
          text: "SLICE 結算通知",
          weight: "bold" as const,
          color: "#FFFFFF",
          size: "lg",
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      contents: bodyContents,
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "button",
          style: "primary" as const,
          height: "sm",
          color: "#1A1A2E",
          action: {
            type: "uri",
            label: "查看 SLICE 詳情",
            uri: `${appUrl}/group/${groupId}/settlements`,
          },
        },
      ],
    },
  };
}
