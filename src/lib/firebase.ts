import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  setPersistence,
  browserLocalPersistence
} from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore
} from 'firebase/firestore';

// Permanent built-in client-side Firebase configuration (Analytics & Storage intentionally excluded).
// Optional VITE_FIREBASE_* environment variables can override these defaults,
// so re-hosting requires zero manual env setup.
const env = (import.meta as { env?: Record<string, string | undefined> }).env || {};

export const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY || 'AIzaSyAT_Pm2j4Q_MrWBs8_U7WKKGInvPE35heg',
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || 'l2rrwa.firebaseapp.com',
  projectId: env.VITE_FIREBASE_PROJECT_ID || 'l2rrwa',
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || 'l2rrwa.firebasestorage.app',
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '550295191436',
  appId: env.VITE_FIREBASE_APP_ID || '1:550295191436:web:e042a43965377f9b7060a9'
};

export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;

export const firebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

let firestoreInstance: Firestore;
try {
  firestoreInstance = initializeFirestore(firebaseApp, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    })
  });
} catch {
  // Fallback when already initialized (e.g. hot reload) or IndexedDB is unavailable in private mode
  firestoreInstance = getFirestore(firebaseApp);
}

export const db = firestoreInstance;
export const auth = getAuth(firebaseApp);

// Persist Firebase Auth sessions in local storage across reloads and deployments
void setPersistence(auth, browserLocalPersistence).catch((err: unknown) => {
  console.warn('[Firebase Auth] Could not set browserLocalPersistence:', err);
});
