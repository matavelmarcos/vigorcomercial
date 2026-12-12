import "dotenv/config";
import { registerContactRoutes } from "./contactLists";
import { registerBirthdayRoutes, startBirthdayJob } from "./birthdays";
import {
  registerTemplateImageRoutes,
  readPendingImage,
  removePendingImage,
  saveTemplateImage,
  hasTemplateImage,
  getHeaderImageId,
  saveCampaignImage,
  readCampaignImage,
  readBirthdayImage,
  buildEmailHtml,
  buildBlocksEmail,
} from "./templateImages";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import twilio from "twilio";
import nodemailer from "nodemailer";
import { createServer as createViteServer } from "vite";
import {
  normalizeAddress,
  normalizePhone,
  isOptOutRequest,
  isOptedOut,
  registerOptOut,
  withinBusinessHours,
  nextAllowedTime,
  upsertTemplates,
  hasFreshApprovedTemplate,
  markTemplateStale,
  getHoursSummary,
} from "./src/lib/messagingRules.ts";
import type {
  Channel,
  CampaignRecord,
  DatabaseSchema,
  LogStatus,
} from "./src/lib/messagingRules.ts";
import {
  listTemplates,
  createTemplate,
  sendTemplateMessage,
  uploadTemplateSample,
} from "./whatsapp.ts";
import type { TemplateInfo } from "./whatsapp.ts";
import { toE164 } from "./src/lib/phone.ts";
import {
  findSimilarTemplates,
  blocksNewTemplate,
  slugifyTemplateName,
  uniqueTemplateName,
  prettifyTemplateName,
} from "./src/lib/templateSimilarity.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const TZ = process.env.TIME_ZONE || "Africa/Maputo";
const DB_FILE = path.join(__dirname, "data.json");

// Durante quanto tempo confiamos num modelo aprovado sem perguntar à Meta outra vez.
const TEMPLATE_CACHE_MS =
  Number(process.env.TEMPLATE_CACHE_HOURS || 24) * 60 * 60 * 1000;

const IN_MEMORY_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const revokedTokens = new Set<string>();

console.log(`Servidor correcto!!`);

function getSessionSecret(): string {
  return process.env.SESSION_SECRET || IN_MEMORY_SESSION_SECRET;
}

function isEnvAuthConfigured(): boolean {
  return Boolean(
    process.env.ADMIN_USER &&
      process.env.ADMIN_USER.trim() &&
      process.env.ADMIN_PASSWORD &&
      process.env.ADMIN_PASSWORD.trim()
  );
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function createSessionToken(username: string): string {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      sub: username,
      iat: now,
      exp: now + SESSION_TTL_MS,
      jti: crypto.randomBytes(12).toString("hex"),
    })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string): { username: string } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig || revokedTokens.has(token)) return null;
  const expectedSig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: string;
      exp?: number;
    };
    if (!parsed.sub || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    return { username: parsed.sub };
  } catch {
    return null;
  }
}

function verifyAdminCredentials(
  username: string,
  password: string,
  db: DatabaseSchema
): boolean {
  if (isEnvAuthConfigured()) {
    const envUser = process.env.ADMIN_USER!.trim();
    const envPass = process.env.ADMIN_PASSWORD!;
    return safeEqual(username, envUser) && safeEqual(password, envPass);
  }
  if (!db.adminAuth) return false;
  const candidateHash = hashPassword(password, db.adminAuth.salt);
  return (
    safeEqual(username, db.adminAuth.username) &&
    safeEqual(candidateHash, db.adminAuth.passwordHash)
  );
}

function readDb(): DatabaseSchema {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")) as Partial<DatabaseSchema>;
    if (
      !db ||
      typeof db !== "object" ||
      Array.isArray(db) ||
      !Array.isArray(db.campaigns) ||
      !Array.isArray(db.logs)
    ) {
      throw new Error("Formato de dados inválido.");
    }
    const optOuts = Array.isArray(db.optOuts) ? db.optOuts : [];
    const optOutTokens = Array.isArray(db.optOutTokens) ? db.optOutTokens : [];

    if (
      optOuts.some(
        (entry) =>
          !entry ||
          !["whatsapp", "sms", "email"].includes(entry.channel) ||
          typeof entry.normalizedAddress !== "string" ||
          !entry.normalizedAddress
      )
    ) {
      throw new Error("Lista de cancelamentos inválida.");
    }
    if (
      optOutTokens.some(
        (entry) =>
          !entry ||
          typeof entry.tokenHash !== "string" ||
          !/^[a-f0-9]{64}$/.test(entry.tokenHash) ||
          typeof entry.address !== "string" ||
          !entry.address
      )
    ) {
      throw new Error("Tokens de cancelamento inválidos.");
    }
    return {
      campaigns: db.campaigns,
      logs: db.logs,
      optOuts,
      optOutTokens,
      adminAuth: db.adminAuth,
      templates: Array.isArray(db.templates) ? db.templates : [],
      templateLabels:
        db.templateLabels && typeof db.templateLabels === "object"
          ? db.templateLabels
          : {},
    };
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return {
        campaigns: [],
        logs: [],
        optOuts: [],
        optOutTokens: [],
        templates: [],
      };
    }
    throw new Error(
      `Não foi possível ler ${path.basename(DB_FILE)}: ${nodeErr.message}`
    );
  }
}

function writeDb(db: DatabaseSchema): void {
  const tempFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(db, null, 2));
  fs.renameSync(tempFile, DB_FILE);
}

function appendLog(
  db: DatabaseSchema,
  campaignId: string,
  recipient: string,
  status: LogStatus,
  detail: string = ""
): void {
  db.logs.push({
    id: Date.now() + Math.random(),
    campaignId,
    recipient,
    status,
    detail,
    at: new Date().toISOString(),
  });
  writeDb(db);
}

