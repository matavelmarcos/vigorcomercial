import "dotenv/config";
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
} from "./src/lib/messagingRules.ts";
import type {
  Channel,
  CampaignRecord,
  DatabaseSchema,
  LogStatus,
} from "./src/lib/messagingRules.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const TZ = process.env.TIME_ZONE || "Africa/Maputo";
const DB_FILE = path.join(__dirname, "data.json");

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
    };
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return { campaigns: [], logs: [], optOuts: [], optOutTokens: [] };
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

async function sendWhatsApp(to: string, body: string): Promise<unknown> {
  const {
    WHATSAPP_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_API_VERSION = "v25.0",
    WHATSAPP_TEMPLATE_NAME = "hello_world",
    WHATSAPP_TEMPLATE_LANG = "en_US",
    WHATSAPP_TEMPLATE_USES_TEXT,
  } = process.env;
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error("Configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID.");
  }
  const template: Record<string, unknown> = {
    name: WHATSAPP_TEMPLATE_NAME,
    language: { code: WHATSAPP_TEMPLATE_LANG },
  };
  if (String(WHATSAPP_TEMPLATE_USES_TEXT).toLowerCase() === "true") {
    template.components = [
      { type: "body", parameters: [{ type: "text", text: body }] },
    ];
  }
  const response = await fetch(
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizePhone(to).replace("+", ""),
        type: "template",
        template,
      }),
    }
  );
  const data = (await response.json()) as { error?: { message?: string } };
  console.log("WhatsApp resposta:", JSON.stringify(data));
  if (!response.ok) {
    throw new Error(data.error?.message || "Falha no envio WhatsApp.");
  }
  return data;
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
  db: DatabaseSchema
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
  return transporter.sendMail({
    from: EMAIL_FROM || SMTP_USER,
    to,
    subject,
    text: `${body}\n\nPara deixar de receber estes e-mails, confirme o cancelamento aqui:\n${unsubscribeUrl}`,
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
    return sendWhatsApp(recipientAddress, campaign.message);
  }
  if (campaign.channel === "sms") {
    return sendSms(recipientAddress, campaign.message);
  }
  if (campaign.channel === "email") {
    return sendEmail(recipientAddress, campaign.message, campaign.subject, db);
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
app.use(express.json({ limit: "2mb" }));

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
    hours: { weekdays: "08:00–19:00", saturday: "09:30–19:00", sunday: "Fechado" },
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
  if (recipients.length > 5000) {
    res.status(400).json({ error: "Máximo de 5000 contactos por pedido." });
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

app.post("/api/campaigns", (req: Request, res: Response) => {
  const { channel, message, recipients, scheduledAt, subject } = (req.body || {}) as {
    channel?: unknown;
    message?: unknown;
    recipients?: unknown;
    scheduledAt?: unknown;
    subject?: unknown;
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
  if (recipients.length > 5000) {
    res.status(400).json({ error: "Máximo de 5000 destinatários por campanha." });
    return;
  }
  const clean = recipients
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

  if (!clean.length) {
    res.status(400).json({ error: "A lista de destinatários está vazia." });
    return;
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
  };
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
  res.json(campaign);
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
