import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ImageResponse } from 'next/og';

export const alt =
  'Free Invoice — 0% platform fee PDF invoice generator with 18 ISO currencies, direct bank transfers, and payment links';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const LEDGER_GRID_COLUMNS = Array.from({ length: 14 }, (_, index) => (index + 1) * 80);

function loadOgFonts() {
  const fontsDir = path.join(process.cwd(), 'assets', 'fonts');
  return [
    {
      name: 'Noto Sans',
      data: readFileSync(path.join(fontsDir, 'NotoSans-Regular.ttf')),
      style: 'normal' as const,
      weight: 400 as const,
    },
    {
      name: 'Noto Sans',
      data: readFileSync(path.join(fontsDir, 'NotoSans-Bold.ttf')),
      style: 'normal' as const,
      weight: 700 as const,
    },
  ];
}

export default function OpenGraphImage() {
  const fonts = loadOgFonts();
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          position: 'relative',
          backgroundColor: '#112A1F',
          color: '#FFFFFF',
          fontFamily: '"Noto Sans", sans-serif',
          overflow: 'hidden',
        }}
      >
        {/* Subtle vertical ledger gridlines */}
        {LEDGER_GRID_COLUMNS.map((x) => (
          <div
            key={x}
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: `${x}px`,
              width: '1px',
              backgroundColor: 'rgba(159, 232, 112, 0.065)',
            }}
          />
        ))}

        {/* Volt-Lime top accent bar */}
        <div
          style={{
            width: '100%',
            height: '8px',
            backgroundColor: '#9FE870',
            display: 'flex',
            flexShrink: 0,
          }}
        />

        {/* Main padded content */}
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            padding: '44px 64px 42px 64px',
            position: 'relative',
          }}
        >
          {/* Top brand header */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
              <div
                style={{
                  width: '50px',
                  height: '50px',
                  borderRadius: '12px',
                  backgroundColor: '#0B1F16',
                  border: '1px solid rgba(159, 232, 112, 0.28)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {/* Exact mask-free Split-Zero brand mark */}
                <svg width="34" height="34" viewBox="0 0 32 32" fill="none">
                  <path
                    d="M5.68 23.63 A12 12 0 0 1 4 17.5 L4 14.5 A12 12 0 0 1 23.87 5.44 L19.46 9.85 A5.8 5.8 0 0 0 10.2 14.5 L10.2 17.5 A5.8 5.8 0 0 0 10.38 18.93 Z"
                    fill="#9FE870"
                  />
                  <path
                    d="M26.32 8.37 A12 12 0 0 1 28 14.5 L28 17.5 A12 12 0 0 1 8.13 26.56 L12.54 22.15 A5.8 5.8 0 0 0 21.8 17.5 L21.8 14.5 A5.8 5.8 0 0 0 21.62 13.07 Z"
                    fill="#FFFFFF"
                  />
                  <rect x="24.2" y="2.8" width="4.4" height="4.4" rx="1" fill="#9FE870" />
                </svg>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                <span
                  style={{
                    fontSize: '26px',
                    fontWeight: 700,
                    letterSpacing: '-0.02em',
                    color: '#FFFFFF',
                  }}
                >
                  Free Invoice
                </span>
                <span style={{ fontSize: '15px', color: '#A7C3B2' }}>
                  www.freeinvoice.live
                </span>
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '10px 18px',
                borderRadius: '999px',
                backgroundColor: 'rgba(159, 232, 112, 0.12)',
                border: '1px solid rgba(159, 232, 112, 0.38)',
                color: '#9FE870',
                fontSize: '14px',
                fontWeight: 700,
                letterSpacing: '0.06em',
              }}
            >
              NO SIGNUP · 18 CURRENCIES
            </div>
          </div>

          {/* Center split: Headline + Settled INV-2048 proof card */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '48px',
            }}
          >
            {/* Left hero copy */}
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                width: '615px',
                gap: '20px',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <div
                  style={{
                    fontSize: '60px',
                    fontWeight: 700,
                    lineHeight: 1.05,
                    letterSpacing: '-0.03em',
                    color: '#FFFFFF',
                  }}
                >
                  0% PLATFORM FEE.
                </div>
                <div
                  style={{
                    fontSize: '60px',
                    fontWeight: 700,
                    lineHeight: 1.05,
                    letterSpacing: '-0.03em',
                    color: '#9FE870',
                  }}
                >
                  100% YOURS.
                </div>
              </div>

              <div
                style={{
                  fontSize: '22px',
                  lineHeight: 1.45,
                  color: '#D2E3D8',
                  maxWidth: '580px',
                }}
              >
                PDF invoices in 60 seconds across 18 ISO currencies — settled via direct bank transfer or 0% platform fee payment links.
              </div>
            </div>

            {/* Right settled INV-2048 proof card */}
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                width: '400px',
                backgroundColor: '#FFFFFF',
                color: '#0B1F16',
                borderRadius: '20px',
                border: '1px solid #C9DEC9',
                padding: '26px 28px',
                gap: '16px',
                boxShadow: '0 24px 48px rgba(0, 0, 0, 0.28)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                  <span style={{ fontSize: '18px', fontWeight: 700, color: '#0B1F16' }}>
                    INV-2048
                  </span>
                  <span style={{ fontSize: '13px', color: '#4B6356' }}>
                    Northwind Studio · USD
                  </span>
                </div>
                <div
                  style={{
                    padding: '6px 12px',
                    borderRadius: '999px',
                    backgroundColor: '#9FE870',
                    color: '#0B1F16',
                    fontSize: '12px',
                    fontWeight: 700,
                    letterSpacing: '0.06em',
                  }}
                >
                  SETTLED
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  paddingTop: '14px',
                  paddingBottom: '14px',
                  borderTop: '1px solid #E2ECE4',
                  borderBottom: '1px solid #E2ECE4',
                }}
              >
                <span style={{ fontSize: '12px', fontWeight: 700, color: '#4B6356', letterSpacing: '0.06em' }}>
                  AMOUNT PAID
                </span>
                <span
                  style={{
                    fontSize: '42px',
                    fontWeight: 700,
                    lineHeight: 1.1,
                    letterSpacing: '-0.03em',
                    color: '#0B1F16',
                  }}
                >
                  $4,250.00
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '15px' }}>
                  <span style={{ color: '#4B6356' }}>Platform Fee</span>
                  <span style={{ fontWeight: 700, color: '#166534' }}>$0.00</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '15px' }}>
                  <span style={{ color: '#4B6356' }}>Payment Method</span>
                  <span style={{ fontWeight: 700, color: '#0B1F16' }}>Direct Bank / ACH</span>
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '10px 14px',
                  borderRadius: '10px',
                  backgroundColor: '#EDF8E5',
                  color: '#0B1F16',
                  fontSize: '14px',
                  fontWeight: 700,
                }}
              >
                $4,250.00 · $0.00 Platform Fee
              </div>
            </div>
          </div>

          {/* Bottom pricing strip */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '16px 28px',
              borderRadius: '14px',
              backgroundColor: 'rgba(11, 31, 22, 0.72)',
              border: '1px solid rgba(159, 232, 112, 0.22)',
              fontSize: '19px',
              fontWeight: 700,
              color: '#FFFFFF',
            }}
          >
            <span>$0 Guest</span>
            <span style={{ color: '#9FE870', fontSize: '22px' }}>·</span>
            <span>$0 Free Cloud (10/mo)</span>
            <span style={{ color: '#9FE870', fontSize: '22px' }}>·</span>
            <span>$10/mo Pro</span>
            <span style={{ color: '#9FE870', fontSize: '22px' }}>·</span>
            <span>$19.99/mo Business</span>
          </div>
        </div>
      </div>
    ),
    { ...size, fonts }
  );
}
