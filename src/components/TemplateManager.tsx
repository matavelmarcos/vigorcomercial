import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, ImagePlus, RefreshCw, Send, X } from "lucide-react";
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
  onDraftImageChange?: (url: string | null) => void;
  showCreator?: boolean;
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

const META_TEMPLATES_URL =
  "https://business.facebook.com/latest/whatsapp_manager/message_templates";

function keyOf(template: TemplateItem): string {
  return `${template.name}|${template.language}`;
}

export function TemplateManager({
  token,
  onUnauthorized,
  draft,
  selected,
  onSelect,
  onDraftImageChange,
  showCreator = true,
}: TemplateManagerProps) {
  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [attaching, setAttaching] = useState(false);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);

  useEffect(() => {
    const url = imageFile ? URL.createObjectURL(imageFile) : null;
    setImagePreview(url);
    onDraftImageChange?.(url);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [imageFile, onDraftImageChange]);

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
  const statusRank = (status: string) =>
    status === "PENDING" ? 0 : status === "APPROVED" ? 1 : 2;
  const sortedTemplates = [...templates].sort(
    (a, b) => statusRank(a.status) - statusRank(b.status)
  );
  const pendingCount = templates.filter((t) => t.status === "PENDING").length;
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

  async function attachImage(file: File) {
    if (!selected) return;
    setAttaching(true);
    setError(null);
    setNotice(null);
    try {
      const upload = await fetch("/api/template-images/pending", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": file.type },
        body: file,
      });
      if (upload.status === 401) unauthorizedRef.current();
      const uploaded = (await upload.json().catch(() => null)) as {
        imageId?: string;
        error?: string;
      } | null;
      if (!upload.ok || !uploaded?.imageId) {
        throw new Error(uploaded?.error || "Não foi possível enviar a imagem.");
      }
      await apiRequest(`/api/templates/${encodeURIComponent(selected.name)}/image`, {
        method: "POST",
        body: { imageId: uploaded.imageId },
        token,
        onUnauthorized: () => unauthorizedRef.current(),
      });
      const data = await apiRequest<TemplateItem[]>("/api/templates", {
        token,
        onUnauthorized: () => unauthorizedRef.current(),
      });
      setTemplates(data);
      const updated = data.find((t) => keyOf(t) === keyOf(selected));
      if (updated) onSelect(updated);
      setNotice("Imagem guardada. Já pode usar este modelo.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Não foi possível guardar a imagem."
      );
    } finally {
      setAttaching(false);
    }
  }

  async function handleSubmitDraft() {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      let imageId: string | undefined;
      if (imageFile) {
        const upload = await fetch("/api/template-images/pending", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": imageFile.type,
          },
          body: imageFile,
        });
        if (upload.status === 401) unauthorizedRef.current();
        const uploaded = (await upload.json().catch(() => null)) as {
          imageId?: string;
          error?: string;
        } | null;
        if (!upload.ok || !uploaded?.imageId) {
          throw new Error(uploaded?.error || "Não foi possível enviar a imagem.");
        }
        imageId = uploaded.imageId;
      }
      await apiRequest("/api/templates", {
        method: "POST",
        body: { body: draft.trim(), label: label.trim(), imageId },
        token,
        onUnauthorized: () => unauthorizedRef.current(),
      });
      setNotice(
        "Texto enviado para aprovação. Toque em Atualizar para ver o estado."
      );
      setLabel("");
      setImageFile(null);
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
          className="min-h-[42px] inline-flex items-center gap-2 rounded-lg bg-[#14243D] px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-[#1A2E4D] disabled:opacity-60 cursor-pointer whitespace-nowrap"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          <span>Atualizar</span>
        </button>
      </div>

      <p className="text-xs text-zinc-600 leading-relaxed">
        O WhatsApp só deixa iniciar conversas com modelos aprovados. Escolha um
        {showCreator
          ? "modelo aprovado para usar o texto dele, ou escreva um texto novo na caixa acima, dê-lhe um nome e envie-o para aprovação."
          : "modelo aprovado para a campanha. Para criar um modelo novo, use o botão abaixo."}
      </p>

      <a
        href="https://business.facebook.com/latest/whatsapp_manager/message_templates"
        target="_blank"
        rel="noopener noreferrer"
        className="w-full min-h-[52px] inline-flex items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-[#C89B3C] via-[#B8892E] to-[#A47620] px-5 py-3 text-sm font-semibold text-white shadow-xs hover:brightness-95"
      >
        <ExternalLink className="h-5 w-5 shrink-0" aria-hidden="true" />
        <span>Criar modelo avançado na Meta</span>
      </a>
      <p className="text-xs font-medium text-zinc-700 leading-relaxed">
        Depois de criar o modelo na Meta, volte aqui e clique em Atualizar para o ver na lista.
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
        <p className="mt-1.5 text-[11px] text-zinc-500 leading-relaxed">
          {templates.length} modelo(s) na Meta: {approved.length} aprovado(s), {pendingCount} em
          análise. Só os aprovados podem ser escolhidos aqui; a lista de baixo mostra todos.
        </p>
        {selected && selected.headerFormat === "IMAGE" && !selected.hasImage && (
          <div className="mt-2 space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
            <p className="text-xs text-amber-900 leading-relaxed">
              Este modelo tem imagem, mas a imagem ainda não está guardada neste
              servidor. Escolha a imagem (a mesma do modelo) para o poder enviar. O
              modelo continua aprovado; a Meta não o analisa outra vez.
            </p>
            <label className="min-h-[40px] inline-flex cursor-pointer items-center gap-2 rounded-lg border border-amber-400 bg-white px-3 py-2 text-xs font-semibold text-zinc-900 hover:bg-amber-100">
              <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{attaching ? "A guardar..." : "Anexar imagem a este modelo"}</span>
              <input
                type="file"
                accept="image/jpeg,image/png"
                className="sr-only"
                disabled={attaching}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  if (file.type !== "image/jpeg" && file.type !== "image/png") {
                    setError("A imagem tem de ser JPEG ou PNG.");
                    return;
                  }
                  if (file.size > 5 * 1024 * 1024) {
                    setError("A imagem é demasiado grande (máximo 5 MB).");
                    return;
                  }
                  void attachImage(file);
                }}
              />
            </label>
          </div>
        )}
        {textDiffersFromSelected && (
          <p className="mt-1.5 text-xs text-amber-800 leading-relaxed">
            O texto da caixa é diferente do modelo escolhido. A campanha envia o
            texto do modelo aprovado, não o texto editado.
          </p>
        )}
      </div>

      <div className={showCreator ? "border-t border-zinc-200 pt-3 space-y-2.5" : "hidden"}>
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

        <div>
          <span className="block text-xs font-semibold text-zinc-900 mb-1.5">
            Imagem do modelo (opcional)
          </span>
          {imageFile && imagePreview ? (
            <div className="flex items-center gap-3">
              <img
                src={imagePreview}
                alt="Pré-visualização da imagem do modelo"
                className="h-16 w-16 rounded-lg border border-zinc-200 object-cover"
              />
              <div className="min-w-0 flex-1 truncate text-xs text-zinc-600">
                {imageFile.name}
              </div>
              <button
                type="button"
                onClick={() => setImageFile(null)}
                aria-label="Remover imagem"
                className="p-1 text-zinc-500 hover:text-red-600 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <label className="min-h-[40px] inline-flex items-center gap-2 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 cursor-pointer">
              <ImagePlus className="h-3.5 w-3.5" />
              <span>Adicionar imagem</span>
              <input
                type="file"
                accept="image/jpeg,image/png"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  if (file.type !== "image/jpeg" && file.type !== "image/png") {
                    setError("A imagem tem de ser JPEG ou PNG.");
                    return;
                  }
                  if (file.size > 5 * 1024 * 1024) {
                    setError("A imagem é demasiado grande (máximo 5 MB).");
                    return;
                  }
                  setError(null);
                  setImageFile(file);
                }}
              />
            </label>
          )}
          <p className="mt-1 text-[11px] text-zinc-500">
            JPEG ou PNG, até 5 MB. A mesma imagem segue em todas as mensagens deste
            modelo e é analisada pela Meta juntamente com o texto.
          </p>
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
        <div className="max-h-80 overflow-y-auto border border-zinc-200 rounded-lg divide-y divide-zinc-100">
          {sortedTemplates.map((t) => (
            <div
              key={keyOf(t)}
              className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-zinc-900 truncate">
                  {t.label}
                  {t.headerFormat === "IMAGE" ? " · com imagem" : ""}
                </div>
                <div className="text-zinc-500 truncate">
                  {t.body.slice(0, 48)}
                  {t.body.length > 48 ? "…" : ""}
                </div>
              </div>
              <div className="shrink-0 flex items-center gap-2">
                <span
                  className={`font-medium ${STATUS_CLASSES[t.status] || "text-zinc-600"}`}
                >
                  {STATUS_LABELS[t.status] || t.status}
                </span>
                <a
                  href={META_TEMPLATES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Abrir na Meta: ${t.name}`}
                  aria-label={`Abrir ${t.label} na Meta`}
                  className="p-1.5 rounded-md text-zinc-500 hover:text-[#B8892E] hover:bg-zinc-100"
                >
                  <ExternalLink className="h-4 w-4" />
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