function createEmailOptOutUrl(db: DatabaseSchema, address: string): string {
  const rawBaseUrl = process.env.PUBLIC_BASE_URL;
  if (!rawBaseUrl) {
    throw new Error("Configure PUBLIC_BASE_URL para ativar o cancelamento por e-mail.");
  }
  let baseUrl: string;
  try {
    const parsed = new URL(rawBaseUrl);
    if (
      parsed.protocol !== "https:" ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error();
    }
    baseUrl = parsed.origin;
  } catch {
    throw new Error(
      "PUBLIC_BASE_URL deve ser a origem HTTPS pública, por exemplo https://mensagens.example.com."
    );
  }
  const token = crypto.randomBytes(32).toString("base64url");
  db.optOutTokens.push({
    tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
    address: String(address).trim(),
    createdAt: new Date().toISOString(),
  });
  writeDb(db);
  return `${baseUrl}/unsubscribe/${token}`;
}

// Envia um modelo de WhatsApp já aprovado (o texto está guardado na Meta).
async function sendWhatsApp(
  to: string,
  templateName: string,
  language: string,
  params?: CampaignRecord["templateParams"]
): Promise<unknown> {
  // Se o modelo tem uma imagem guardada neste servidor, ela segue no cabeçalho.
  const headerImageId = await getHeaderImageId(__dirname, templateName);
  if (!headerImageId) {
    const known = (readDb().templates || []).find(
      (t) => t.name === templateName && t.language === language
    ) as unknown as { headerFormat?: string | null } | undefined;
    if (known?.headerFormat === "IMAGE") {
      throw new Error(
        "Este modelo tem imagem, mas a imagem não está guardada neste servidor."
      );
    }
  }
  return sendTemplateMessage(
    normalizePhone(to).replace("+", ""),
    templateName,
    language,
    {
      ...(headerImageId ? { headerImageId } : {}),
      bodyParams: params?.body,
      urlButtons: params?.buttons,
    }
  );
}

// Pergunta à Meta pela lista de modelos e guarda a cópia local.
async function refreshTemplateCache(): Promise<TemplateInfo[]> {
  const templates = await listTemplates();
  const db = readDb();
  upsertTemplates(db, templates);
  writeDb(db);
  return templates;
}

// Junta o nome amigável a cada modelo (ou um nome gerado a partir do nome interno).
function withLabels(
  templates: TemplateInfo[]
): Array<TemplateInfo & { label: string; hasImage: boolean; metaUrl: string }> {
  const labels = readDb().templateLabels || {};
  return templates.map((t) => ({
    ...t,
    label: labels[t.name] || prettifyTemplateName(t.name),
    hasImage: hasTemplateImage(__dirname, t.name),
    metaUrl:
      "https://business.facebook.com/latest/whatsapp_manager/message_templates?asset_id=" +
      encodeURIComponent(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || ""),
  }));
}

async function sendSms(to: string, body: string): Promise<unknown> {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    throw new Error("Configure as credenciais Twilio no ficheiro .env.");
  }
  return twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN).messages.create({
    body,
    from: TWILIO_FROM_NUMBER,
    to: normalizePhone(to),
  });
}

async function sendEmail(
  to: string,
  body: string,
  subject: string = "Mensagem da Vigor Comercial Lda",
  db: DatabaseSchema,
  campaign?: CampaignRecord
): Promise<unknown> {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, EMAIL_FROM } =
    process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    throw new Error("Configure SMTP_HOST, SMTP_USER e SMTP_PASS.");
  }
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 587),
    secure: String(SMTP_SECURE).toLowerCase() === "true",
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  const unsubscribeUrl = createEmailOptOutUrl(db, to);
  const richExtra = campaign as
    | (CampaignRecord & { emailLayout?: unknown; emailTextAfter?: unknown })
    | undefined;
  const imageKey = (
    campaign as (CampaignRecord & { emailImageKey?: unknown }) | undefined
  )?.emailImageKey;
  const image = campaign
    ? imageKey === "birthday"
      ? readBirthdayImage(__dirname)
      : readCampaignImage(__dirname, campaign.id)
    : null;
  const textAfter =
    image && typeof richExtra?.emailTextAfter === "string" ? richExtra.emailTextAfter : "";
  const plainBody = textAfter ? `${body}\n\n${textAfter}` : body;
  const rich = image
    ? {
        html: buildEmailHtml({
          layout: richExtra?.emailLayout,
          text: body,
          textAfter,
          unsubscribeUrl,
          cid: "vigor-image",
        }),
        attachments: [
          {
            filename: `imagem.${image.ext}`,
            content: image.buffer,
            contentType: image.mime,
            cid: "vigor-image",
            contentDisposition: "inline" as const,
          },
        ],
      }
    : {};
  const blocksRich = buildBlocksEmail(__dirname, campaign, unsubscribeUrl);
  return transporter.sendMail({
    from: EMAIL_FROM || SMTP_USER,
    to,
    subject,
    ...(blocksRich ?? rich),
    text: `${plainBody}\n\nPara deixar de receber estes e-mails, confirme o cancelamento aqui:\n${unsubscribeUrl}`,
    headers: {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  });
}

async function deliver(
  campaign: CampaignRecord,
  recipientAddress: string,
  db: DatabaseSchema
): Promise<unknown> {
  if (campaign.channel === "whatsapp") {
    if (!campaign.templateName || !campaign.templateLang) {
      throw new Error("Campanha WhatsApp sem modelo aprovado.");
    }
    return sendWhatsApp(
      recipientAddress,
      campaign.templateName,
      campaign.templateLang,
      campaign.templateParams
    );
  }
  if (campaign.channel === "sms") {
    return sendSms(recipientAddress, campaign.message);
  }
  if (campaign.channel === "email") {
    return sendEmail(recipientAddress, campaign.message, campaign.subject, db, campaign);
  }
  throw new Error("Canal inválido.");
}

