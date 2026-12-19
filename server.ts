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
  getTemplateImageFile,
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
  getHoursTable,
  getDefaultHoursTable,
  parseHoursTable,
  setBusinessHours,
  formatResumeTime,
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
      templateNotify: normalizeTemplateNotify(db.templateNotify),
      businessHours: parseHoursTable(db.businessHours) || undefined,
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
  let headerImageId: string | undefined;
  let headerImageLink: string | undefined;
  try {
    headerImageId = await getHeaderImageId(__dirname, templateName);
  } catch (err) {
    // A Meta recusou o envio da imagem: usamos uma ligação pública como alternativa.
    headerImageLink = publicTemplateImageUrl(templateName) || undefined;
    if (!headerImageLink) throw err;
    console.error(
      "Envio da imagem para a Meta falhou (" +
        (err instanceof Error ? err.message : String(err)) +
        "). A usar ligação pública: " +
        headerImageLink
    );
  }
  if (!headerImageId && !headerImageLink) {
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
      ...(headerImageLink ? { headerImageLink } : {}),
      bodyParams: params?.body,
      urlButtons: params?.buttons,
    }
  );
}

type TemplateNotifySettings = NonNullable<DatabaseSchema["templateNotify"]>;

function normalizeTemplateNotify(value: unknown): TemplateNotifySettings {
  const v = (value && typeof value === "object" ? value : {}) as Partial<TemplateNotifySettings>;
  const emails = Array.isArray(v.emails)
    ? v.emails.filter((e): e is string => typeof e === "string")
    : [];
  const notified =
    v.notified && typeof v.notified === "object" && !Array.isArray(v.notified)
      ? v.notified
      : undefined;
  return { enabled: v.enabled === true, emails, notified };
}

function parseNotifyEmails(raw: unknown): { emails: string[]; invalid: string[] } {
  const parts = Array.isArray(raw)
    ? raw.map((x) => String(x))
    : typeof raw === "string"
      ? raw.split(/[\s,;]+/)
      : [];
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    const email = part.trim().toLowerCase();
    if (!email) continue;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalid.push(part.trim());
    else if (!emails.includes(email)) emails.push(email);
  }
  return { emails, invalid };
}

async function sendTemplateNotificationEmail(
  to: string[],
  changes: TemplateInfo[],
  labels: Record<string, string>,
  isTest: boolean = false
): Promise<void> {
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
  const word = (status: string) => (status === "APPROVED" ? "aprovado" : "rejeitado");
  const nameOf = (t: TemplateInfo) => labels[t.name] || prettifyTemplateName(t.name);
  const only = changes.length === 1 ? changes[0] : undefined;
  const subject =
    (isTest ? "[Teste] " : "") +
    (only
      ? `Modelo do WhatsApp ${word(only.status)}: ${nameOf(only)}`
      : `${changes.length} modelos do WhatsApp atualizados`);
  const lines = changes.map(
    (t) => `- ${nameOf(t)} (${t.name}, ${t.language}): ${word(t.status)}`
  );
  const link =
    "https://business.facebook.com/latest/whatsapp_manager/message_templates?asset_id=" +
    encodeURIComponent(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "");
  const text = [
    isTest
      ? "Este é um e-mail de teste. Os avisos estão a funcionar."
      : "A Meta atualizou o estado de modelos do WhatsApp:",
    "",
    ...lines,
    "",
    "Ver no WhatsApp Manager:",
    link,
  ].join("\n");
  await transporter.sendMail({
    from: EMAIL_FROM || SMTP_USER,
    to: to.join(", "),
    subject,
    text,
  });
}

let templateNotifyBusy = false;

// Compara o estado dos modelos com o último aviso e envia e-mail se algum foi aprovado/rejeitado.
async function notifyTemplateChanges(templates: TemplateInfo[]): Promise<void> {
  if (templateNotifyBusy || templates.length === 0) return;
  templateNotifyBusy = true;
  try {
    const db = readDb();
    const settings = normalizeTemplateNotify(db.templateNotify);
    const decided = new Map<string, TemplateInfo>();
    for (const t of templates) {
      if (t.status === "APPROVED" || t.status === "REJECTED") {
        decided.set(`${t.name}|${t.language}`, t);
      }
    }
    const notified: Record<string, string> = { ...(settings.notified || {}) };
    const changes: Array<[string, TemplateInfo]> = [];
    for (const [key, t] of decided) {
      if (notified[key] !== t.status) changes.push([key, t]);
    }
    const alreadySeeded = Boolean(settings.notified);
    let handled = true;
    if (alreadySeeded && settings.enabled && settings.emails.length > 0 && changes.length > 0) {
      try {
        await sendTemplateNotificationEmail(
          settings.emails,
          changes.map(([, t]) => t),
          db.templateLabels || {}
        );
      } catch (err) {
        handled = false;
        console.error(
          "Aviso por e-mail dos modelos falhou:",
          err instanceof Error ? err.message : err
        );
      }
    }
    if (handled) {
      for (const [key, t] of changes) notified[key] = t.status;
    }
    for (const key of Object.keys(notified)) {
      if (!decided.has(key)) delete notified[key];
    }
    const fresh = readDb();
    fresh.templateNotify = { ...normalizeTemplateNotify(fresh.templateNotify), notified };
    writeDb(fresh);
  } finally {
    templateNotifyBusy = false;
  }
}

