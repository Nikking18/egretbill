import { Document, Page, StyleSheet, Text, View } from '@react-pdf/renderer';
import { formatCurrency } from '../calculations';
import type { ExpenseCurrencySummary } from '../server/expenses';
import type {
  CraGstCliffSummary,
  CurrencyTaxSummary,
  TaxBusinessProfileSummary,
  TaxReadinessCheck,
  TaxSummaryPeriod,
} from '../server/taxSummary';
import { PDF_FONT_SANS, PDF_FONT_SERIF } from './fonts';

export type TaxFilingProfile = 'us' | 'ca';

export interface TaxSummaryDocumentProps {
  profile: TaxBusinessProfileSummary;
  period: TaxSummaryPeriod;
  filingProfile: TaxFilingProfile;
  byCurrency: Record<string, CurrencyTaxSummary>;
  expensesByCurrency?: Record<string, ExpenseCurrencySummary>;
  readinessChecks: TaxReadinessCheck[];
  craGstCliff?: CraGstCliffSummary | null;
  generatedAtIso: string;
}

const s = StyleSheet.create({
  page: {
    fontFamily: PDF_FONT_SANS,
    fontSize: 8.5,
    color: '#0D1912',
    paddingTop: 32,
    paddingBottom: 48,
    paddingHorizontal: 32,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    borderBottomWidth: 2,
    borderBottomColor: '#112A1F',
    paddingBottom: 12,
    marginBottom: 14,
  },
  brandLabel: {
    fontSize: 7.5,
    fontWeight: 700,
    color: '#1A6E35',
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginBottom: 2,
  },
  title: {
    fontFamily: PDF_FONT_SERIF,
    fontSize: 17,
    fontWeight: 700,
    color: '#112A1F',
  },
  sub: {
    fontSize: 8,
    color: '#4A5D52',
    marginTop: 2,
    lineHeight: 1.4,
  },
  rightMeta: {
    textAlign: 'right',
    maxWidth: '42%',
    minWidth: 0,
    overflow: 'hidden',
  },
  badge: {
    fontSize: 7.5,
    fontWeight: 700,
    color: '#112A1F',
    backgroundColor: '#EBF9E1',
    paddingVertical: 3,
    paddingHorizontal: 7,
    borderRadius: 3,
    alignSelf: 'flex-end',
    marginBottom: 4,
  },
  sectionTitle: {
    fontSize: 10,
    fontWeight: 700,
    color: '#112A1F',
    marginTop: 12,
    marginBottom: 6,
    paddingBottom: 3,
    borderBottomWidth: 1,
    borderBottomColor: '#D4DFD7',
  },
  currencyBanner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#112A1F',
    color: '#FFFFFF',
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 4,
    marginTop: 10,
    marginBottom: 8,
  },
  currencyBannerText: {
    fontSize: 9.5,
    fontWeight: 700,
    color: '#9FE870',
  },
  currencyBannerSub: {
    fontSize: 8,
    color: '#FFFFFF',
  },
  kpiRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 10,
  },
  kpiCard: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#D4DFD7',
    backgroundColor: '#F5F8F5',
    borderRadius: 4,
    padding: 8,
  },
  kpiLabel: {
    fontSize: 6.5,
    fontWeight: 700,
    color: '#4A5D52',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    marginBottom: 3,
  },
  kpiVal: {
    fontSize: 12,
    fontWeight: 700,
    color: '#0D1912',
  },
  kpiSub: {
    fontSize: 6.8,
    color: '#4A5D52',
    marginTop: 2,
  },
  table: {
    borderWidth: 1,
    borderColor: '#D4DFD7',
    borderRadius: 3,
    marginBottom: 8,
  },
  th: {
    flexDirection: 'row',
    backgroundColor: '#EFF5F0',
    borderBottomWidth: 1,
    borderBottomColor: '#CBD7CF',
  },
  thCell: {
    fontSize: 6.8,
    fontWeight: 700,
    color: '#2A3F34',
    textTransform: 'uppercase',
    paddingVertical: 5,
    paddingHorizontal: 5,
    minWidth: 0,
    overflow: 'hidden',
  },
  tr: {
    flexDirection: 'row',
    borderBottomWidth: 0.5,
    borderBottomColor: '#E5ECE7',
  },
  td: {
    fontSize: 7.5,
    color: '#0D1912',
    paddingVertical: 4.5,
    paddingHorizontal: 5,
    minWidth: 0,
    overflow: 'hidden',
  },
  right: { textAlign: 'right' },
  emptyNote: {
    fontSize: 8.5,
    color: '#4A5D52',
    padding: 12,
    borderWidth: 1,
    borderColor: '#D4DFD7',
    borderRadius: 4,
    backgroundColor: '#F5F8F5',
    marginTop: 8,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 3.5,
    borderBottomWidth: 0.5,
    borderBottomColor: '#E5ECE7',
  },
  checkBadge: {
    fontSize: 6.5,
    fontWeight: 700,
    width: 34,
    textTransform: 'uppercase',
  },
  checkText: {
    flex: 1,
    fontSize: 7.5,
    color: '#2A3F34',
    lineHeight: 1.35,
  },
  footer: {
    position: 'absolute',
    bottom: 20,
    left: 32,
    right: 32,
    borderTopWidth: 0.5,
    borderTopColor: '#CBD7CF',
    paddingTop: 6,
    flexDirection: 'row',
    justifyContent: 'space-between',
    fontSize: 6.8,
    color: '#5C7065',
  },
});

