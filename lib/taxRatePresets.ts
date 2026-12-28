export const TAX_RATE_TYPES = [
  'standard',
  'secondary',
  'reverse_charge',
  'small_business_exempt',
  'zero_rated',
] as const;

export type TaxRateType = (typeof TAX_RATE_TYPES)[number];

export interface TaxRatePreset {
  id: string;
  label: string;
  name: string;
  regionCode: string;
  /** Exact human percentage (supports up to 4 decimals, e.g. 9.975 for Quebec QST). */
  ratePercent: number;
  /** Integer basis points (0..10000), matching lib/server/money.ts (rounds 9.975% -> 998). */
  rateBps: number;
  /** Exact parts-per-million integer (percent * 10000, e.g. 9.975% -> 99750). */
  ratePpm: number;
  taxType: TaxRateType;
  calculationMode?: 'exclusive' | 'inclusive' | 'withholding';
  statutoryNote: string;
}

export const TAX_TYPE_LABELS: Record<TaxRateType, string> = {
  standard: 'Standard',
  secondary: 'Secondary',
  reverse_charge: 'Reverse Charge',
  small_business_exempt: 'Small Business Exempt',
  zero_rated: 'Zero-Rated',
};

/**
 * Regional quick-add presets.
 * Precision note: lib/server/money.ts percentToBps() rounds percentages to 2 decimals (integer bps),
 * so Quebec QST 9.975% stores rateBps = 998 for invoice compatibility alongside exact ratePpm = 99750.
 */