async function checkTemplatesInBackground(): Promise<void> {
  if (!process.env.WHATSAPP_BUSINESS_ACCOUNT_ID) return;
  try {
    await refreshTemplateCache();
  } catch (err) {
    console.error(
      "Verificação automática dos modelos falhou:",
      err instanceof Error ? err.message : err
    );
  }
}

// Pergunta à Meta pela lista de modelos e guarda a cópia local.
async function refreshTemplateCache(): Promise<TemplateInfo[]> {
  const templates = await refreshTemplateCacheCore();
  void notifyTemplateChanges(templates).catch((err) =>
    console.error("Aviso dos modelos falhou:", err instanceof Error ? err.message : err)
  );
  return templates;
}

async function refreshTemplateCacheCore(): Promise<TemplateInfo[]> {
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
type QueueResult = { processed: boolean; reason?: string };

// Cada canal tem a sua própria fila e o seu próprio ritmo. Assim, uma campanha longa de
// WhatsApp não atrasa uma campanha curta de e-mail. Dentro do mesmo canal, a ordem de
// criação mantém-se.
const QUEUE_CHANNELS: Channel[] = ["whatsapp", "email", "sms"];
const laneCheckedAt: Record<string, number> = {};

// Segundos entre dois envios do mesmo canal. Pode mudar no .env (mínimo 5 segundos).
function intervalSeconds(channel: Channel): number {
  const fromEnv = (name: string, fallback: number): number => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 5 ? value : fallback;
  };
  if (channel === "whatsapp") return fromEnv("SEND_INTERVAL_WHATSAPP_SECONDS", 11);
  if (channel === "email") return fromEnv("SEND_INTERVAL_EMAIL_SECONDS", 15);
  return fromEnv("SEND_INTERVAL_SMS_SECONDS", 30);
}

// Campanhas marcadas com priority (por exemplo envios de teste) passam à frente e ignoram o horário.
function isUrgent(campaign: CampaignRecord): boolean {
  return (campaign as CampaignRecord & { priority?: boolean }).priority === true;
}

// Campanhas de parabéns passam à frente das outras (mas respeitam o horário)
// e podem usar as vagas diárias reservadas.
function isBirthday(campaign: CampaignRecord): boolean {
  return (campaign as CampaignRecord & { birthday?: boolean }).birthday === true;
}

// ---------- Limite diário do WhatsApp ----------
// A Meta limita quantas pessoas diferentes podem receber mensagens iniciadas pela empresa
// em 24 horas seguidas. O app conta os envios das últimas 24 horas e, ao chegar ao limite,
// deixa a campanha em espera: retoma sozinho à medida que os envios mais antigos saem da janela.
const USAGE_FILE = path.join(__dirname, "whatsapp-usage.json");
const USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
type UsageEntry = { a: string; t: number };
let usageCache: UsageEntry[] | null = null;
let limitCache: { value: number; at: number } | null = null;
let limitWarnedAt = 0;

// Primeira vez: trata os envios WhatsApp já feitos (campanhas recentes) como feitos agora.
// É a opção prudente: no pior caso, espera-se até 24 horas.
function seedUsageFromCampaigns(): UsageEntry[] {
  const now = Date.now();
  const entries: UsageEntry[] = [];
  const seen = new Set<string>();
  for (const c of readDb().campaigns) {
    if (c.channel !== "whatsapp") continue;
    const recent = c.status === "pending" || now - Date.parse(c.createdAt) < 2 * USAGE_WINDOW_MS;
    if (!recent) continue;
    for (const r of c.recipients) {
      if (r.sent && !seen.has(r.address)) {
        seen.add(r.address);
        entries.push({ a: r.address, t: now });
      }
    }
  }
  return entries;
}

