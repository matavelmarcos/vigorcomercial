import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Check, Copy, LogOut, RefreshCw } from "lucide-react";
import { apiRequest } from "../lib/apiClient";

interface Health {
  now: string;
  uptimeSeconds: number;
  memoryRssBytes: number;
  nodeVersion: string;
  mode: string;
  timeZone: string;
  wabaId: string | null;
  apiVersion: string;
  publicBaseUrl: string | null;
  data: {
    fileBytes: number;
    campaigns: number;
    pendingCampaigns: number;
    logs: number;
    optOuts: number;
  };
  disk: { totalBytes: number; freeBytes: number } | null;
  backups: { count: number; latest: string | null };
  notify: { enabled: boolean; emails: number };
  providers: Record<string, boolean>;
}

const PROVIDER_LABELS: Array<[string, string]> = [
  ["whatsapp", "WhatsApp Cloud API (Meta)"],
  ["whatsappWebhook", "Webhook WhatsApp (opt-out)"],
  ["sms", "SMS via Twilio"],
  ["smsWebhook", "Webhook Twilio SMS"],
  ["email", "E-mail via SMTP"],
  ["publicBaseUrl", "Endereço público (PUBLIC_BASE_URL)"],
];

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

function formatUptime(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="bg-white border border-zinc-200 rounded-xl p-5 space-y-3">
      <h3 className="text-sm font-semibold text-zinc-950">{title}</h3>
      {children}
    </div>
  );
}

