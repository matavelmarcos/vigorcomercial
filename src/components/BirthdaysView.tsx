import { useCallback, useEffect, useRef, useState } from "react";
import { Cake } from "lucide-react";
import { ApiError, apiRequest } from "../lib/apiClient";

interface BirthdaysViewProps {
  token: string | null;
  onUnauthorized: () => void;
}

interface Settings {
  enabled: boolean;
  listId: string;
  sendHour: number;
  whatsapp: { enabled: boolean; templateName: string; templateLang: string };
  email: { enabled: boolean; subject: string; message: string };
}

interface ListOption {
  id: string;
  name: string;
}

interface UpcomingItem {
  name: string;
  date: string;
  daysUntil: number;
  hasPhone: boolean;
  hasEmail: boolean;
}

const inputClass = "mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm";

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function BirthdaysView({ token, onUnauthorized }: BirthdaysViewProps) {
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;
  const handleUnauthorized = useCallback(() => unauthorizedRef.current(), []);

  const [settings, setSettings] = useState<Settings | null>(null);
  const [lists, setLists] = useState<ListOption[]>([]);
  const [upcoming, setUpcoming] = useState<UpcomingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const opts = { token, onUnauthorized: handleUnauthorized };
      const [s, l, u] = await Promise.all([
        apiRequest<Settings>("/api/birthdays/settings", opts),
        apiRequest<ListOption[]>("/api/contact-lists", opts),
        apiRequest<UpcomingItem[]>("/api/birthdays/upcoming?days=30", opts),
      ]);
      setSettings(s);
      setLists(l);
      setUpcoming(u);
    } catch (err) {
      setError(messageOf(err, "Não foi possível carregar os aniversários."));
    } finally {
      setLoading(false);
    }
  }, [token, handleUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  function patch(changes: Partial<Settings>) {
    setSettings((prev) => (prev ? { ...prev, ...changes } : prev));
  }
  function patchWhatsapp(changes: Partial<Settings["whatsapp"]>) {
    setSettings((prev) => (prev ? { ...prev, whatsapp: { ...prev.whatsapp, ...changes } } : prev));
  }
  function patchEmail(changes: Partial<Settings["email"]>) {
    setSettings((prev) => (prev ? { ...prev, email: { ...prev.email, ...changes } } : prev));
  }

  async function save() {
    if (!settings) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const opts = { token, onUnauthorized: handleUnauthorized };
      const saved = await apiRequest<Settings>("/api/birthdays/settings", {
        ...opts,
        method: "PUT",
        body: settings,
      });
      setSettings(saved);
      setUpcoming(await apiRequest<UpcomingItem[]>("/api/birthdays/upcoming?days=30", opts));
      setNotice("Definições guardadas.");
    } catch (err) {
      setError(messageOf(err, "Não foi possível guardar as definições."));
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p className="text-sm text-zinc-600">A carregar...</p>;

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

      {settings && (
        <section className="rounded-xl border border-zinc-200 bg-white p-5 space-y-5">
          <div>
            <h3 className="text-base font-semibold text-zinc-950">Envio automático</h3>
            <p className="mt-1 text-sm text-zinc-600">
              Todos os dias, os clientes que fazem anos recebem a mensagem. As mensagens entram na
              fila normal, por isso respeitam o horário de atendimento e os cancelamentos. Os
              aniversários vêm das listas guardadas no separador Listas.
            </p>
          </div>

          <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            Enviar mensagens de aniversário automaticamente
          </label>
          {settings.enabled && (
            <p className="text-xs text-amber-800">
              Ao guardar, os aniversários de hoje são enviados já, se a hora de envio já passou.
            </p>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="bd-list" className="block text-sm font-medium text-zinc-800">
                Lista de contactos
              </label>
              <select
                id="bd-list"
                value={settings.listId}
                onChange={(e) => patch({ listId: e.target.value })}
                className={inputClass}
              >
                <option value="">Todas as listas</option>
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="bd-hour" className="block text-sm font-medium text-zinc-800">
                Hora de envio (0-23)
              </label>
              <input
                id="bd-hour"
                type="number"
                min={0}
                max={23}
                value={settings.sendHour}
                onChange={(e) => patch({ sendHour: Number(e.target.value) })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="rounded-lg border border-zinc-200 p-4 space-y-3">
            <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
              <input
                type="checkbox"
                checked={settings.whatsapp.enabled}
                onChange={(e) => patchWhatsapp({ enabled: e.target.checked })}
              />
              WhatsApp
            </label>
            {settings.whatsapp.enabled && (
              <>
                <p className="text-xs text-zinc-600">
                  O WhatsApp exige um modelo aprovado pela Meta. O modelo é enviado tal como está,
                  sem o nome do cliente.
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="bd-tpl" className="block text-sm font-medium text-zinc-800">
                      Nome do modelo
                    </label>
                    <input
                      id="bd-tpl"
                      type="text"
                      maxLength={100}
                      value={settings.whatsapp.templateName}
                      onChange={(e) => patchWhatsapp({ templateName: e.target.value })}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="bd-lang" className="block text-sm font-medium text-zinc-800">
                      Idioma (ex.: pt_PT)
                    </label>
                    <input
                      id="bd-lang"
                      type="text"
                      maxLength={10}
                      value={settings.whatsapp.templateLang}
                      onChange={(e) => patchWhatsapp({ templateLang: e.target.value })}
                      className={inputClass}
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="rounded-lg border border-zinc-200 p-4 space-y-3">
            <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
              <input
                type="checkbox"
                checked={settings.email.enabled}
                onChange={(e) => patchEmail({ enabled: e.target.checked })}
              />
              E-mail
            </label>
            {settings.email.enabled && (
              <>
                <div>
                  <label htmlFor="bd-subject" className="block text-sm font-medium text-zinc-800">
                    Assunto
                  </label>
                  <input
                    id="bd-subject"
                    type="text"
                    maxLength={150}
                    value={settings.email.subject}
                    onChange={(e) => patchEmail({ subject: e.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bd-message" className="block text-sm font-medium text-zinc-800">
                    Mensagem (use {"{nome}"} para o primeiro nome do cliente)
                  </label>
                  <textarea
                    id="bd-message"
                    rows={6}
                    maxLength={2000}
                    value={settings.email.message}
                    onChange={(e) => patchEmail({ message: e.target.value })}
                    className={inputClass}
                  />
                </div>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
          >
            {saving ? "A guardar..." : "Guardar definições"}
          </button>
        </section>
      )}

      <section className="rounded-xl border border-zinc-200 bg-white p-5">
        <div className="flex items-center gap-2">
          <Cake className="h-5 w-5 text-zinc-700" aria-hidden="true" />
          <h3 className="text-base font-semibold text-zinc-950">Próximos 30 dias</h3>
        </div>
        {upcoming.length === 0 ? (
          <p className="mt-3 text-sm text-zinc-600">
            Não há aniversários nos próximos 30 dias (ou as listas não têm datas de aniversário).
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="text-xs uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">Cliente</th>
                  <th className="px-3 py-2">Data</th>
                  <th className="px-3 py-2">Quando</th>
                  <th className="px-3 py-2">Canais</th>
                </tr>
              </thead>
              <tbody>
                {upcoming.map((item, index) => (
                  <tr key={`${item.name}-${item.date}-${index}`} className="border-t border-zinc-100">
                    <td className="px-3 py-2 font-medium text-zinc-900">{item.name}</td>
                    <td className="px-3 py-2 font-mono">{item.date}</td>
                    <td className="px-3 py-2">
                      {item.daysUntil === 0 ? "Hoje" : `Daqui a ${item.daysUntil} dia(s)`}
                    </td>
                    <td className="px-3 py-2">
                      {[item.hasPhone ? "WhatsApp" : "", item.hasEmail ? "E-mail" : ""]
                        .filter(Boolean)
                        .join(" · ") || "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