function saveUsage(): void {
  const cutoff = Date.now() - USAGE_WINDOW_MS - 60 * 60 * 1000;
  usageCache = (usageCache ?? []).filter((e) => e.t >= cutoff);
  const tmp = `${USAGE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sends: usageCache }), { mode: 0o600 });
  fs.renameSync(tmp, USAGE_FILE);
}

function readUsage(): UsageEntry[] {
  if (usageCache) return usageCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(USAGE_FILE, "utf8")) as { sends?: UsageEntry[] };
    usageCache = Array.isArray(parsed.sends)
      ? parsed.sends.filter((e) => e && typeof e.a === "string" && typeof e.t === "number")
      : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    usageCache = seedUsageFromCampaigns();
    saveUsage();
  }
  return usageCache;
}

function usedLast24h(): Set<string> {
  const since = Date.now() - USAGE_WINDOW_MS;
  return new Set(readUsage().filter((e) => e.t >= since).map((e) => e.a));
}

function recordWhatsappSend(address: string): void {
  readUsage().push({ a: address, t: Date.now() });
  saveUsage();
}

// Vagas diárias reservadas aos parabéns: as campanhas normais não as usam.
// WHATSAPP_BIRTHDAY_RESERVE no .env muda o valor (0 desliga a reserva).
function birthdayReserve(budget: number): number {
  if (!Number.isFinite(budget)) return 0;
  const wanted = Number(process.env.WHATSAPP_BIRTHDAY_RESERVE ?? 20);
  const reserve = Number.isFinite(wanted) && wanted >= 0 ? Math.floor(wanted) : 20;
  return Math.min(reserve, Math.floor(budget / 2));
}

// Quando abre a vaga número "needed": cada pessoa conta até 24 h depois do seu último envio.
function slotFreeAt(needed: number): number | null {
  const since = Date.now() - USAGE_WINDOW_MS;
  const last = new Map<string, number>();
  for (const e of readUsage()) {
    if (e.t >= since && e.t > (last.get(e.a) ?? 0)) last.set(e.a, e.t);
  }
  const expiries = Array.from(last.values()).sort((a, b) => a - b);
  const index = Math.floor(needed) - 1;
  if (index < 0 || index >= expiries.length) return null;
  return expiries[index] + USAGE_WINDOW_MS;
}

// Se a vaga abrir fora do horário de atendimento, o envio só retoma na abertura seguinte.
function effectiveResume(ms: number): number {
  const at = new Date(ms);
  if (withinBusinessHours(at, TZ)) return ms;
  try {
    return nextAllowedTime(at, TZ).getTime();
  } catch {
    return ms;
  }
}

async function whatsappLimitInfo() {
  const budget = await whatsappDailyBudget();
  const used = usedLast24h().size;
  const reserve = birthdayReserve(budget);
  const allowed = budget - reserve;
  const blocked = Number.isFinite(allowed) && used >= allowed;
  let resumesAt: string | null = null;
  if (blocked) {
    const free = slotFreeAt(used - allowed + 1);
    if (free !== null) resumesAt = new Date(effectiveResume(free)).toISOString();
  }
  return {
    budget: Number.isFinite(budget) ? budget : null,
    allowed: Number.isFinite(allowed) ? allowed : null,
    used,
    remaining: Number.isFinite(allowed) ? Math.max(0, allowed - used) : null,
    reserve,
    blocked,
    resumesAt,
  };
}

function tierToNumber(tier: unknown): number {
  if (tier === "TIER_UNLIMITED") return Infinity;
  const match = /^TIER_(\d+)(K)?$/.exec(String(tier));
  if (match) return Number(match[1]) * (match[2] ? 1000 : 1);
  return 250; // nível desconhecido: assume o mais baixo
}

// Quantas pessoas diferentes podem receber mensagem em 24 horas.
// WHATSAPP_DAILY_LIMIT no .env fixa o valor; senão pergunta à Meta (de 30 em 30 minutos)
// e usa 95% do nível, para deixar margem.
async function whatsappDailyBudget(): Promise<number> {
  const override = Number(process.env.WHATSAPP_DAILY_LIMIT);
  if (Number.isFinite(override) && override > 0) return override;
  if (limitCache && Date.now() - limitCache.at < 30 * 60 * 1000) return limitCache.value;
  let value = limitCache?.value ?? Math.floor(250 * 0.95);
  try {
    const { WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID } = process.env;
    if (WHATSAPP_TOKEN && WHATSAPP_PHONE_NUMBER_ID) {
      const version = process.env.WHATSAPP_API_VERSION || "v25.0";
      const response = await fetch(
        `https://graph.facebook.com/${version}/${WHATSAPP_PHONE_NUMBER_ID}?fields=messaging_limit_tier`,
        { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } }
      );
      const data = (await response.json()) as { messaging_limit_tier?: string };
      if (response.ok && data.messaging_limit_tier) {
        const tier = tierToNumber(data.messaging_limit_tier);
        value = Number.isFinite(tier) ? Math.max(1, Math.floor(tier * 0.95)) : Infinity;
      }
    }
  } catch {
    // Sem resposta da Meta: mantém o último valor conhecido (ou o nível mais baixo).
  }
  limitCache = { value, at: Date.now() };
  return value;
}