function Row({ label, value, warn }: { label: string; value: ReactNode; warn?: boolean }) {
  return (
    <div className="py-2 flex items-center justify-between gap-4 text-xs">
      <dt className="text-zinc-600">{label}</dt>
      <dd
        className={`font-mono tabular-nums text-right ${
          warn ? "text-amber-700" : "text-zinc-900"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

type HoursTable = Record<string, [number, number] | null>;
type HoursRow = { open: boolean; start: string; end: string };

const HOURS_DAYS: Array<[string, string]> = [
  ["Mon", "Segunda"],
  ["Tue", "Terça"],
  ["Wed", "Quarta"],
  ["Thu", "Quinta"],
  ["Fri", "Sexta"],
  ["Sat", "Sábado"],
  ["Sun", "Domingo"],
];

function minutesToClock(min: number): string {
  const m = Math.min(Math.max(min, 0), 1439);
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
}

function clockToMinutes(value: string): number {
  const parts = value.split(":");
  return Number(parts[0]) * 60 + Number(parts[1]);
}

function HoursCard({ token, onUnauthorized }: { token: string; onUnauthorized: () => void }) {
  const [rows, setRows] = useState<Record<string, HoursRow> | null>(null);
  const [custom, setCustom] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  function applyTable(table: HoursTable) {
    const next: Record<string, HoursRow> = {};
    for (const [key] of HOURS_DAYS) {
      const h = table[key];
      next[key] = h
        ? { open: true, start: minutesToClock(h[0]), end: minutesToClock(h[1]) }
        : { open: false, start: "08:00", end: "19:00" };
    }
    setRows(next);
  }

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ hours: HoursTable; custom: boolean }>("/maintenance-api/hours", {
      token,
      onUnauthorized,
    })
      .then((data) => {
        if (cancelled) return;
        applyTable(data.hours);
        setCustom(data.custom);
      })
      .catch((err) => {
        if (cancelled) return;
        setMsg({
          kind: "error",
          text: err instanceof Error ? err.message : "Não foi possível carregar o horário.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  function update(key: string, patch: Partial<HoursRow>) {
    setRows((curr) => (curr ? { ...curr, [key]: { ...curr[key], ...patch } } : curr));
  }

  async function save(reset: boolean) {
    if (!rows) return;
    let body: unknown;
    if (reset) {
      body = { reset: true };
    } else {
      const hours: HoursTable = {};
      for (const [key, label] of HOURS_DAYS) {
        const row = rows[key];
        if (!row.open) {
          hours[key] = null;
          continue;
        }
        const start = clockToMinutes(row.start);
        const end = clockToMinutes(row.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
          setMsg({ kind: "error", text: label + ": o fim tem de ser depois do início." });
          return;
        }
        hours[key] = [start, end];
      }
      body = { hours };
    }
    setSaving(true);
    setMsg(null);
    try {
      const data = await apiRequest<{ hours: HoursTable; custom: boolean }>(
        "/maintenance-api/hours",
        { method: "PUT", body, token, onUnauthorized }
      );
      applyTable(data.hours);
      setCustom(data.custom);
      setMsg({
        kind: "ok",
        text: reset
          ? "Horário de origem reposto."
          : "Guardado. Já vale para o envio. Os ecrãs do cliente mostram o novo horário depois de atualizar a página.",
      });
    } catch (err) {
      setMsg({
        kind: "error",
        text: err instanceof Error ? err.message : "Não foi possível guardar.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Horário de envio">
      <p className="text-xs text-zinc-500">
        As campanhas só são enviadas dentro destes horários (fuso horário do servidor).{" "}
        {custom ? "Está a usar um horário guardado aqui." : "Está a usar o horário de origem."}
      </p>
      {!rows && !msg && <p className="text-xs text-zinc-500">A carregar...</p>}
      {rows && (
        <div className="divide-y divide-zinc-100">
          {HOURS_DAYS.map(([key, label]) => {
            const row = rows[key];
            return (
              <div key={key} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
                <span className="w-20 font-medium text-zinc-900">{label}</span>
                <label className="inline-flex items-center gap-1.5 text-zinc-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={row.open}
                    onChange={(e) => update(key, { open: e.target.checked })}
                  />
                  <span>Aberto</span>
                </label>
                <input
                  type="time"
                  value={row.start}
                  disabled={!row.open}
                  onChange={(e) => update(key, { start: e.target.value })}
                  className="min-h-[36px] rounded-lg border border-zinc-300 bg-white px-2 py-1 font-mono text-xs text-zinc-900 disabled:opacity-40"
                />
                <span className="text-zinc-500">às</span>
                <input
                  type="time"
                  value={row.end}
                  disabled={!row.open}
                  onChange={(e) => update(key, { end: e.target.value })}
                  className="min-h-[36px] rounded-lg border border-zinc-300 bg-white px-2 py-1 font-mono text-xs text-zinc-900 disabled:opacity-40"
                />
              </div>
            );
          })}
        </div>
      )}
      {msg && (
        <p className={`text-xs ${msg.kind === "ok" ? "text-emerald-700" : "text-red-700"}`}>
          {msg.text}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => void save(false)}
          disabled={saving || !rows}
          className="min-h-[40px] rounded-lg bg-[#14243D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1A2E4D] disabled:opacity-60 cursor-pointer"
        >
          {saving ? "A guardar..." : "Guardar horário"}
        </button>
        <button
          type="button"
          onClick={() => void save(true)}
          disabled={saving || !rows || !custom}
          className="min-h-[40px] rounded-lg border border-zinc-300 bg-white px-4 py-2 text-xs font-semibold text-zinc-800 hover:bg-zinc-50 disabled:opacity-60 cursor-pointer"
        >
          Repor horário de origem
        </button>
      </div>
    </Card>
  );
}

export default function MaintenanceApp() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const whatsappWebhook = `${origin}/webhooks/whatsapp`;
  const twilioWebhook = `${origin}/webhooks/twilio/sms`;

  const clearSession = useCallback(() => {
    setToken(null);
    setUser(null);
    setHealth(null);
  }, []);

  async function login() {
    setLoggingIn(true);
    setLoginError(null);
    try {
      const data = await apiRequest<{ token: string; user: string }>(
        "/maintenance-api/login",
        { method: "POST", body: { username, password } }
      );
      setPassword("");
      setToken(data.token);
      setUser(data.user);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : "Não foi possível entrar.");
    } finally {
      setLoggingIn(false);
    }
  }

  const loadHealth = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const data = await apiRequest<Health>("/maintenance-api/health", {
        token,
        onUnauthorized: clearSession,
      });
      setHealth(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível carregar o estado.");
    } finally {
      setLoading(false);
    }
  }, [token, clearSession]);

  useEffect(() => {
    if (!token) return;
    void loadHealth();
    const interval = setInterval(() => {
      void loadHealth();
    }, 15000);
    return () => clearInterval(interval);
  }, [token, loadHealth]);

  async function logout() {
    try {
      await apiRequest("/maintenance-api/logout", { method: "POST", body: {}, token });
    } catch {
      // a sessão é limpa na mesma
    }
    clearSession();
  }

  async function copyValue(id: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
    } catch {
      // área de transferência bloqueada
    }
  }

  if (!token) {
    return (
      <div className="min-h-screen bg-zinc-50 flex items-center justify-center p-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void login();
          }}
          className="w-full max-w-sm bg-white border border-zinc-200 rounded-xl p-6 space-y-4"
        >
          <div>
            <h1 className="text-base font-semibold text-zinc-950">Manutenção</h1>
            <p className="text-xs text-zinc-500 mt-1">
              Acesso restrito ao técnico responsável.
            </p>
          </div>
          <div>
            <label htmlFor="m-user" className="block text-xs font-semibold text-zinc-900 mb-1.5">
              Utilizador
            </label>
            <input
              id="m-user"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-[#B8892E] focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="m-pass" className="block text-xs font-semibold text-zinc-900 mb-1.5">
              Palavra-passe
            </label>
            <input
              id="m-pass"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-[#B8892E] focus:outline-none"
            />
          </div>
          {loginError && (
            <p role="alert" className="text-xs text-red-700">
              {loginError}
            </p>
          )}
          <button
            type="submit"
            disabled={loggingIn || !username.trim() || !password}
            className="w-full min-h-[42px] rounded-lg bg-[#14243D] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1A2E4D] disabled:opacity-60 cursor-pointer"
          >
            {loggingIn ? "A entrar..." : "Entrar"}
          </button>
        </form>
      </div>
    );
  }

  const diskLow = health?.disk
    ? health.disk.freeBytes / health.disk.totalBytes < 0.1
    : false;

  return (
    <div className="min-h-screen bg-zinc-50">
      <header className="bg-white border-b border-zinc-200 px-4 py-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-sm font-semibold text-zinc-950">Manutenção · Vigor Messaging</h1>
          <p className="text-xs text-zinc-500 truncate">Sessão: {user}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadHealth()}
            disabled={loading}
            aria-label="Atualizar"
            className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Atualizar</span>
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>Sair</span>
          </button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto p-4 space-y-4">
        {error && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            {error}
          </div>
        )}
        {!health && !error && <p className="text-sm text-zinc-500">A carregar...</p>}

        {health && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            <Card title="Sistema">
              <dl className="divide-y divide-zinc-100">
                <Row label="Em execução há" value={formatUptime(health.uptimeSeconds)} />
                <Row label="Memória usada" value={formatBytes(health.memoryRssBytes)} />
                <Row label="Node.js" value={health.nodeVersion} />
                <Row label="Modo" value={health.mode} />
                <Row label="Fuso horário" value={health.timeZone} />
              </dl>
            </Card>

            <Card title="Armazenamento">
              <dl className="divide-y divide-zinc-100">
                <Row
                  label="Espaço livre no disco"
                  value={
                    health.disk
                      ? `${formatBytes(health.disk.freeBytes)} de ${formatBytes(health.disk.totalBytes)}`
                      : "—"
                  }
                  warn={diskLow}
                />
                <Row label="Tamanho do data.json" value={formatBytes(health.data.fileBytes)} />
                <Row label="Cópias de segurança" value={health.backups.count} warn={health.backups.count === 0} />
                <Row
                  label="Última cópia"
                  value={
                    health.backups.latest
                      ? new Date(health.backups.latest).toLocaleString("pt-PT")
                      : "nenhuma"
                  }
                  warn={!health.backups.latest}
                />
              </dl>
            </Card>

            <Card title="Dados">
              <dl className="divide-y divide-zinc-100">
                <Row label="Campanhas" value={health.data.campaigns} />
                <Row label="Campanhas pendentes" value={health.data.pendingCampaigns} />
                <Row label="Registos (logs)" value={health.data.logs} />
                <Row label="Cancelamentos (opt-out)" value={health.data.optOuts} />
              </dl>
            </Card>

            <Card title="Integrações">
              <div className="divide-y divide-zinc-100">
                {PROVIDER_LABELS.map(([key, label]) => {
                  const ready = Boolean(health.providers[key]);
                  return (
                    <div key={key} className="py-2 flex items-center justify-between gap-3 text-xs">
                      <span className="text-zinc-800">{label}</span>
                      <span className={ready ? "text-emerald-700 font-medium" : "text-amber-700 font-medium"}>
                        {ready ? "Configurado" : "Por configurar"}
                      </span>
                    </div>
                  );
                })}
              </div>
              <dl className="divide-y divide-zinc-100 border-t border-zinc-200 pt-1">
                <Row label="Conta WhatsApp (ID)" value={health.wabaId || "—"} />
                <Row label="Versão da API Meta" value={health.apiVersion} />
                <Row label="Endereço público" value={health.publicBaseUrl || "—"} />
                <Row
                  label="Avisos por e-mail"
                  value={
                    health.notify.enabled
                      ? `ativos (${health.notify.emails} e-mail${health.notify.emails === 1 ? "" : "s"})`
                      : "desativados"
                  }
                />
              </dl>
            </Card>

            <div className="md:col-span-2">
              <HoursCard token={token} onUnauthorized={clearSession} />
            </div>

            <div className="md:col-span-2">
              <Card title="URLs de Webhook">
                <p className="text-xs text-zinc-500">
                  Configure estes endereços na Meta e na Twilio para registar respostas de cancelamento.
                </p>
                {[
                  { id: "whatsapp", label: "Meta WhatsApp Callback (GET / POST)", value: whatsappWebhook },
                  { id: "twilio", label: "Twilio SMS Incoming Webhook (POST)", value: twilioWebhook },
                ].map((item) => (
                  <div key={item.id}>
                    <div className="text-xs font-medium text-zinc-700 mb-1">{item.label}</div>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs text-zinc-800 truncate">
                        {item.value}
                      </code>
                      <button
                        type="button"
                        onClick={() => void copyValue(item.id, item.value)}
                        className="min-h-[34px] inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer shrink-0"
                      >
                        {copiedId === item.id ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-700" />
                            <span>Copiado</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>Copiar</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </Card>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
