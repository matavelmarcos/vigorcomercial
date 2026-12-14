import { useCallback, useEffect, useRef, useState } from "react";
import { Cake, ImagePlus, X } from "lucide-react";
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
  email: {
    enabled: boolean;
    subject: string;
    message: string;
    layout: "image-first" | "text-first" | "text-image-text";
    textAfter: string;
  };
  emailHasImage?: boolean;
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

interface TemplateOption {
  name: string;
  language: string;
  status: string;
  label?: string;
  headerFormat?: string | null;
  bodyVariables?: string[];
  hasImage?: boolean;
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
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testPhone, setTestPhone] = useState("");
  const [testEmail, setTestEmail] = useState("");
  const [testing, setTesting] = useState<"whatsapp" | "email" | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageVersion, setImageVersion] = useState(0);
  const [imageBusy, setImageBusy] = useState(false);
  const hasImage = Boolean(settings?.emailHasImage);

  useEffect(() => {
    if (!hasImage) {
      setImageUrl(null);
      return;
    }
    let cancelled = false;
    let url: string | null = null;
    fetch("/api/birthdays/email-image", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (cancelled || !blob) return;
        url = URL.createObjectURL(blob);
        setImageUrl(url);
      })
      .catch(() => {
        // Sem miniatura; a imagem continua guardada.
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [hasImage, imageVersion, token]);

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
      try {
        setTemplates(await apiRequest<TemplateOption[]>("/api/templates", opts));
        setTemplatesError(null);
      } catch (err) {
        setTemplatesError(messageOf(err, "Não foi possível carregar os modelos."));
      }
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

  async function uploadImage(file: File) {
    setImageBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/birthdays/email-image", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": file.type },
        body: file,
      });
      if (response.status === 401) handleUnauthorized();
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        throw new Error(data?.error || "Não foi possível guardar a imagem.");
      }
      setSettings((prev) => (prev ? { ...prev, emailHasImage: true } : prev));
      setImageVersion((v) => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível guardar a imagem.");
    } finally {
      setImageBusy(false);
    }
  }

  async function removeImage() {
    setImageBusy(true);
    setError(null);
    try {
      await apiRequest<{ ok: boolean }>("/api/birthdays/email-image", {
        method: "DELETE",
        token,
        onUnauthorized: handleUnauthorized,
      });
      setSettings((prev) => (prev ? { ...prev, emailHasImage: false } : prev));
    } catch (err) {
      setError(messageOf(err, "Não foi possível remover a imagem."));
    } finally {
      setImageBusy(false);
    }
  }

  async function sendTest(channel: "whatsapp" | "email") {
    if (!settings) return;
    setTesting(channel);
    setTestResult(null);
    try {
      const body =
        channel === "whatsapp"
          ? {
              channel,
              address: testPhone,
              templateName: settings.whatsapp.templateName,
              templateLang: settings.whatsapp.templateLang,
            }
          : {
              channel,
              address: testEmail,
              subject: settings.email.subject,
              message: settings.email.message,
              layout: settings.email.layout,
              textAfter: settings.email.textAfter,
            };
      const res = await apiRequest<{ message: string }>("/api/birthdays/test", {
        method: "POST",
        token,
        onUnauthorized: handleUnauthorized,
        body,
      });
      setTestResult({ ok: true, text: res.message });
    } catch (err) {
      setTestResult({ ok: false, text: messageOf(err, "Não foi possível enviar o teste.") });
    } finally {
      setTesting(null);
    }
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

  const approvedTemplates = templates.filter(
    (t) => t.status === "APPROVED" && !t.bodyVariables?.length
  );
  const usableTemplates = approvedTemplates.filter(
    (t) => t.headerFormat !== "IMAGE" || t.hasImage
  );
  const imageTemplates = approvedTemplates.length - usableTemplates.length;
  const selectedTemplate = settings
    ? `${settings.whatsapp.templateName}|${settings.whatsapp.templateLang}`
    : "";
  const selectedKnown = usableTemplates.some(
    (t) => `${t.name}|${t.language}` === selectedTemplate
  );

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
                <div>
                  <label htmlFor="bd-tpl" className="block text-sm font-medium text-zinc-800">
                    Modelo aprovado
                  </label>
                  <select
                    id="bd-tpl"
                    value={selectedKnown ? selectedTemplate : ""}
                    onChange={(e) => {
                      const found = usableTemplates.find(
                        (t) => `${t.name}|${t.language}` === e.target.value
                      );
                      patchWhatsapp({
                        templateName: found ? found.name : "",
                        templateLang: found ? found.language : "",
                      });
                    }}
                    className={inputClass}
                  >
                    <option value="">
                      {usableTemplates.length === 0
                        ? "Nenhum modelo aprovado disponível"
                        : "Escolha um modelo aprovado"}
                    </option>
                    {usableTemplates.map((t) => (
                      <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>
                        {t.label || t.name} ({t.language}){t.hasImage ? " · com imagem" : ""}
                      </option>
                    ))}
                  </select>
                  {templatesError && (
                    <p className="mt-1 text-xs text-red-700">{templatesError}</p>
                  )}
                  {settings.whatsapp.templateName && !selectedKnown && !templatesError && (
                    <p className="mt-1 text-xs text-amber-800">
                      O modelo guardado ({settings.whatsapp.templateName}) já não está disponível.
                      Escolha outro.
                    </p>
                  )}
                  {imageTemplates > 0 && (
                    <p className="mt-1 text-xs text-zinc-600">
                      {imageTemplates} modelo(s) com imagem não aparecem aqui, porque a imagem não
                      está guardada neste servidor.
                    </p>
                  )}
                  <p className="mt-1 text-xs text-zinc-600">
                    Para criar um modelo novo, use o separador Envio em Massa.
                  </p>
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
                <div className="space-y-3 rounded-lg bg-zinc-50 p-3">
                  <span className="block text-sm font-medium text-zinc-800">
                    Imagem do e-mail (opcional)
                  </span>
                  {hasImage ? (
                    <div className="flex items-center gap-3">
                      {imageUrl && (
                        <img
                          src={imageUrl}
                          alt="Imagem do e-mail de aniversário"
                          className="h-16 w-16 rounded-lg border border-zinc-200 object-cover"
                        />
                      )}
                      <span className="flex-1 text-xs text-zinc-600">Imagem guardada</span>
                      <button
                        type="button"
                        onClick={() => void removeImage()}
                        disabled={imageBusy}
                        aria-label="Remover imagem"
                        className="p-1 text-zinc-500 hover:text-red-600 disabled:opacity-50"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50">
                      <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
                      {imageBusy ? "A guardar..." : "Adicionar imagem"}
                      <input
                        type="file"
                        accept="image/jpeg,image/png"
                        className="sr-only"
                        disabled={imageBusy}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (!file) return;
                          if (file.type !== "image/jpeg" && file.type !== "image/png") {
                            setError("A imagem tem de ser JPEG ou PNG.");
                            return;
                          }
                          if (file.size > 2 * 1024 * 1024) {
                            setError("A imagem do e-mail pode ter no máximo 2 MB.");
                            return;
                          }
                          void uploadImage(file);
                        }}
                      />
                    </label>
                  )}
                  {hasImage && (
                    <>
                      <div>
                        <label htmlFor="bd-layout" className="block text-xs font-medium text-zinc-800">
                          Disposição
                        </label>
                        <select
                          id="bd-layout"
                          value={settings.email.layout}
                          onChange={(e) =>
                            patchEmail({
                              layout: e.target.value as Settings["email"]["layout"],
                            })
                          }
                          className={inputClass}
                        >
                          <option value="image-first">Imagem no topo, texto por baixo</option>
                          <option value="text-first">Texto no topo, imagem por baixo</option>
                          <option value="text-image-text">Texto, imagem e outro texto</option>
                        </select>
                      </div>
                      {settings.email.layout === "text-image-text" && (
                        <div>
                          <label htmlFor="bd-after" className="block text-xs font-medium text-zinc-800">
                            Texto depois da imagem (pode usar {"{nome}"})
                          </label>
                          <textarea
                            id="bd-after"
                            rows={3}
                            maxLength={1024}
                            value={settings.email.textAfter}
                            onChange={(e) => patchEmail({ textAfter: e.target.value })}
                            className={inputClass}
                          />
                        </div>
                      )}
                    </>
                  )}
                  <p className="text-[11px] text-zinc-500">
                    JPEG ou PNG, até 2 MB. A imagem fica guardada logo que a escolhe; a disposição
                    só fica guardada com o botão Guardar definições. A caixa Mensagem é o texto
                    principal.
                  </p>
                </div>
              </>
            )}
          </div>

          {(settings.whatsapp.enabled || settings.email.enabled) && (
            <div className="rounded-lg border border-zinc-200 p-4 space-y-3">
              <div>
                <h4 className="text-sm font-medium text-zinc-900">Enviar mensagem de teste</h4>
                <p className="mt-1 text-xs text-zinc-600">
                  Envia o parabéns só para o contacto indicado, com o modelo ou o texto escolhidos
                  acima (não é preciso guardar antes). Só é enviado dentro do horário de
                  atendimento.
                </p>
              </div>
              {settings.whatsapp.enabled && (
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[12rem] flex-1">
                    <label htmlFor="bd-test-phone" className="block text-xs font-medium text-zinc-800">
                      Número de WhatsApp (ex.: +258841234567)
                    </label>
                    <input
                      id="bd-test-phone"
                      type="text"
                      value={testPhone}
                      onChange={(e) => setTestPhone(e.target.value)}
                      className={inputClass}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void sendTest("whatsapp")}
                    disabled={
                      testing !== null || !testPhone.trim() || !settings.whatsapp.templateName
                    }
                    className="rounded-lg border border-zinc-300 px-4 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50"
                  >
                    {testing === "whatsapp" ? "A enviar..." : "Testar WhatsApp"}
                  </button>
                </div>
              )}
              {settings.email.enabled && (
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[12rem] flex-1">
                    <label htmlFor="bd-test-email" className="block text-xs font-medium text-zinc-800">
                      E-mail para o teste
                    </label>
                    <input
                      id="bd-test-email"
                      type="text"
                      value={testEmail}
                      onChange={(e) => setTestEmail(e.target.value)}
                      className={inputClass}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void sendTest("email")}
                    disabled={testing !== null || !testEmail.trim()}
                    className="rounded-lg border border-zinc-300 px-4 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50"
                  >
                    {testing === "email" ? "A enviar..." : "Testar e-mail"}
                  </button>
                </div>
              )}
              {testResult && (
                <p className={`text-xs ${testResult.ok ? "text-emerald-800" : "text-red-700"}`}>
                  {testResult.text}
                </p>
              )}
            </div>
          )}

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
