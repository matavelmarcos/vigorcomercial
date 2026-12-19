import { formatResumeTime } from "../lib/messagingRules";
import { useState, useEffect, useCallback } from "react";
import { Play, RefreshCw, Search, X, Ban } from "lucide-react";
import { apiRequest } from "../lib/apiClient";
import type {
  CampaignDetail,
  CampaignSummary,
  StatusResponse,
} from "../types/api";
import type { CampaignStatus, Channel } from "../lib/messagingRules";

interface CampaignsViewProps {
  token: string;
  status: StatusResponse | null;
  onUnauthorized: () => void;
  onCreateNew: () => void;
  onRefreshStatus: () => void;
}

const CHANNEL_LABELS: Record<Channel, string> = {
  whatsapp: "WhatsApp",
  sms: "SMS",
  email: "E-mail",
};

const STATUS_LABELS: Record<CampaignStatus, string> = {
  pending: "Pendente",
  completed: "Concluída",
  cancelled: "Cancelada",
};

const STATUS_CLASSES: Record<CampaignStatus, string> = {
  pending: "text-amber-700 font-medium",
  completed: "text-emerald-700 font-medium",
  cancelled: "text-red-700 font-medium",
};

function formatDateTime(iso: string, timeZone: string): string {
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

interface WindowStatus {
  isWithinBusinessHours?: boolean;
  nextAllowedTime?: string | null;
  whatsappLimit?: { blocked: boolean; resumesAt: string | null } | null;
}

// Texto do cartão "Janela de envio": distingue o horário do limite diário do WhatsApp.
function sendWindowState(status: WindowStatus | null | undefined, timeZone: string) {
  if (!status) {
    return { title: "A verificar...", detail: "", tone: "text-zinc-500" };
  }
  if (!status.isWithinBusinessHours) {
    return {
      title: "Fora do horário",
      detail: status.nextAllowedTime
        ? `Os envios abrem ${formatResumeTime(status.nextAllowedTime, timeZone)}.`
        : "",
      tone: "text-amber-700",
    };
  }
  if (status.whatsappLimit?.blocked) {
    const resume = status.whatsappLimit.resumesAt
      ? `. Retoma ${formatResumeTime(status.whatsappLimit.resumesAt, timeZone)}`
      : "";
    return {
      title: "Em horário, WhatsApp em espera",
      detail: `Limite diário atingido${resume}. O e-mail continua a enviar.`,
      tone: "text-amber-700",
    };
  }
  return {
    title: "Em horário comercial",
    detail: "Envios a decorrer.",
    tone: "text-emerald-700",
  };
}

export function CampaignsView({
  token,
  status,
  onUnauthorized,
  onCreateNew,
  onRefreshStatus,
}: CampaignsViewProps) {
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<"all" | CampaignStatus>(
    "all"
  );
  const [channelFilter, setChannelFilter] = useState<"all" | Channel>("all");
  const [query, setQuery] = useState("");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CampaignDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [processingQueue, setProcessingQueue] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const timeZone = status?.timeZone || "Africa/Maputo";

  const loadCampaigns = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<CampaignSummary[]>("/api/campaigns", {
        token,
        onUnauthorized,
      });
      setCampaigns(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro ao carregar campanhas."
      );
    } finally {
      setLoading(false);
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  async function openDetail(id: string) {
    setSelectedId(id);
    setLoadingDetail(true);
    try {
      const data = await apiRequest<CampaignDetail>(`/api/campaigns/${id}`, {
        token,
        onUnauthorized,
      });
      setDetail(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível carregar os detalhes da campanha."
      );
      setSelectedId(null);
    } finally {
      setLoadingDetail(false);
    }
  }

  async function handleProcessNow() {
    setProcessingQueue(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiRequest<{ processed: boolean; reason?: string }>(
        "/api/queue/process",
        {
          method: "POST",
          token,
          onUnauthorized,
        }
      );
      if (result.processed) {
        setNotice("Ciclo da fila executado: um destinatário foi processado.");
      } else {
        setNotice(result.reason || "Nenhum envio executado neste ciclo.");
      }
      await loadCampaigns();
      onRefreshStatus();
      if (selectedId) {
        void openDetail(selectedId);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro ao processar a fila."
      );
    } finally {
      setProcessingQueue(false);
    }
  }

  async function handleCancelCampaign(id: string) {
    setCancellingId(id);
    setError(null);
    try {
      await apiRequest(`/api/campaigns/${id}/cancel`, {
        method: "POST",
        token,
        onUnauthorized,
      });
      setNotice(`Campanha ${id} cancelada.`);
      await loadCampaigns();
      onRefreshStatus();
      if (selectedId === id) {
        void openDetail(id);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível cancelar a campanha."
      );
    } finally {
      setCancellingId(null);
    }
  }

  const filtered = campaigns.filter((c) => {
    if (statusFilter !== "all" && c.status !== statusFilter) return false;
    if (channelFilter !== "all" && c.channel !== channelFilter) return false;
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      return (
        c.id.toLowerCase().includes(q) ||
        c.message.toLowerCase().includes(q) ||
        c.subject.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const totalSent = campaigns.reduce((acc, c) => acc + c.sent, 0);
  const pendingCount = campaigns.filter((c) => c.status === "pending").length;

  return (
    <div className="space-y-6">
      <div className="bg-white border border-zinc-200 rounded-xl grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-zinc-200">
        <div className="p-5">
          <div className="text-xs font-medium text-zinc-500">
            Campanhas em fila
          </div>
          <div className="mt-2 text-2xl font-semibold text-zinc-950 font-mono tabular-nums">
            {pendingCount}
          </div>
          <div className="mt-1 text-xs text-zinc-500 font-mono tabular-nums">
            {campaigns.length} registadas no total
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-zinc-500">
            Envios concluídos
          </div>
          <div className="mt-2 text-2xl font-semibold text-zinc-950 font-mono tabular-nums">
            {totalSent}
          </div>
          <div className="mt-1 text-xs text-zinc-500">
            1 destinatário por ciclo de 30s
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-zinc-500">
            Cancelamentos ativos
          </div>
          <div className="mt-2 text-2xl font-semibold text-zinc-950 font-mono tabular-nums">
            {status?.optOutsCount ?? 0}
          </div>
          <div className="mt-1 text-xs text-zinc-500">
            Exclusão automática por canal
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-zinc-500">
            Janela de envio
          </div>
          {(() => {
            const windowState = sendWindowState(status, timeZone);
            return (
              <>
                <div className={`mt-2 text-lg font-semibold ${windowState.tone}`}>
                  {windowState.title}
                </div>
                {windowState.detail && (
                  <div className="mt-1 text-xs text-zinc-600">{windowState.detail}</div>
                )}
              </>
            );
          })()}
          <div className="mt-1 text-xs text-zinc-500 font-mono tabular-nums">
            {timeZone}
          </div>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {error}
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-zinc-200 bg-white px-4 py-3 text-sm text-zinc-700 flex items-center justify-between gap-4">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-zinc-400 hover:text-zinc-700 p-1 cursor-pointer"
            aria-label="Fechar aviso"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div
          className={`${
            selectedId ? "xl:col-span-8" : "xl:col-span-12"
          } bg-white border border-zinc-200 rounded-xl overflow-hidden`}
        >
          <div className="p-4 border-b border-zinc-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <div
                className="inline-flex items-center p-1 bg-zinc-100 rounded-lg"
                role="tablist"
                aria-label="Filtrar por estado"
              >
                {(
                  [
                    { id: "all", label: "Todas" },
                    { id: "pending", label: "Pendentes" },
                    { id: "completed", label: "Concluídas" },
                    { id: "cancelled", label: "Canceladas" },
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

              <select
                aria-label="Filtrar por canal"
                value={channelFilter}
                onChange={(e) =>
                  setChannelFilter(e.target.value as "all" | Channel)
                }
                className="min-h-[36px] rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 focus:border-zinc-900 focus:outline-none"
              >
                <option value="all">Todos os canais</option>
                <option value="whatsapp">WhatsApp</option>
                <option value="sms">SMS</option>
                <option value="email">E-mail</option>
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 sm:flex-initial sm:w-56">
                <Search className="h-4 w-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Pesquisar ID ou texto..."
                  className="w-full min-h-[36px] rounded-lg border border-zinc-200 bg-white pl-9 pr-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none"
                />
              </div>

              <button
                type="button"
                onClick={() => void handleProcessNow()}
                disabled={processingQueue}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {processingQueue ? "A processar..." : "Processar ciclo"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => void loadCampaigns()}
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
                  <div className="h-4 w-28 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-4 w-16 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-4 flex-1 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-4 w-24 bg-zinc-100 rounded animate-pulse" />
                </div>
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-6 py-16 text-center">
              <h3 className="text-sm font-semibold text-zinc-900">
                {campaigns.length === 0
                  ? "Ainda não existem campanhas criadas"
                  : "Nenhuma campanha corresponde aos filtros"}
              </h3>
              <p className="text-sm text-zinc-500 mt-1.5 max-w-md mx-auto">
                {campaigns.length === 0
                  ? "Crie a primeira campanha por WhatsApp, SMS ou e-mail. Os envios seguem automaticamente o horário comercial."
                  : "Ajuste o canal, o estado ou o termo de pesquisa para consultar outros registos."}
              </p>
              {campaigns.length === 0 && (
                <button
                  type="button"
                  onClick={onCreateNew}
                  className="mt-5 min-h-[40px] inline-flex items-center justify-center rounded-lg bg-zinc-950 px-5 py-2 text-sm font-medium text-white hover:bg-zinc-800 transition-colors duration-150 whitespace-nowrap cursor-pointer"
                >
                  Criar primeira campanha
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-medium text-zinc-500">
                    <th className="py-2.5 px-4 whitespace-nowrap">Campanha</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Canal</th>
                    <th className="py-2.5 px-4">Mensagem</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">
                      Agendamento
                    </th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Progresso</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">
                      Falhas
                    </th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Estado</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">
                      Ações
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 text-sm">
                  {filtered.map((campaign) => {
                    const processed =
                      campaign.sent + campaign.failed + campaign.skipped;
                    const pct =
                      campaign.total > 0
                        ? Math.round((processed / campaign.total) * 100)
                        : 0;
                    return (
                      <tr
                        key={campaign.id}
                        onClick={() => void openDetail(campaign.id)}
                        className={`hover:bg-zinc-50 transition-colors duration-100 cursor-pointer ${
                          selectedId === campaign.id ? "bg-zinc-100/70" : ""
                        }`}
                      >
                        <td className="py-3 px-4 font-mono text-xs text-zinc-900 tabular-nums whitespace-nowrap">
                          {campaign.id}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium text-zinc-700 whitespace-nowrap">
                          {CHANNEL_LABELS[campaign.channel]}
                        </td>
                        <td className="py-3 px-4 text-xs text-zinc-600 max-w-xs truncate">
                          {campaign.channel === "email" && campaign.subject
                            ? `${campaign.subject} — ${campaign.message}`
                            : campaign.message}
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-zinc-600 tabular-nums whitespace-nowrap">
                          {formatDateTime(campaign.scheduledAt, timeZone)}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <div className="flex items-center gap-2.5">
                            <div className="w-16 h-1.5 bg-zinc-200 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-zinc-900 rounded-full"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="font-mono text-xs text-zinc-800 tabular-nums">
                              {campaign.sent}/{campaign.total}
                            </span>
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-right tabular-nums whitespace-nowrap">
                          <span
                            className={
                              campaign.failed > 0
                                ? "text-red-700 font-medium"
                                : "text-zinc-400"
                            }
                          >
                            {campaign.failed}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-xs whitespace-nowrap">
                          <span className={STATUS_CLASSES[campaign.status]}>
                            {STATUS_LABELS[campaign.status]}
                          </span>
                        </td>
                        <td
                          className="py-3 px-4 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {campaign.status === "pending" ? (
                            <button
                              type="button"
                              disabled={cancellingId === campaign.id}
                              onClick={() =>
                                void handleCancelCampaign(campaign.id)
                              }
                              className="inline-flex items-center gap-1 text-xs font-medium text-red-700 hover:text-red-900 disabled:opacity-50 px-2 py-1 rounded hover:bg-red-50 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              <Ban className="h-3.5 w-3.5" />
                              <span>
                                {cancellingId === campaign.id
                                  ? "A cancelar..."
                                  : "Cancelar"}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void openDetail(campaign.id)}
                              className="text-xs font-medium text-zinc-700 hover:text-zinc-950 px-2 py-1 rounded hover:bg-zinc-100 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              Detalhes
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

        {selectedId && (
          <div className="xl:col-span-4 bg-white border border-zinc-200 rounded-xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-4 pb-4 border-b border-zinc-200">
              <div className="min-w-0">
                <div className="text-xs text-zinc-500 flex flex-wrap items-center gap-2">
                  <span className="font-mono tabular-nums">{selectedId}</span>
                  {detail && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{CHANNEL_LABELS[detail.channel]}</span>
                      <span aria-hidden="true">·</span>
                      <span className={STATUS_CLASSES[detail.status]}>
                        {STATUS_LABELS[detail.status]}
                      </span>
                    </>
                  )}
                </div>
                <h3 className="text-sm font-semibold text-zinc-950 mt-1 truncate">
                  {detail?.channel === "email"
                    ? detail.subject
                    : "Inspeção da campanha"}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(null);
                  setDetail(null);
                }}
                className="p-1.5 text-zinc-400 hover:text-zinc-800 rounded-lg hover:bg-zinc-100 cursor-pointer shrink-0"
                aria-label="Fechar detalhes"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {loadingDetail || !detail ? (
              <div className="py-8 text-sm text-zinc-500">
                A carregar destinatários...
              </div>
            ) : (
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="text-xs font-medium text-zinc-500">
                    Conteúdo enviado
                  </div>
                  <CampaignContent detail={detail} />
                  <div className="text-xs text-zinc-500 space-y-1 font-mono tabular-nums pt-1">
                    <div>
                      Criada: {formatDateTime(detail.createdAt, timeZone)}
                    </div>
                    <div>
                      Agendada: {formatDateTime(detail.scheduledAt, timeZone)}
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-medium text-zinc-500">
                    Destinatários ({detail.recipients.length})
                  </div>
                  <div className="max-h-64 overflow-y-auto border border-zinc-200 rounded-lg divide-y divide-zinc-100">
                    {detail.recipients.map((recipient, idx) => (
                      <div
                        key={`${recipient.address}-${idx}`}
                        className="px-3.5 py-2 flex items-center justify-between gap-4 text-xs"
                      >
                        <span className="font-mono text-zinc-800 truncate">
                          {recipient.address}
                        </span>
                        <span
                          className={`shrink-0 font-medium ${
                            recipient.sent
                              ? "text-emerald-700"
                              : recipient.failed
                                ? "text-red-700"
                                : recipient.skipped
                                  ? "text-zinc-500"
                                  : "text-amber-700"
                          }`}
                        >
                          {recipient.sent
                            ? "Enviado"
                            : recipient.failed
                              ? "Falhou"
                              : recipient.skipped
                                ? "Ignorado (opt-out)"
                                : "Em fila"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}


function ImageBox({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-3 text-zinc-600">
      <span aria-hidden="true">🖼️</span>
      <span className="min-w-0 truncate">{label}</span>
    </div>
  );
}

// Conteúdo enviado: o texto e, no sítio certo, uma caixa por cada imagem.
function CampaignContent({ detail }: { detail: CampaignDetail }) {
  const box =
    "rounded-lg border border-zinc-200 bg-zinc-50 p-3.5 text-xs text-zinc-800 leading-relaxed space-y-2.5";
  const paragraph = (value: string, key: string) => (
    <div key={key} className="whitespace-pre-wrap">
      {value}
    </div>
  );

  if (detail.channel === "email" && Array.isArray(detail.emailBlocks)) {
    let imageCount = 0;
    return (
      <div className={box}>
        {detail.emailBlocks.map((block, i) => {
          if (block.type === "image") {
            imageCount += 1;
            return (
              <ImageBox
                key={i}
                label={block.name ? `Imagem: ${block.name}` : `Imagem ${imageCount}`}
              />
            );
          }
          return paragraph(block.text, String(i));
        })}
      </div>
    );
  }

  if (detail.channel === "email" && detail.legacyEmailImage) {
    const textFirst =
      detail.emailLayout === "text-first" || detail.emailLayout === "text-image-text";
    return (
      <div className={box}>
        {!textFirst && <ImageBox label="Imagem do e-mail" />}
        {paragraph(detail.message, "message")}
        {textFirst && <ImageBox label="Imagem do e-mail" />}
        {detail.emailLayout === "text-image-text" && detail.emailTextAfter
          ? paragraph(detail.emailTextAfter, "after")
          : null}
      </div>
    );
  }

  if (detail.channel === "whatsapp" && detail.templateHasImage) {
    return (
      <div className={box}>
        <ImageBox
          label={`Imagem do modelo${detail.templateName ? `: ${detail.templateName}` : ""}`}
        />
        {paragraph(detail.message, "message")}
      </div>
    );
  }

  return <div className={`${box} whitespace-pre-wrap`}>{detail.message}</div>;
}
