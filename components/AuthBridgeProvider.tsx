'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useClerk, useUser } from '@clerk/nextjs';
import { createAuthClient } from 'better-auth/react';
import { magicLinkClient, organizationClient } from 'better-auth/client/plugins';

export const betterAuthClient = createAuthClient({
  plugins: [magicLinkClient(), organizationClient()],
});

export interface AppSessionUser {
  id: string;
  email: string;
  name: string;
  image?: string | null;
}

export interface AppSessionState {
  data: { user: AppSessionUser } | null;
  isPending: boolean;
  authProvider: 'clerk' | 'better-auth';
  signOut: (options?: { redirectUrl?: string }) => Promise<void>;
}

const AuthBridgeContext = createContext<AppSessionState | null>(null);

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

function sanitizeSignOutRedirectUrl(raw?: string): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  const pathPart = trimmed.split(/[?#]/)[0] ?? '';
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    trimmed.includes('://') ||
    /\/%(?:2f|5c|2e)/i.test(pathPart) ||
    hasAsciiControlChars(trimmed)
  ) {
    return '/';
  }
  try {
    const parsed = new URL(trimmed, 'https://egretbill.local');
    if (
      parsed.origin !== 'https://egretbill.local' ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      /\/%(?:2f|5c|2e)/i.test(parsed.pathname)
    ) {
      return '/';
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

async function clearServiceWorkerCaches(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if ('caches' in window) {
      const keys = await window.caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('egretbill-')).map((k) => window.caches.delete(k))
      );
    }
  } catch {
    // Best-effort CacheStorage cleanup
  }
  try {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_CACHES' });
    }
  } catch {
    // Best-effort Service Worker notification
  }
}

function ClerkAuthBridge({ children }: { children: React.ReactNode }) {
  const { user, isLoaded } = useUser();
  const clerk = useClerk();
  const wasSignedInRef = useRef(false);

  useEffect(() => {
    if (!isLoaded) return;
    if (user) {
      wasSignedInRef.current = true;
    } else if (wasSignedInRef.current) {
      wasSignedInRef.current = false;
      void clearServiceWorkerCaches();
    }
  }, [isLoaded, user]);

  const handleSignOut = useCallback(async (options?: { redirectUrl?: string }) => {
    const { clearCloudWorkspaceCache } = await import('../hooks/useRepository');
    clearCloudWorkspaceCache(user?.id);
    await clearServiceWorkerCaches();
    const safeRedirect = sanitizeSignOutRedirectUrl(options?.redirectUrl);
    await clerk.signOut({ redirectUrl: safeRedirect });
  }, [clerk, user?.id]);

  const value = useMemo<AppSessionState>(() => {
    if (!isLoaded) {
      return {
        data: null,
        isPending: true,
        authProvider: 'clerk',
        signOut: handleSignOut,
      };
    }

    if (!user) {
      return {
        data: null,
        isPending: false,
        authProvider: 'clerk',
        signOut: handleSignOut,
      };
    }

    const email =
      user.primaryEmailAddress?.emailAddress ||
      user.emailAddresses[0]?.emailAddress ||
      '';
    const fullName =
      user.fullName?.trim() ||
      [user.firstName, user.lastName].filter(Boolean).join(' ').trim() ||
      email.split('@')[0] ||
      'User';

    return {
      data: {
        user: {
          id: user.id,
          email,
          name: fullName,
          image: user.imageUrl || null,
        },
      },
      isPending: false,
      authProvider: 'clerk',
      signOut: handleSignOut,
    };
  }, [handleSignOut, isLoaded, user]);

  return (
    <AuthBridgeContext.Provider value={value}>{children}</AuthBridgeContext.Provider>
  );
}

function BetterAuthBridge({ children }: { children: React.ReactNode }) {
  const { data, isPending } = betterAuthClient.useSession();
  const wasSignedInRef = useRef(false);

  useEffect(() => {
    if (isPending) return;
    if (data?.user) {
      wasSignedInRef.current = true;
    } else if (wasSignedInRef.current) {
      wasSignedInRef.current = false;
      void clearServiceWorkerCaches();
    }
  }, [data?.user, isPending]);

  const handleSignOut = useCallback(async (options?: { redirectUrl?: string }) => {
    void options;
    const { clearCloudWorkspaceCache } = await import('../hooks/useRepository');
    clearCloudWorkspaceCache(data?.user?.id);
    await clearServiceWorkerCaches();
    await betterAuthClient.signOut();
  }, [data?.user?.id]);

  const value = useMemo<AppSessionState>(() => {
    if (!data?.user) {
      return {
        data: null,
        isPending,
        authProvider: 'better-auth',
        signOut: handleSignOut,
      };
    }
    return {
      data: {
        user: {
          id: data.user.id,
          email: data.user.email,
          name: data.user.name,
          image: data.user.image ?? null,
        },
      },
      isPending,
      authProvider: 'better-auth',
      signOut: handleSignOut,
    };
  }, [data, handleSignOut, isPending]);

  return (
    <AuthBridgeContext.Provider value={value}>{children}</AuthBridgeContext.Provider>
  );
}

export function AuthBridgeProvider({
  useClerkAuth,
  children,
}: {
  useClerkAuth: boolean;
  children: React.ReactNode;
}) {
  if (useClerkAuth) {
    return <ClerkAuthBridge>{children}</ClerkAuthBridge>;
  }
  return <BetterAuthBridge>{children}</BetterAuthBridge>;
}

export function useAuthBridge(): AppSessionState {
  const ctx = useContext(AuthBridgeContext);
  if (!ctx) {
    return {
      data: null,
      isPending: false,
      authProvider: 'better-auth',
      signOut: async (options?: { redirectUrl?: string }) => {
        void options;
        const { clearCloudWorkspaceCache } = await import('../hooks/useRepository');
        clearCloudWorkspaceCache();
        await clearServiceWorkerCaches();
        await betterAuthClient.signOut();
      },
    };
  }
  return ctx;
}