// Envia o próximo destinatário da primeira campanha pendente de um canal.
async function processLane(channel: Channel): Promise<QueueResult> {
  const db = readDb();
  const now = new Date();
  const due = db.campaigns.filter(
    (c) => c.channel === channel && c.status === "pending" && new Date(c.scheduledAt) <= now
  );
  if (due.length === 0) return { processed: false, reason: "Sem campanhas pendentes." };
  const open = withinBusinessHours(now, TZ);
  const campaign =
    due.find(isUrgent) ??
    (open ? due.find(isBirthday) : undefined) ??
    (open ? due[0] : undefined);
  if (!campaign) return { processed: false, reason: "Fora do horário comercial." };

  const nextRecipient = () =>
    campaign.recipients.find((r) => !r.sent && !r.failed && !r.skipped);
  let recipient = nextRecipient();
  let skippedAny = false;
  // Quem cancelou as comunicações é ignorado já, sem esperar pelo intervalo seguinte.
  while (recipient && isOptedOut(db, campaign.channel, recipient.address)) {
    recipient.skipped = true;
    appendLog(db, campaign.id, recipient.address, "ignorado_opt_out");
    skippedAny = true;
    recipient = nextRecipient();
  }
  if (!recipient) {
    campaign.status = "completed";
    writeDb(db);
    return skippedAny ? { processed: true } : { processed: false, reason: "Campanha concluída." };
  }

  if (channel === "whatsapp") {
    const budget = await whatsappDailyBudget();
    const used = usedLast24h();
    const allowed = isBirthday(campaign) ? budget : budget - birthdayReserve(budget);
    if (!used.has(recipient.address) && used.size >= allowed) {
      const free = slotFreeAt(used.size - allowed + 1);
      const resume =
        free !== null ? ` Retoma ${formatResumeTime(effectiveResume(free), TZ)}.` : "";
      if (Date.now() - limitWarnedAt > 30 * 60 * 1000) {
        limitWarnedAt = Date.now();
        console.log(
          `WhatsApp: limite diário atingido (${used.size}/${allowed}). A campanha fica em espera.${resume}`
        );
      }
      return {
        processed: false,
        reason: `Limite diário do WhatsApp atingido (${used.size}/${allowed}).${resume}`,
      };
    }
  }

  try {
    const result = (await deliver(campaign, recipient.address, db)) as
      | { messages?: Array<{ message_status?: string }> }
      | null
      | undefined;
    recipient.sent = true;
    if (channel === "whatsapp") {
      try {
        recordWhatsappSend(recipient.address);
      } catch (error) {
        console.error("Não foi possível registar o envio no contador diário:", error);
      }
    }
    const held = result?.messages?.some(
      (m) => m.message_status === "held_for_quality_assessment"
    );
    appendLog(
      db,
      campaign.id,
      recipient.address,
      "enviado",
      held
        ? "Aceite pela Meta, mas retida para avaliação de qualidade do modelo. Pode demorar a chegar."
        : ""
    );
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
  if (!nextRecipient()) campaign.status = "completed";
  writeDb(db);
  return { processed: true };
}

// Quando nada sai, mostra o motivo mais útil (o horário diz mais do que "sem campanhas").
function rank(reason: string | undefined): number {
  if (reason === "Fora do horário comercial.") return 3;
  if (reason === "Campanha concluída.") return 2;
  if (reason === "Sem campanhas pendentes.") return 1;
  return reason ? 4 : 0;
}

// force = true (botão "Processar ciclo"): um envio por canal, já.
// force = false (temporizador): cada canal só avança quando o seu intervalo passou.
async function processQueue(force: boolean = true): Promise<QueueResult> {
  if (processing) return { processed: false, reason: "Fila já em processamento." };
  processing = true;
  try {
    let processed = false;
    let reason: string | undefined;
    for (const channel of QUEUE_CHANNELS) {
      const nowMs = Date.now();
      if (!force && nowMs - (laneCheckedAt[channel] ?? 0) < intervalSeconds(channel) * 1000) {
        continue;
      }
      laneCheckedAt[channel] = nowMs;
      try {
        const result = await processLane(channel);
        if (result.processed) processed = true;
        else if (rank(result.reason) > rank(reason)) reason = result.reason;
      } catch (err) {
        console.error("Erro na fila:", err);
        reason = "Erro interno ao processar fila.";
      }
    }
    return processed ? { processed: true } : { processed: false, reason };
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
    try {
      const raw = JSON.parse(req.body.toString("utf8")) as {
        entry?: Array<{
          changes?: Array<{ value?: { statuses?: Array<Record<string, unknown>> } }>;
        }>;
      };
      for (const e of raw.entry || []) {
        for (const c of e.changes || []) {
          for (const st of c.value?.statuses || []) {
            console.log(
              "WhatsApp estado:",
              st.status,
              st.id,
              st.errors ? JSON.stringify(st.errors) : ""
            );
          }
        }
      }
    } catch {
      // só para diagnóstico
    }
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

// --- Área de manutenção (/maintenance): login próprio, separado do login do cliente ---
const MAINT_TTL_MS = 2 * 60 * 60 * 1000;
const MAINT_WINDOW_MS = 15 * 60 * 1000;
const MAINT_MAX_FAILURES = 5;
const maintRevoked = new Set<string>();
const maintFailures = new Map<string, { count: number; first: number }>();
const MAINT_AUDIT_FILE = path.join(__dirname, "maintenance-audit.log");

function maintSecret(): string {
  return getSessionSecret() + ":maintenance";
}

function maintClientIp(req: Request): string {
  const forwarded = req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (first ? String(first).split(",")[0].trim() : req.ip) || "unknown";
}

function maintAudit(user: string, event: string, req?: Request): void {
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      user,
      event,
      ip: req ? maintClientIp(req) : undefined,
    });
    fs.appendFileSync(MAINT_AUDIT_FILE, line + "\n");
  } catch {
    // o registo nunca deve impedir a manutenção
  }
}

