import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden, unauthorized } from 'next/navigation';
import { isAdminEmail } from '../../lib/server/admin';
import { getAuthenticatedIdentity } from '../../lib/server/session';

export const metadata: Metadata = {
  title: 'Founder Admin Console | EgretBill',
  robots: {
    index: false,
    follow: false,
    googleBot: {
      index: false,
      follow: false,
    },
  },
};

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const hdrs = await headers();
  const origin =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.BETTER_AUTH_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');

  const req = new Request(`${origin.replace(/\/+$/, '')}/admin`, {
    headers: new Headers(hdrs),
  });

  const identity = await getAuthenticatedIdentity(req);
  if (!identity) {
    unauthorized();
  }

  if (!identity.user.emailVerified || !isAdminEmail(identity.user.email)) {
    forbidden();
  }

  return children;
}
