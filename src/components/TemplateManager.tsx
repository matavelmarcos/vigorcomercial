import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Send } from "lucide-react";
import { apiRequest } from "../lib/apiClient";
import {
  blocksNewTemplate,
  findSimilarTemplates,
  slugifyTemplateName,
  textsAreEqual,
} from "../lib/templateSimilarity";
import type { TemplateItem } from "../types/templates";

interface TemplateManagerProps {
  token: string;
  onUnauthorized: () => void;
  draft: string;
  selected: TemplateItem | null;
  onSelect: (template: TemplateItem | null) => void;
}

const STATUS_LABELS: Record<string, string> = {
  APPROVED: "Aprovado",
  PENDING: "Em análise",
  REJECTED: "Rejeitado",
  PAUSED: "Pausado",
  DISABLED: "Desativado",
};

const STATUS_CLASSES: Record<string, string> = {
  APPROVED: "text-emerald-700",
  PENDING: "text-amber-700",
  REJECTED: "text-red-700",
};

function keyOf(template: TemplateItem): string {
  return `${template.name}|${template.language}`;
}

export function TemplateManager({
  token,
  onUnauthorized,
  draft,
  selected,
  onSelect,
}: TemplateManagerProps) {
  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState("");

  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<TemplateItem[]>("/api/templates", {
        token,
        onUnauthorized: () => unauthorizedRef.current(),
      });
      setTemplates(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Não foi possível carregar os modelos."
      );
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const approved = templates.filter((t) => t.status === "APPROVED");
  const selectedKey = selected ? keyOf(selected) : "";

  // Modelos com texto igual ou parecido ao que está na caixa de texto.
  const matches = useMemo(
    () => findSimilarTemplates(draft, templates),
    [draft, templates]
  );
  const blockingExact = matches.find(
    (m) => m.exact && blocksNewTemplate(m.template.status)
  );
  const similarOthers = matches.filter(
    (m) => !m.exact && keyOf(m.template) !== selectedKey
  );
  const textDiffersFromSelected =
    Boolean(selected) &&
    Boolean(draft.trim()) &&
    !textsAreEqual(draft, selected ? selected.body : "");

  async function handleSubmitDraft() {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest("/api/templates", {
        method: "POST",
        body: { body: draft.trim(), label: label.trim() },
        token,
        onUnauthorized: () => unauthorizedRef.current(),
      });
      setNotice(
        "Texto enviado para aprovação. Toque em Atualizar para ver o estado."
      );
      setLabel("");
      await load();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Não foi possível enviar o texto."
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-zinc-900">
          Modelos do WhatsApp
        </h3>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="min-h-[32px] inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Atualizar</span>
        </button>
      </div>

      <p className="text-xs text-zinc-600 leading-relaxed">
        O WhatsApp só deixa iniciar conversas com modelos aprovados. Escolha um
        modelo aprovado para usar o texto dele, ou escreva um texto novo na
        caixa acima, dê-lhe um nome e envie-o para aprovação.
      </p>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
        >
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
          {notice}
        </div>
      )}

      <div>
        <label
          htmlFor="template-select"
          className="block text-xs font-semibold text-zinc-900 mb-1.5"
        >
          Modelo a usar na campanha
        </label>
        <select
          id="template-select"
          value={selected ? keyOf(selected) : ""}
          onChange={(e) => {
            const found = approved.find((t) => keyOf(t) === e.target.value);
            onSelect(found || null);
          }}
          className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 focus:border-[#B8892E] focus:outline-none"
        >
          <option value="">
            {approved.length === 0
              ? "Nenhum modelo aprovado ainda"
              : "Escolha um modelo aprovado"}
          </option>
          {approved.map((t) => (
            <option key={keyOf(t)} value={keyOf(t)}>
              {t.label} ({t.language})
            </option>
          ))}
        </select>
        {textDiffersFromSelected && (
          <p className="mt-1.5 text-xs text-amber-800 leading-relaxed">
            O texto da caixa é diferente do modelo escolhido. A campanha envia o
            texto do modelo aprovado, não o texto editado.
          </p>
        )}
      </div>

      <div className="border-t border-zinc-200 pt-3 space-y-2.5">
        <div>
          <label
            htmlFor="template-label"
            className="block text-xs font-semibold text-zinc-900 mb-1.5"
          >
            Nome do novo modelo
          </label>
          <input
            id="template-label"
            type="text"
            maxLength={60}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Ex.: Promoção de Natal"
            className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 focus:border-[#B8892E] focus:outline-none"
          />
          {label.trim() && (
            <p className="mt-1 text-[11px] text-zinc-500 font-mono">
              Nome interno na Meta: {slugifyTemplateName(label)}
            </p>
          )}
        </div>

        {blockingExact && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-start justify-between gap-3">
            <span>
              Já existe um modelo com este texto:{" "}
              <strong>{blockingExact.template.label}</strong> (
              {STATUS_LABELS[blockingExact.template.status] ||
                blockingExact.template.status}
              ). Não precisa de o enviar outra vez.
            </span>
            {blockingExact.template.status === "APPROVED" &&
              keyOf(blockingExact.template) !== selectedKey && (
                <button
                  type="button"
                  onClick={() => onSelect(blockingExact.template)}
                  className="shrink-0 font-semibold underline underline-offset-2 cursor-pointer"
                >
                  Usar este
                </button>
              )}
          </div>
        )}

        {!blockingExact && similarOthers.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-1.5">
            <div className="font-semibold">Há modelos com texto parecido:</div>
            {similarOthers.slice(0, 3).map((m) => (
              <div
                key={keyOf(m.template)}
                className="flex items-center justify-between gap-3"
              >
                <span className="min-w-0 truncate">
                  {m.template.label} ({Math.round(m.score * 100)}% igual,{" "}
                  {STATUS_LABELS[m.template.status] || m.template.status})
                </span>
                {m.template.status === "APPROVED" && (
                  <button
                    type="button"
                    onClick={() => onSelect(m.template)}
                    className="shrink-0 font-semibold underline underline-offset-2 cursor-pointer"
                  >
                    Usar este
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => void handleSubmitDraft()}
          disabled={
            submitting || !draft.trim() || !label.trim() || Boolean(blockingExact)
          }
          className="min-h-[40px] w-full inline-flex items-center justify-center gap-2 rounded-lg border border-zinc-300 bg-white px-4 py-2 text-xs font-semibold text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 cursor-pointer"
        >
          <Send className="h-3.5 w-3.5 shrink-0" />
          <span>
            {submitting
              ? "A enviar..."
              : similarOthers.length > 0 && !blockingExact
                ? "Enviar mesmo assim para aprovação"
                : "Enviar texto para aprovação"}
          </span>
        </button>
      </div>

      {templates.length > 0 && (
        <div className="max-h-44 overflow-y-auto border border-zinc-200 rounded-lg divide-y divide-zinc-100">
          {templates.map((t) => (
            <div
              key={keyOf(t)}
              className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-zinc-900 truncate">{t.label}</div>
                <div className="text-zinc-500 truncate">
                  {t.body.slice(0, 48)}
                  {t.body.length > 48 ? "…" : ""}
                </div>
              </div>
              <span
                className={`shrink-0 font-medium ${
                  STATUS_CLASSES[t.status] || "text-zinc-600"
                }`}
              >
                {STATUS_LABELS[t.status] || t.status}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
