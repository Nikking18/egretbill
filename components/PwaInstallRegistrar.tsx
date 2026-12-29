'use client';

import { useEffect } from 'react';

export function PwaInstallRegistrar() {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    if (process.env.NODE_ENV !== 'production') return;

    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Non-fatal; app remains fully functional without SW registration.
    });
  }, []);

  return null;
}
