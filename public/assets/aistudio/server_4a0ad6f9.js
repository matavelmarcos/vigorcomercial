require("dotenv").config();
console.log("TESTE 123-FICHEIRO CARREGADO");
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const twilio = require("twilio");
const nodemailer = require("nodemailer");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const TZ = process.env.TIME_ZONE || "Africa/Maputo";
const DB_FILE = path.join(__dirname, "data.json");
const ADMIN_USER = process.env.ADMIN_USER;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

if (!ADMIN_USER || !ADMIN_PASSWORD) {
  throw new Error("Configure ADMIN_USER e ADMIN_PASSWORD antes de iniciar o servidor.");
}

function safeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeAddress(channel, value) {
  const address = String(value || "").trim();
  if (channel === "email") return address.toLowerCase();
  const digits = address.replace(/\D/g, "");
  if (address.startsWith("+")) return `+${digits.replace(/^00/, "")}`;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  return digits;
}

function isOptedOut(db, channel, address) {
  const normalized = normalizeAddress(channel, address);
  return db.optOuts.some(entry =>
    entry.channel === channel && entry.normalizedAddress === normalized
  );
}

function registerOptOut(db, channel, address, source) {
  const normalizedAddress = normalizeAddress(channel, address);
  if (!normalizedAddress || isOptedOut(db, channel, address)) return false;
  db.optOuts.push({
    channel, address: String(address).trim(), normalizedAddress, source,
    createdAt: new Date().toISOString()
  });
  return true;
}

function isOptOutRequest(value) {
  const command = String(value || "").trim().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").toUpperCase();
  return ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT",
    "PARAR", "CANCELAR", "SAIR"].includes(command);
}

function createEmailOptOutUrl(db, address) {
  const rawBaseUrl = process.env.PUBLIC_BASE_URL;
  if (!rawBaseUrl) throw new Error("Configure PUBLIC_BASE_URL para ativar o cancelamento por e-mail.");
  let baseUrl;
  try {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash)
      throw new Error();
    baseUrl = parsed.origin;
  } catch {
    throw new Error("PUBLIC_BASE_URL deve ser a origem HTTPS pública, por exemplo https://mensagens.example.com.");
  }
  const token = crypto.randomBytes(32).toString("base64url");
  db.optOutTokens.push({
    tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
    address: String(address).trim(),
    createdAt: new Date().toISOString()
  });
  writeDb(db);
  return `${baseUrl}/unsubscribe/${token}`;
}

app.get("/webhooks/whatsapp", (req, res) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (!verifyToken) return res.status(503).send("Webhook WhatsApp não configurado.");
  const { "hub.mode": mode, "hub.verify_token": token, "hub.challenge": challenge } = req.query;
  if (mode === "subscribe" && typeof token === "string" && safeEqual(token, verifyToken))
    return res.status(200).send(String(challenge || ""));
  res.sendStatus(403);
});

app.post("/webhooks/whatsapp", express.raw({ type: "application/json", limit: "1mb" }), (req, res) => {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) return res.status(503).send("Webhook WhatsApp não configurado.");
  if (!Buffer.isBuffer(req.body)) return res.status(400).send("Corpo JSON inválido.");
  const signature = req.get("x-hub-signature-256") || "";
  const expected = `sha256=${crypto.createHmac("sha256", appSecret).update(req.body).digest("hex")}`;
  if (!safeEqual(signature, expected)) return res.sendStatus(401);

  let payload;
  try {
    payload = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.status(400).send("Corpo JSON inválido.");
  }
  const db = readDb();
  let changed = false;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      for (const message of change.value?.messages || []) {
        const text = message.text?.body || message.button?.text ||
          message.interactive?.button_reply?.title || message.interactive?.list_reply?.title;
        if (message.from && isOptOutRequest(text))
          changed = registerOptOut(db, "whatsapp", message.from, "whatsapp_webhook") || changed;
      }
    }
  }
  if (changed) writeDb(db);
  res.sendStatus(200);
});

app.post("/webhooks/twilio/sms", express.urlencoded({ extended: false, limit: "32kb" }), (req, res) => {
  const { TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_URL } = process.env;
  if (!TWILIO_AUTH_TOKEN || !TWILIO_WEBHOOK_URL)
    return res.status(503).send("Webhook Twilio não configurado.");
  if (!req.body || typeof req.body !== "object")
    return res.status(400).send("Corpo de formulário inválido.");
  const signature = req.get("x-twilio-signature") || "";
  if (!twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, TWILIO_WEBHOOK_URL, req.body))
    return res.sendStatus(401);
  const db = readDb();
  if (req.body.From && isOptOutRequest(req.body.Body) &&
      registerOptOut(db, "sms", req.body.From, "twilio_webhook")) {
    writeDb(db);
  }
  res.type("text/xml").send("<Response></Response>");
});

