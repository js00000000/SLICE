import {
  firestoreDeleteDoc,
  firestoreGetDoc,
  firestorePatchDoc,
  firestoreSetDoc,
  getFirestoreAccessToken,
  verifyFirebaseIdToken,
} from "./_firebase";

export const onRequestPost: PagesFunction<{
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
}> = async (context) => {
  const { request, env } = context;

  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    console.error("Missing required Firebase environment variables for line-bind");
    return new Response(JSON.stringify({ error: "SERVER_CONFIG_ERROR" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const authHeader = request.headers.get("Authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) {
    return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let firebaseUid: string;
  try {
    firebaseUid = await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID);
  } catch (err) {
    console.warn("Invalid Firebase ID token on line-bind:", err);
    return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: { token?: string };
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!token || !/^[a-zA-Z0-9_-]{8,128}$/.test(token)) {
    return new Response(JSON.stringify({ error: "TOKEN_INVALID" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const projectId = env.FIREBASE_PROJECT_ID;
  const fsToken = await getFirestoreAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);

  const tokenDoc = await firestoreGetDoc(
    projectId,
    fsToken,
    `lineBindTokens/${encodeURIComponent(token)}`
  );
  if (!tokenDoc) {
    return new Response(JSON.stringify({ error: "TOKEN_NOT_FOUND" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (tokenDoc.used === true) {
    return new Response(JSON.stringify({ error: "TOKEN_USED" }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    });
  }

  const expiresAtIso = typeof tokenDoc.expiresAt === "string" ? tokenDoc.expiresAt : "";
  const expiresAtMs = expiresAtIso ? Date.parse(expiresAtIso) : NaN;
  if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
    return new Response(JSON.stringify({ error: "TOKEN_EXPIRED" }), {
      status: 410,
      headers: { "Content-Type": "application/json" },
    });
  }

  const lineUserId = typeof tokenDoc.lineUserId === "string" ? tokenDoc.lineUserId : "";
  if (!lineUserId) {
    return new Response(JSON.stringify({ error: "TOKEN_INVALID" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Clean up any prior LINE Bot binding for this SLICE user so old bindings aren't orphaned.
  const userDoc = await firestoreGetDoc(projectId, fsToken, `users/${encodeURIComponent(firebaseUid)}`);
  const oldLineUserId = typeof userDoc?.lineUserId === "string" ? userDoc.lineUserId : "";
  if (oldLineUserId && oldLineUserId !== lineUserId) {
    await firestoreDeleteDoc(projectId, fsToken, `lineUsers/${encodeURIComponent(oldLineUserId)}`);
  }

  // Mark token used with existence precondition before creating binding.
  await firestorePatchDoc(
    projectId,
    fsToken,
    `lineBindTokens/${encodeURIComponent(token)}`,
    { used: true },
    ["used"],
    true
  );

  await firestoreSetDoc(projectId, fsToken, `lineUsers/${encodeURIComponent(lineUserId)}`, {
    firebaseUid,
    activeGroupId: null,
    updatedAt: new Date(),
  });

  await firestorePatchDoc(
    projectId,
    fsToken,
    `users/${encodeURIComponent(firebaseUid)}`,
    { lineUserId },
    ["lineUserId"]
  );

  return new Response(JSON.stringify({ lineUserId }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
