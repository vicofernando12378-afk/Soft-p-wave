/**
 * Firebase Web SDK — SofT(P)Wave (App aislada en proyecto missypoweb)
 *
 * Seguridad multi-app:
 * - No expone escritura directa en Firestore desde el navegador.
 * - Solo inicializa Firebase Storage para subida create-only de evidencias
 *   bajo la ruta estrictamente aislada `spw/evidencias/{sessionId}/{fileName}`.
 */
import { initializeApp, getApps } from 'firebase/app';
import { getStorage } from 'firebase/storage';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

const hasConfig = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.appId);

let app = null;
let storage = null;

if (hasConfig) {
  app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
  storage = getStorage(app);
}

export const RECLAMACIONES_ENDPOINT =
  import.meta.env.VITE_RECLAMACIONES_ENDPOINT ||
  'https://registrarreclamacionspw-rrgmhgyrjq-uc.a.run.app';

export { app, storage, hasConfig };
