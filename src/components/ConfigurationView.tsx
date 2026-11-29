import { useState } from "react";
import { Copy, Check } from "lucide-react";
import type { StatusResponse } from "../types/api";

interface ConfigurationViewProps {
  status: StatusResponse | null;
}

export function ConfigurationView({ status }: ConfigurationViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://seu-dominio";

  const whatsappWebhook = `${origin}/webhooks/whatsapp`;
  const twilioWebhook = `${origin}/webhooks/twilio/sms`;

  async function copyValue(id: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
    } catch {
      // Clipboard blocked in some embedded contexts
    }
  }

  const providers = [
    {
      name: "WhatsApp Cloud API (Meta)",
      ready: status?.providers.whatsappConfigured ?? false,
      detail:
        "Requer WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID configurados nas variáveis de ambiente.",
    },
    {
      name: "Webhook WhatsApp (Opt-out)",
      ready: status?.providers.whatsappWebhookConfigured ?? false,
      detail:
        "Requer WHATSAPP_APP_SECRET e WHATSAPP_VERIFY_TOKEN para validar assinaturas da Meta.",
    },
    {
      name: "SMS via Twilio",
      ready: status?.providers.smsConfigured ?? false,
      detail:
        "Requer TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN e TWILIO_FROM_NUMBER.",
    },
    {
      name: "Webhook Twilio SMS (Opt-out)",
      ready: status?.providers.smsWebhookConfigured ?? false,
      detail:
        "Requer TWILIO_AUTH_TOKEN e TWILIO_WEBHOOK_URL exato para validação da assinatura.",
    },
    {
      name: "E-mail via SMTP",
      ready: status?.providers.emailConfigured ?? false,
      detail: "Requer SMTP_HOST, SMTP_USER e SMTP_PASS.",
    },
    {
      name: "Cancelamento One-Click (PUBLIC_BASE_URL)",
      ready: status?.providers.publicBaseUrlConfigured ?? false,
      detail:
        "Obrigatório para envio de e-mail com ligação HTTPS de cancelamento.",
    },
  ];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-7 bg-white border border-zinc-200 rounded-xl p-6 space-y-5">
        <div className="border-b border-zinc-200 pb-4">
          <h2 className="text-base font-semibold text-zinc-950">
            Estado dos Fornecedores e Integrações
          </h2>
          <p className="text-sm text-zinc-500 mt-1">
            As credenciais são lidas exclusivamente no servidor a partir das
            variáveis de ambiente e nunca são expostas no navegador.
          </p>
        </div>

        <div className="divide-y divide-zinc-100">
          {providers.map((provider) => (
            <div
              key={provider.name}
              className="py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
            >
              <div>
                <div className="text-sm font-medium text-zinc-900">
                  {provider.name}
                </div>
                <div className="text-xs text-zinc-500 mt-0.5">
                  {provider.detail}
                </div>
              </div>
              <div
                className={`text-xs font-medium whitespace-nowrap shrink-0 ${
                  provider.ready ? "text-emerald-700" : "text-amber-700"
                }`}
              >
                {provider.ready ? "Configurado" : "Por configurar"}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="lg:col-span-5 space-y-6">
        <div className="bg-white border border-zinc-200 rounded-xl p-6 space-y-4">
          <h3 className="text-sm font-semibold text-zinc-950">
            Horário Comercial Aplicado
          </h3>
          <dl className="divide-y divide-zinc-100 text-xs">
            <div className="py-2.5 flex items-center justify-between gap-4">
              <dt className="text-zinc-600">Segunda a sexta-feira</dt>
              <dd className="font-mono text-zinc-900 tabular-nums">
                {status?.hours.weekdays || "08:00–19:00"}
              </dd>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-4">
              <dt className="text-zinc-600">Sábado</dt>
              <dd className="font-mono text-zinc-900 tabular-nums">
                {status?.hours.saturday || "09:30–13:00"}
              </dd>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-4">
              <dt className="text-zinc-600">Domingo</dt>
              <dd className="text-zinc-500">
                {status?.hours.sunday || "Fechado"}
              </dd>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-4">
              <dt className="text-zinc-600">Fuso horário (TIME_ZONE)</dt>
              <dd className="font-mono text-zinc-900">
                {status?.timeZone || "Africa/Maputo"}
              </dd>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-4">
              <dt className="text-zinc-600">Contacto de referência</dt>
              <dd className="font-mono text-zinc-900 tabular-nums">
                {status?.whatsapp || "+351 913 678 209"}
              </dd>
            </div>
          </dl>
        </div>

        <div className="bg-white border border-zinc-200 rounded-xl p-6 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-zinc-950">
              URLs de Webhook
            </h3>
            <p className="text-xs text-zinc-500 mt-1">
              Configure estes endereços na Meta e na Twilio para registar
              respostas de cancelamento automático.
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <div className="text-xs font-medium text-zinc-700 mb-1">
                Meta WhatsApp Callback (GET / POST)
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs text-zinc-800 truncate">
                  {whatsappWebhook}
                </code>
                <button
                  type="button"
                  onClick={() => void copyValue("whatsapp", whatsappWebhook)}
                  className="min-h-[34px] inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer shrink-0"
                >
                  {copiedId === "whatsapp" ? (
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

            <div>
              <div className="text-xs font-medium text-zinc-700 mb-1">
                Twilio SMS Incoming Webhook (POST)
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs text-zinc-800 truncate">
                  {twilioWebhook}
                </code>
                <button
                  type="button"
                  onClick={() => void copyValue("twilio", twilioWebhook)}
                  className="min-h-[34px] inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer shrink-0"
                >
                  {copiedId === "twilio" ? (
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
          </div>
        </div>
      </div>
    </div>
  );
}
