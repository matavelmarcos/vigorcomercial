import { useState, useEffect, useCallback } from "react";
import {
  Send,
  Users,
  UserMinus,
  BarChart3,
  Settings,
  LogOut,
  Menu,
  X,
  Phone,
  Clock,
  FileSpreadsheet,
  Cake,
} from "lucide-react";
import { apiRequest } from "./lib/apiClient";
import { getBusinessSchedule, formatResumeTime } from "./lib/messagingRules";
import { BrandLogo } from "./components/BrandLogo";
import { AuthGate } from "./components/AuthGate";
import { CampaignsView } from "./components/CampaignsView";
import { CampaignComposer } from "./components/CampaignComposer";
import { LogsView } from "./components/LogsView";
import { OptOutsView } from "./components/OptOutsView";
import { ListsView } from "./components/ListsView";
import { BirthdaysView } from "./components/BirthdaysView";
import { ConfigurationView } from "./components/ConfigurationView";
import type { SessionResponse, StatusResponse } from "./types/api";

type WorkspaceTab =
  | "compose"
  | "campaigns"
  | "optouts"
  | "lists"
  | "birthdays"
  | "logs"
  | "config";

const TAB_TITLES: Record<WorkspaceTab, string> = {
  compose: "Envio de Mensagens em Massa",
  campaigns: "Campanhas",
  optouts: "Contactos",
  lists: "Listas de Contactos",
  birthdays: "Aniversários",
  logs: "Relatórios",
  config: "Configurações",
};

const TAB_SUBTITLES: Record<WorkspaceTab, string> = {
  compose: "WhatsApp · SMS · E-mail",
  campaigns: "Fila de disparos, progresso por canal e controlo de envios",
  optouts: "Gestão de cancelamentos (opt-out) por canal",
  lists: "Importe folhas do Excel e guarde listas para as campanhas",
  birthdays: "Mensagens automáticas de parabéns aos clientes",
  logs: "Registos cronológicos de envios, falhas e exclusões",
  config: "Avisos por e-mail",
};

const SCHEDULE = getBusinessSchedule();

