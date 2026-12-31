import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../..');

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('MiroFish UX Audit — All 14 Live QA Fixes Regression Suite', () => {
  it('keeps all 8 More items identical across pages, persists moreOpen, sets aria-current on New Invoice, and shows collapsed avatar', () => {
    const navSrc = read('components/VoltAppNav.tsx');
    expect(navSrc).not.toContain('if (showBuilderExtras)');
    for (const label of [
      "label: 'Tax Prep'",
      "label: 'Expenses'",
      "label: 'Time'",
      "label: 'Saved Items'",
      "label: 'Business Settings'",
      "label: 'Billing & Plan'",
      "label: 'Team & Approvals'",
      "label: 'Backup & Restore'",
    ]) {
      expect(navSrc).toContain(label);
    }
    expect(navSrc).toContain('egretbill_sidebar_more_open');
    expect(navSrc).toContain("useState(() => MORE_KEYS.has(active))");
    expect(navSrc).toContain("aria-current={active === 'builder' ? 'page' : undefined}");
    expect(navSrc).toContain('{userInitials}');
    const primarySlice = navSrc.slice(navSrc.indexOf('const PRIMARY_LINKS'), navSrc.indexOf('const MORE_KEYS'));
    expect(primarySlice).not.toContain('/expenses');
    expect(primarySlice).not.toContain('/time');
  });

  it('syncs builder initialTab from searchParams, handles popstate, calls handleTabChange in handleNewInvoiceClick, and enables unified mobile nav', () => {
    const builderPage = read('app/builder/page.tsx');
    expect(builderPage).toContain('searchParams');
    expect(builderPage).toContain('initialTab={initialTab}');

    const clientSrc = read('components/HomeWorkspaceClient.tsx');
    expect(clientSrc).toContain('hideMobileBar={false}');
    expect(clientSrc).toContain("window.addEventListener('popstate'");
    expect(clientSrc).toContain('window.history.pushState');
    expect(clientSrc).toMatch(/handleNewInvoiceClick[\s\S]*handleTabChange\('builder'\)/);

    const headerSrc = read('components/Header.tsx');
    expect(headerSrc).toContain("compactCloudDesktop ? 'hidden' : ''");
    expect(headerSrc).toContain('top-14 lg:top-0');

    const acctSrc = read('components/AccountMenu.tsx');
    expect(acctSrc).toContain("href=\"/expenses\"");
    expect(acctSrc).toContain("href=\"/time\"");
    expect(acctSrc).toContain('Business Settings');
    expect(acctSrc).toContain('Team &amp; Approvals');
  });

  it('avoids duplicate validation error banners in InvoiceBuilder and provides a dismiss button', () => {
    const src = read('components/InvoiceBuilder.tsx');
    expect(src).not.toContain('Please fix validation errors before saving.');
    expect(src).not.toContain('Please fix validation errors before marking this invoice as paid.');
    expect(src).not.toContain('Please fix validation errors before downloading PDF.');
    expect(src).toContain('aria-label="Dismiss validation errors"');
  });

  it('polishes TaxPrepClient, TimeTrackerClient, BusinessSettings, SavedInvoices, Team dual approval, and Expenses/Time mobile main width', () => {
    const taxSrc = read('components/TaxPrepClient.tsx');
    expect(taxSrc).not.toContain('bg-[#112A1F] text-white rounded-2xl p-5 border border-[#112A1F]');
    expect(read('lib/server/taxSummary.ts')).toContain('No client added');
    expect(read('lib/server/taxSummary.ts')).not.toContain('Unnamed Client');

    const timeSrc = read('components/TimeTrackerClient.tsx');
    expect(timeSrc).toContain('>Currency</label>');
    expect(timeSrc).not.toContain('>Cur</label>');

    const bizSrc = read('components/BusinessSettings.tsx');
    expect(bizSrc).toContain('<h1');
    expect(bizSrc).toContain('Business Settings');
    expect(bizSrc).toContain('sm:flex-nowrap');

    const builderSrc = read('components/InvoiceBuilder.tsx');
    expect(builderSrc).toContain('<h1 className="font-display text-sm sm:text-base font-bold text-white tracking-[-0.02em] shrink-0 whitespace-nowrap">');
    expect(builderSrc).not.toContain('sr-only">New Invoice</h1>');

    const savedSrc = read('components/SavedInvoices.tsx');
    expect(savedSrc).not.toContain('<h1 className="sr-only">Saved Invoices</h1>');
    expect(savedSrc).toContain('<h1 className="text-base sm:text-lg font-bold text-slate-900 tracking-tight">');
    expect(savedSrc).toContain('Saved Invoices');
    expect(savedSrc).toContain("planInfo.dualApproval?.enabled === true || planInfo.role === 'approver'");
    expect(savedSrc).toContain('MoreHorizontal');

    const teamSrc = read('app/settings/team/page.tsx');
    expect(teamSrc).toContain('disabled={!isBusiness || !team.canManageTeam || savingDa}');
    expect(read('components/WorkspaceAuditLogPanel.tsx')).toContain('aria-label="Filter activity log"');

    expect(read('app/expenses/page.tsx')).toContain('flex-1 w-full max-w-7xl');
    expect(read('app/time/page.tsx')).toContain('flex-1 w-full max-w-7xl');
  });
});
