import { useState, useEffect, useCallback, type FormEvent } from "react";
import { UserMinus, Search, Trash2, CheckCircle2 } from "lucide-react";
import { apiRequest } from "../lib/apiClient";
import { OPT_OUT_KEYWORDS, type Channel } from "../lib/messagingRules";
import type {
  CreateOptOutResponse,
  OptOutItem,
  StatusResponse,
} from "../types/api";

interface OptOutsViewProps {
  token: string;
  status: StatusResponse | null;
  onUnauthorized: () => void;
  onRefreshStatus: () => void;
}

const CHANNEL_LABELS: Record<Channel, string> = {
  whatsapp: "WhatsApp",
  sms: "SMS",
  email: "E-mail",
};

const SOURCE_LABELS: Record<string, string> = {
  admin: "Registo manual",
  whatsapp_webhook: "Webhook WhatsApp",
  twilio_webhook: "Webhook Twilio SMS",
  email_unsubscribe: "Ligação e-mail",
};

function formatDate(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("pt-PT", {
      timeZone,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function OptOutsView({
  token,
  status,
  onUnauthorized,
  onRefreshStatus,
}: OptOutsViewProps) {
  const [items, setItems] = useState<OptOutItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [channel, setChannel] = useState<Channel>("whatsapp");
  const [rawList, setRawList] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] =
    useState<CreateOptOutResponse | null>(null);

  const [filterChannel, setFilterChannel] = useState<"all" | Channel>("all");
  const [query, setQuery] = useState("");
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);

  const timeZone = status?.timeZone || "Africa/Maputo";

  const loadOptOuts = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<OptOutItem[]>("/api/opt-outs", {
        token,
        onUnauthorized,
      });
      setItems(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Erro ao carregar lista de cancelamentos."
      );
    } finally {
      setLoading(false);
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    void loadOptOuts();
  }, [loadOptOuts]);

  async function handleAddOptOuts(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitResult(null);

    const contacts = rawList
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (contacts.length === 0) {
      setError("Introduza pelo menos um contacto para cancelar.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<CreateOptOutResponse>("/api/opt-outs", {
        method: "POST",
        body: { channel, recipients: contacts },
        token,
        onUnauthorized,
      });
      setSubmitResult(res);
      setRawList("");
      await loadOptOuts();
      onRefreshStatus();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Erro ao registar cancelamentos."
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRemove(entry: OptOutItem) {
    const key = `${entry.channel}:${entry.normalizedAddress}`;
    setRemovingKey(key);
    setError(null);
    try {
      await apiRequest("/api/opt-outs", {
        method: "DELETE",
        body: {
          channel: entry.channel,
          normalizedAddress: entry.normalizedAddress,
        },
        token,
        onUnauthorized,
      });
      setConfirmRemoveKey(null);
      await loadOptOuts();
      onRefreshStatus();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível remover o registo."
      );
    } finally {
      setRemovingKey(null);
    }
  }

  const filtered = items.filter((entry) => {
    if (filterChannel !== "all" && entry.channel !== filterChannel) return false;
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      return (
        entry.address.toLowerCase().includes(q) ||
        entry.normalizedAddress.toLowerCase().includes(q) ||
        entry.source.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-4 space-y-5">
        <form
          onSubmit={handleAddOptOuts}
          className="bg-white border border-zinc-200 rounded-xl p-5 space-y-4"
        >
          <div className="border-b border-zinc-200 pb-3">
            <h2 className="text-base font-semibold text-zinc-950">
              Registar Cancelamento
            </h2>
            <p className="text-xs text-zinc-500 mt-1">
              Os contactos registados são excluídos por canal em novas campanhas
              e antes de cada envio pendente.
            </p>
          </div>

          {submitResult && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900 flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
              <div>
                <div className="font-medium">{submitResult.message}</div>
                <div className="mt-0.5 font-mono tabular-nums">
                  {submitResult.added} novo(s) · {submitResult.alreadyOptedOut}{" "}
                  já registado(s)
                </div>
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-zinc-700 mb-1.5">
              Canal
            </label>
            <div className="inline-flex p-1 bg-zinc-100 rounded-lg">
              {(["whatsapp", "sms", "email"] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setChannel(c)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                    channel === c
                      ? "bg-white text-zinc-950 shadow-xs"
                      : "text-zinc-600 hover:text-zinc-950"
                  }`}
                >
                  {CHANNEL_LABELS[c]}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label
              htmlFor="optout-addresses"
              className="block text-xs font-medium text-zinc-700 mb-1.5"
            >
              Contactos a bloquear neste canal
            </label>
            <textarea
              id="optout-addresses"
              rows={5}
              value={rawList}
              onChange={(e) => setRawList(e.target.value)}
              placeholder={
                channel === "email"
                  ? "pessoa@example.com"
                  : "+351912345678\n+258841234567"
              }
              className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none focus:ring-2 focus:ring-zinc-900/10"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 rounded-lg bg-zinc-950 px-4 py-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 transition-colors duration-150 whitespace-nowrap cursor-pointer"
          >
            <UserMinus className="h-4 w-4 shrink-0 text-[#D4AF63]" />
            <span>
              {submitting ? "A registar..." : "Registar cancelamentos"}
            </span>
          </button>
        </form>

        <div className="bg-white border border-zinc-200 rounded-xl p-5 space-y-2.5">
          <h3 className="text-xs font-semibold text-zinc-950">
            Palavras-chave automáticas (Webhooks)
          </h3>
          <p className="text-xs text-zinc-600 leading-relaxed">
            Respostas exatas recebidas via WhatsApp ou Twilio SMS registam
            opt-out automático no canal correspondente:
          </p>
          <p className="font-mono text-xs text-zinc-800 leading-relaxed">
            {OPT_OUT_KEYWORDS.join(" · ")}
          </p>
        </div>
      </div>

      <div className="lg:col-span-8 space-y-4">
        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            {error}
          </div>
        )}

        <div className="bg-white border border-zinc-200 rounded-xl overflow-hidden">
          <div className="p-4 border-b border-zinc-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="inline-flex items-center p-1 bg-zinc-100 rounded-lg self-start">
              {(
                [
                  { id: "all", label: "Todos" },
                  { id: "whatsapp", label: "WhatsApp" },
                  { id: "sms", label: "SMS" },
                  { id: "email", label: "E-mail" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterChannel(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                    filterChannel === tab.id
                      ? "bg-white text-zinc-950 shadow-xs"
                      : "text-zinc-600 hover:text-zinc-950"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative sm:w-60">
              <Search className="h-4 w-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Pesquisar contacto..."
                className="w-full min-h-[36px] rounded-lg border border-zinc-200 bg-white pl-9 pr-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none"
              />
            </div>
          </div>

          {loading ? (
            <div className="divide-y divide-zinc-100">
              {[1, 2, 3].map((row) => (
                <div key={row} className="px-4 py-3.5 flex items-center gap-4">
                  <div className="h-4 w-20 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-4 flex-1 bg-zinc-100 rounded animate-pulse" />
                </div>
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-6 py-16 text-center">
              <h3 className="text-sm font-semibold text-zinc-900">
                {items.length === 0
                  ? "Nenhum contacto na lista de cancelamentos"
                  : "Nenhum registo corresponde ao filtro"}
              </h3>
              <p className="text-sm text-zinc-500 mt-1">
                Utilize o formulário ao lado para registar pedidos de exclusão.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-medium text-zinc-500">
                    <th className="py-2.5 px-4 whitespace-nowrap">Canal</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Contacto</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Origem</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">
                      Registado em
                    </th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">
                      Ação
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 text-xs">
                  {filtered.map((entry) => {
                    const key = `${entry.channel}:${entry.normalizedAddress}`;
                    const confirming = confirmRemoveKey === key;
                    return (
                      <tr key={key} className="hover:bg-zinc-50">
                        <td className="py-3 px-4 font-medium text-zinc-700 whitespace-nowrap">
                          {CHANNEL_LABELS[entry.channel]}
                        </td>
                        <td className="py-3 px-4 font-mono text-zinc-900 whitespace-nowrap">
                          {entry.normalizedAddress}
                        </td>
                        <td className="py-3 px-4 text-zinc-600 whitespace-nowrap">
                          {SOURCE_LABELS[entry.source] || entry.source}
                        </td>
                        <td className="py-3 px-4 font-mono text-zinc-500 tabular-nums whitespace-nowrap">
                          {formatDate(entry.createdAt, timeZone)}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          {confirming ? (
                            <div className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                disabled={removingKey === key}
                                onClick={() => void handleRemove(entry)}
                                className="text-xs font-medium text-red-700 hover:text-red-900 cursor-pointer"
                              >
                                Confirmar
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRemoveKey(null)}
                                className="text-xs text-zinc-500 hover:text-zinc-800 cursor-pointer"
                              >
                                Cancelar
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveKey(key)}
                              className="inline-flex items-center gap-1 text-zinc-500 hover:text-red-700 p-1 rounded hover:bg-red-50 transition-colors cursor-pointer"
                              title="Remover cancelamento"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>Remover</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