let processing = false;
async function processQueue(): Promise<{ processed: boolean; reason?: string }> {
  if (processing) return { processed: false, reason: "Fila já em processamento." };
  if (!withinBusinessHours(new Date(), TZ)) {
    return { processed: false, reason: "Fora do horário comercial." };
  }
  processing = true;
  try {
    const db = readDb();
    const campaign = db.campaigns.find(
      (c) => c.status === "pending" && new Date(c.scheduledAt) <= new Date()
    );
    if (!campaign) return { processed: false, reason: "Sem campanhas pendentes." };
    const recipient = campaign.recipients.find(
      (r) => !r.sent && !r.failed && !r.skipped
    );
    if (!recipient) {
      campaign.status = "completed";
      writeDb(db);
      return { processed: false, reason: "Campanha concluída." };
    }
    if (isOptedOut(db, campaign.channel, recipient.address)) {
      recipient.skipped = true;
      appendLog(db, campaign.id, recipient.address, "ignorado_opt_out");
      if (!campaign.recipients.some((r) => !r.sent && !r.failed && !r.skipped)) {
        campaign.status = "completed";
      }
      writeDb(db);
      return { processed: true };
    }
    try {
      await deliver(campaign, recipient.address, db);
      recipient.sent = true;
      appendLog(db, campaign.id, recipient.address, "enviado");
    } catch (err) {
      recipient.failed = true;
      // Se um envio WhatsApp falhou, não confiamos mais neste modelo até a Meta confirmar de novo.
      if (
        campaign.channel === "whatsapp" &&
        campaign.templateName &&
        campaign.templateLang
      ) {
        markTemplateStale(db, campaign.templateName, campaign.templateLang);
      }
      appendLog(
        db,
        campaign.id,
        recipient.address,
        "falhou",
        err instanceof Error ? err.message : "Erro desconhecido"
      );
    }
    const remaining = campaign.recipients.some(
      (r) => !r.sent && !r.failed && !r.skipped
    );
    if (!remaining) campaign.status = "completed";
    writeDb(db);
    return { processed: true };
  } catch (err) {
    console.error("Erro na fila:", err);
    return { processed: false, reason: "Erro interno ao processar fila." };
  } finally {
    processing = false;
  }
}

// --- Public Webhooks & One-Click Unsubscribe Routes ---

app.get("/webhooks/whatsapp", (req: Request, res: Response) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (!verifyToken) {
    res.status(503).send("Webhook WhatsApp não configurado.");
    return;
  }
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && typeof token === "string" && safeEqual(token, verifyToken)) {
    res.status(200).send(String(challenge || ""));
    return;
  }
  res.sendStatus(403);
});

app.post(
  "/webhooks/whatsapp",
  express.raw({ type: "application/json", limit: "1mb" }),
  (req: Request, res: Response) => {
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (!appSecret) {
      res.status(503).send("Webhook WhatsApp não configurado.");
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).send("Corpo JSON inválido.");
      return;
    }
    const signature = req.get("x-hub-signature-256") || "";
    const expected = `sha256=${crypto.createHmac("sha256", appSecret).update(req.body).digest("hex")}`;
    if (!safeEqual(signature, expected)) {
      res.sendStatus(401);
      return;
    }

    let payload: {
      entry?: Array<{
        changes?: Array<{
          value?: {
            messages?: Array<{
              from?: string;
              text?: { body?: string };
              button?: { text?: string };
              interactive?: {
                button_reply?: { title?: string };
                list_reply?: { title?: string };
              };
            }>;
          };
        }>;
      }>;
    };
    try {
      payload = JSON.parse(req.body.toString("utf8"));
    } catch {
      res.status(400).send("Corpo JSON inválido.");
      return;
    }
    const db = readDb();
    let changed = false;
    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        for (const message of change.value?.messages || []) {
          const text =
            message.text?.body ||
            message.button?.text ||
            message.interactive?.button_reply?.title ||
            message.interactive?.list_reply?.title;
          if (message.from && isOptOutRequest(text)) {
            changed =
              registerOptOut(db, "whatsapp", message.from, "whatsapp_webhook") || changed;
          }
        }
      }
    }
    if (changed) writeDb(db);
    res.sendStatus(200);
  }
);

app.post(
  "/webhooks/twilio/sms",
  express.urlencoded({ extended: false, limit: "32kb" }),
  (req: Request, res: Response) => {
    const { TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_URL } = process.env;
    if (!TWILIO_AUTH_TOKEN || !TWILIO_WEBHOOK_URL) {
      res.status(503).send("Webhook Twilio não configurado.");
      return;
    }
    if (!req.body || typeof req.body !== "object") {
      res.status(400).send("Corpo de formulário inválido.");
      return;
    }
    const signature = req.get("x-twilio-signature") || "";
    if (!twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, TWILIO_WEBHOOK_URL, req.body)) {
      res.sendStatus(401);
      return;
    }
    const db = readDb();
    const from = typeof req.body.From === "string" ? req.body.From : "";
    const bodyText = typeof req.body.Body === "string" ? req.body.Body : "";
    if (from && isOptOutRequest(bodyText) && registerOptOut(db, "sms", from, "twilio_webhook")) {
      writeDb(db);
    }
    res.type("text/xml").send("<Response></Response>");
  }
);