export default function App() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<string | null>(null);
  const [sessionState, setSessionState] = useState<{
    loading: boolean;
    requiresSetup: boolean;
    envConfigured: boolean;
    error: string | null;
  }>({
    loading: true,
    requiresSetup: false,
    envConfigured: false,
    error: null,
  });

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("compose");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [status, setStatus] = useState<StatusResponse | null>(null);

  const checkSession = useCallback(async (currentToken: string | null) => {
    try {
      const res = await apiRequest<SessionResponse>("/api/auth/session", {
        token: currentToken,
      });
      setSessionState({
        loading: false,
        requiresSetup: res.requiresSetup,
        envConfigured: res.envConfigured,
        error: null,
      });
      if (!res.authenticated) {
        setToken(null);
        setUser(null);
      } else if (res.user) {
        setUser(res.user);
      }
    } catch (err) {
      setSessionState({
        loading: false,
        requiresSetup: false,
        envConfigured: false,
        error:
          err instanceof Error
            ? err.message
            : "Não foi possível verificar a sessão.",
      });
    }
  }, []);

  useEffect(() => {
    void checkSession(null);
  }, [checkSession]);

  const handleUnauthorized = useCallback(() => {
    setToken(null);
    setUser(null);
    void checkSession(null);
  }, [checkSession]);

  const loadStatus = useCallback(async () => {
    if (!token) return;
    try {
      const data = await apiRequest<StatusResponse>("/api/status", {
        token,
        onUnauthorized: handleUnauthorized,
      });
      setStatus(data);
    } catch {
      // Status errors are surfaced in individual views when needed
    }
  }, [token, handleUnauthorized]);

  useEffect(() => {
    if (!token) return;
    void loadStatus();
    const interval = setInterval(() => {
      void loadStatus();
    }, 30000);
    return () => clearInterval(interval);
  }, [token, loadStatus]);

  function handleAuthenticated(newToken: string, authenticatedUser: string) {
    setToken(newToken);
    setUser(authenticatedUser);
    setSessionState((prev) => ({
      ...prev,
      requiresSetup: false,
    }));
  }

  async function handleLogout() {
    if (token) {
      try {
        await apiRequest("/api/auth/logout", {
          method: "POST",
          token,
        });
      } catch {
        // Proceed with local sign-out regardless
      }
    }
    setToken(null);
    setUser(null);
    setStatus(null);
    void checkSession(null);
  }

  if (sessionState.loading) {
    return (
      <div className="min-h-screen bg-[#F7F7F8] flex items-center justify-center p-6">
        <div className="text-sm text-zinc-600">A iniciar painel...</div>
      </div>
    );
  }

  if (sessionState.error) {
    return (
      <div className="min-h-screen bg-[#F7F7F8] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-zinc-200 rounded-xl p-6 text-center space-y-4">
          <p className="text-sm text-red-700">{sessionState.error}</p>
          <button
            type="button"
            onClick={() => {
              setSessionState((s) => ({ ...s, loading: true, error: null }));
              void checkSession(token);
            }}
            className="min-h-[40px] px-4 py-2 rounded-lg bg-[#B8892E] text-white text-sm font-medium hover:bg-[#A47620] cursor-pointer"
          >
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }

  if (!token) {
    return (
      <AuthGate
        requiresSetup={sessionState.requiresSetup}
        envConfigured={sessionState.envConfigured}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const navItems: Array<{
    id: WorkspaceTab;
    label: string;
    icon: typeof Send;
  }> = [
    { id: "compose", label: "Envio em Massa", icon: Send },
    { id: "campaigns", label: "Campanhas", icon: Users },
    { id: "optouts", label: "Contactos", icon: UserMinus },
    { id: "lists", label: "Listas", icon: FileSpreadsheet },
    { id: "birthdays", label: "Aniversários", icon: Cake },
    { id: "logs", label: "Relatórios", icon: BarChart3 },
    { id: "config", label: "Configurações", icon: Settings },
  ];

  function selectTab(tab: WorkspaceTab) {
    setActiveTab(tab);
    setMobileMenuOpen(false);
  }

  return (
    <div className="min-h-screen bg-[#F5F6F8] flex flex-col lg:flex-row">
      <aside className="hidden lg:flex lg:flex-col lg:w-72 lg:shrink-0 bg-gradient-to-b from-[#14243D] to-[#1A2E4D] text-white border-r border-[#243B5E]">
        <div className="px-6 pt-7 pb-5 flex flex-col items-center text-center">
          <BrandLogo size="2xl" />
          <div className="mt-4 text-lg font-bold tracking-tight text-white">
            {status?.company || "Vigor Comercial Lda"}
          </div>
          <div className="mt-3 w-full rounded-xl bg-gradient-to-r from-[#C89B3C] via-[#B8892E] to-[#A47620] px-4 py-2.5 flex items-center justify-center gap-2 text-sm font-semibold text-white shadow-xs">
            <span className="h-5 w-5 rounded-full bg-white text-[#B8892E] flex items-center justify-center shrink-0">
              <Phone className="h-3 w-3" />
            </span>
            <span className="font-mono tabular-nums whitespace-nowrap">
              {status?.whatsapp || "+351 913 678 209"}
            </span>
          </div>
        </div>

        <div className="mx-6 border-t border-[#C89B3C]/40" />

        <nav
          className="flex-1 px-5 py-5 space-y-2"
          aria-label="Navegação principal"
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectTab(item.id)}
                className={`w-full min-h-[44px] flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-medium transition-all duration-150 whitespace-nowrap cursor-pointer ${
                  active
                    ? "bg-gradient-to-r from-[#C89B3C] via-[#B8892E] to-[#A47620] text-white font-semibold shadow-xs"
                    : "text-slate-100 hover:bg-white/10 hover:text-white border border-transparent hover:border-white/15"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="px-6 py-5 space-y-4 border-t border-white/10">
          <p className="text-center text-sm italic text-slate-100 leading-snug">
            Conectando a sua empresa com os seus clientes!
          </p>
          <div className="h-0.5 w-full bg-gradient-to-r from-transparent via-[#C89B3C] to-transparent" />
          <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
            <span className="truncate">{user}</span>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1.5 text-slate-200 hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Sair</span>
            </button>
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="lg:hidden bg-[#14243D] text-white px-4 py-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="p-2 -ml-1 rounded-lg text-slate-200 hover:bg-white/10 cursor-pointer"
              aria-label="Abrir menu"
            >
              {mobileMenuOpen ? (
                <X className="h-5 w-5" />
              ) : (
                <Menu className="h-5 w-5" />
              )}
            </button>
            <BrandLogo size="sm" />
            <span className="text-sm font-semibold truncate">
              Vigor Comercial Lda
            </span>
          </div>
          <span className="text-xs font-mono text-[#E8C87A] tabular-nums shrink-0">
            {status?.whatsapp || "+351 913 678 209"}
          </span>
        </header>

        {mobileMenuOpen && (
          <div className="lg:hidden bg-[#14243D] text-white border-b border-[#243B5E] px-4 py-3 space-y-1.5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectTab(item.id)}
                  className={`w-full min-h-[44px] flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-medium ${
                    active
                      ? "bg-[#B8892E] text-white font-semibold"
                      : "text-slate-100 hover:bg-white/10"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
            <div className="pt-2 mt-2 border-t border-white/10 flex items-center justify-between px-3 py-2 text-xs">
              <span className="text-slate-300">Operador: {user}</span>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="font-medium text-[#E8C87A]"
              >
                Terminar sessão
              </button>
            </div>
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto space-y-6">
          <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-4">
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold text-zinc-950 tracking-tight">
                {TAB_TITLES[activeTab]}
              </h1>
              <p className="mt-1 text-base font-medium text-zinc-800">
                {TAB_SUBTITLES[activeTab]}
              </p>
            </div>

            <div className="rounded-2xl border border-[#E5D3A6] bg-[#F7F0DC] px-5 py-3.5 shrink-0">
              <div className="flex items-center justify-center gap-2 text-xs font-semibold text-zinc-900 mb-2">
                <Clock className="h-4 w-4 text-zinc-800 shrink-0" />
                <span>Horário de Atendimento Automático</span>
              </div>
              <div
                className="grid divide-x divide-[#D6C18E] text-center gap-4"
                style={{ gridTemplateColumns: `repeat(${SCHEDULE.length}, minmax(0, 1fr))` }}
              >
                {SCHEDULE.map((row) => (
                  <div key={row.label} className="px-2">
                    <div className="text-[11px] text-zinc-700">{row.label}</div>
                    <div className="text-xs font-bold text-zinc-950 font-mono tabular-nums mt-0.5">
                      {row.hours}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {(activeTab === "compose" || activeTab === "campaigns") &&
            status?.whatsappLimit?.blocked && (
              <div
                role="status"
                className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
              >
                Limite diário do WhatsApp atingido ({status.whatsappLimit.used}/
                {status.whatsappLimit.allowed ?? "∞"}). As mensagens ficam em espera
                {status.whatsappLimit.resumesAt
                  ? ` e retomam ${formatResumeTime(status.whatsappLimit.resumesAt, status.timeZone)}`
                  : ""}
                .
              </div>
            )}

          {activeTab === "compose" && (
            <CampaignComposer
              token={token}
              status={status}
              onUnauthorized={handleUnauthorized}
              onCreated={() => {
                void loadStatus();
                selectTab("campaigns");
              }}
            />
          )}
          {activeTab === "campaigns" && (
            <CampaignsView
              token={token}
              status={status}
              onUnauthorized={handleUnauthorized}
              onCreateNew={() => selectTab("compose")}
              onRefreshStatus={() => void loadStatus()}
            />
          )}
          {activeTab === "optouts" && (
            <OptOutsView
              token={token}
              status={status}
              onUnauthorized={handleUnauthorized}
              onRefreshStatus={() => void loadStatus()}
            />
          )}
          {activeTab === "lists" && (
            <ListsView token={token} onUnauthorized={handleUnauthorized} />
          )}
          {activeTab === "birthdays" && (
            <BirthdaysView token={token} onUnauthorized={handleUnauthorized} />
          )}
          {activeTab === "logs" && (
            <LogsView
              token={token}
              status={status}
              onUnauthorized={handleUnauthorized}
            />
          )}
          {activeTab === "config" && (
            <ConfigurationView
              status={status}
              token={token}
              onUnauthorized={handleUnauthorized}
            />
          )}
        </main>
      </div>
    </div>
  );
}
