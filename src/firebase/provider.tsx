'use client';

import React, { DependencyList, createContext, useContext, ReactNode, useMemo, useState, useEffect, useCallback } from 'react';
import { FirebaseApp } from 'firebase/app';
import { Firestore, doc, getDoc } from 'firebase/firestore';
import { Auth, User, onAuthStateChanged } from 'firebase/auth';
import { FirebaseStorage } from 'firebase/storage';
import { FirebaseErrorListener } from '@/components/FirebaseErrorListener'

interface FirebaseProviderProps {
  children: ReactNode;
  firebaseApp: FirebaseApp;
  firestore: Firestore;
  auth: Auth;
  storage: FirebaseStorage;
}

// Internal state for user authentication
interface UserAuthState {
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
}

// Combined state for the Firebase context
export interface FirebaseContextState {
  areServicesAvailable: boolean; // True if core services (app, firestore, auth instance) are provided
  firebaseApp: FirebaseApp | null;
  firestore: Firestore | null;
  auth: Auth | null; // The Auth service instance
  storage: FirebaseStorage | null;
  // User authentication state
  user: User | null;
  isUserLoading: boolean; // True during initial auth check
  userError: Error | null; // Error from auth listener
  // Centralized user profile state (fetched ONCE per session)
  userProfile: Record<string, any> | null;
  isProfileLoading: boolean;
  profileError: Error | null;
  refreshUserProfile: () => Promise<void>;
}

// Return type for useFirebase()
export interface FirebaseServicesAndUser {
  firebaseApp: FirebaseApp;
  firestore: Firestore;
  auth: Auth;
  storage: FirebaseStorage;
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
  userProfile: Record<string, any> | null;
  isProfileLoading: boolean;
  profileError: Error | null;
  refreshUserProfile: () => Promise<void>;
}

// React Context
export const FirebaseContext = createContext<FirebaseContextState | undefined>(undefined);

/**
 * FirebaseProvider manages and provides Firebase services and user authentication state.
 */