function createMaintToken(username: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: username,
      scope: "maintenance",
      exp: Date.now() + MAINT_TTL_MS,
      jti: crypto.randomBytes(12).toString("hex"),
    })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", maintSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyMaintToken(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 2 || maintRevoked.has(token)) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", maintSecret()).update(payload).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: string;
      scope?: string;
      exp?: number;
    };
    if (
      parsed.scope !== "maintenance" ||
      !parsed.sub ||
      typeof parsed.exp !== "number" ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return parsed.sub;
  } catch {
    return null;
  }
}

function requireMaintAuth(req: Request, res: Response, next: NextFunction): void {
  const authorization = req.headers.authorization || "";
  const user = authorization.startsWith("Bearer ")
    ? verifyMaintToken(authorization.slice(7).trim())
    : null;
  if (!user) {
    res.status(401).json({ error: "Autenticação de manutenção necessária." });
    return;
  }
  res.locals.maintUser = user;
  next();
}

app.post("/maintenance-api/login", async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const maintUser = (process.env.MAINTENANCE_USER || "").trim();
  const maintPass = process.env.MAINTENANCE_PASSWORD || "";
  if (!maintUser || !maintPass) {
    res.status(503).json({ error: "A área de manutenção não está configurada no servidor." });
    return;
  }
  const ip = maintClientIp(req);
  const now = Date.now();
  const entry = maintFailures.get(ip);
  const active = entry && now - entry.first < MAINT_WINDOW_MS ? entry : undefined;
  if (active && active.count >= MAINT_MAX_FAILURES) {
    res.status(429).json({ error: "Demasiadas tentativas. Aguarde 15 minutos." });
    return;
  }
  const body = (req.body || {}) as { username?: unknown; password?: unknown };
  const cleanUser = typeof body.username === "string" ? body.username.trim() : "";
  const cleanPass = typeof body.password === "string" ? body.password : "";
  const ok =
    Boolean(cleanUser) &&
    Boolean(cleanPass) &&
    safeEqual(cleanUser, maintUser) &&
    safeEqual(cleanPass, maintPass);
  if (!ok) {
    const fresh = active || { count: 0, first: now };
    fresh.count += 1;
    maintFailures.set(ip, fresh);
    maintAudit(cleanUser || "?", "login_falhou", req);
    await new Promise<void>((resolve) => setTimeout(resolve, 600));
    res.status(401).json({ error: "Utilizador ou palavra-passe inválidos." });
    return;
  }
  maintFailures.delete(ip);
  maintAudit(maintUser, "login", req);
  res.json({ token: createMaintToken(maintUser), user: maintUser });
});

app.post("/maintenance-api/logout", requireMaintAuth, (req: Request, res: Response) => {
  const authorization = req.headers.authorization || "";
  maintRevoked.add(authorization.slice(7).trim());
  maintAudit(String(res.locals.maintUser || "?"), "logout", req);
  res.json({ ok: true });
});