app.get("/unsubscribe/:token", (req: Request, res: Response) => {
  const token = String(req.params.token || "");
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    res.sendStatus(404);
    return;
  }
  res.set("Cache-Control", "no-store");
  res.type("html").send(`<!doctype html><html lang="pt"><meta charset="utf-8"><title>Cancelar comunicações</title>
    <body style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:24px;color:#0f172a;background:#f8fafc;">
    <main style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
      <h1 style="font-size:20px;margin:0 0 8px;">Cancelar comunicações</h1>
      <p style="font-size:14px;color:#475569;margin:0 0 20px;">Confirme para deixar de receber e-mails da Vigor Comercial Lda.</p>
      <form method="post" action="/unsubscribe/${token}">
        <input type="hidden" name="confirm" value="1">
        <button type="submit" style="background:#0f766e;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer;">Confirmar cancelamento</button>
      </form>
    </main></body></html>`);
});

app.post(
  "/unsubscribe/:token",
  express.urlencoded({ extended: false, limit: "8kb" }),
  (req: Request, res: Response) => {
    const tokenParam = String(req.params.token || "");
    if (!/^[A-Za-z0-9_-]{43}$/.test(tokenParam)) {
      res.sendStatus(404);
      return;
    }
    const body = (req.body || {}) as Record<string, string>;
    if (body.confirm !== "1" && body["List-Unsubscribe"] !== "One-Click") {
      res.status(400).send("Confirmação de cancelamento inválida.");
      return;
    }
    res.set("Cache-Control", "no-store");
    const tokenHash = crypto.createHash("sha256").update(tokenParam).digest("hex");
    const db = readDb();
    const token = db.optOutTokens.find((entry) => safeEqual(entry.tokenHash, tokenHash));
    if (!token) {
      res.sendStatus(404);
      return;
    }
    if (registerOptOut(db, "email", token.address, "email_unsubscribe")) {
      writeDb(db);
    }
    res
      .type("html")
      .send(
        '<!doctype html><html lang="pt"><meta charset="utf-8"><title>Cancelamento confirmado</title><body style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:24px;color:#0f172a;background:#f8fafc;"><main style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;"><p style="font-size:14px;margin:0;">O cancelamento foi registado. Não enviaremos mais e-mails para este endereço.</p></main></body></html>'
      );
  }
);

// --- API JSON & Auth Routes ---

app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "20mb" }));

function extractAuthenticatedUser(req: Request, db: DatabaseSchema): string | null {
  const authorization = req.headers.authorization || "";
  if (authorization.startsWith("Bearer ")) {
    const token = authorization.slice(7).trim();
    const verified = verifySessionToken(token);
    if (verified) return verified.username;
  }
  const basicMatch = authorization.match(/^Basic\s+([A-Za-z0-9+/]+={0,2})$/i);
  if (basicMatch) {
    const credentials = Buffer.from(basicMatch[1], "base64").toString("utf8");
    const separator = credentials.indexOf(":");
    if (separator !== -1) {
      const username = credentials.slice(0, separator);
      const password = credentials.slice(separator + 1);
      if (verifyAdminCredentials(username, password, db)) {
        return username;
      }
    }
  }
  return null;
}

app.get("/api/auth/session", (req: Request, res: Response) => {
  const db = readDb();
  const envConfigured = isEnvAuthConfigured();
  const requiresSetup = !envConfigured && !db.adminAuth;
  const user = extractAuthenticatedUser(req, db);
  res.json({
    authenticated: Boolean(user),
    user: user || undefined,
    requiresSetup,
    envConfigured,
  });
});

app.post("/api/auth/setup", (req: Request, res: Response) => {
  const db = readDb();
  if (isEnvAuthConfigured() || db.adminAuth) {
    res.status(409).json({
      error: "O acesso administrativo já foi configurado.",
    });
    return;
  }
  const { username, password } = (req.body || {}) as {
    username?: unknown;
    password?: unknown;
  };
  const cleanUser = typeof username === "string" ? username.trim() : "";
  const cleanPass = typeof password === "string" ? password : "";
  if (cleanUser.length < 3 || cleanUser.length > 64) {
    res.status(400).json({
      error: "O utilizador deve ter entre 3 e 64 caracteres.",
    });
    return;
  }
  if (cleanPass.length < 8 || cleanPass.length > 128) {
    res.status(400).json({
      error: "A palavra-passe deve ter pelo menos 8 caracteres.",
    });
    return;
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = hashPassword(cleanPass, salt);
  db.adminAuth = {
    username: cleanUser,
    passwordHash,
    salt,
    createdAt: new Date().toISOString(),
  };
  writeDb(db);
  const token = createSessionToken(cleanUser);
  res.status(201).json({
    token,
    user: cleanUser,
  });
});

app.post("/api/auth/login", (req: Request, res: Response) => {
  const db = readDb();
  if (!isEnvAuthConfigured() && !db.adminAuth) {
    res.status(400).json({
      error: "Configure primeiro as credenciais de administrador.",
    });
    return;
  }
  const { username, password } = (req.body || {}) as {
    username?: unknown;
    password?: unknown;
  };
  const cleanUser = typeof username === "string" ? username.trim() : "";
  const cleanPass = typeof password === "string" ? password : "";
  if (!cleanUser || !cleanPass || !verifyAdminCredentials(cleanUser, cleanPass, db)) {
    res.status(401).json({ error: "Utilizador ou palavra-passe inválidos." });
    return;
  }
  const token = createSessionToken(cleanUser);
  res.json({ token, user: cleanUser });
});

app.post("/api/auth/logout", (req: Request, res: Response) => {
  const authorization = req.headers.authorization || "";
  if (authorization.startsWith("Bearer ")) {
    revokedTokens.add(authorization.slice(7).trim());
  }
  res.json({ ok: true });
});

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const db = readDb();
  const user = extractAuthenticatedUser(req, db);
  if (user) {
    next();
    return;
  }
  res.status(401).json({ error: "Autenticação necessária." });
}

