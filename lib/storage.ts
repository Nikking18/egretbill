import { sanitizeSafeUrl } from './safeUrl';
import { BusinessProfile } from './types';

const PROFILE_KEY = 'fig_business_profile';
const DARK_MODE_KEY = 'fig_dark_mode';
const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const SAFE_RELATIVE_LOGO_URL_RE = /^\/api\/v1\/logo(?:\?[A-Za-z0-9_=&.-]*)?$/;
const MAX_STORED_LOGO_DATA_URI_CHARS = 2_900_000;

function sanitizeStoredLogoBase64(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (!trimmed || trimmed.length > MAX_STORED_LOGO_DATA_URI_CHARS) return '';
  return SAFE_RASTER_DATA_URI_RE.test(trimmed) ? trimmed : '';
}

function sanitizeStoredLogoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (SAFE_RELATIVE_LOGO_URL_RE.test(trimmed)) return trimmed;
  if (/^data:/i.test(trimmed)) {
    const dataUri = sanitizeStoredLogoBase64(trimmed);
    return dataUri || null;
  }
  return sanitizeSafeUrl(trimmed, ['https:', 'http:'], { rejectPrivateHosts: true });
}

export const DEFAULT_BUSINESS_PROFILE: BusinessProfile = {
  name: 'Acme Services & Consulting',
  ownerName: 'Jane Doe',
  email: 'hello@acmeservices.example',
  phone: '(555) 234-5678',
  website: 'https://acmeservices.example',
  address: '123 Creative Studio Way\nSuite 400\nAustin, TX 78701',
  taxId: 'XX-XXXXXXX',
  logoBase64: '',
  defaultCurrency: 'USD',
  defaultCurrencySymbol: '$',
  defaultTaxRate: 0,
  defaultPaymentTerms: 'Net 15 Days',
  defaultNotes: 'Thank you for your business! Please remit payment within the agreed terms.',
  defaultTerms: 'Payment due within terms. Late payments subject to 1.5% monthly service fee.',
};

export function getStoredBusinessProfile(): BusinessProfile {
  if (typeof window === 'undefined') return DEFAULT_BUSINESS_PROFILE;
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return DEFAULT_BUSINESS_PROFILE;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return DEFAULT_BUSINESS_PROFILE;
    }
    const obj = parsed as Record<string, unknown>;
    const merged: BusinessProfile = {
      ...DEFAULT_BUSINESS_PROFILE,
      name: typeof obj.name === 'string' ? obj.name : DEFAULT_BUSINESS_PROFILE.name,
      ownerName: typeof obj.ownerName === 'string' ? obj.ownerName : DEFAULT_BUSINESS_PROFILE.ownerName,
      email: typeof obj.email === 'string' ? obj.email : DEFAULT_BUSINESS_PROFILE.email,
      ...(typeof obj.emailVerified === 'boolean' ? { emailVerified: obj.emailVerified } : {}),
      phone: typeof obj.phone === 'string' ? obj.phone : DEFAULT_BUSINESS_PROFILE.phone,
      website:
        typeof obj.website === 'string'
          ? sanitizeSafeUrl(obj.website, ['https:', 'http:'], { rejectPrivateHosts: true }) || ''
          : DEFAULT_BUSINESS_PROFILE.website,
      address: typeof obj.address === 'string' ? obj.address : DEFAULT_BUSINESS_PROFILE.address,
      taxId: typeof obj.taxId === 'string' ? obj.taxId : DEFAULT_BUSINESS_PROFILE.taxId,
      logoBase64: sanitizeStoredLogoBase64(obj.logoBase64),
      logoUrl: obj.logoUrl === undefined ? undefined : sanitizeStoredLogoUrl(obj.logoUrl),
      defaultCurrency:
        typeof obj.defaultCurrency === 'string'
          ? obj.defaultCurrency
          : DEFAULT_BUSINESS_PROFILE.defaultCurrency,
      defaultCurrencySymbol:
        typeof obj.defaultCurrencySymbol === 'string'
          ? obj.defaultCurrencySymbol
          : DEFAULT_BUSINESS_PROFILE.defaultCurrencySymbol,
      defaultTaxRate:
        typeof obj.defaultTaxRate === 'number' && Number.isFinite(obj.defaultTaxRate)
          ? obj.defaultTaxRate
          : DEFAULT_BUSINESS_PROFILE.defaultTaxRate,
      defaultPaymentTerms:
        typeof obj.defaultPaymentTerms === 'string'
          ? obj.defaultPaymentTerms
          : DEFAULT_BUSINESS_PROFILE.defaultPaymentTerms,
      defaultNotes:
        typeof obj.defaultNotes === 'string' ? obj.defaultNotes : DEFAULT_BUSINESS_PROFILE.defaultNotes,
      defaultTerms:
        typeof obj.defaultTerms === 'string' ? obj.defaultTerms : DEFAULT_BUSINESS_PROFILE.defaultTerms,
      ...(typeof obj.defaultTemplateStyle === 'string'
        ? { defaultTemplateStyle: obj.defaultTemplateStyle as BusinessProfile['defaultTemplateStyle'] }
        : {}),
      ...(typeof obj.defaultInvoiceLanguage === 'string'
        ? { defaultInvoiceLanguage: obj.defaultInvoiceLanguage as BusinessProfile['defaultInvoiceLanguage'] }
        : {}),
      ...(typeof obj.defaultPaymentLink === 'string'
        ? {
            defaultPaymentLink:
              sanitizeSafeUrl(obj.defaultPaymentLink, ['https:', 'http:', 'upi:'], {
                rejectPrivateHosts: true,
              }) || '',
          }
        : {}),
      ...(typeof obj.defaultPaymentInstructions === 'string'
        ? {
            defaultPaymentInstructions: obj.defaultPaymentInstructions
              .replace(/\r\n/g, '\n')
              .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
              .trim()
              .slice(0, 3000),
          }
        : {}),
      ...(typeof obj.brandAccentColor === 'string' ? { brandAccentColor: obj.brandAccentColor } : {}),
      ...(typeof obj.invoiceNumberPrefix === 'string'
        ? { invoiceNumberPrefix: obj.invoiceNumberPrefix }
        : {}),
    };
    return merged;
  } catch (err) {
    console.error('Failed to parse stored business profile:', err);
    return DEFAULT_BUSINESS_PROFILE;
  }
}

export function saveStoredBusinessProfile(profile: BusinessProfile): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  } catch (err) {
    console.error('Failed to save business profile:', err);
  }
}

export function clearStoredBusinessProfile(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(PROFILE_KEY);
  } catch (err) {
    console.error('Failed to clear business profile:', err);
  }
}

export function getStoredDarkMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const val = localStorage.getItem(DARK_MODE_KEY);
    return val === 'true';
  } catch {
    return false;
  }
}

export function saveStoredDarkMode(isDark: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(DARK_MODE_KEY, String(isDark));
  } catch (err) {
    console.error('Failed to save dark mode setting:', err);
  }
}