app.get("/maintenance-api/health", requireMaintAuth, (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const db = readDb();
  let dataFileBytes = 0;
  try {
    dataFileBytes = fs.statSync(DB_FILE).size;
  } catch {
    dataFileBytes = 0;
  }
  let disk: { totalBytes: number; freeBytes: number } | null = null;
  try {
    const fsx = fs as unknown as {
      statfsSync?: (p: string) => { bsize: number; blocks: number; bavail: number };
    };
    if (typeof fsx.statfsSync === "function") {
      const s = fsx.statfsSync(__dirname);
      disk = { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
    }
  } catch {
    disk = null;
  }
  const backups: { count: number; latest: string | null } = { count: 0, latest: null };
  try {
    const dir = path.join(__dirname, "backups");
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("data-") && f.endsWith(".json"));
    backups.count = files.length;
    const newest = files
      .map((f) => fs.statSync(path.join(dir, f)).mtimeMs)
      .sort((a, b) => b - a)[0];
    backups.latest = newest ? new Date(newest).toISOString() : null;
  } catch {
    // sem pasta de cópias de segurança
  }
  const notify = normalizeTemplateNotify(db.templateNotify);
  res.json({
    now: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    memoryRssBytes: process.memoryUsage().rss,
    nodeVersion: process.version,
    mode:
      process.env.NODE_ENV === "production" || process.argv.includes("--production")
        ? "production"
        : "development",
    timeZone: TZ,
    wabaId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || null,
    apiVersion: process.env.WHATSAPP_API_VERSION || "v25.0",
    publicBaseUrl: process.env.PUBLIC_BASE_URL || null,
    data: {
      fileBytes: dataFileBytes,
      campaigns: db.campaigns.length,
      pendingCampaigns: db.campaigns.filter((c) => c.status === "pending").length,
      logs: db.logs.length,
      optOuts: db.optOuts.length,
    },
    disk,
    backups,
    notify: { enabled: notify.enabled, emails: notify.emails.length },
    providers: {
      whatsapp: Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
      whatsappWebhook: Boolean(
        process.env.WHATSAPP_APP_SECRET && process.env.WHATSAPP_VERIFY_TOKEN
      ),
      sms: Boolean(
        process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_AUTH_TOKEN &&
          process.env.TWILIO_FROM_NUMBER
      ),
      smsWebhook: Boolean(process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WEBHOOK_URL),
      email: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
      publicBaseUrl: Boolean(process.env.PUBLIC_BASE_URL),
    },
  });
});

// --- Horário de envio ---
// Público: o ecrã de entrada também mostra o horário.
app.get("/api/auth/hours", (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.json(getHoursTable());
});

app.get("/maintenance-api/hours", requireMaintAuth, (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.json({ hours: getHoursTable(), custom: Boolean(readDb().businessHours) });
});

app.put("/maintenance-api/hours", requireMaintAuth, (req: Request, res: Response) => {
  const body = (req.body || {}) as { hours?: unknown; reset?: unknown };
  const who = String(res.locals.maintUser || "?");
  const db = readDb();
  if (body.reset === true) {
    delete db.businessHours;
    writeDb(db);
    setBusinessHours(getDefaultHoursTable());
    maintAudit(who, "horario_reposto", req);
    res.json({ hours: getHoursTable(), custom: false });
    return;
  }
  const table = parseHoursTable(body.hours);
  if (!table) {
    res.status(400).json({
      error:
        "Horário inválido. O fim tem de ser depois do início e pelo menos um dia tem de ficar aberto.",
    });
    return;
  }
  db.businessHours = table;
  writeDb(db);
  setBusinessHours(table);
  maintAudit(who, "horario_alterado " + JSON.stringify(table), req);
  res.json({ hours: getHoursTable(), custom: true });
});

// --- Imagem de modelo por ligação pública (a Meta vai buscá-la; protegida por assinatura) ---
function templateImageSig(name: string): string {
  return crypto
    .createHmac("sha256", getSessionSecret() + ":media")
    .update(name)
    .digest("hex")
    .slice(0, 32);
}

function publicTemplateImageUrl(name: string): string | null {
  const base = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  if (!base || !getTemplateImageFile(__dirname, name)) return null;
  return `${base}/public-media/${name}/${templateImageSig(name)}`;
}

app.get("/public-media/:name/:sig", (req: Request, res: Response) => {
  const name = String(req.params.name);
  const sig = String(req.params.sig);
  if (!/^[a-z0-9_]{1,200}$/.test(name) || !safeEqual(sig, templateImageSig(name))) {
    res.sendStatus(404);
    return;
  }
  const image = getTemplateImageFile(__dirname, name);
  if (!image) {
    res.sendStatus(404);
    return;
  }
  res.set("Content-Type", image.mime);
  res.set("Cache-Control", "public, max-age=3600");
  res.sendFile(image.fullPath);
});

app.use("/api", requireAdminAuth);
registerContactRoutes(app, { toE164, dir: __dirname });

// --- Avisos por e-mail quando a Meta aprova ou rejeita um modelo ---
app.get("/api/notifications", (_req: Request, res: Response) => {
  const settings = normalizeTemplateNotify(readDb().templateNotify);
  res.json({ enabled: settings.enabled, emails: settings.emails });
});