app.use("/api", requireAdminAuth);
registerContactRoutes(app, { toE164, dir: __dirname });

app.get("/api/status", (req: Request, res: Response) => {
  const db = readDb();
  const now = new Date();
  const openNow = withinBusinessHours(now, TZ);
  let nextOpenIso: string | null = null;
  try {
    nextOpenIso = openNow ? now.toISOString() : nextAllowedTime(now, TZ).toISOString();
  } catch {
    nextOpenIso = null;
  }
  res.json({
    company: "Vigor Comercial Lda",
    whatsapp: "+351 913 678 209",
    timeZone: TZ,
    isWithinBusinessHours: openNow,
    nextAllowedTime: nextOpenIso,
    hours: getHoursSummary(),
    campaigns: db.campaigns.length,
    pendingCampaigns: db.campaigns.filter((c) => c.status === "pending").length,
    optOutsCount: db.optOuts.length,
    logsCount: db.logs.length,
    providers: {
      whatsappConfigured: Boolean(
        process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID
      ),
      whatsappWebhookConfigured: Boolean(
        process.env.WHATSAPP_APP_SECRET && process.env.WHATSAPP_VERIFY_TOKEN
      ),
      smsConfigured: Boolean(
        process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_AUTH_TOKEN &&
          process.env.TWILIO_FROM_NUMBER
      ),
      smsWebhookConfigured: Boolean(
        process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WEBHOOK_URL
      ),
      emailConfigured: Boolean(
        process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
      ),
      publicBaseUrlConfigured: Boolean(process.env.PUBLIC_BASE_URL),
    },
  });
});

// --- Modelos do WhatsApp ---

// Lista os modelos (a Meta é a fonte da verdade) e atualiza a cópia local.
app.get("/api/templates", async (_req: Request, res: Response) => {
  try {
    res.json(withLabels(await refreshTemplateCache()));
  } catch (err) {
    res.status(502).json({
      error:
        err instanceof Error ? err.message : "Não foi possível listar os modelos.",
    });
  }
});

// Envia um texto novo para aprovação da Meta, com o nome escolhido pelo utilizador.
app.post("/api/templates", async (req: Request, res: Response) => {
  const { body, label, imageId } = (req.body || {}) as {
    body?: unknown;
    label?: unknown;
    imageId?: unknown;
  };
  const wantsImage = typeof imageId === "string" && imageId !== "";
  const text = typeof body === "string" ? body.trim() : "";
  const cleanLabel = typeof label === "string" ? label.trim() : "";
  if (!cleanLabel) {
    res.status(400).json({
      error: "Dê um nome ao modelo, por exemplo: Promoção de Natal.",
    });
    return;
  }
  if (cleanLabel.length > 60) {
    res.status(400).json({ error: "O nome do modelo tem no máximo 60 caracteres." });
    return;
  }
  if (!text) {
    res.status(400).json({ error: "Escreva o texto do modelo." });
    return;
  }
  if (text.length > 1024) {
    res.status(400).json({ error: "O texto do modelo tem no máximo 1024 caracteres." });
    return;
  }
  try {
    // Lista atual da Meta. Se falhar, usa a cópia local.
    let existing: TemplateInfo[];
    try {
      existing = await refreshTemplateCache();
    } catch {
      existing = readDb().templates || [];
    }

    // Já existe um modelo com exatamente este texto?
    // Com imagem, só conta como repetido um modelo igual que também tenha imagem.
    const duplicate = findSimilarTemplates(text, existing).find(
      (m) =>
        m.exact &&
        blocksNewTemplate(m.template.status) &&
        ((m.template as TemplateInfo).headerFormat === "IMAGE") === wantsImage
    );
    if (duplicate) {
      const labels = readDb().templateLabels || {};
      const duplicateLabel =
        labels[duplicate.template.name] ||
        prettifyTemplateName(duplicate.template.name);
      const statusPt =
        duplicate.template.status === "APPROVED"
          ? "aprovado"
          : duplicate.template.status === "PENDING"
            ? "em análise"
            : duplicate.template.status.toLowerCase();
      res.status(409).json({
        error: `Já existe um modelo com este texto: "${duplicateLabel}" (${statusPt}).`,
      });
      return;
    }

    const name = uniqueTemplateName(
      slugifyTemplateName(cleanLabel),
      existing.map((t) => t.name)
    );
    let created: Awaited<ReturnType<typeof createTemplate>>;
    if (wantsImage) {
      const image = readPendingImage(__dirname, String(imageId));
      if (!image) {
        res.status(400).json({
          error: "A imagem expirou ou é inválida. Escolha a imagem outra vez.",
        });
        return;
      }
      const handle = await uploadTemplateSample(
        image.buffer,
        image.mime,
        `modelo.${image.ext}`
      );
      created = await createTemplate(text, name, handle);
      saveTemplateImage(__dirname, name, image);
      removePendingImage(__dirname, String(imageId));
    } else {
      created = await createTemplate(text, name);
    }

    const db = readDb();
    db.templateLabels = { ...(db.templateLabels || {}), [name]: cleanLabel };
    writeDb(db);
    try {
      await refreshTemplateCache();
    } catch {
      // Se a atualização falhar, o modelo foi criado na mesma.
    }
    res.status(201).json({ ...created, label: cleanLabel });
  } catch (err) {
    res.status(502).json({
      error:
        err instanceof Error ? err.message : "Não foi possível criar o modelo.",
    });
  }
});

