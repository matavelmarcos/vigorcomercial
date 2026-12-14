import { useEffect, useState } from "react";
import type { NotificationSettings, StatusResponse } from "../types/api";
import { apiRequest } from "../lib/apiClient";

interface ConfigurationViewProps {
  status: StatusResponse | null;
  token: string | null;
  onUnauthorized: () => void;
}

export function ConfigurationView({
  status,
  token,
  onUnauthorized,
}: ConfigurationViewProps) {
  const [notifyEnabled, setNotifyEnabled] = useState(false);
  const [notifyEmails, setNotifyEmails] = useState("");
  const [notifyLoaded, setNotifyLoaded] = useState(false);
  const [notifySaving, setNotifySaving] = useState(false);
  const [notifyTesting, setNotifyTesting] = useState(false);
  const [notifyMsg, setNotifyMsg] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    apiRequest<NotificationSettings>("/api/notifications", { token, onUnauthorized })
      .then((data) => {
        if (cancelled) return;
        setNotifyEnabled(data.enabled);
        setNotifyEmails(data.emails.join(", "));
        setNotifyLoaded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        setNotifyMsg({
          kind: "error",
          text: err instanceof Error ? err.message : "Não foi possível carregar os avisos.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function saveNotifications() {
    setNotifySaving(true);
    setNotifyMsg(null);
    try {
      const data = await apiRequest<NotificationSettings>("/api/notifications", {
        method: "PUT",
        body: { enabled: notifyEnabled, emails: notifyEmails },
        token,
        onUnauthorized,
      });
      setNotifyEnabled(data.enabled);
      setNotifyEmails(data.emails.join(", "));
      setNotifyMsg({ kind: "ok", text: "Guardado." });
    } catch (err) {
      setNotifyMsg({
        kind: "error",
        text: err instanceof Error ? err.message : "Não foi possível guardar.",
      });
    } finally {
      setNotifySaving(false);
    }
  }

  async function testNotifications() {
    setNotifyTesting(true);
    setNotifyMsg(null);
    try {
      const data = await apiRequest<{ message: string }>("/api/notifications/test", {
        method: "POST",
        body: {},
        token,
        onUnauthorized,
      });
      setNotifyMsg({ kind: "ok", text: data.message });
    } catch (err) {
      setNotifyMsg({
        kind: "error",
        text: err instanceof Error ? err.message : "Não foi possível enviar o teste.",
      });
    } finally {
      setNotifyTesting(false);
    }
  }

  return (
    <div className="max-w-xl">
      <div className="bg-white border border-zinc-200 rounded-xl p-6 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-zinc-950">Avisos por e-mail</h3>
          <p className="text-xs text-zinc-500 mt-1">
            Receba um e-mail quando a Meta aprovar ou rejeitar um modelo do WhatsApp.
          </p>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-zinc-900">
            Avisar quando um modelo for aprovado
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={notifyEnabled}
            onClick={() => setNotifyEnabled((v) => !v)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
              notifyEnabled ? "bg-emerald-600" : "bg-zinc-300"
            }`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                notifyEnabled ? "translate-x-5" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        <div>
          <label
            htmlFor="notify-emails"
            className="block text-xs font-semibold text-zinc-900 mb-1.5"
          >
            E-mail(s) para receber o aviso
          </label>
          <input
            id="notify-emails"
            type="text"
            inputMode="email"
            value={notifyEmails}
            onChange={(e) => setNotifyEmails(e.target.value)}
            placeholder="nome@empresa.com, outro@empresa.com"
            className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 focus:border-[#B8892E] focus:outline-none"
          />
          <p className="mt-1 text-[11px] text-zinc-500">
            Pode indicar vários e-mails, separados por vírgula.
          </p>
        </div>

        {status && !status.providers.emailConfigured && (
          <p className="text-xs text-amber-700">
            O envio de e-mail ainda não está configurado no servidor. Contacte o suporte.
          </p>
        )}

        {notifyMsg && (
          <p
            className={`text-xs ${
              notifyMsg.kind === "ok" ? "text-emerald-700" : "text-red-700"
            }`}
          >
            {notifyMsg.text}
          </p>
        )}

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => void saveNotifications()}
            disabled={notifySaving || !notifyLoaded}
            className="min-h-[40px] rounded-lg bg-[#14243D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1A2E4D] disabled:opacity-60 cursor-pointer"
          >
            {notifySaving ? "A guardar..." : "Guardar"}
          </button>
          <button
            type="button"
            onClick={() => void testNotifications()}
            disabled={notifyTesting || !notifyLoaded}
            className="min-h-[40px] rounded-lg border border-zinc-300 bg-white px-4 py-2 text-xs font-semibold text-zinc-800 hover:bg-zinc-50 disabled:opacity-60 cursor-pointer"
          >
            {notifyTesting ? "A enviar..." : "Enviar e-mail de teste"}
          </button>
        </div>
        <p className="text-[11px] text-zinc-500">
          O teste usa os e-mails já guardados. Guarde primeiro.
        </p>
      </div>
    </div>
  );
}