app.put("/api/notifications", (req: Request, res: Response) => {
  const body = (req.body || {}) as { enabled?: unknown; emails?: unknown };
  const enabled = body.enabled === true;
  const { emails, invalid } = parseNotifyEmails(body.emails);
  if (invalid.length > 0) {
    res.status(400).json({ error: `E-mail inválido: ${invalid.join(", ")}` });
    return;
  }
  if (emails.length > 10) {
    res.status(400).json({ error: "Indique no máximo 10 e-mails." });
    return;
  }
  if (enabled && emails.length === 0) {
    res.status(400).json({ error: "Indique pelo menos um e-mail para ativar os avisos." });
    return;
  }
  const db = readDb();
  db.templateNotify = { ...normalizeTemplateNotify(db.templateNotify), enabled, emails };
  writeDb(db);
  res.json({ enabled, emails });
});

app.post("/api/notifications/test", async (_req: Request, res: Response) => {
  const settings = normalizeTemplateNotify(readDb().templateNotify);
  if (settings.emails.length === 0) {
    res.status(400).json({ error: "Guarde primeiro pelo menos um e-mail." });
    return;
  }
  try {
    await sendTemplateNotificationEmail(
      settings.emails,
      [
        {
          name: "modelo_de_teste",
          language: "pt_PT",
          status: "APPROVED",
          category: "MARKETING",
          body: "",
        },
      ],
      { modelo_de_teste: "Modelo de teste" },
      true
    );
    res.json({ message: `E-mail de teste enviado para ${settings.emails.join(", ")}.` });
  } catch (err) {
    res.status(502).json({
      error:
        err instanceof Error ? err.message : "Não foi possível enviar o e-mail de teste.",
    });
  }
});