app.get("/unsubscribe/:token", (req, res) => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(req.params.token)) return res.sendStatus(404);
  res.set("Cache-Control", "no-store");
  res.type("html").send(`<!doctype html><html lang="pt"><meta charset="utf-8"><title>Cancelar comunicações</title>
    <body><main><h1>Cancelar comunicações</h1><p>Confirme para deixar de receber e-mails da Vigor Comercial Lda.</p>
    <form method="post" action="/unsubscribe/${req.params.token}">
    <input type="hidden" name="confirm" value="1"><button type="submit">Confirmar cancelamento</button>
    </form></main></body></html>`);
});

app.post("/unsubscribe/:token", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(req.params.token)) return res.sendStatus(404);
  const body = req.body || {};
  if (body.confirm !== "1" && body["List-Unsubscribe"] !== "One-Click")
    return res.status(400).send("Confirmação de cancelamento inválida.");
  res.set("Cache-Control", "no-store");
  const tokenHash = crypto.createHash("sha256").update(req.params.token).digest("hex");
  const db = readDb();
  const token = db.optOutTokens.find(entry => safeEqual(entry.tokenHash, tokenHash));
  if (!token) return res.sendStatus(404);
  if (registerOptOut(db, "email", token.address, "email_unsubscribe")) writeDb(db);
  res.type("html").send("<!doctype html><html lang=\"pt\"><meta charset=\"utf-8\"><title>Cancelamento confirmado</title><body><p>O cancelamento foi registado. Não enviaremos mais e-mails para este endereço.</p></body></html>");
});

app.use((req, res, next) => {
  const authorization = req.headers.authorization || "";
  const match = authorization.match(/^Basic\s+([A-Za-z0-9+/]+={0,2})$/i);
  if (match) {
    const credentials = Buffer.from(match[1], "base64").toString("utf8");
    const separator = credentials.indexOf(":");
    if (separator !== -1) {
      const username = credentials.slice(0, separator);
      const password = credentials.slice(separator + 1);
      const userMatches = safeEqual(username, ADMIN_USER);
      const passwordMatches = safeEqual(password, ADMIN_PASSWORD);
      if (userMatches && passwordMatches) return next();
    }
  }
  res.set("WWW-Authenticate", 'Basic realm="Vigor Comercial", charset="UTF-8"');
  res.status(401).send("Autenticação necessária.");
});

app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

function readDb() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    if (!db || typeof db !== "object" || Array.isArray(db) ||
        !Array.isArray(db.campaigns) || !Array.isArray(db.logs)) {
      throw new Error("Formato de dados inválido.");
    }
    if (!Object.prototype.hasOwnProperty.call(db, "optOuts")) db.optOuts = [];
    if (!Object.prototype.hasOwnProperty.call(db, "optOutTokens")) db.optOutTokens = [];
    if (!Array.isArray(db.optOuts) || db.optOuts.some(entry =>
      !entry || !["whatsapp", "sms", "email"].includes(entry.channel) ||
      typeof entry.normalizedAddress !== "string" || !entry.normalizedAddress
    )) {
      throw new Error("Lista de cancelamentos inválida.");
    }
    if (!Array.isArray(db.optOutTokens) || db.optOutTokens.some(entry =>
      !entry || typeof entry.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(entry.tokenHash) ||
      typeof entry.address !== "string" || !entry.address
    )) {
      throw new Error("Tokens de cancelamento inválidos.");
    }
    return db;
  } catch (err) {
    if (err.code === "ENOENT") return { campaigns: [], logs: [], optOuts: [], optOutTokens: [] };
    throw new Error(`Não foi possível ler ${path.basename(DB_FILE)}: ${err.message}`);
  }
}
function writeDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function localParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const get = (t) => parts.find(p => p.type === t)?.value;
  return { day: get("weekday"), minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}
