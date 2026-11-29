import { useState, useEffect, useCallback } from "react";
import { RefreshCw, Search } from "lucide-react";
import { apiRequest } from "../lib/apiClient";
import type { LogItem, StatusResponse } from "../types/api";
import type { LogStatus } from "../lib/messagingRules";

interface LogsViewProps {
  token: string;
  status: StatusResponse | null;
  onUnauthorized: () => void;
}

const LOG_STATUS_LABEL: Record<LogStatus, string> = {
  enviado: "Enviado",
  falhou: "Falhou",
  ignorado_opt_out: "Ignorado (opt-out)",
};

const LOG_STATUS_CLASS: Record<LogStatus, string> = {
  enviado: "text-emerald-700 font-medium",
  falhou: "text-red-700 font-medium",
  ignorado_opt_out: "text-amber-700 font-medium",
};

function formatTimestamp(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("pt-PT", {
      timeZone,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function LogsView({ token, status, onUnauthorized }: LogsViewProps) {
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | LogStatus>("all");
  const [query, setQuery] = useState("");

  const timeZone = status?.timeZone || "Africa/Maputo";

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<LogItem[]>("/api/logs", {
        token,
        onUnauthorized,
      });
      setLogs(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro ao carregar registos."
      );
    } finally {
      setLoading(false);
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const filtered = logs.filter((entry) => {
    if (statusFilter !== "all" && entry.status !== statusFilter) return false;
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      return (
        entry.campaignId.toLowerCase().includes(q) ||
        entry.recipient.toLowerCase().includes(q) ||
        entry.detail.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-4">
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {error}
        </div>
      )}

      <div className="bg-white border border-zinc-200 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-zinc-200 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div
            className="inline-flex items-center p-1 bg-zinc-100 rounded-lg self-start"
            role="tablist"
            aria-label="Filtrar registos por resultado"
          >
            {(
              [
                { id: "all", label: "Todos" },
                { id: "enviado", label: "Enviados" },
                { id: "falhou", label: "Falhas" },
                { id: "ignorado_opt_out", label: "Ignorados" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === tab.id}
                onClick={() => setStatusFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  statusFilter === tab.id
                    ? "bg-white text-zinc-950 shadow-xs"
                    : "text-zinc-600 hover:text-zinc-950"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2.5">
            <div className="relative flex-1 md:w-64">
              <Search className="h-4 w-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Pesquisar contacto, ID ou erro..."
                className="w-full min-h-[36px] rounded-lg border border-zinc-200 bg-white pl-9 pr-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => void loadLogs()}
              disabled={loading}
              className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 ${loading ? "animate-spin" : ""}`}
              />
              <span>Atualizar</span>
            </button>
          </div>
        </div>

        {loading ? (
          <div className="divide-y divide-zinc-100">
            {[1, 2, 3, 4].map((row) => (
              <div key={row} className="px-4 py-3.5 flex items-center gap-4">
                <div className="h-4 w-32 bg-zinc-100 rounded animate-pulse" />
                <div className="h-4 w-24 bg-zinc-100 rounded animate-pulse" />
                <div className="h-4 flex-1 bg-zinc-100 rounded animate-pulse" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-6 py-16 text-center">
            <h3 className="text-sm font-semibold text-zinc-900">
              {logs.length === 0
                ? "Sem registos de envio até ao momento"
                : "Nenhum registo encontrado"}
            </h3>
            <p className="text-sm text-zinc-500 mt-1 max-w-md mx-auto">
              {logs.length === 0
                ? "Os últimos 200 eventos de entrega, falhas ou exclusões por opt-out aparecerão aqui."
                : "Experimente limpar a pesquisa ou selecionar outro estado."}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-medium text-zinc-500">
                  <th className="py-2.5 px-4 whitespace-nowrap">Data e Hora</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Campanha</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Destinatário</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Resultado</th>
                  <th className="py-2.5 px-4">Detalhe</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 text-xs">
                {filtered.map((entry) => (
                  <tr key={entry.id} className="hover:bg-zinc-50">
                    <td className="py-3 px-4 font-mono text-zinc-600 tabular-nums whitespace-nowrap">
                      {formatTimestamp(entry.at, timeZone)}
                    </td>
                    <td className="py-3 px-4 font-mono text-zinc-900 tabular-nums whitespace-nowrap">
                      {entry.campaignId}
                    </td>
                    <td className="py-3 px-4 font-mono text-zinc-900 whitespace-nowrap">
                      {entry.recipient}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <span className={LOG_STATUS_CLASS[entry.status]}>
                        {LOG_STATUS_LABEL[entry.status]}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-zinc-600 max-w-md truncate">
                      {entry.detail || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