app.get("/api/status", async (req: Request, res: Response) => {
  const db = readDb();
  const whatsappLimit = await whatsappLimitInfo().catch(() => null);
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
    whatsappLimit,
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

// Antes de criar uma campanha WhatsApp: quantos contactos cabem no limite das 24 horas.
app.post("/api/whatsapp/capacity", async (req: Request, res: Response) => {
  try {
    const input = (req.body as { recipients?: unknown } | undefined)?.recipients;
    const list = Array.isArray(input) ? input : [];
    const info = await whatsappLimitInfo();
    const used = usedLast24h();
    const db = readDb();
    const fresh = new Set<string>();
    for (const raw of list) {
      if (typeof raw !== "string") continue;
      const address = raw.trim();
      if (!address || used.has(address) || isOptedOut(db, "whatsapp", address)) continue;
      fresh.add(address);
    }
    const allowed = info.allowed;
    if (allowed === null) {
      res.json({ newCount: fresh.size, remaining: null, overflow: 0, firstFreeAt: null, tooLong: false });
      return;
    }
    const remaining = Math.max(0, allowed - used.size);
    const overflow = Math.max(0, fresh.size - remaining);
    let firstFreeAt: string | null = null;
    if (overflow > 0) {
      const needed = remaining === 0 ? used.size - allowed + 1 : 1;
      const free = slotFreeAt(needed) ?? Date.now() + USAGE_WINDOW_MS;
      firstFreeAt = new Date(effectiveResume(free)).toISOString();
    }
    res.json({
      newCount: fresh.size,
      remaining,
      overflow,
      firstFreeAt,
      tooLong: overflow > allowed,
    });
  } catch {
    res.status(500).json({ error: "Não foi possível verificar o limite diário." });
  }
});

// --- Manutenção dos dados (data.json) ---
// Só campanhas e relatórios se apagam. Cancelamentos, login, modelos, o contador diário
// do WhatsApp (whatsapp-usage.json) e o registo dos parabéns (birthdays.json) ficam.

function hasUnsentRecipients(campaign: CampaignRecord): boolean {
  return (
    campaign.status === "pending" &&
    campaign.recipients.some((r) => !r.sent && !r.failed && !r.skipped)
  );
}

// Apaga as imagens guardadas de uma campanha de e-mail (ou de todas, sem id).
function removeCampaignFiles(campaignId?: string): void {
  const dir = path.join(__dirname, "template-images", "email");
  try {
    const exact = campaignId
      ? new RegExp(
          `^${campaignId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-i\\d+)?\\.(jpg|png)$`
        )
      : /^VIG-.*\.(jpg|png)$/;
    for (const name of fs.readdirSync(dir)) {
      if (exact.test(name)) fs.unlinkSync(path.join(dir, name));
    }
  } catch {
    // Sem imagens guardadas.
  }
}

const BUSY_MESSAGE =
  "A fila está a enviar neste momento. Tente outra vez dentro de alguns segundos.";

app.get("/api/data-tools/summary", (_req: Request, res: Response) => {
  try {
    const db = readDb();
    let fileBytes = 0;
    try {
      fileBytes = fs.statSync(DB_FILE).size;
    } catch {
      fileBytes = 0;
    }
    res.json({
      campaigns: db.campaigns.length,
      pending: db.campaigns.filter(hasUnsentRecipients).length,
      logs: db.logs.length,
      optOuts: db.optOuts.length,
      fileBytes,
    });
  } catch {
    res.status(500).json({ error: "Não foi possível ler os dados." });
  }
});

app.get("/api/data-tools/campaigns/:id", (req: Request, res: Response) => {
  try {
    const id = String(req.params.id).trim();
    const db = readDb();
    const campaign = db.campaigns.find((c) => c.id === id);
    if (!campaign) {
      res.status(404).json({ error: "Não existe nenhuma campanha com esse ID." });
      return;
    }
    res.json({
      id: campaign.id,
      channel: campaign.channel,
      status: campaign.status,
      createdAt: campaign.createdAt,
      scheduledAt: campaign.scheduledAt,
      recipients: campaign.recipients.length,
      sent: campaign.recipients.filter((r) => r.sent).length,
      logs: db.logs.filter((l) => l.campaignId === id).length,
      preview: campaign.message.slice(0, 80),
      hasPending: hasUnsentRecipients(campaign),
    });
  } catch {
    res.status(500).json({ error: "Não foi possível procurar a campanha." });
  }
});

app.delete("/api/data-tools/campaigns/:id", (req: Request, res: Response) => {
  if (processing) {
    res.status(409).json({ error: BUSY_MESSAGE });
    return;
  }
  try {
    const id = String(req.params.id).trim();
    const db = readDb();
    const campaign = db.campaigns.find((c) => c.id === id);
    if (!campaign) {
      res.status(404).json({ error: "Não existe nenhuma campanha com esse ID." });
      return;
    }
    if (hasUnsentRecipients(campaign) && req.query.force !== "1") {
      res.status(409).json({
        error:
          "Esta campanha ainda tem mensagens por enviar. Cancele-a primeiro ou confirme que quer apagá-la mesmo assim.",
      });
      return;
    }
    const logsBefore = db.logs.length;
    db.campaigns = db.campaigns.filter((c) => c.id !== id);
    db.logs = db.logs.filter((l) => l.campaignId !== id);
    writeDb(db);
    removeCampaignFiles(id);
    res.json({ ok: true, removedLogs: logsBefore - db.logs.length });
  } catch {
    res.status(500).json({ error: "Não foi possível apagar a campanha." });
  }
});

app.post("/api/data-tools/clear", (req: Request, res: Response) => {
  if (processing) {
    res.status(409).json({ error: BUSY_MESSAGE });
    return;
  }
  const body = (req.body || {}) as { confirm?: unknown; includePending?: unknown };
  if (body.confirm !== "APAGAR") {
    res.status(400).json({ error: "Escreva APAGAR para confirmar." });
    return;
  }
  try {
    const db = readDb();
    const pending = db.campaigns.filter(hasUnsentRecipients).length;
    if (pending > 0 && body.includePending !== true) {
      res.status(409).json({
        error: `Há ${pending} campanha(s) com mensagens por enviar. Marque a opção para as apagar também.`,
      });
      return;
    }
    const backupDir = path.join(__dirname, "backups", "manual");
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupName = `before-clear-${stamp}.json`;
    if (fs.existsSync(DB_FILE)) {
      const backupFile = path.join(backupDir, backupName);
      fs.copyFileSync(DB_FILE, backupFile);
      fs.chmodSync(backupFile, 0o600);
    }
    const removedCampaigns = db.campaigns.length;
    const removedLogs = db.logs.length;
    db.campaigns = [];
    db.logs = [];
    writeDb(db);
    removeCampaignFiles();
    res.json({ ok: true, removedCampaigns, removedLogs, backup: backupName });
  } catch {
    res.status(500).json({ error: "Não foi possível limpar os dados." });
  }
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
  const savedHours = readDb().businessHours;
  if (savedHours) setBusinessHours(savedHours);
  const birthdayDeps = { dir: __dirname, tz: TZ, readDb, writeDb, toE164 };
  registerBirthdayRoutes(app, birthdayDeps);
  registerTemplateImageRoutes(app, { dir: __dirname });
  const distDir = path.join(__dirname, "dist");
  const isProd =
    (process.env.NODE_ENV === "production" ||
      process.argv.includes("--production")) &&
    fs.existsSync(distDir);

  // /maintenance usa a mesma aplicação (a página escolhe o ecrã pelo endereço).
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.method === "GET" && /^\/maintenance(\/|$)/.test(req.path)) {
      req.url = "/index.html";
    }
    next();
  });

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
    void processQueue(false);
  }, 1000);

  startBirthdayJob(birthdayDeps);

  setTimeout(() => {
    void checkTemplatesInBackground();
  }, 30 * 1000);
  setInterval(() => {
    void checkTemplatesInBackground();
  }, 5 * 60 * 1000);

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