function withinBusinessHours(date = new Date()) {
  // SOMENTE PARA TESTES: defina IGNORE_HOURS=true no .env e remova depois.
  if (process.env.IGNORE_HOURS === "true") return true;
  const { day, minutes } = localParts(date);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day))
    return minutes >= 8 * 60 && minutes < 19 * 60;
  if (day === "Sat") return minutes >= 9 * 60 + 30 && minutes < 19 * 60;
  return false; // Domingo: fechado
}
function nextAllowedTime(from = new Date()) {
  let d = new Date(from);
  // Avança minuto a minuto até encontrar o próximo horário permitido.
  for (let i = 0; i < 8 * 24 * 60; i++, d = new Date(d.getTime() + 60000)) {
    if (withinBusinessHours(d)) return d;
  }
  throw new Error("Não foi possível encontrar o próximo horário de atendimento.");
}
function normalizePhone(value) {
  return String(value || "").replace(/[^\d+]/g, "");
}
function log(db, campaignId, recipient, status, detail = "") {
  db.logs.push({ id: Date.now() + Math.random(), campaignId, recipient, status, detail, at: new Date().toISOString() });
  writeDb(db);
}

// Envia uma mensagem de TEMPLATE (necessário para contactar quem não escreveu nas últimas 24h).
// Para testes use "hello_world". Em produção, crie um template aprovado no WhatsApp Manager
// com uma variável {{1}} e defina WHATSAPP_TEMPLATE_USES_TEXT=true no .env.
async function sendWhatsApp(to, body) {
  const {
    WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_API_VERSION = "v25.0",
    WHATSAPP_TEMPLATE_NAME = "hello_world",
    WHATSAPP_TEMPLATE_LANG = "en_US",
    WHATSAPP_TEMPLATE_USES_TEXT
  } = process.env;
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID)
    throw new Error("Configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID.");
  const template = { name: WHATSAPP_TEMPLATE_NAME, language: { code: WHATSAPP_TEMPLATE_LANG } };
  if (String(WHATSAPP_TEMPLATE_USES_TEXT).toLowerCase() === "true")
    template.components = [{ type: "body", parameters: [{ type: "text", text: body }] }];
  const response = await fetch(`https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", recipient_type: "individual",
      to: normalizePhone(to).replace("+", ""),
      type: "template", template
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Falha no envio WhatsApp.");
  return data;
}
async function sendSms(to, body) {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER)
    throw new Error("Configure as credenciais Twilio no ficheiro .env.");
  return twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN).messages.create({
    body, from: TWILIO_FROM_NUMBER, to: normalizePhone(to)
  });
}
async function sendEmail(to, body, subject = "Mensagem da Vigor Comercial Lda", db) {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, EMAIL_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) throw new Error("Configure SMTP_HOST, SMTP_USER e SMTP_PASS.");
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST, port: Number(SMTP_PORT || 587),
    secure: String(SMTP_SECURE).toLowerCase() === "true",
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
  const unsubscribeUrl = createEmailOptOutUrl(db, to);
  return transporter.sendMail({
    from: EMAIL_FROM || SMTP_USER, to, subject,
    text: `${body}\n\nPara deixar de receber estes e-mails, confirme o cancelamento aqui:\n${unsubscribeUrl}`,
    headers: {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
    }
  });
}
async function deliver(campaign, recipient, db) {
  if (campaign.channel === "whatsapp") return sendWhatsApp(recipient.address, campaign.message);
  if (campaign.channel === "sms") return sendSms(recipient.address, campaign.message);
  if (campaign.channel === "email") return sendEmail(recipient.address, campaign.message, campaign.subject, db);
  throw new Error("Canal inválido.");
}

// Processa campanhas pendentes apenas dentro do horário comercial.
// Uma mensagem por ciclo evita disparos simultâneos descontrolados.
let processing = false;
async function processQueue() {
  if (processing || !withinBusinessHours()) return;
  processing = true;
  try {
    const db = readDb();
    const campaign = db.campaigns.find(c => c.status === "pending" && new Date(c.scheduledAt) <= new Date());
    if (!campaign) return;
    const recipient = campaign.recipients.find(r => !r.sent && !r.failed && !r.skipped);
    if (!recipient) {
      campaign.status = "completed";
      writeDb(db);
      return;
    }
    if (isOptedOut(db, campaign.channel, recipient.address)) {
      recipient.skipped = true;
      log(db, campaign.id, recipient.address, "ignorado_opt_out");
      if (!campaign.recipients.some(r => !r.sent && !r.failed && !r.skipped))
        campaign.status = "completed";
      writeDb(db);
      return;
    }
    try {
      await deliver(campaign, recipient, db);
      recipient.sent = true;
      log(db, campaign.id, recipient.address, "enviado");
    } catch (err) {
      recipient.failed = true;
      log(db, campaign.id, recipient.address, "falhou", err.message);
    }
    const remaining = campaign.recipients.some(r => !r.sent && !r.failed && !r.skipped);
    if (!remaining) campaign.status = "completed";
    writeDb(db);
  } catch (err) {
    console.error("Erro na fila:", err);
  } finally {
    processing = false;
  }
}
// Estado do painel e horário de atendimento
app.get("/api/status", (req, res) => {
  const db = readDb();
  res.json({
    company: "Vigor Comercial Lda",
    whatsapp: "+351 913 678 209",
    timeZone: TZ,
    isWithinBusinessHours: withinBusinessHours(),
    hours: { weekdays: "08:00–19:00", saturday: "09:30–19:00", sunday: "Fechado" },
    campaigns: db.campaigns.length
  });
});

app.post("/api/opt-outs", (req, res) => {
  const { channel, recipients } = req.body || {};
  if (!["whatsapp", "sms", "email"].includes(channel))
    return res.status(400).json({ error: "Selecione WhatsApp, SMS ou E-mail." });
  if (!Array.isArray(recipients) || recipients.length === 0)
    return res.status(400).json({ error: "Adicione pelo menos um contacto." });

  const clean = recipients.map(r =>
    String(typeof r === "string" ? r : r.address || "").trim()
  ).filter(Boolean);
  if (!clean.length)
    return res.status(400).json({ error: "A lista de contactos está vazia." });

  const db = readDb();
  let added = 0;
  for (const address of clean) {
    if (registerOptOut(db, channel, address, "admin")) added++;
  }
  writeDb(db);
  res.status(201).json({
    message: "Cancelamentos registados.",
    added,
    alreadyOptedOut: clean.length - added
  });
});

// Criar campanha. Cada destinatário deve ter autorização para receber comunicações.
app.post("/api/campaigns", (req, res) => {
  const { channel, message, recipients, scheduledAt, subject } = req.body || {};
  if (!["whatsapp", "sms", "email"].includes(channel))
    return res.status(400).json({ error: "Selecione WhatsApp, SMS ou E-mail." });
  if (!message || !String(message).trim())
    return res.status(400).json({ error: "Escreva a mensagem." });
  if (!Array.isArray(recipients) || recipients.length === 0)
    return res.status(400).json({ error: "Adicione pelo menos um destinatário." });
  const clean = recipients.map(r => ({
    address: String(typeof r === "string" ? r : r.address || "").trim(),
    sent: false, failed: false
  })).filter(r => r.address);
  if (!clean.length) return res.status(400).json({ error: "A lista de destinatários está vazia." });
  const db = readDb();
  const eligible = clean.filter(r => !isOptedOut(db, channel, r.address));
  const excludedOptOutCount = clean.length - eligible.length;
  if (!eligible.length)
    return res.status(400).json({ error: "Todos os contactos da lista cancelaram as comunicações neste canal." });

  const requested = scheduledAt ? new Date(scheduledAt) : new Date();
  if (Number.isNaN(requested.getTime())) return res.status(400).json({ error: "Data de agendamento inválida." });
  const firstSend = withinBusinessHours(requested) ? requested : nextAllowedTime(requested);
  const campaign = {
    id: `VIG-${Date.now()}`, channel, message: String(message).trim(),
    subject: subject || "Mensagem da Vigor Comercial Lda",
    recipients: eligible, scheduledAt: firstSend.toISOString(),
    status: "pending", createdAt: new Date().toISOString()
  };
  db.campaigns.push(campaign);
  writeDb(db);
  res.status(201).json({
    message: "Campanha criada. O envio respeitará automaticamente o horário de atendimento.",
    campaign: {
      id: campaign.id, channel, status: campaign.status, scheduledAt: campaign.scheduledAt,
      total: eligible.length, excludedOptOutCount
    }
  });
});

app.get("/api/campaigns", (req, res) => {
  const db = readDb();
  res.json(db.campaigns.map(c => ({
    id: c.id, channel: c.channel, status: c.status, scheduledAt: c.scheduledAt,
    total: c.recipients.length, sent: c.recipients.filter(r => r.sent).length,
    failed: c.recipients.filter(r => r.failed).length,
    skipped: c.recipients.filter(r => r.skipped).length
  })).reverse());
});
app.get("/api/logs", (req, res) => res.json(readDb().logs.slice(-200).reverse()));

if (require.main === module) {
  setInterval(processQueue, 30 * 1000);
  app.listen(PORT, () => console.log(`Vigor Messaging ativo em http://localhost:${PORT} | Fuso: ${TZ}`));
}

module.exports = { app, normalizeAddress, isOptedOut, isOptOutRequest, registerOptOut };
