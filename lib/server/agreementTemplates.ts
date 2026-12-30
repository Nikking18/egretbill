export interface AgreementTemplate {
  id: string;
  name: string;
  title: string;
  body: string;
}

export const MAX_AGREEMENT_TEMPLATES = 10;

export const STARTER_AGREEMENT_TEMPLATES: readonly AgreementTemplate[] = [
  {
    id: 'starter-consulting',
    name: 'Standard Consulting Terms',
    title: 'Scope & Consulting Agreement',
    body: [
      '1. Scope of Work: Services cover only the deliverables listed in this estimate. Any additions or out-of-scope requests require written approval via a revised estimate or change order.',
      '2. Payment Terms: Invoices issued under this agreement are payable according to the stated due date via the listed payment link or bank instructions.',
      '3. Client Cooperation: Project timelines depend on timely feedback, approvals, and access to required materials.',
      '4. Ownership: Final deliverables transfer to the client upon receipt of full payment.',
    ].join('\n\n'),
  },
  {
    id: 'starter-deposit-scope',
    name: 'Deposit & Project Scope Terms',
    title: 'Project Scope & Deposit Terms',
    body: [
      '1. Deposit to Begin: Work begins once this estimate is signed and the requested upfront deposit is received. Deposits reserve schedule capacity and are applied toward the final balance.',
      '2. Milestones & Revisions: Includes the revisions specified in the line items. Additional revision rounds are billed at our standard rate after written confirmation.',
      '3. Cancellation: If a project is paused or cancelled in writing, work completed to date will be billed proportionally against the estimate total.',
      '4. Acceptance: Signing below confirms approval of this scope, pricing, and payment schedule.',
    ].join('\n\n'),
  },
];

export function parseAgreementTemplates(
  metadataText: string | null | undefined
): AgreementTemplate[] {
  if (!metadataText || !metadataText.trim()) return [];
  try {
    const parsed = JSON.parse(metadataText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const raw = parsed.agreementTemplates;
    if (!Array.isArray(raw)) return [];

    const out: AgreementTemplate[] = [];
    for (const item of raw) {
      if (out.length >= MAX_AGREEMENT_TEMPLATES) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : '';
      const name =
        typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 80) : '';
      const title =
        typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 160) : '';
      const body =
        typeof obj.body === 'string' && obj.body.trim() ? obj.body.trim().slice(0, 8000) : '';
      if (!id || !name || !title || !body) continue;
      out.push({ id, name, title, body });
    }
    return out;
  } catch {
    return [];
  }
}

export function mergeAgreementTemplatesMetadata(
  existingMetadataText: string | null | undefined,
  templates: AgreementTemplate[]
): string {
  let base: Record<string, unknown> = {};
  if (existingMetadataText && existingMetadataText.trim()) {
    try {
      const parsed = JSON.parse(existingMetadataText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  }
  base.agreementTemplates = templates.slice(0, MAX_AGREEMENT_TEMPLATES).map((t) => ({
    id: t.id.trim().slice(0, 64),
    name: t.name.trim().slice(0, 80),
    title: t.title.trim().slice(0, 160),
    body: t.body.trim().slice(0, 8000),
  }));
  return JSON.stringify(base);
}