const US_DUE_DATES: Record<string, string> = {
  Q1: 'Due Apr 15',
  Q2: 'Due Jun 15',
  Q3: 'Due Sep 15',
  Q4: 'Due Jan 15',
};

const CA_DUE_DATES: Record<string, string> = {
  Q1: 'Instalment Mar 15',
  Q2: 'Instalment Jun 15',
  Q3: 'Instalment Sep 15',
  Q4: 'Instalment Dec 15',
};

const MAX_CLIENTS_IN_PDF = 50;
const MAX_RATES_IN_PDF = 100;

export function TaxSummaryDocument({
  profile,
  period,
  filingProfile,
  byCurrency,
  expensesByCurrency,
  readinessChecks,
  craGstCliff,
  generatedAtIso,
}: TaxSummaryDocumentProps) {
  const currencies = Object.values(byCurrency).sort((a, b) =>
    a.currencyCode.localeCompare(b.currencyCode)
  );
  const threshold1099 =
    period.taxYear !== null && period.taxYear <= 2025 ? 600 : 2000;
  const thresholdLabel = `$${threshold1099.toLocaleString('en-US')}+`;
  const profileLabel =
    filingProfile === 'ca'
      ? 'Canada — CRA T2125 & GST/HST/QST'
      : `United States — IRS Schedule C & 1099-NEC (${thresholdLabel})`;
  const generatedDate = generatedAtIso.slice(0, 10);

  return (
    <Document
      title={`EgretBill Tax Filing Summary — ${period.label}`}
      author={profile.name || 'EgretBill'}
      creator="egretbill.com"
      producer="egretbill.com"
    >
      <Page size="LETTER" style={s.page}>
        {/* Header */}
        <View style={s.header}>
          <View style={{ maxWidth: '56%', minWidth: 0, overflow: 'hidden' }}>
            <Text style={s.brandLabel}>EgretBill · CPA Filing Summary</Text>
            <Text style={s.title}>{profile.name || 'Business Tax Summary'}</Text>
            {profile.ownerName ? <Text style={s.sub}>Owner: {profile.ownerName}</Text> : null}
            {profile.taxId ? (
              <Text style={s.sub}>
                {filingProfile === 'ca' ? 'BN / GST-HST #: ' : 'EIN / Tax ID: '}
                {profile.taxId}
              </Text>
            ) : null}
            {profile.address ? <Text style={s.sub}>{profile.address}</Text> : null}
            {profile.email ? <Text style={s.sub}>{profile.email}</Text> : null}
          </View>
          <View style={s.rightMeta}>
            <Text style={s.badge}>{profileLabel}</Text>
            <Text style={[s.sub, { fontWeight: 700, color: '#0D1912' }]}>
              Period: {period.label}
            </Text>
            <Text style={s.sub}>
              {period.startDate || 'Start'} to {period.endDate || 'Present'}
            </Text>
            <Text style={s.sub}>Generated: {generatedDate}</Text>
          </View>
        </View>

        {currencies.length === 0 ? (
          <Text style={s.emptyNote}>
            No finalized invoices or recorded inbound payments were found for {period.label}.
            Currencies are always separated for accurate tax reporting.
          </Text>
        ) : (
          currencies.map((cur) => {
            const cc = cur.currencyCode;
            const isUsUsd = filingProfile === 'us' && cc === 'USD';
            const totalTax = cur.primaryTaxCollected + cur.secondaryTaxCollected;
            const visibleClients = cur.clientSummaries.slice(0, MAX_CLIENTS_IN_PDF);
            const omittedClients = Math.max(0, cur.clientSummaries.length - visibleClients.length);
            const visibleRates = cur.rateBreakdown.slice(0, MAX_RATES_IN_PDF);
            const omittedRates = Math.max(0, cur.rateBreakdown.length - visibleRates.length);
            const clients1099Count = cur.clientSummaries.filter((c) => c.meets1099Threshold).length;
            const dueDates = filingProfile === 'ca' ? CA_DUE_DATES : US_DUE_DATES;
            const expSummary = expensesByCurrency?.[cc] ?? cur.expenseSummary;
            const outboundVendors = cur.vendorOutboundSummaries ?? [];
            const visibleOutbound = outboundVendors.slice(0, MAX_CLIENTS_IN_PDF);
            const omittedOutbound = Math.max(0, outboundVendors.length - visibleOutbound.length);

            return (
              <View key={cc}>
                <View style={s.currencyBanner} wrap={false}>
                  <Text style={s.currencyBannerText}>Currency Ledger: {cc}</Text>
                  <Text style={s.currencyBannerSub}>
                    {cur.invoiceCount} issued invoices ({cur.paidCount} paid, {cur.unpaidCount} open) ·{' '}
                    {cur.cashBasisPaymentCount} cash payments in period
                  </Text>
                </View>

                {/* Executive KPI Strip */}
                <View style={s.kpiRow} wrap={false}>
                  <View style={s.kpiCard}>
                    <Text style={s.kpiLabel}>Cash-Basis Collected</Text>
                    <Text style={s.kpiVal}>{formatCurrency(cur.cashBasisCollected, cc, cc)}</Text>
                    <Text style={s.kpiSub}>By payment date in period</Text>
                  </View>
                  <View style={s.kpiCard}>
                    <Text style={s.kpiLabel}>Accrual Billed Gross</Text>
                    <Text style={s.kpiVal}>{formatCurrency(cur.grossSales, cc, cc)}</Text>
                    <Text style={s.kpiSub}>Net: {formatCurrency(cur.netSubtotal, cc, cc)}</Text>
                  </View>
                  <View style={s.kpiCard}>
                    <Text style={s.kpiLabel}>
                      {filingProfile === 'ca' ? 'GST/HST/PST Collected' : 'Sales Tax Collected'}
                    </Text>
                    <Text style={s.kpiVal}>{formatCurrency(totalTax, cc, cc)}</Text>
                    <Text style={s.kpiSub}>
                      Taxable: {formatCurrency(cur.taxableSales, cc, cc)}
                    </Text>
                  </View>
                  <View style={s.kpiCard}>
                    <Text style={s.kpiLabel}>
                      {isUsUsd
                        ? `Clients Paid You ${thresholdLabel}`
                        : 'Exempt / Zero-Rated'}
                    </Text>
                    <Text style={s.kpiVal}>
                      {isUsUsd
                        ? String(clients1099Count)
                        : formatCurrency(cur.exemptSales, cc, cc)}
                    </Text>
                    <Text style={s.kpiSub}>
                      {isUsUsd
                        ? `Vendor-paid 1099-NEC (${thresholdLabel}): ${cur.vendorOutbound1099Count ?? 0}`
                        : `Reverse Chg: ${formatCurrency(cur.reverseChargeSales, cc, cc)}`}
                    </Text>
                  </View>
                </View>
                {filingProfile === 'ca' && craGstCliff && cc === 'CAD' ? (
                  <View style={s.checkRow} wrap={false}>
                    <Text style={[s.sub, { color: '#0D1912', fontWeight: 700 }]}>
                      CRA $30,000 CAD GST/HST Cliff:{' '}
                      Single Quarter Peak {formatCurrency(craGstCliff.singleQuarterMaxCad, 'CAD', 'CAD')} (
                      {craGstCliff.singleQuarterPct}%) · Rolling 4-Quarter Peak{' '}
                      {formatCurrency(craGstCliff.rollingFourQuartersMaxCad, 'CAD', 'CAD')} (
                      {craGstCliff.rollingFourQuartersPct}%) — Status: {craGstCliff.status.toUpperCase()}
                    </Text>
                  </View>
                ) : null}

                {/* Quarterly Breakdown */}
                <Text style={s.sectionTitle}>
                  Q1–Q4 Quarterly Breakdown ({cc}) —{' '}
                  {filingProfile === 'ca' ? 'CRA Instalment Schedule' : 'IRS Form 1040-ES Schedule'}
                </Text>
                <View style={s.table}>
                  <View style={s.th} fixed>
                    <Text style={[s.thCell, { flex: 2.2 }]}>Quarter</Text>
                    <Text style={[s.thCell, { flex: 1.4 }]}>Est. Tax Due</Text>
                    <Text style={[s.thCell, { flex: 0.7 }, s.right]}>Inv #</Text>
                    <Text style={[s.thCell, { flex: 1.3 }, s.right]}>Billed Net</Text>
                    <Text style={[s.thCell, { flex: 1.3 }, s.right]}>Tax Collected</Text>
                    <Text style={[s.thCell, { flex: 1.4 }, s.right]}>Cash Collected</Text>
                  </View>
                  {cur.quarterlyBreakdown.map((q) => (
                    <View key={q.quarter} style={s.tr} wrap={false}>
                      <Text style={[s.td, { flex: 2.2, fontWeight: 700 }]}>{q.label}</Text>
                      <Text style={[s.td, { flex: 1.4, color: '#4A5D52' }]}>
                        {dueDates[q.quarter] || '—'}
                      </Text>
                      <Text style={[s.td, { flex: 0.7 }, s.right]}>{q.invoiceCount}</Text>
                      <Text style={[s.td, { flex: 1.3 }, s.right]}>
                        {formatCurrency(q.billedNet, cc, cc)}
                      </Text>
                      <Text style={[s.td, { flex: 1.3 }, s.right]}>
                        {formatCurrency(q.taxCollected, cc, cc)}
                      </Text>
                      <Text style={[s.td, { flex: 1.4, fontWeight: 700 }, s.right]}>
                        {formatCurrency(q.cashCollected, cc, cc)}
                      </Text>
                    </View>
                  ))}
                </View>

                {/* Tax Rate Breakdown */}
                {visibleRates.length > 0 ? (
                  <View>
                    <Text style={s.sectionTitle}>Tax Rate &amp; Exemption Breakdown ({cc})</Text>
                    <View style={s.table}>
                      <View style={s.th} fixed>
                        <Text style={[s.thCell, { flex: 3 }]}>Rate / Treatment</Text>
                        <Text style={[s.thCell, { flex: 1 }, s.right]}>Invoices</Text>
                        <Text style={[s.thCell, { flex: 1.6 }, s.right]}>Taxable Base</Text>
                        <Text style={[s.thCell, { flex: 1.6 }, s.right]}>Primary Tax</Text>
                      </View>
                      {visibleRates.map((r) => (
                        <View key={r.key} style={s.tr} wrap={false}>
                          <Text style={[s.td, { flex: 3 }]}>{r.label}</Text>
                          <Text style={[s.td, { flex: 1 }, s.right]}>{r.invoiceCount}</Text>
                          <Text style={[s.td, { flex: 1.6 }, s.right]}>
                            {formatCurrency(r.taxable, cc, cc)}
                          </Text>
                          <Text style={[s.td, { flex: 1.6, fontWeight: 700 }, s.right]}>
                            {formatCurrency(r.tax, cc, cc)}
                          </Text>
                        </View>
                      ))}
                    </View>
                    {omittedRates > 0 ? (
                      <Text style={s.sub}>
                        Note: Showing top {MAX_RATES_IN_PDF} tax rate rows. Download tax-rate-breakdown.csv
                        in the ZIP pack for all {cur.rateBreakdown.length} tax rates.
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                {/* Client Annual Summary & 1099-NEC Reconciliation */}
                <Text style={s.sectionTitle}>
                  Client Annual Income Summary ({cc})
                  {isUsUsd ? ` — ${thresholdLabel} 1099-NEC Received Check` : ''}
                </Text>
                <View style={s.table}>
                  <View style={s.th} fixed>
                    <Text style={[s.thCell, { flex: 2.3 }]}>Client</Text>
                    <Text style={[s.thCell, { flex: 1.4 }]}>Tax ID</Text>
                    <Text style={[s.thCell, { flex: 0.6 }, s.right]}>Inv</Text>
                    <Text style={[s.thCell, { flex: 1.3 }, s.right]}>Billed Gross</Text>
                    <Text style={[s.thCell, { flex: 1.3 }, s.right]}>Cash Collected</Text>
                    <Text style={[s.thCell, { flex: 1 }, s.right]}>
                      {isUsUsd ? '1099-NEC' : 'Status'}
                    </Text>
                  </View>
                  {visibleClients.map((c) => (
                    <View key={c.clientKey} style={s.tr} wrap={false}>
                      <Text style={[s.td, { flex: 2.3, fontWeight: 700 }]}>{c.clientName}</Text>
                      <Text style={[s.td, { flex: 1.4, color: '#4A5D52' }]}>
                        {c.clientTaxId || '—'}
                      </Text>
                      <Text style={[s.td, { flex: 0.6 }, s.right]}>{c.invoiceCount}</Text>
                      <Text style={[s.td, { flex: 1.3 }, s.right]}>
                        {formatCurrency(c.billedGross, cc, cc)}
                      </Text>
                      <Text style={[s.td, { flex: 1.3, fontWeight: 700 }, s.right]}>
                        {formatCurrency(c.cashCollected, cc, cc)}
                      </Text>
                      <Text
                        style={[
                          s.td,
                          { flex: 1, fontWeight: 700, color: isUsUsd && c.meets1099Threshold ? '#1A6E35' : '#64748B' },
                          s.right,
                        ]}
                      >
                        {isUsUsd ? (c.meets1099Threshold ? thresholdLabel : 'Under') : 'Recorded'}
                      </Text>
                    </View>
                  ))}
                </View>
                {omittedClients > 0 ? (
                  <Text style={s.sub}>
                    Note: Showing top {MAX_CLIENTS_IN_PDF} clients by volume. Download client-annual-summary.csv
                    in the ZIP pack for all {omittedClients + visibleClients.length} clients.
                  </Text>
                ) : null}

                {/* Deductible Expenses & Net Estimate */}
                {expSummary && expSummary.count > 0 ? (
                  <View wrap={false}>
                    <Text style={s.sectionTitle}>
                      Logged &amp; Deductible Expenses ({cc})
                    </Text>
                    <View style={s.kpiRow}>
                      <View style={s.kpiCard}>
                        <Text style={s.kpiLabel}>Logged Expenses (Gross)</Text>
                        <Text style={s.kpiVal}>{formatCurrency(expSummary.total, cc, cc)}</Text>
                        <Text style={s.kpiSub}>
                          {expSummary.count} {expSummary.count === 1 ? 'entry' : 'entries'}
                        </Text>
                      </View>
                      <View style={s.kpiCard}>
                        <Text style={s.kpiLabel}>Deductible Expenses</Text>
                        <Text style={s.kpiVal}>
                          {formatCurrency(expSummary.deductibleTotal, cc, cc)}
                        </Text>
                        <Text style={s.kpiSub}>Respects Yes / 50% Meals / No</Text>
                      </View>
                      <View style={s.kpiCard}>
                        <Text style={s.kpiLabel}>Contractor Paid</Text>
                        <Text style={s.kpiVal}>
                          {formatCurrency(expSummary.contractorTotal, cc, cc)}
                        </Text>
                        <Text style={s.kpiSub}>
                          {expSummary.contractorCount}{' '}
                          {expSummary.contractorCount === 1 ? 'payment' : 'payments'}
                        </Text>
                      </View>
                      <View style={s.kpiCard}>
                        <Text style={s.kpiLabel}>Est. Net (Cash - Deductible)</Text>
                        <Text style={s.kpiVal}>
                          {formatCurrency(
                            cur.cashBasisCollected - expSummary.deductibleTotal,
                            cc,
                            cc
                          )}
                        </Text>
                        <Text style={s.kpiSub}>
                          Tax paid: {formatCurrency(expSummary.tax, cc, cc)}
                        </Text>
                      </View>
                    </View>
                  </View>
                ) : null}

                {/* Outbound Contractor Payments (1099-NEC) */}
                {visibleOutbound.length > 0 ? (
                  <View>
                    <Text style={s.sectionTitle}>
                      Outbound Contractor Payments ({cc})
                      {isUsUsd
                        ? ` — 1099-NEC Issued By You (${thresholdLabel})`
                        : ' — Subcontractor Payouts'}
                    </Text>
                    <View style={s.table}>
                      <View style={s.th} fixed>
                        <Text style={[s.thCell, { flex: 2.8 }]}>Contractor / Vendor</Text>
                        <Text style={[s.thCell, { flex: 0.9 }, s.right]}>Payments</Text>
                        <Text style={[s.thCell, { flex: 1.5 }, s.right]}>Total Paid</Text>
                        <Text style={[s.thCell, { flex: 1.3 }, s.right]}>
                          {isUsUsd ? '1099-NEC' : 'Status'}
                        </Text>
                      </View>
                      {visibleOutbound.map((v) => (
                        <View key={v.vendorKey} style={s.tr} wrap={false}>
                          <Text style={[s.td, { flex: 2.8, fontWeight: 700 }]}>
                            {v.vendorName}
                          </Text>
                          <Text style={[s.td, { flex: 0.9 }, s.right]}>{v.paymentCount}</Text>
                          <Text style={[s.td, { flex: 1.5, fontWeight: 700 }, s.right]}>
                            {formatCurrency(v.totalPaid, cc, cc)}
                          </Text>
                          <Text
                            style={[
                              s.td,
                              {
                                flex: 1.3,
                                fontWeight: 700,
                                color: isUsUsd && v.meets1099Threshold ? '#1A6E35' : '#64748B',
                              },
                              s.right,
                            ]}
                          >
                            {isUsUsd
                              ? v.meets1099Threshold
                                ? thresholdLabel
                                : 'Under'
                              : 'Recorded'}
                          </Text>
                        </View>
                      ))}
                    </View>
                    {omittedOutbound > 0 ? (
                      <Text style={s.sub}>
                        Note: Showing top {MAX_CLIENTS_IN_PDF} contractors by volume. See expenses.csv
                        for all {omittedOutbound + visibleOutbound.length} outbound contractors.
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}

        {/* Filing Readiness Checklist */}
        {readinessChecks.length > 0 ? (
          <View wrap={false} style={{ marginTop: 8 }}>
            <Text style={s.sectionTitle}>Filing Readiness Checklist</Text>
            {readinessChecks.map((check) => (
              <View key={check.id} style={s.checkRow}>
                <Text
                  style={[
                    s.checkBadge,
                    {
                      color:
                        check.status === 'pass'
                          ? '#1A6E35'
                          : check.status === 'warn'
                            ? '#9A3412'
                            : '#1D4ED8',
                    },
                  ]}
                >
                  {check.status === 'pass' ? 'OK' : check.status === 'warn' ? 'CHECK' : 'NOTE'}
                </Text>
                <Text style={s.checkText}>
                  <Text style={{ fontWeight: 700 }}>{check.title}: </Text>
                  {check.detail}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        <View style={s.footer} fixed>
          <Text>
            Not tax or legal advice. Verify all figures with a qualified CPA or tax software before filing.
          </Text>
          <Text>egretbill.com · {period.label}</Text>
        </View>
      </Page>
    </Document>
  );
}