export const FirebaseProvider: React.FC<FirebaseProviderProps> = ({
  children,
  firebaseApp,
  firestore,
  auth,
  storage,
}) => {
  const [userAuthState, setUserAuthState] = useState<UserAuthState>({
    user: null,
    isUserLoading: true, // Start loading until first auth event
    userError: null,
  });

  const [profileState, setProfileState] = useState<{
    uid: string | null;
    data: Record<string, any> | null;
    isLoading: boolean;
    error: Error | null;
  }>({
    uid: null,
    data: null,
    isLoading: false,
    error: null,
  });

  // Effect to subscribe to Firebase auth state changes
  useEffect(() => {
    if (!auth) { // If no Auth service instance, cannot determine user state
      setUserAuthState({ user: null, isUserLoading: false, userError: new Error("Auth service not provided.") });
      return;
    }

    setUserAuthState({ user: null, isUserLoading: true, userError: null }); // Reset on auth instance change

    const unsubscribe = onAuthStateChanged(
      auth,
      (firebaseUser) => { // Auth state determined
        setUserAuthState({ user: firebaseUser, isUserLoading: false, userError: null });
      },
      (error) => { // Auth listener error
        console.error("FirebaseProvider: onAuthStateChanged error:", error);
        setUserAuthState({ user: null, isUserLoading: false, userError: error });
      }
    );
    return () => unsubscribe(); // Cleanup
  }, [auth]); // Depends on the auth instance

  // Centralized fetch for users/{uid} with retry + sessionStorage fallback
  const loadUserProfile = useCallback(async (uid: string) => {
    if (!firestore) return;
    const cacheKey = `dgrec_user_profile_${uid}`;

    let cachedProfile: Record<string, any> | null = null;
    try {
      const raw = typeof window !== 'undefined' ? window.sessionStorage.getItem(cacheKey) : null;
      if (raw) cachedProfile = JSON.parse(raw);
    } catch {
      cachedProfile = null;
    }

    // Si ya hay caché local de esta sesión, la mostramos sin bloquear, pero refrescamos en segundo plano
    setProfileState(prev => ({
      uid,
      data: cachedProfile || (prev.uid === uid ? prev.data : null),
      isLoading: !cachedProfile,
      error: null,
    }));

    const maxRetries = 2;
    let lastError: any = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const snap = await getDoc(doc(firestore, 'users', uid));
        const freshData = snap.exists() ? { ...snap.data(), id: snap.id } : null;
        if (freshData && typeof window !== 'undefined') {
          try {
            window.sessionStorage.setItem(cacheKey, JSON.stringify(freshData));
          } catch {
            // Ignorar si sessionStorage está restringido
          }
        }
        setProfileState({ uid, data: freshData, isLoading: false, error: null });
        return;
      } catch (err: any) {
        lastError = err;
        const code = err?.code || '';
        const isTransient = code === 'unavailable' || code === 'deadline-exceeded' || code === 'internal' || !code;
        if (attempt < maxRetries && isTransient) {
          await new Promise(res => setTimeout(res, 800 * (attempt + 1)));
          continue;
        }
        break;
      }
    }

    // Si falló la red pero tenemos caché de la misma sesión, continuar sin bloquear al usuario
    if (cachedProfile) {
      console.warn('FirebaseProvider: Usando perfil en caché tras error temporal de red:', lastError?.code || lastError?.message);
      setProfileState({ uid, data: cachedProfile, isLoading: false, error: null });
      return;
    }

    setProfileState({
      uid,
      data: null,
      isLoading: false,
      error: lastError instanceof Error ? lastError : new Error(lastError?.message || 'Error al obtener perfil de usuario'),
    });
  }, [firestore]);

  useEffect(() => {
    const uid = userAuthState.user?.uid;
    if (!uid || !firestore) {
      setProfileState({ uid: null, data: null, isLoading: false, error: null });
      return;
    }
    loadUserProfile(uid);
  }, [userAuthState.user?.uid, firestore, loadUserProfile]);

  const refreshUserProfile = useCallback(async () => {
    const uid = userAuthState.user?.uid;
    if (uid) {
      await loadUserProfile(uid);
    }
  }, [userAuthState.user?.uid, loadUserProfile]);

  // Memoize the context value
  const contextValue = useMemo((): FirebaseContextState => {
    const servicesAvailable = !!(firebaseApp && firestore && auth && storage);
    const activeUid = userAuthState.user?.uid || null;
    const isProfilePending = Boolean(activeUid && profileState.uid !== activeUid);
    return {
      areServicesAvailable: servicesAvailable,
      firebaseApp: servicesAvailable ? firebaseApp : null,
      firestore: servicesAvailable ? firestore : null,
      auth: servicesAvailable ? auth : null,
      storage: servicesAvailable ? storage : null,
      user: userAuthState.user,
      isUserLoading: userAuthState.isUserLoading,
      userError: userAuthState.userError,
      userProfile: activeUid && profileState.uid === activeUid ? profileState.data : null,
      isProfileLoading: profileState.isLoading || isProfilePending,
      profileError: activeUid && profileState.uid === activeUid ? profileState.error : null,
      refreshUserProfile,
    };
  }, [firebaseApp, firestore, auth, storage, userAuthState, profileState, refreshUserProfile]);

  return (
    <FirebaseContext.Provider value={contextValue}>
      <FirebaseErrorListener />
      {children}
    </FirebaseContext.Provider>
  );
};

/**
 * Hook to access core Firebase services and user authentication state.
 * Throws error if core services are not available or used outside provider.
 */
export const useFirebase = (): FirebaseServicesAndUser => {
  const context = useContext(FirebaseContext);

  if (context === undefined) {
    throw new Error('useFirebase must be used within a FirebaseProvider.');
  }

  return useMemo(() => {
    if (!context.areServicesAvailable || !context.firebaseApp || !context.firestore || !context.auth || !context.storage) {
        throw new Error('Firebase core services not available. Check FirebaseProvider props.');
    }

    return {
        firebaseApp: context.firebaseApp,
        firestore: context.firestore,
        auth: context.auth,
        storage: context.storage,
        user: context.user,
        isUserLoading: context.isUserLoading,
        userError: context.userError,
        userProfile: context.userProfile,
        isProfileLoading: context.isProfileLoading,
        profileError: context.profileError,
        refreshUserProfile: context.refreshUserProfile,
    };
  }, [context]);
};

/** Hook to access Firebase Auth instance. */
export const useAuth = (): Auth => {
  const { auth } = useFirebase();
  return auth;
};

/** Hook to access Firestore instance. */
export const useFirestore = (): Firestore => {
  const { firestore } = useFirebase();
  return firestore;
};

/** Hook to access Firebase App instance. */
export const useFirebaseApp = (): FirebaseApp => {
  const { firebaseApp } = useFirebase();
  return firebaseApp;
};

type MemoFirebase <T> = T & {__memo?: boolean};

export function useMemoFirebase<T>(factory: () => T, deps: DependencyList): T | (MemoFirebase<T>) {
  const memoized = useMemo(factory, deps);
  
  if(typeof memoized !== 'object' || memoized === null) return memoized;
  (memoized as MemoFirebase<T>).__memo = true;
  
  return memoized;
}
