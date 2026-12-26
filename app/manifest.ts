import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Free Invoice — 0% Platform Fee Invoice Generator',
    short_name: 'Free Invoice',
    description:
      'Create and download PDF invoices in seconds with 0% platform fees across 18 ISO currencies. Zero-signup Guest Mode or cloud sync.',
    start_url: '/',
    display: 'standalone',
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
  };
}
