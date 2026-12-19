// Mensagens automáticas de aniversário.
// Guarda as definições e o registo de envios em birthdays.json (fora do git).
// Cria campanhas normais na fila, por isso o horário comercial, os opt-outs e os
// registos continuam a funcionar como nas outras campanhas.

import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { isOptedOut } from "./src/lib/messagingRules.ts";
import type { CampaignRecord, DatabaseSchema } from "./src/lib/messagingRules.ts";
import type { Contact, ContactList, ToE164 } from "./contactLists";
import express from "express";
import {
  detectImage,
  hasBirthdayImage,
  readBirthdayImage,
  removeBirthdayImage,
  saveBirthdayImage,
} from "./templateImages";
import { nextAllowedTime, withinBusinessHours } from "./src/lib/messagingRules.ts";

export interface BirthdaySettings {
  enabled: boolean;
  listId: string; // "" = todas as listas
  sendHour: number; // hora local (0-23) a partir da qual se envia
  whatsapp: { enabled: boolean; templateName: string; templateLang: string };
  email: {
    enabled: boolean;
    subject: string;
    message: string;
    layout: EmailLayout;
    textAfter: string;
  };
}

interface BirthdayState {
  settings: BirthdaySettings;
  sent: string[]; // "AAAA:canal:endereço" — evita enviar duas vezes no mesmo ano
}

export interface BirthdayDeps {
  dir: string;
  tz: string;
  readDb: () => DatabaseSchema;
  writeDb: (db: DatabaseSchema) => void;
  toE164: ToE164;
}

type ParseResult =
  | { ok: true; settings: BirthdaySettings }
  | { ok: false; error: string };

type EmailLayout = "image-first" | "text-first" | "text-image-text";

function layoutOf(value: unknown): EmailLayout {
  return value === "text-first" || value === "text-image-text" ? value : "image-first";
}

function defaults(): BirthdaySettings {
  return {
    enabled: false,
    listId: "",
    sendHour: 9,
    whatsapp: { enabled: false, templateName: "", templateLang: "pt_PT" },
    email: {
      enabled: false,
      subject: "Feliz aniversário!",
      layout: "image-first",
      textAfter: "",
      message:
        "Caro(a) {nome},\n\nA equipa da Vigor Comercial Lda deseja-lhe um feliz aniversário, com muita saúde e felicidades.\n\nCom os melhores cumprimentos,\nVigor Comercial Lda",
    },
  };
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function stateFile(dir: string): string {
  return path.join(dir, "birthdays.json");
}

function readState(file: string): BirthdayState {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { settings: defaults(), sent: [] };
    }
    throw error;
  }
  // Ficheiro estragado = erro (nunca tratamos como vazio, para não apagar o registo).
  const parsed = JSON.parse(content) as { settings?: unknown; sent?: unknown } | null;
  const base = defaults();
  const src = (parsed?.settings && typeof parsed.settings === "object"
    ? parsed.settings
    : {}) as Partial<BirthdaySettings>;
  const hour = Number(src.sendHour);
  return {
    settings: {
      enabled: src.enabled === true,
      listId: text(src.listId, 80),
      sendHour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : base.sendHour,
      whatsapp: {
        enabled: src.whatsapp?.enabled === true,
        templateName: text(src.whatsapp?.templateName, 100),
        templateLang: text(src.whatsapp?.templateLang, 10) || base.whatsapp.templateLang,
      },
      email: {
        enabled: src.email?.enabled === true,
        subject: text(src.email?.subject, 150) || base.email.subject,
        message: text(src.email?.message, 2000) || base.email.message,
        layout: layoutOf(src.email?.layout),
        textAfter: text(src.email?.textAfter, 1024),
      },
    },
    sent: Array.isArray(parsed?.sent)
      ? (parsed.sent as unknown[]).filter((k): k is string => typeof k === "string")
      : [],
  };
}

function writeState(file: string, state: BirthdayState): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readLists(dir: string): ContactList[] {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(dir, "contacts.json"), "utf8")
    ) as { lists?: ContactList[] } | null;
    return Array.isArray(parsed?.lists) ? parsed.lists : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function contactsOf(lists: ContactList[], listId: string): Contact[] {
  if (listId) {
    return lists.find((l) => l.id === listId)?.contacts ?? [];
  }
  return lists.flatMap((l) => l.contacts);
}

