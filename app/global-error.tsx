'use client';

import { useEffect } from 'react';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[app-global-error]', error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          backgroundColor: '#F5F8F5',
          color: '#0D1912',
          fontFamily:
            'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        }}
      >
        <main
          style={{
            maxWidth: '420px',
            width: '100%',
            backgroundColor: '#FFFFFF',
            border: '1px solid #D4DFD7',
            borderRadius: '16px',
            padding: '32px',
            textAlign: 'center',
            boxShadow: '0 2px 10px rgba(17, 42, 31, 0.06)',
          }}
        >
          <p
            style={{
              margin: '0 0 8px',
              fontSize: '12px',
              fontWeight: 700,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              color: '#1A6E35',
            }}
          >
            EgretBill
          </p>
          <h1
            style={{
              margin: '0 0 10px',
              fontSize: '22px',
              fontWeight: 800,
              color: '#0D1912',
            }}
          >
            Something went wrong
          </h1>
          <p
            style={{
              margin: '0 0 22px',
              fontSize: '14px',
              lineHeight: 1.5,
              color: '#4A5D52',
            }}
          >
            We hit an unexpected issue loading this page. Try reloading, or return to the home page.
          </p>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '10px',
              justifyContent: 'center',
            }}
          >
            <button
              type="button"
              onClick={() => reset()}
              style={{
                padding: '10px 20px',
                borderRadius: '9999px',
                border: 'none',
                backgroundColor: '#112A1F',
                color: '#9FE870',
                fontSize: '13px',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Try Again
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a
              href="/"
              style={{
                padding: '10px 20px',
                borderRadius: '9999px',
                border: '1px solid #D4DFD7',
                backgroundColor: '#FFFFFF',
                color: '#0D1912',
                fontSize: '13px',
                fontWeight: 600,
                textDecoration: 'none',
              }}
            >
              Back to Home
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
