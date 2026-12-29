import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    scope: '/',
    name: 'EgretBill — 0% Platform Fee Invoice & Billing',
    short_name: 'EgretBill',
    description:
      'Create and download PDF invoices in seconds with 0% platform fees across 18 ISO currencies. Zero-signup Guest Mode or cloud sync.',
    start_url: '/',
    display: 'standalone',
    display_override: ['window-controls-overlay', 'standalone'],
    categories: ['business', 'finance', 'productivity'],
    background_color: '#F5F8F5',
    theme_color: '#112A1F',
    icons: [
      {
        src: '/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
      },
      {
        src: '/favicon.png',
        sizes: '512x512',
        type: 'image/png',
      },
    ],
    shortcuts: [
      {
        name: 'New Invoice',
        short_name: 'Builder',
        url: '/builder',
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      },
      {
        name: 'Pipeline Dashboard',
        short_name: 'Pipeline',
        url: '/dashboard',
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      },
      {
        name: 'Autopilot Control Center',
        short_name: 'Autopilot',
        url: '/autopilot',
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      },
      {
        name: 'Tax Prep Center',
        short_name: 'Tax Prep',
        url: '/tax-prep',
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      },
    ],
  };
}