function parseSettings(raw: unknown, lists: ContactList[]): ParseResult {
  const src = (raw && typeof raw === "object" ? raw : {}) as Partial<BirthdaySettings>;
  const listId = text(src.listId, 80);
  if (listId && !lists.some((l) => l.id === listId)) {
    return { ok: false, error: "Lista não encontrada." };
  }
  const sendHour = Number(src.sendHour);
  if (!Number.isInteger(sendHour) || sendHour < 0 || sendHour > 23) {
    return { ok: false, error: "A hora de envio tem de estar entre 0 e 23." };
  }
  const whatsapp = {
    enabled: src.whatsapp?.enabled === true,
    templateName: text(src.whatsapp?.templateName, 100),
    templateLang: text(src.whatsapp?.templateLang, 10),
  };
  const email = {
    enabled: src.email?.enabled === true,
    subject: text(src.email?.subject, 150),
    message: text(src.email?.message, 2000),
    layout: layoutOf(src.email?.layout),
    textAfter: text(src.email?.textAfter, 1024),
  };
  if (whatsapp.enabled && (!whatsapp.templateName || !whatsapp.templateLang)) {
    return { ok: false, error: "Indique o nome e o idioma do modelo de WhatsApp." };
  }
  if (email.enabled && (!email.subject || !email.message)) {
    return { ok: false, error: "Indique o assunto e a mensagem do e-mail." };
  }
  const enabled = src.enabled === true;
  if (enabled && !whatsapp.enabled && !email.enabled) {
    return { ok: false, error: "Ative pelo menos um canal (WhatsApp ou e-mail)." };
  }
  return { ok: true, settings: { enabled, listId, sendHour, whatsapp, email } };
}

// ---------- datas ----------

interface DayParts {
  year: number;
  month: number;
  day: number;
  hour: number;
}

function todayParts(tz: string): DayParts {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const p of formatter.formatToParts(new Date())) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
  };
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function monthDay(birthday: string): { month: number; day: number } | null {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(birthday);
  return m ? { month: Number(m[1]), day: Number(m[2]) } : null;
}

// Quem nasceu a 29 de fevereiro festeja a 28 nos anos não bissextos.
function isBirthdayToday(birthday: string, today: DayParts): boolean {
  const md = monthDay(birthday);
  if (!md) return false;
  let day = md.day;
  if (md.month === 2 && day === 29 && !isLeap(today.year)) day = 28;
  return md.month === today.month && day === today.day;
}

function daysUntil(birthday: string, today: DayParts): number | null {
  const md = monthDay(birthday);
  if (!md) return null;
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
  for (const year of [today.year, today.year + 1]) {
    let day = md.day;
    if (md.month === 2 && day === 29 && !isLeap(year)) day = 28;
    const diff = Math.round((Date.UTC(year, md.month - 1, day) - todayUtc) / 86400000);
    if (diff >= 0) return diff;
  }
  return null;
}

function firstName(name: string): string {
  return /^\S+/.exec(name.trim())?.[0] || "cliente";
}

// ---------- envio ----------

// Cria as campanhas de hoje. Devolve quantas criou.
export function runBirthdayJob(deps: BirthdayDeps): number {
  const file = stateFile(deps.dir);
  const state = readState(file);
  const s = state.settings;
  if (!s.enabled) return 0;

  const today = todayParts(deps.tz);
  if (today.hour < s.sendHour) return 0;

  const todays = contactsOf(readLists(deps.dir), s.listId).filter(
    (c) => c.birthday && isBirthdayToday(c.birthday, today)
  );
  if (todays.length === 0) return 0;

  const prefix = `${today.year}:`;
  const sent = new Set(state.sent.filter((k) => k.startsWith(prefix)));
  const db = deps.readDb();
  const stamp = Date.now();
  const nowIso = new Date().toISOString();
  const campaigns: CampaignRecord[] = [];

  if (s.whatsapp.enabled && s.whatsapp.templateName && s.whatsapp.templateLang) {
    const recipients: CampaignRecord["recipients"] = [];
    for (const c of todays) {
      if (!c.phone) continue;
      const key = `${prefix}whatsapp:${c.phone}`;
      if (sent.has(key) || isOptedOut(db, "whatsapp", c.phone)) continue;
      sent.add(key);
      recipients.push({ address: c.phone, sent: false, failed: false });
    }
    if (recipients.length > 0) {
      campaigns.push({
        id: `VIG-${stamp}-w`,
        channel: "whatsapp",
        message: `Aniversário (modelo ${s.whatsapp.templateName})`,
        subject: s.email.subject,
        recipients,
        scheduledAt: nowIso,
        status: "pending",
        createdAt: nowIso,
        templateName: s.whatsapp.templateName,
        templateLang: s.whatsapp.templateLang,
      });
    }
  }

  if (s.email.enabled && s.email.message) {
    let seq = 0;
    const withImage = hasBirthdayImage(deps.dir);
    for (const c of todays) {
      if (!c.email) continue;
      const key = `${prefix}email:${c.email}`;
      if (sent.has(key) || isOptedOut(db, "email", c.email)) continue;
      sent.add(key);
      const name = firstName(c.name || "");
      const emailCampaign: CampaignRecord = {
        id: `VIG-${stamp}-e${seq++}`,
        channel: "email",
        message: s.email.message.replace(/\{nome\}/g, () => name),
        subject: s.email.subject,
        recipients: [{ address: c.email, sent: false, failed: false }],
        scheduledAt: nowIso,
        status: "pending",
        createdAt: nowIso,
      };
      if (withImage) {
        Object.assign(emailCampaign, {
          emailImageKey: "birthday",
          emailLayout: s.email.layout,
          emailTextAfter:
            s.email.layout === "text-image-text"
              ? s.email.textAfter.replace(/\{nome\}/g, () => name)
              : "",
        });
      }
      campaigns.push(emailCampaign);
    }
  }

  if (campaigns.length === 0) return 0;
  for (const c of campaigns) Object.assign(c, { birthday: true });
  db.campaigns.push(...campaigns);
  deps.writeDb(db);
  writeState(file, { settings: s, sent: Array.from(sent) });
  return campaigns.length;
}