// Anexa a imagem a um modelo criado na Meta. O modelo já está aprovado; a imagem só segue em cada envio.
app.post("/api/templates/:name/image", async (req: Request, res: Response) => {
  const name = String(req.params.name);
  const body = (req.body || {}) as { imageId?: unknown };
  const imageId = typeof body.imageId === "string" ? body.imageId : "";
  if (!/^[a-z0-9_]{1,200}$/.test(name) || !imageId) {
    res.status(400).json({ error: "Pedido inválido." });
    return;
  }
  try {
    const templates = await refreshTemplateCache();
    const found = templates.find((t) => t.name === name);
    if (!found || found.headerFormat !== "IMAGE") {
      res.status(400).json({ error: "Este modelo não tem imagem no cabeçalho." });
      return;
    }
    const image = readPendingImage(__dirname, imageId);
    if (!image) {
      res.status(400).json({
        error: "A imagem expirou ou é inválida. Escolha a imagem outra vez.",
      });
      return;
    }
    saveTemplateImage(__dirname, name, image);
    removePendingImage(__dirname, imageId);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : "Não foi possível guardar a imagem.",
    });
  }
});

// Antes de criar uma campanha WhatsApp, confirma que o modelo está aprovado.
// Usa a cópia local se foi confirmada há pouco tempo; senão pergunta à Meta.
async function validateWhatsAppTemplate(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { channel, templateName, templateLang } = (req.body || {}) as {
      channel?: unknown;
      templateName?: unknown;
      templateLang?: unknown;
    };
    if (channel !== "whatsapp") {
      next();
      return;
    }
    const name = typeof templateName === "string" ? templateName.trim() : "";
    const lang = typeof templateLang === "string" ? templateLang.trim() : "";
    if (!name || !lang) {
      res.status(400).json({
        error: "Escolha um modelo aprovado para a campanha de WhatsApp.",
      });
      return;
    }
    if (hasFreshApprovedTemplate(readDb(), name, lang, TEMPLATE_CACHE_MS)) {
      next();
      return;
    }
    const templates = await refreshTemplateCache();
    const found = templates.find((t) => t.name === name && t.language === lang);
    if (!found || found.status !== "APPROVED") {
      res.status(400).json({
        error:
          "Este modelo já não está aprovado. Atualize a lista e escolha outro modelo.",
      });
      return;
    }
    next();
  } catch (err) {
    res.status(502).json({
      error:
        err instanceof Error
          ? err.message
          : "Não foi possível confirmar o modelo na Meta.",
    });
  }
}

app.get("/api/opt-outs", (req: Request, res: Response) => {
  const db = readDb();
  const channelFilter =
    typeof req.query.channel === "string" &&
    ["whatsapp", "sms", "email"].includes(req.query.channel)
      ? req.query.channel
      : null;
  const items = db.optOuts
    .filter((o) => !channelFilter || o.channel === channelFilter)
    .slice()
    .reverse();
  res.json(items);
});

app.post("/api/opt-outs", (req: Request, res: Response) => {
  const { channel, recipients } = (req.body || {}) as {
    channel?: unknown;
    recipients?: unknown;
  };
  if (channel !== "whatsapp" && channel !== "sms" && channel !== "email") {
    res.status(400).json({ error: "Selecione WhatsApp, SMS ou E-mail." });
    return;
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    res.status(400).json({ error: "Adicione pelo menos um contacto." });
    return;
  }
  if (recipients.length > 50000) {
    res.status(400).json({ error: "Máximo de 50000 contactos por pedido." });
    return;
  }

  const clean = recipients
    .map((r) =>
      String(
        typeof r === "string"
          ? r
          : r && typeof r === "object" && "address" in r
            ? (r as { address?: unknown }).address || ""
            : ""
      ).trim()
    )
    .filter(Boolean);
  if (!clean.length) {
    res.status(400).json({ error: "A lista de contactos está vazia." });
    return;
  }

  const db = readDb();
  let added = 0;
  for (const address of clean) {
    if (registerOptOut(db, channel, address, "admin")) added++;
  }
  writeDb(db);
  res.status(201).json({
    message: "Cancelamentos registados.",
    added,
    alreadyOptedOut: clean.length - added,
  });
});

