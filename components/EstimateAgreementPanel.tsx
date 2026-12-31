'use client';

import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, FileText, Loader2, Save, Trash2 } from 'lucide-react';

interface AgreementTemplateDto {
  id: string;
  name: string;
  title: string;
  body: string;
}

export interface EstimateAgreementPanelProps {
  agreementTitle: string;
  agreementBody: string;
  onChange: (next: { agreementTitle: string; agreementBody: string }) => void;
}

export function EstimateAgreementPanel({
  agreementTitle,
  agreementBody,
  onChange,
}: EstimateAgreementPanelProps) {
  const [open, setOpen] = useState(Boolean(agreementBody?.trim()));
  const [starters, setStarters] = useState<AgreementTemplateDto[]>([]);
  const [saved, setSaved] = useState<AgreementTemplateDto[]>([]);
  const [templateName, setTemplateName] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || starters.length > 0) return;
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/v1/agreements/templates', {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (!res.ok) return;
        const json = (await res.json()) as {
          starters?: AgreementTemplateDto[];
          templates?: AgreementTemplateDto[];
        };
        if (!active) return;
        setStarters(json.starters ?? []);
        setSaved(json.templates ?? []);
      } catch {
        // Non-fatal
      }
    })();
    return () => {
      active = false;
    };
  }, [open, starters.length]);

  const allTemplates = [...starters, ...saved];

  const handleSaveTemplate = async () => {
    setError(null);
    setFeedback(null);
    const trimmedName = (templateName || agreementTitle || 'Saved Agreement').trim().slice(0, 80);
    const trimmedTitle = (agreementTitle || 'Scope & Agreement Terms').trim().slice(0, 160);
    const trimmedBody = agreementBody.trim().slice(0, 8000);
    if (!trimmedBody) {
      setError('Enter agreement text before saving it as a template.');
      return;
    }

    const existingMatch = saved.some(
      (t) => t.name.toLowerCase() === trimmedName.toLowerCase()
    );
    if (saved.length >= 10 && !existingMatch) {
      setError(
        'You can save up to 10 custom agreement templates. Reuse an existing template name to overwrite it.'
      );
      return;
    }

    const nextTemplates = [
      ...saved.filter((t) => t.name.toLowerCase() !== trimmedName.toLowerCase()),
      {
        id: `tpl-${Date.now()}`,
        name: trimmedName,
        title: trimmedTitle,
        body: trimmedBody,
      },
    ].slice(0, 10);

    setSaving(true);
    try {
      const res = await fetch('/api/v1/agreements/templates', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templates: nextTemplates }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(json.message || 'Could not save agreement template.');
      }
      setSaved(nextTemplates);
      setTemplateName('');
      setFeedback(`Saved "${trimmedName}" for reuse.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save agreement template.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTemplate = async (templateId: string) => {
    const target = saved.find((t) => t.id === templateId);
    if (!target) return;
    setError(null);
    setFeedback(null);
    const nextTemplates = saved.filter((t) => t.id !== templateId);
    setSaving(true);
    try {
      const res = await fetch('/api/v1/agreements/templates', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templates: nextTemplates }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(json.message || 'Could not remove agreement template.');
      }
      setSaved(nextTemplates);
      setFeedback(`Removed "${target.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove agreement template.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-slate-50/70 cursor-pointer"
        aria-expanded={open}
      >
        <div className="flex items-center gap-2">
          <span className="w-6 h-6 rounded-lg bg-slate-100 border border-slate-200 text-slate-700 inline-flex items-center justify-center shrink-0">
            <FileText className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Agreement Cover Page (Optional)
            </h3>
            <p className="text-[11px] text-slate-500">
              Clients must tick acceptance before signing this estimate. Added as page 2 on the PDF.
            </p>
          </div>
        </div>
        {open ? (
          <ChevronUp className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
        )}
      </button>

      {open && (
        <div className="px-5 pb-5 pt-2 border-t border-slate-100 space-y-3 text-xs">
          {error && (
            <div role="alert" className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800">
              {error}
            </div>
          )}
          {feedback && (
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900">
              {feedback}
            </div>
          )}

          {allTemplates.length > 0 && (
            <div className="space-y-2">
              <div className="space-y-1">
                <label htmlFor="agreement-template-picker" className="block font-semibold text-slate-700">
                  Insert Template
                </label>
                <select
                  id="agreement-template-picker"
                  defaultValue=""
                  onChange={(e) => {
                    const picked = allTemplates.find((t) => t.id === e.target.value);
                    if (picked) {
                      onChange({ agreementTitle: picked.title, agreementBody: picked.body });
                      setFeedback(`Loaded "${picked.name}".`);
                    }
                  }}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900"
                >
                  <option value="">Choose a starter or saved template...</option>
                  {allTemplates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
              {saved.length > 0 && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600">
                    <span>Saved custom templates ({saved.length}/10)</span>
                  </div>
                  <ul className="flex flex-wrap gap-1.5">
                    {saved.map((tpl) => (
                      <li
                        key={tpl.id}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white pl-2.5 pr-1 py-1 text-[11px] text-slate-800"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onChange({ agreementTitle: tpl.title, agreementBody: tpl.body });
                            setFeedback(`Loaded "${tpl.name}".`);
                          }}
                          className="font-medium hover:underline cursor-pointer"
                        >
                          {tpl.name}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleDeleteTemplate(tpl.id)}
                          aria-label={`Delete template ${tpl.name}`}
                          title={`Delete template ${tpl.name}`}
                          className="p-1 rounded text-slate-500 hover:text-rose-700 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1">
            <label htmlFor="agreement-title" className="block font-semibold text-slate-700">
              Cover Page Title
            </label>
            <input
              id="agreement-title"
              type="text"
              maxLength={160}
              value={agreementTitle}
              onChange={(e) => onChange({ agreementTitle: e.target.value, agreementBody })}
              placeholder="Scope & Agreement Terms"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="agreement-body" className="block font-semibold text-slate-700">
              Terms &amp; Scope Text
            </label>
            <textarea
              id="agreement-body"
              rows={5}
              maxLength={8000}
              value={agreementBody}
              onChange={(e) => onChange({ agreementTitle, agreementBody: e.target.value })}
              placeholder="Outline scope boundaries, revision limits, deposit terms, and ownership..."
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900"
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <input
              type="text"
              maxLength={80}
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
              placeholder="Template name (optional)"
              aria-label="Template name"
              className="w-full sm:w-52 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900"
            />
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveTemplate()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Save as Template</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