export function startBirthdayJob(deps: BirthdayDeps): void {
  const run = () => {
    try {
      const created = runBirthdayJob(deps);
      if (created > 0) console.log(`Aniversários: ${created} campanha(s) criada(s).`);
    } catch (error) {
      console.error("Aniversários: falha na verificação.", error);
    }
  };
  setTimeout(run, 15 * 1000);
  setInterval(run, 10 * 60 * 1000);
}

// ---------- rotas (atrás do login) ----------

export function registerBirthdayRoutes(app: Express, deps: BirthdayDeps): void {
  const file = stateFile(deps.dir);

  app.get("/api/birthdays/settings", (_req: Request, res: Response) => {
    try {
      res.json({ ...readState(file).settings, emailHasImage: hasBirthdayImage(deps.dir) });
    } catch {
      res.status(500).json({ error: "Não foi possível ler as definições." });
    }
  });

  app.put("/api/birthdays/settings", (req: Request, res: Response) => {
    try {
      const parsed = parseSettings(req.body, readLists(deps.dir));
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const state = readState(file);
      writeState(file, { settings: parsed.settings, sent: state.sent });
      res.json({ ...parsed.settings, emailHasImage: hasBirthdayImage(deps.dir) });
    } catch {
      res.status(500).json({ error: "Não foi possível guardar as definições." });
    }
  });

  app.get("/api/birthdays/upcoming", (req: Request, res: Response) => {
    try {
      const state = readState(file);
      const asked = Number(req.query.days);
      const days = Number.isInteger(asked) && asked >= 0 && asked <= 366 ? asked : 30;
      const today = todayParts(deps.tz);
      const items: Array<{
        name: string;
        date: string;
        daysUntil: number;
        hasPhone: boolean;
        hasEmail: boolean;
      }> = [];
      for (const c of contactsOf(readLists(deps.dir), state.settings.listId)) {
        if (!c.birthday) continue;
        const md = monthDay(c.birthday);
        const left = daysUntil(c.birthday, today);
        if (!md || left === null || left > days) continue;
        items.push({
          name: c.name || "(sem nome)",
          date: `${String(md.day).padStart(2, "0")}/${String(md.month).padStart(2, "0")}`,
          daysUntil: left,
          hasPhone: Boolean(c.phone),
          hasEmail: Boolean(c.email),
        });
      }
      items.sort((a, b) => a.daysUntil - b.daysUntil);
      res.json(items.slice(0, 500));
    } catch {
      res.status(500).json({ error: "Não foi possível ler os aniversários." });
    }
  });

  app.post(
    "/api/birthdays/email-image",
    express.raw({ type: ["image/jpeg", "image/png"], limit: 2 * 1024 * 1024 }),
    (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: "Envie uma imagem JPEG ou PNG (máximo 2 MB)." });
        return;
      }
      const kind = detectImage(body);
      if (!kind) {
        res.status(400).json({ error: "A imagem tem de ser JPEG ou PNG." });
        return;
      }
      try {
        saveBirthdayImage(deps.dir, { buffer: body, ...kind });
        res.status(201).json({ ok: true });
      } catch {
        res.status(500).json({ error: "Não foi possível guardar a imagem." });
      }
    }
  );

  app.get("/api/birthdays/email-image", (_req: Request, res: Response) => {
    const image = readBirthdayImage(deps.dir);
    if (!image) {
      res.status(404).json({ error: "Sem imagem." });
      return;
    }
    res.set({
      "Content-Type": image.mime,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.send(image.buffer);
  });

  app.delete("/api/birthdays/email-image", (_req: Request, res: Response) => {
    try {
      removeBirthdayImage(deps.dir);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: "Não foi possível remover a imagem." });
    }
  });

  app.post("/api/birthdays/test", (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;
    const address = text(body.address, 200);
    if (!address) {
      res.status(400).json({ error: "Indique o contacto para o teste." });
      return;
    }
    try {
      const db = deps.readDb();
      const stamp = Date.now();
      const nowIso = new Date().toISOString();
      // O teste sai daqui a 2 minutos. O horário de atendimento mantém-se: se esse momento
      // já estiver fora do horário, o teste sai na próxima abertura.
      const requestedAt = new Date(Date.now() + 2 * 60 * 1000);
      let sendAt = requestedAt;
      let outsideHours = false;
      try {
        if (!withinBusinessHours(requestedAt, "Africa/Maputo")) {
          outsideHours = true;
          sendAt = nextAllowedTime(requestedAt, "Africa/Maputo");
        }
      } catch {
        // Sem próximo horário encontrado: mantém a hora pedida.
      }
      const sendIso = sendAt.toISOString();
      const clockOnly = new Intl.DateTimeFormat("pt-PT", {
        timeZone: "Africa/Maputo",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const clockWithDay = new Intl.DateTimeFormat("pt-PT", {
        timeZone: "Africa/Maputo",
        weekday: "long",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const testMessage = outsideHours
        ? `Teste agendado, mas fora do horário de atendimento: só sai ${clockWithDay.format(sendAt)}. O resultado aparece em Relatórios.`
        : `Teste agendado para as ${clockOnly.format(sendAt)} (hora de Maputo). O resultado aparece em Relatórios.`;
      let campaign: CampaignRecord;
      if (body.channel === "whatsapp") {
        const phone = deps.toE164(address);
        if (!phone.ok) {
          res.status(400).json({ error: `Número inválido: ${phone.reason}` });
          return;
        }
        const templateName = text(body.templateName, 100);
        const templateLang = text(body.templateLang, 10);
        if (!templateName || !templateLang) {
          res.status(400).json({ error: "Escolha primeiro um modelo aprovado." });
          return;
        }
        campaign = {
          id: `VIG-${stamp}-t`,
          channel: "whatsapp",
          message: `Teste de aniversário (modelo ${templateName})`,
          subject: "Teste de aniversário",
          recipients: [{ address: phone.phone, sent: false, failed: false }],
          scheduledAt: sendIso,
          status: "pending",
          createdAt: nowIso,
          templateName,
          templateLang,
        };
      } else if (body.channel === "email") {
        const email = address.toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          res.status(400).json({ error: "E-mail inválido." });
          return;
        }
        const subject = text(body.subject, 150);
        const message = text(body.message, 2000);
        if (!subject || !message) {
          res.status(400).json({ error: "Indique o assunto e a mensagem do e-mail." });
          return;
        }
        campaign = {
          id: `VIG-${stamp}-t`,
          channel: "email",
          message: message.replace(/\{nome\}/g, () => "Cliente"),
          subject: `[Teste] ${subject}`,
          recipients: [{ address: email, sent: false, failed: false }],
          scheduledAt: sendIso,
          status: "pending",
          createdAt: nowIso,
        };
        if (hasBirthdayImage(deps.dir)) {
          const layout = layoutOf(body.layout);
          Object.assign(campaign, {
            emailImageKey: "birthday",
            emailLayout: layout,
            emailTextAfter:
              layout === "text-image-text"
                ? text(body.textAfter, 1024).replace(/\{nome\}/g, () => "Cliente")
                : "",
          });
        }
      } else {
        res.status(400).json({ error: "Canal inválido." });
        return;
      }
      db.campaigns.push(campaign);
      deps.writeDb(db);
      res.status(201).json({
        id: campaign.id,
        message:
          testMessage,
      });
    } catch {
      res.status(500).json({ error: "Não foi possível criar o teste." });
    }
  });
}