app.delete("/api/opt-outs", (req: Request, res: Response) => {
  const { channel, normalizedAddress } = (req.body || {}) as {
    channel?: unknown;
    normalizedAddress?: unknown;
  };
  if (channel !== "whatsapp" && channel !== "sms" && channel !== "email") {
    res.status(400).json({ error: "Canal inválido." });
    return;
  }
  if (typeof normalizedAddress !== "string" || !normalizedAddress.trim()) {
    res.status(400).json({ error: "Endereço inválido." });
    return;
  }
  const db = readDb();
  const initialLength = db.optOuts.length;
  db.optOuts = db.optOuts.filter(
    (entry) =>
      !(entry.channel === channel && entry.normalizedAddress === normalizedAddress.trim())
  );
  if (db.optOuts.length === initialLength) {
    res.status(404).json({ error: "Registo de cancelamento não encontrado." });
    return;
  }
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/campaigns", validateWhatsAppTemplate, (req: Request, res: Response) => {
  const {
    channel,
    message,
    recipients,
    scheduledAt,
    subject,
    templateName,
    templateLang,
  } = (req.body || {}) as {
    channel?: unknown;
    message?: unknown;
    recipients?: unknown;
    scheduledAt?: unknown;
    subject?: unknown;
    templateName?: unknown;
    templateLang?: unknown;
  };
  if (channel !== "whatsapp" && channel !== "sms" && channel !== "email") {
    res.status(400).json({ error: "Selecione WhatsApp, SMS ou E-mail." });
    return;
  }
  if (typeof message !== "string" || !message.trim()) {
    res.status(400).json({ error: "Escreva a mensagem." });
    return;
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    res.status(400).json({ error: "Adicione pelo menos um destinatário." });
    return;
  }
  if (recipients.length > 50000) {
    res.status(400).json({ error: "Máximo de 50000 destinatários por campanha." });
    return;
  }
  const cleanRaw = recipients
    .map((r) => ({
      address: String(
        typeof r === "string"
          ? r
          : r && typeof r === "object" && "address" in r
            ? (r as { address?: unknown }).address || ""
            : ""
      ).trim(),
      sent: false,
      failed: false,
    }))
    .filter((r) => r.address);

  if (!cleanRaw.length) {
    res.status(400).json({ error: "A lista de destinatários está vazia." });
    return;
  }

  // WhatsApp e SMS: todos os números têm de ter indicativo e ficam no formato +258...
  let clean = cleanRaw;
  if (channel === "whatsapp" || channel === "sms") {
    const invalid: string[] = [];
    const fixed: typeof cleanRaw = [];
    const seenPhones = new Set<string>();
    for (const r of cleanRaw) {
      const result = toE164(r.address);
      if (!result.ok) {
        invalid.push(`${r.address} (${result.reason})`);
      } else if (!seenPhones.has(result.phone)) {
        seenPhones.add(result.phone);
        fixed.push({ ...r, address: result.phone });
      }
    }
    if (invalid.length > 0) {
      res.status(400).json({
        error: `${invalid.length} número(s) inválido(s). Primeiro: ${invalid[0]}${
          invalid.length > 1 ? ` — e mais ${invalid.length - 1}.` : ""
        }`,
      });
      return;
    }
    clean = fixed;
  }

  const db = readDb();
  const eligible = clean.filter((r) => !isOptedOut(db, channel as Channel, r.address));
  const excludedOptOutCount = clean.length - eligible.length;
  if (!eligible.length) {
    res.status(400).json({
      error: "Todos os contactos da lista cancelaram as comunicações neste canal.",
    });
    return;
  }

  const requested = scheduledAt ? new Date(String(scheduledAt)) : new Date();
  if (Number.isNaN(requested.getTime())) {
    res.status(400).json({ error: "Data de agendamento inválida." });
    return;
  }
  const firstSend = withinBusinessHours(requested, TZ)
    ? requested
    : nextAllowedTime(requested, TZ);
  const campaign: CampaignRecord = {
    id: `VIG-${Date.now()}`,
    channel,
    message: message.trim(),
    subject:
      typeof subject === "string" && subject.trim()
        ? subject.trim()
        : "Mensagem da Vigor Comercial Lda",
    recipients: eligible,
    scheduledAt: firstSend.toISOString(),
    status: "pending",
    createdAt: new Date().toISOString(),
    templateName:
      channel === "whatsapp" && typeof templateName === "string"
        ? templateName.trim()
        : undefined,
    templateLang:
      channel === "whatsapp" && typeof templateLang === "string"
        ? templateLang.trim()
        : undefined,
  };
  if (channel === "email") {
    const extras = (req.body || {}) as {
      emailImageId?: unknown;
      emailLayout?: unknown;
      emailTextAfter?: unknown;
    };
    const imageId = typeof extras.emailImageId === "string" ? extras.emailImageId : "";
    if (imageId) {
      const image = readPendingImage(__dirname, imageId);
      if (!image) {
        res.status(400).json({
          error: "A imagem expirou ou é inválida. Escolha a imagem outra vez.",
        });
        return;
      }
      if (image.buffer.length > 2 * 1024 * 1024) {
        res.status(400).json({ error: "A imagem do e-mail pode ter no máximo 2 MB." });
        return;
      }
      const layout =
        extras.emailLayout === "text-first" || extras.emailLayout === "text-image-text"
          ? extras.emailLayout
          : "image-first";
      const textAfter =
        layout === "text-image-text" && typeof extras.emailTextAfter === "string"
          ? extras.emailTextAfter.trim().slice(0, 1024)
          : "";
      saveCampaignImage(__dirname, campaign.id, image);
      removePendingImage(__dirname, imageId);
      Object.assign(campaign, { emailLayout: layout, emailTextAfter: textAfter });
    }
  }
  if (channel === "email") {
    const blocksInput = (req.body as { emailBlocks?: unknown } | undefined)?.emailBlocks;
    if (Array.isArray(blocksInput) && blocksInput.length > 0) {
      if (blocksInput.length > 20) {
        res.status(400).json({ error: "O e-mail tem demasiados blocos (máximo 20)." });
        return;
      }
      const stored: Array<
        { type: "text"; text: string } | { type: "image"; key: string; name?: string }
      > = [];
      const images: NonNullable<ReturnType<typeof readPendingImage>>[] = [];
      const pendingIds: string[] = [];
      let totalBytes = 0;
      for (const raw of blocksInput) {
        const block = (raw && typeof raw === "object" ? raw : {}) as {
          type?: unknown;
          text?: unknown;
          imageId?: unknown;
          name?: unknown;
        };
        if (block.type === "text") {
          const value =
            typeof block.text === "string" ? block.text.trim().slice(0, 2000) : "";
          if (value) stored.push({ type: "text", text: value });
        } else if (block.type === "image" && typeof block.imageId === "string") {
          if (images.length >= 6) {
            res.status(400).json({ error: "O e-mail pode ter no máximo 6 imagens." });
            return;
          }
          const image = readPendingImage(__dirname, block.imageId);
          if (!image) {
            res.status(400).json({
              error: "Uma imagem expirou ou é inválida. Escolha as imagens outra vez.",
            });
            return;
          }
          if (image.buffer.length > 2 * 1024 * 1024) {
            res.status(400).json({ error: "Cada imagem do e-mail pode ter no máximo 2 MB." });
            return;
          }
          totalBytes += image.buffer.length;
          const imageName =
            typeof block.name === "string"
              ? block.name.replace(/[\u0000-\u001f]/g, "").slice(0, 100)
              : "";
          stored.push({
            type: "image",
            key: `i${images.length}`,
            ...(imageName ? { name: imageName } : {}),
          });
          images.push(image);
          pendingIds.push(block.imageId);
        }
      }
      if (totalBytes > 4 * 1024 * 1024) {
        res.status(400).json({
          error: "As imagens do e-mail podem ter no máximo 4 MB no total.",
        });
        return;
      }
      images.forEach((image, i) =>
        saveCampaignImage(__dirname, `${campaign.id}-i${i}`, image)
      );
      pendingIds.forEach((id) => removePendingImage(__dirname, id));
      Object.assign(campaign, { emailBlocks: stored });
    }
  }
  if (channel === "whatsapp") {
    const tpl = (db.templates || []).find(
      (t) => t.name === campaign.templateName && t.language === campaign.templateLang
    );
    const raw = (req.body || {}) as {
      templateParams?: { body?: unknown; buttons?: unknown };
    };
    const input: { body?: unknown; buttons?: unknown } = raw.templateParams || {};
    const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
    const bodyVals = Array.isArray(input.body) ? input.body.map(clean) : [];
    const btnVals = (
      input.buttons && typeof input.buttons === "object" ? input.buttons : {}
    ) as Record<string, unknown>;
    const names = tpl?.bodyVariables || [];
    const urlBtns = (tpl?.buttons || [])
      .map((b, index) => ({ b, index }))
      .filter((x) => x.b.urlVariable);
    if (
      names.some((_, i) => !bodyVals[i]) ||
      urlBtns.some((x) => !clean(btnVals[x.index]))
    ) {
      res.status(400).json({ error: "Preencha todas as variáveis do modelo." });
      return;
    }
    if (names.length || urlBtns.length) {
      campaign.templateParams = {
        body: names.map((name, i) => ({ name, value: bodyVals[i] })),
        buttons: urlBtns.map((x) => ({
          index: x.index,
          value: clean(btnVals[x.index]),
        })),
      };
    }
  }
  db.campaigns.push(campaign);
  writeDb(db);
  res.status(201).json({
    message:
      "Campanha criada. O envio respeitará automaticamente o horário de atendimento.",
    campaign: {
      id: campaign.id,
      channel,
      status: campaign.status,
      scheduledAt: campaign.scheduledAt,
      total: eligible.length,
      excludedOptOutCount,
    },
  });
});

