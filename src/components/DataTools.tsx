import { useCallback, useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { ApiError, apiRequest } from "../lib/apiClient";

interface DataToolsProps {
  token: string | null;
  onUnauthorized: () => void;
}

interface Summary {
  campaigns: number;
  pending: number;
  logs: number;
  optOuts: number;
  fileBytes: number;
}

interface CampaignInfo {
  id: string;
  channel: string;
  status: string;
  createdAt: string;
  scheduledAt: string;
  recipients: number;
  sent: number;
  logs: number;
  preview: string;
  hasPending: boolean;
}

interface ClearResult {
  removedCampaigns: number;
  removedLogs: number;
  backup: string;
}

const CHANNELS: Record<string, string> = { whatsapp: "WhatsApp", sms: "SMS", email: "E-mail" };
const STATUSES: Record<string, string> = {
  pending: "Pendente",
  completed: "Concluída",
  cancelled: "Cancelada",
};

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function DataTools({ token, onUnauthorized }: DataToolsProps) {
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;
  const handleUnauthorized = useCallback(() => unauthorizedRef.current(), []);

  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [idInput, setIdInput] = useState("");
  const [found, setFound] = useState<CampaignInfo | null>(null);
  const [forcePending, setForcePending] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [includePending, setIncludePending] = useState(false);

  const loadSummary = useCallback(async () => {
    try {
      setSummary(
        await apiRequest<Summary>("/api/data-tools/summary", {
          token,
          onUnauthorized: handleUnauthorized,
        })
      );
    } catch (err) {
      setError(messageOf(err, "Não foi possível ler o resumo dos dados."));
    }
  }, [token, handleUnauthorized]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  async function findCampaign() {
    const id = idInput.trim();
    if (!id) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setFound(null);
    setConfirmDelete(false);
    setForcePending(false);
    try {
      setFound(
        await apiRequest<CampaignInfo>(`/api/data-tools/campaigns/${encodeURIComponent(id)}`, {
          token,
          onUnauthorized: handleUnauthorized,
        })
      );
    } catch (err) {
      setError(messageOf(err, "Não foi possível procurar a campanha."));
    } finally {
      setBusy(false);
    }
  }

  async function deleteCampaign() {
    if (!found) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const suffix = forcePending ? "?force=1" : "";
      const res = await apiRequest<{ removedLogs: number }>(
        `/api/data-tools/campaigns/${encodeURIComponent(found.id)}${suffix}`,
        { method: "DELETE", token, onUnauthorized: handleUnauthorized }
      );
      setNotice(`Campanha ${found.id} apagada, com ${res.removedLogs} registo(s) dos relatórios.`);
      setFound(null);
      setIdInput("");
      setForcePending(false);
      await loadSummary();
    } catch (err) {
      setError(messageOf(err, "Não foi possível apagar a campanha."));
    } finally {
      setConfirmDelete(false);
      setBusy(false);
    }
  }

  async function clearAll() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<ClearResult>("/api/data-tools/clear", {
        method: "POST",
        token,
        onUnauthorized: handleUnauthorized,
        body: { confirm: confirmText.trim(), includePending },
      });
      setNotice(
        `Apagadas ${res.removedCampaigns} campanha(s) e ${res.removedLogs} registo(s). Cópia de segurança: backups/manual/${res.backup}`
      );
      setConfirmText("");
      setIncludePending(false);
      setFound(null);
      await loadSummary();
    } catch (err) {
      setError(messageOf(err, "Não foi possível limpar os dados."));
    } finally {
      setBusy(false);
    }
  }

  const clearBlocked =
    busy ||
    confirmText.trim() !== "APAGAR" ||
    Boolean(summary && summary.pending > 0 && !includePending);

  return (
    <div className="space-y-6">
      {error && (
        <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          {notice}
        </div>
      )}

      <section className="rounded-xl border border-zinc-200 bg-white p-5">
        <h3 className="text-base font-semibold text-zinc-950">Dados guardados</h3>
        {summary ? (
          <p className="mt-2 text-sm text-zinc-700">
            {summary.campaigns} campanha(s), {summary.pending} com mensagens por enviar;{" "}
            {summary.logs} registo(s) nos relatórios; {summary.optOuts} cancelamento(s) de
            comunicações. Tamanho do ficheiro: {sizeText(summary.fileBytes)}.
          </p>
        ) : (
          <p className="mt-2 text-sm text-zinc-600">A carregar...</p>
        )}
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-5 space-y-3">
        <div>
          <h3 className="text-base font-semibold text-zinc-950">Apagar uma campanha</h3>
          <p className="mt-1 text-sm text-zinc-600">
            Escreva o ID (por exemplo VIG-1796798291257). Apaga a campanha, os seus registos nos
            relatórios e as imagens do e-mail.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[14rem] flex-1">
            <label htmlFor="dt-id" className="block text-sm font-medium text-zinc-800">
              ID da campanha
            </label>
            <input
              id="dt-id"
              type="text"
              value={idInput}
              onChange={(e) => setIdInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 font-mono text-sm"
            />
          </div>
          <button
            type="button"
            onClick={() => void findCampaign()}
            disabled={busy || !idInput.trim()}
            className="rounded-lg border border-zinc-300 px-4 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50"
          >
            Procurar
          </button>
        </div>

        {found && (
          <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-4 space-y-3 text-sm text-zinc-800">
            <div className="space-y-1">
              <div className="font-mono font-semibold">{found.id}</div>
              <div>
                {CHANNELS[found.channel] || found.channel} · {STATUSES[found.status] || found.status}{" "}
                · criada a {new Date(found.createdAt).toLocaleString("pt-PT")}
              </div>
              <div>
                {found.recipients} destinatário(s), {found.sent} enviado(s), {found.logs} registo(s)
                nos relatórios
              </div>
              <div className="text-zinc-600">“{found.preview}”</div>
            </div>
            {found.hasPending && (
              <label className="flex items-start gap-2 text-amber-900">
                <input
                  type="checkbox"
                  checked={forcePending}
                  onChange={(e) => setForcePending(e.target.checked)}
                  className="mt-0.5"
                />
                <span>Ainda tem mensagens por enviar. Apagar mesmo assim (deixam de ser enviadas).</span>
              </label>
            )}
            {confirmDelete ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">Apagar esta campanha?</span>
                <button
                  type="button"
                  onClick={() => void deleteCampaign()}
                  disabled={busy || (found.hasPending && !forcePending)}
                  className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                >
                  Sim, apagar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-md border border-zinc-300 px-3 py-1.5 text-xs text-zinc-700"
                >
                  Cancelar
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                disabled={busy || (found.hasPending && !forcePending)}
                className="inline-flex items-center gap-2 rounded-lg border border-red-300 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                Apagar campanha
              </button>
            )}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-red-200 bg-white p-5 space-y-3">
        <div>
          <h3 className="text-base font-semibold text-zinc-950">Limpar campanhas e relatórios</h3>
          <p className="mt-1 text-sm text-zinc-600">
            Apaga todas as campanhas, os relatórios e as imagens dos e-mails. Antes disso, guarda
            uma cópia em backups/manual/. Não apaga: a lista de cancelamentos, o login, os modelos,
            o contador diário do WhatsApp nem o registo dos parabéns.
          </p>
        </div>
        {summary && summary.pending > 0 && (
          <label className="flex items-start gap-2 text-sm text-amber-900">
            <input
              type="checkbox"
              checked={includePending}
              onChange={(e) => setIncludePending(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              Há {summary.pending} campanha(s) com mensagens por enviar. Apagar também essas
              (deixam de ser enviadas).
            </span>
          </label>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[12rem]">
            <label htmlFor="dt-confirm" className="block text-sm font-medium text-zinc-800">
              Escreva APAGAR para confirmar
            </label>
            <input
              id="dt-confirm"
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 font-mono text-sm"
            />
          </div>
          <button
            type="button"
            onClick={() => void clearAll()}
            disabled={clearBlocked}
            className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            {busy ? "A limpar..." : "Limpar tudo"}
          </button>
        </div>
      </section>
    </div>
  );
}
