// Funções para falar com a API do WhatsApp (Meta).
// Este ficheiro fica na raiz do projeto, ao lado de server.ts.

export interface TemplateInfo {
  name: string;
  language: string;
  status: string;
  category: string;
  body: string;
}

type GraphError = {
  error?: { message?: string; error_user_msg?: string };
};

function graphUrl(path: string): string {
  const version = process.env.WHATSAPP_API_VERSION || "v25.0";
  return `https://graph.facebook.com/${version}/${path}`;
}

function errorText(data: GraphError, fallback: string): string {
  return data.error?.error_user_msg || data.error?.message || fallback;
}

function accountConfig(): { token: string; accountId: string } {
  const token = process.env.WHATSAPP_TOKEN;
  const accountId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  if (!token || !accountId) {
    throw new Error(
      "Configure WHATSAPP_TOKEN e WHATSAPP_BUSINESS_ACCOUNT_ID no ficheiro .env."
    );
  }
  return { token, accountId };
}

// Lista os modelos da conta, com o estado de aprovação.
export async function listTemplates(): Promise<TemplateInfo[]> {
  const { token, accountId } = accountConfig();
  const response = await fetch(
    graphUrl(
      `${accountId}/message_templates?fields=name,status,language,category,components&limit=100`
    ),
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const data = (await response.json()) as GraphError & {
    data?: Array<{
      name: string;
      status: string;
      language: string;
      category: string;
      components?: Array<{ type: string; text?: string }>;
    }>;
  };
  if (!response.ok) {
    throw new Error(errorText(data, "Não foi possível listar os modelos."));
  }
  return (data.data || []).map((t) => ({
    name: t.name,
    status: t.status,
    language: t.language,
    category: t.category,
    body: t.components?.find((c) => c.type === "BODY")?.text || "",
  }));
}

// Submete um novo modelo (só texto, sem variáveis) para aprovação, com o nome indicado.
export async function createTemplate(
  body: string,
  name: string
): Promise<{ name: string; language: string; status: string }> {
  const { token, accountId } = accountConfig();
  const language = process.env.WHATSAPP_NEW_TEMPLATE_LANG || "pt_PT";
  const response = await fetch(graphUrl(`${accountId}/message_templates`), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name,
      language,
      category: "MARKETING",
      components: [{ type: "BODY", text: body }],
    }),
  });
  const data = (await response.json()) as GraphError & { status?: string };
  if (!response.ok) {
    throw new Error(errorText(data, "Não foi possível criar o modelo."));
  }
  return { name, language, status: data.status || "PENDING" };
}

// Envia um modelo já aprovado. "to" deve ter só dígitos, com indicativo do país.
export async function sendTemplateMessage(
  to: string,
  templateName: string,
  language: string
): Promise<unknown> {
  const { WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID } = process.env;
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error("Configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID.");
  }
  const response = await fetch(graphUrl(`${WHATSAPP_PHONE_NUMBER_ID}/messages`), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "template",
      template: { name: templateName, language: { code: language } },
    }),
  });
  const data = (await response.json()) as GraphError;
  console.log("WhatsApp resposta:", JSON.stringify(data));
  if (!response.ok) {
    throw new Error(errorText(data, "Falha no envio WhatsApp."));
  }
  return data;
}