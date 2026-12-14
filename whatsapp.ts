// Funções para falar com a API do WhatsApp (Meta).
// Este ficheiro fica na raiz do projeto, ao lado de server.ts.

export interface TemplateInfo {
  name: string;
  language: string;
  status: string;
  category: string;
  body: string;
  // "IMAGE" se o modelo tem uma imagem no topo; null se não tem cabeçalho.
  headerFormat?: string | null;
  bodyVariables?: string[];
  buttons?: Array<{ type: string; text: string; urlVariable?: boolean }>;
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
  type TemplatePage = GraphError & {
    data?: Array<{
      name: string;
      status: string;
      language: string;
      category: string;
      components?: Array<{ type: string; text?: string; format?: string }>;
    }>;
    paging?: { next?: string };
  };
  const all: TemplateInfo[] = [];
  let url: string | undefined = graphUrl(
    `${accountId}/message_templates?fields=name,status,language,category,components&limit=100`
  );
  // Segue as páginas seguintes (no máximo 20 páginas de 100 modelos).
  for (let page = 0; url && page < 20; page++) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await response.json()) as TemplatePage;
    if (!response.ok) {
      throw new Error(errorText(data, "Não foi possível listar os modelos."));
    }
    for (const t of data.data || []) {
      all.push({
        name: t.name,
        status: t.status,
        language: t.language,
        category: t.category,
        body: t.components?.find((c) => c.type === "BODY")?.text || "",
        headerFormat:
          t.components?.find((c) => c.type === "HEADER")?.format?.toUpperCase() || null,
      });
    }
    const next = data.paging?.next;
    url = next && next.startsWith("https://graph.facebook.com/") ? next : undefined;
  }
  return all;
}

// Envia à Meta uma imagem de exemplo para a revisão de um modelo com imagem.
// Devolve o "handle" que se usa ao criar o modelo. Precisa de WHATSAPP_APP_ID no .env.
export async function uploadTemplateSample(
  data: Buffer,
  mimeType: string,
  fileName: string
): Promise<string> {
  const token = process.env.WHATSAPP_TOKEN;
  const appId = process.env.WHATSAPP_APP_ID;
  if (!token || !appId) {
    throw new Error(
      "Configure WHATSAPP_TOKEN e WHATSAPP_APP_ID no ficheiro .env (o ID da app está em Definições da app, Básico)."
    );
  }
  const params = new URLSearchParams({
    file_name: fileName,
    file_length: String(data.length),
    file_type: mimeType,
    access_token: token,
  });
  const sessionResponse = await fetch(graphUrl(`${appId}/uploads?${params}`), {
    method: "POST",
  });
  const session = (await sessionResponse.json()) as GraphError & { id?: string };
  if (!sessionResponse.ok || !session.id) {
    throw new Error(errorText(session, "Não foi possível iniciar o envio da imagem de exemplo."));
  }

  const uploadResponse = await fetch(graphUrl(session.id), {
    method: "POST",
    headers: { Authorization: `OAuth ${token}`, file_offset: "0" },
    body: new Uint8Array(data),
  });
  const upload = (await uploadResponse.json()) as GraphError & { h?: string };
  if (!uploadResponse.ok || !upload.h) {
    throw new Error(errorText(upload, "Não foi possível enviar a imagem de exemplo."));
  }
  return upload.h;
}

// Submete um novo modelo (só texto, sem variáveis) para aprovação, com o nome indicado.
// Com imageHandle, o modelo leva uma imagem no topo.
export async function createTemplate(
  body: string,
  name: string,
  imageHandle?: string
): Promise<{ name: string; language: string; status: string }> {
  const { token, accountId } = accountConfig();
  const language = process.env.WHATSAPP_NEW_TEMPLATE_LANG || "pt_PT";
  const components: Array<Record<string, unknown>> = [];
  if (imageHandle) {
    components.push({
      type: "HEADER",
      format: "IMAGE",
      example: { header_handle: [imageHandle] },
    });
  }
  components.push({ type: "BODY", text: body });

  const response = await fetch(graphUrl(`${accountId}/message_templates`), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name, language, category: "MARKETING", components }),
  });
  const data = (await response.json()) as GraphError & { status?: string };
  if (!response.ok) {
    throw new Error(errorText(data, "Não foi possível criar o modelo."));
  }
  return { name, language, status: data.status || "PENDING" };
}

// Envia uma imagem para a Meta e devolve o ID. O ID dura 30 dias.
export async function uploadMedia(
  data: Buffer,
  mimeType: string,
  fileName: string
): Promise<string> {
  const { WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID } = process.env;
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error("Configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID.");
  }
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("file", new Blob([new Uint8Array(data)], { type: mimeType }), fileName);
  const response = await fetch(graphUrl(`${WHATSAPP_PHONE_NUMBER_ID}/media`), {
    method: "POST",
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
    body: form,
  });
  const result = (await response.json()) as GraphError & { id?: string };
  if (!response.ok || !result.id) {
    throw new Error(errorText(result, "Não foi possível enviar a imagem para o WhatsApp."));
  }
  return result.id;
}

// Envia um modelo já aprovado. "to" deve ter só dígitos, com indicativo do país.
// Se o modelo leva imagem, headerImageId é o ID devolvido por uploadMedia.
export async function sendTemplateMessage(
  to: string,
  templateName: string,
  language: string,
  options: {
    headerImageId?: string;
    headerImageLink?: string;
    bodyParams?: Array<{ name: string; value: string }>;
    urlButtons?: Array<{ index: number; value: string }>;
  } = {}
): Promise<unknown> {
  const { WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID } = process.env;
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error("Configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID.");
  }
  const template: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  };
  const components: Array<Record<string, unknown>> = [];
  if (options.headerImageId || options.headerImageLink) {
    components.push({
      type: "header",
      parameters: [
        {
          type: "image",
          image: options.headerImageId
            ? { id: options.headerImageId }
            : { link: options.headerImageLink },
        },
      ],
    });
  }
  if (options.bodyParams?.length) {
    components.push({
      type: "body",
      parameters: options.bodyParams.map((p) => ({
        type: "text",
        text: p.value,
        ...(/^\d+$/.test(p.name) ? {} : { parameter_name: p.name }),
      })),
    });
  }
  for (const b of options.urlButtons || []) {
    components.push({
      type: "button",
      sub_type: "url",
      index: String(b.index),
      parameters: [{ type: "text", text: b.value }],
    });
  }
  if (components.length) template.components = components;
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
      template,
    }),
  });
  const data = (await response.json()) as GraphError;
  console.log("WhatsApp resposta:", JSON.stringify(data));
  if (!response.ok) {
    throw new Error(errorText(data, "Falha no envio WhatsApp."));
  }
  return data;
}

