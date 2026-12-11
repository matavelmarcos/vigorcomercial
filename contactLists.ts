// Listas de contactos guardadas (nome, telefone, e-mail, aniversário).
// Ficheiro próprio (contacts.json), separado do data.json das campanhas.
// Todas as rotas ficam atrás do login, porque são registadas depois de requireAdminAuth.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Express, Request, Response } from "express";

export type PhoneResult =
  | { ok: true; phone: string }
  | { ok: false; reason: string };
export type ToE164 = (raw: unknown) => PhoneResult;

export interface Contact {
  name: string;
  phone?: string; // formato +258873986667
  email?: string; // minúsculas
  birthday?: string; // AAAA-MM-DD
}

export interface ContactList {
  id: string;
  name: string;
  createdAt: string;
  contacts: Contact[];
}

interface ContactsDb {
  lists: ContactList[];
}

export interface ContactProblem {
  row: number;
  value: string;
  reason: string;
}

export interface CleanResult {
  contacts: Contact[];
  problems: ContactProblem[];
  duplicates: number;
}

function fixEmail(value: string): string {
  const v = value.trim();
  const at = v.indexOf("@");
  if (at < 1) return v;
  const local = v.slice(0, at);
  let domain = v.slice(at + 1).replace(/,/g, ".");
  if (/^(gmail|hotmail|yahoo|outlook|live|icloud)$/.test(domain)) domain += ".com";
  return `${local}@${domain}`;
}

export const MAX_LISTS = 200;
export const MAX_CONTACTS = 50000;
const MAX_LIST_NAME = 80;
const MAX_CONTACT_NAME = 100;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function asText(value: unknown, max: number): string {
  if (typeof value === "string") return value.trim().slice(0, max);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

// Aceita só AAAA-MM-DD com data real (29 de fevereiro só em ano bissexto).
export function normalizeBirthday(value: unknown): string | null {
  const text = asText(value, 20);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const thisYear = new Date().getUTCFullYear();
  if (year < 1900 || year > thisYear) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return text;
}

// Valida e normaliza os contactos que chegam do ecrã.
// Regra: se um campo foi preenchido e está inválido, a linha é recusada e comunicada.
export function cleanContacts(raw: unknown, toE164: ToE164): CleanResult {
  const result: CleanResult = { contacts: [], problems: [], duplicates: 0 };
  if (!Array.isArray(raw)) return result;

  const seenPhones = new Set<string>();
  const seenEmails = new Set<string>();

  raw.forEach((item, index) => {
    const row = index + 1;
    const source = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const name = asText(source.name, MAX_CONTACT_NAME);
    const phoneRaw = asText(source.phone, 40);
    const emailRaw = fixEmail(asText(source.email, 200).toLowerCase());
    const birthdayRaw = asText(source.birthday, 20);
    const shown = [name, phoneRaw, emailRaw].filter(Boolean).join(" | ") || "(linha vazia)";

    if (!phoneRaw && !emailRaw) {
      result.problems.push({ row, value: shown, reason: "Sem número nem e-mail." });
      return;
    }

    const contact: Contact = { name };

    if (phoneRaw) {
      const phone = toE164(phoneRaw);
      if (!phone.ok) {
        result.problems.push({ row, value: shown, reason: phone.reason });
        return;
      }
      contact.phone = phone.phone;
    }

    if (emailRaw) {
      if (!EMAIL.test(emailRaw)) {
        result.problems.push({ row, value: shown, reason: "E-mail inválido." });
        return;
      }
      contact.email = emailRaw;
    }

    if (birthdayRaw) {
      const birthday = normalizeBirthday(birthdayRaw);
      if (!birthday) {
        result.problems.push({
          row,
          value: shown,
          reason: "Data de nascimento inválida (use AAAA-MM-DD).",
        });
        return;
      }
      contact.birthday = birthday;
    }

    if (
      (contact.phone && seenPhones.has(contact.phone)) ||
      (contact.email && seenEmails.has(contact.email))
    ) {
      result.duplicates++;
      return;
    }
    if (contact.phone) seenPhones.add(contact.phone);
    if (contact.email) seenEmails.add(contact.email);
    result.contacts.push(contact);
  });

  return result;
}

// Ficheiro que não existe = ainda não há listas. Ficheiro estragado = erro (nunca
// tratamos como vazio, porque a gravação seguinte apagaria as listas).
function readContactsFile(file: string): ContactsDb {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { lists: [] };
    throw error;
  }
  const parsed = JSON.parse(content) as Partial<ContactsDb> | null;
  return { lists: Array.isArray(parsed?.lists) ? (parsed.lists as ContactList[]) : [] };
}