export const TAX_RATE_PRESETS: readonly TaxRatePreset[] = [
  {
    id: 'us-ca-sales',
    label: 'CA Sales Tax 7.25% (US-CA)',
    name: 'CA Sales Tax 7.25%',
    regionCode: 'US-CA',
    ratePercent: 7.25,
    rateBps: 725,
    ratePpm: 72_500,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'California statewide base sales tax rate (7.25%); add local district rate if applicable.',
  },
  {
    id: 'us-tx-sales',
    label: 'TX Sales Tax 6.25% (US-TX)',
    name: 'TX Sales Tax 6.25%',
    regionCode: 'US-TX',
    ratePercent: 6.25,
    rateBps: 625,
    ratePpm: 62_500,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Texas state sales tax rate (6.25%); local city/county taxes may apply up to 8.25%.',
  },
  {
    id: 'us-ny-state',
    label: 'NY State Sales Tax 4% (US-NY)',
    name: 'NY State Sales Tax 4%',
    regionCode: 'US-NY',
    ratePercent: 4,
    rateBps: 400,
    ratePpm: 40_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'New York State sales tax rate (4%); add county or city tax where applicable.',
  },
  {
    id: 'us-nyc-combined',
    label: 'NYC Sales Tax 8.875% (US-NYC)',
    name: 'NYC Sales Tax 8.875%',
    regionCode: 'US-NYC',
    ratePercent: 8.875,
    rateBps: 888,
    ratePpm: 88_750,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'New York City combined sales tax (4% NY State + 4.5% NYC + 0.375% MCTD = 8.875%).',
  },
  {
    id: 'us-fl-sales',
    label: 'FL Sales Tax 6% (US-FL)',
    name: 'FL Sales Tax 6%',
    regionCode: 'US-FL',
    ratePercent: 6,
    rateBps: 600,
    ratePpm: 60_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Florida state sales tax rate (6%); discretionary county surtax may apply.',
  },
  {
    id: 'us-wa-sales',
    label: 'WA Sales Tax 6.5% (US-WA)',
    name: 'WA Sales Tax 6.5%',
    regionCode: 'US-WA',
    ratePercent: 6.5,
    rateBps: 650,
    ratePpm: 65_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Washington state sales tax rate (6.5%); local destination rate may apply.',
  },
  {
    id: 'us-il-sales',
    label: 'IL Sales Tax 6.25% (US-IL)',
    name: 'IL Sales Tax 6.25%',
    regionCode: 'US-IL',
    ratePercent: 6.25,
    rateBps: 625,
    ratePpm: 62_500,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Illinois state sales tax rate (6.25%); local municipal/county rates may apply.',
  },
  {
    id: 'ca-gst',
    label: 'GST 5% (CA)',
    name: 'GST 5%',
    regionCode: 'CA',
    ratePercent: 5,
    rateBps: 500,
    ratePpm: 50_000,
    taxType: 'standard',
    statutoryNote: 'Canada federal Goods and Services Tax (GST).',
  },
  {
    id: 'ca-bc-pst',
    label: 'BC PST 7% (CA-BC)',
    name: 'BC PST 7%',
    regionCode: 'CA-BC',
    ratePercent: 7,
    rateBps: 700,
    ratePpm: 70_000,
    taxType: 'secondary',
    calculationMode: 'exclusive',
    statutoryNote: 'British Columbia Provincial Sales Tax (PST 7%), charged separately from federal 5% GST.',
  },
  {
    id: 'ca-ns-hst',
    label: 'Atlantic HST 15% (CA-NS)',
    name: 'Atlantic HST 15%',
    regionCode: 'CA-NS',
    ratePercent: 15,
    rateBps: 1500,
    ratePpm: 150_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Harmonized Sales Tax (HST 15%) for NB, NL, NS, and PE in Canada.',
  },
  {
    id: 'ca-qc-qst',
    label: 'QST 9.975% (CA-QC)',
    name: 'QST 9.975%',
    regionCode: 'CA-QC',
    ratePercent: 9.975,
    rateBps: 998,
    ratePpm: 99_750,
    taxType: 'secondary',
    statutoryNote: 'Quebec Sales Tax (QST / TVQ), applied alongside federal GST.',
  },
  {
    id: 'ca-on-hst',
    label: 'HST 13% (CA-ON)',
    name: 'HST 13%',
    regionCode: 'CA-ON',
    ratePercent: 13,
    rateBps: 1300,
    ratePpm: 130_000,
    taxType: 'standard',
    statutoryNote: 'Ontario Harmonized Sales Tax (HST).',
  },
  {
    id: 'de-mwst',
    label: 'MwSt 19% (DE)',
    name: 'MwSt 19%',
    regionCode: 'DE',
    ratePercent: 19,
    rateBps: 1900,
    ratePpm: 190_000,
    taxType: 'standard',
    statutoryNote: 'Regelsatz Umsatzsteuer (19% MwSt).',
  },
  {
    id: 'de-19-ustg',
    label: '§19 UStG (DE)',
    name: '§19 UStG',
    regionCode: 'DE',
    ratePercent: 0,
    rateBps: 0,
    ratePpm: 0,
    taxType: 'small_business_exempt',
    statutoryNote: 'Gemäß §19 UStG wird keine Umsatzsteuer berechnet (Kleinunternehmerregelung).',
  },
  {
    id: 'de-13b-ustg',
    label: '§13b UStG (DE)',
    name: '§13b UStG',
    regionCode: 'DE',
    ratePercent: 0,
    rateBps: 0,
    ratePpm: 0,
    taxType: 'reverse_charge',
    statutoryNote: 'Steuerschuldnerschaft des Leistungsempfängers (§13b UStG / Art. 196 MwStSystRL).',
  },
  {
    id: 'gb-vat',
    label: 'UK VAT 20% (GB)',
    name: 'UK VAT 20%',
    regionCode: 'GB',
    ratePercent: 20,
    rateBps: 2000,
    ratePpm: 200_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'UK standard rate Value Added Tax (VAT).',
  },
  {
    id: 'au-gst',
    label: 'AU GST 10% (AU)',
    name: 'AU GST 10%',
    regionCode: 'AU',
    ratePercent: 10,
    rateBps: 1000,
    ratePpm: 100_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Australia Goods and Services Tax (10% GST) for BAS reporting.',
  },
  {
    id: 'nz-gst',
    label: 'NZ GST 15% (NZ)',
    name: 'NZ GST 15%',
    regionCode: 'NZ',
    ratePercent: 15,
    rateBps: 1500,
    ratePpm: 150_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'New Zealand Goods and Services Tax (15% GST).',
  },
  {
    id: 'ie-vat',
    label: 'IE VAT 23% (IE)',
    name: 'IE VAT 23%',
    regionCode: 'IE',
    ratePercent: 23,
    rateBps: 2300,
    ratePpm: 230_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Ireland standard rate Value-Added Tax (23% VAT).',
  },
  {
    id: 'ie-vat-reduced',
    label: 'IE Reduced VAT 13.5% (IE)',
    name: 'IE Reduced VAT 13.5%',
    regionCode: 'IE',
    ratePercent: 13.5,
    rateBps: 1350,
    ratePpm: 135_000,
    taxType: 'standard',
    calculationMode: 'exclusive',
    statutoryNote: 'Ireland reduced rate VAT (13.5%) for qualifying services and trades.',
  },
  {
    id: 'gb-cis-20',
    label: 'UK CIS 20% Withholding (GB)',
    name: 'UK CIS 20% Withholding',
    regionCode: 'GB',
    ratePercent: 20,
    rateBps: 2000,
    ratePpm: 200_000,
    taxType: 'standard',
    calculationMode: 'withholding',
    statutoryNote: 'UK Construction Industry Scheme (CIS) standard 20% subcontractor deduction.',
  },
] as const;

export function formatTaxRatePercent(rateBps: number, ratePpm?: number | null): string {
  const pct =
    typeof ratePpm === 'number' && Number.isFinite(ratePpm)
      ? ratePpm / 10_000
      : rateBps / 100;
  const formatted = pct.toFixed(4).replace(/\.?0+$/, '');
  return `${formatted}%`;
}
