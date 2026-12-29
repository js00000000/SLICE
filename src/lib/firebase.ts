import { initializeApp } from "firebase/app";
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  type Firestore,
} from "firebase/firestore";
import { getAuth, GoogleAuthProvider, OAuthProvider } from "firebase/auth";
import { getAnalytics } from "firebase/analytics";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
};

const app = initializeApp(firebaseConfig);
// Persist Firestore data + queued writes in IndexedDB so the app keeps working
// offline: cached groups/expenses render after an offline reload, and expenses
// added/edited offline sync automatically when connectivity returns. Falls back
// to the in-memory cache where IndexedDB is unavailable (some in-app webviews).
function createDb(): Firestore {
  try {
    return initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch (err) {
    console.warn("Persistent Firestore cache unavailable; using memory cache.", err);
    return initializeFirestore(app, { localCache: memoryLocalCache() });
  }
}
export const db = createDb();
export const auth = getAuth(app);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account'
});

export const LINE_PROVIDER_ID = import.meta.env.VITE_LINE_PROVIDER_ID || 'oidc.line';

export const lineProvider = new OAuthProvider(LINE_PROVIDER_ID);
lineProvider.addScope('profile');
lineProvider.addScope('openid');
lineProvider.addScope('email');

export const analytics = typeof window !== "undefined" ? getAnalytics(app) : null;