// Grava num ficheiro temporário e só depois substitui o original.
function writeContactsFile(file: string, db: ContactsDb): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function summarize(list: ContactList) {
  return {
    id: list.id,
    name: list.name,
    createdAt: list.createdAt,
    total: list.contacts.length,
    withPhone: list.contacts.filter((c) => c.phone).length,
    withEmail: list.contacts.filter((c) => c.email).length,
  };
}

// WhatsApp e SMS usam o telefone; e-mail usa o endereço de e-mail.
export function addressesFor(list: ContactList, channel: unknown): string[] {
  if (channel === "email") {
    return list.contacts.map((c) => c.email).filter((v): v is string => Boolean(v));
  }
  return list.contacts.map((c) => c.phone).filter((v): v is string => Boolean(v));
}

export function registerContactRoutes(
  app: Express,
  deps: { toE164: ToE164; dir: string }
): void {
  const file = path.join(deps.dir, "contacts.json");

  app.get("/api/contact-lists", (_req: Request, res: Response) => {
    try {
      const db = readContactsFile(file);
      res.json(db.lists.map(summarize));
    } catch {
      res.status(500).json({ error: "Não foi possível ler as listas de contactos." });
    }
  });

  app.get("/api/contact-lists/:id", (req: Request, res: Response) => {
    try {
      const list = readContactsFile(file).lists.find((l) => l.id === req.params.id);
      if (!list) {
        res.status(404).json({ error: "Lista não encontrada." });
        return;
      }
      res.json({
        ...summarize(list),
        contacts: list.contacts,
        addresses: addressesFor(list, req.query.channel),
      });
    } catch {
      res.status(500).json({ error: "Não foi possível ler a lista de contactos." });
    }
  });

  app.post("/api/contact-lists", (req: Request, res: Response) => {
    const body = (req.body || {}) as { name?: unknown; contacts?: unknown };
    const name = asText(body.name, MAX_LIST_NAME);
    if (!name) {
      res.status(400).json({ error: "Dê um nome à lista." });
      return;
    }
    if (!Array.isArray(body.contacts) || body.contacts.length === 0) {
      res.status(400).json({ error: "A lista não tem contactos." });
      return;
    }
    if (body.contacts.length > MAX_CONTACTS) {
      res.status(400).json({ error: `Máximo de ${MAX_CONTACTS} contactos por lista.` });
      return;
    }

    const cleaned = cleanContacts(body.contacts, deps.toE164);
    if (cleaned.contacts.length === 0) {
      const first = cleaned.problems[0];
      res.status(400).json({
        error: first
          ? `Nenhum contacto válido. Linha ${first.row}: ${first.reason}`
          : "Nenhum contacto válido.",
      });
      return;
    }

    try {
      const db = readContactsFile(file);
      if (db.lists.length >= MAX_LISTS) {
        res.status(400).json({ error: `Máximo de ${MAX_LISTS} listas.` });
        return;
      }
      if (db.lists.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
        res.status(409).json({ error: "Já existe uma lista com este nome." });
        return;
      }
      const list: ContactList = {
        id: `LST-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
        name,
        createdAt: new Date().toISOString(),
        contacts: cleaned.contacts,
      };
      db.lists.push(list);
      writeContactsFile(file, db);
      res.status(201).json({
        list: summarize(list),
        duplicates: cleaned.duplicates,
        problemsCount: cleaned.problems.length,
        problems: cleaned.problems.slice(0, 5000),
      });
    } catch {
      res.status(500).json({ error: "Não foi possível guardar a lista de contactos." });
    }
  });

  app.delete("/api/contact-lists/:id", (req: Request, res: Response) => {
    try {
      const db = readContactsFile(file);
      const before = db.lists.length;
      db.lists = db.lists.filter((l) => l.id !== req.params.id);
      if (db.lists.length === before) {
        res.status(404).json({ error: "Lista não encontrada." });
        return;
      }
      writeContactsFile(file, db);
      res.json({ message: "Lista apagada." });
    } catch {
      res.status(500).json({ error: "Não foi possível apagar a lista de contactos." });
    }
  });
}

