import { initializeApp, getApps } from 'firebase/app';
import { getAuth } from 'firebase/auth';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || 'AIzaSyAI-lBcT7Ks_sRaaUuRBfy50NTM1G8NCtk',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || 'prynova-d4e7d.firebaseapp.com',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || 'prynova-d4e7d',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || 'prynova-d4e7d.firebasestorage.app',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '785022026457',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || '1:785022026457:web:76a1f2876933b1f05fb4c8'
};

export const firebaseApp = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
export const firebaseAuth = getAuth(firebaseApp);