app.get("/api/campaigns", (req: Request, res: Response) => {
  const db = readDb();
  res.json(
    db.campaigns
      .map((c) => ({
        id: c.id,
        channel: c.channel,
        subject: c.subject,
        message: c.message,
        status: c.status,
        scheduledAt: c.scheduledAt,
        createdAt: c.createdAt,
        total: c.recipients.length,
        sent: c.recipients.filter((r) => r.sent).length,
        failed: c.recipients.filter((r) => r.failed).length,
        skipped: c.recipients.filter((r) => r.skipped).length,
      }))
      .reverse()
  );
});

app.get("/api/campaigns/:id", (req: Request, res: Response) => {
  const db = readDb();
  const campaign = db.campaigns.find((c) => c.id === req.params.id);
  if (!campaign) {
    res.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const extra = campaign as typeof campaign & {
    emailImageKey?: unknown;
    emailBlocks?: unknown;
  };
  const legacyEmailImage =
    campaign.channel === "email" && !Array.isArray(extra.emailBlocks)
      ? extra.emailImageKey === "birthday"
        ? readBirthdayImage(__dirname) !== null
        : readCampaignImage(__dirname, campaign.id) !== null
      : false;
  res.json({
    ...campaign,
    legacyEmailImage,
    templateHasImage:
      campaign.channel === "whatsapp" && campaign.templateName
        ? hasTemplateImage(__dirname, campaign.templateName)
        : false,
  });
});

app.post("/api/campaigns/:id/cancel", (req: Request, res: Response) => {
  const db = readDb();
  const campaign = db.campaigns.find((c) => c.id === req.params.id);
  if (!campaign) {
    res.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  if (campaign.status !== "pending") {
    res.status(400).json({ error: "Apenas campanhas pendentes podem ser canceladas." });
    return;
  }
  campaign.status = "cancelled";
  writeDb(db);
  res.json({ ok: true, id: campaign.id, status: campaign.status });
});

app.post("/api/queue/process", async (_req: Request, res: Response) => {
  const result = await processQueue();
  res.json(result);
});

app.get("/api/logs", (_req: Request, res: Response) => {
  res.json(readDb().logs.slice(-200).reverse());
});

async function startServer(): Promise<void> {
  const birthdayDeps = { dir: __dirname, tz: TZ, readDb, writeDb, toE164 };
  registerBirthdayRoutes(app, birthdayDeps);
  registerTemplateImageRoutes(app, { dir: __dirname });
  const distDir = path.join(__dirname, "dist");
  const isProd =
    (process.env.NODE_ENV === "production" ||
      process.argv.includes("--production")) &&
    fs.existsSync(distDir);

  if (isProd) {
    app.use(express.static(distDir));
    app.get("/{*splat}", (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  setInterval(() => {
    void processQueue();
  }, 30 * 1000);

  startBirthdayJob(birthdayDeps);

  app.listen(PORT, "0.0.0.0", () => {
    console.log(
      `Vigor Messaging ativo em http://localhost:${PORT} | Fuso: ${TZ}`
    );
  });
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  void startServer();
}

export { app, normalizeAddress, isOptedOut, isOptOutRequest, registerOptOut };
