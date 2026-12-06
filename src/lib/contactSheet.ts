// Lê uma folha de contactos (Excel, CSV ou TXT) e devolve nome, telefone, e-mail e
// data de nascimento de cada linha. A validação final é feita no servidor.
//
// Formatos aceites, com ou sem linha de cabeçalho:
//   Nome | Contacto                       (contacto já com indicativo, +258...)
//   Nome | Contacto | E-mail
//   Nome | E-mail
//   Nome | Contacto | Aniversário | E-mail
// Com cabeçalho (Nome, Contacto, E-mail, Aniversário...) a ordem das colunas é livre.

import { cellToText } from "./phone";

export interface SheetContact {
  sheetRow: number; // linha na folha, para mensagens de erro
  name: string;
  phone: string;
  email: string;
  birthday: string; // AAAA-MM-DD, ou o texto original se não for uma data reconhecida
}

export interface SheetParse {
  contacts: SheetContact[];
  rowsRead: number;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function plain(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const EMAIL_HEADER = /(e-?mail|correio)/;
const BIRTH_HEADER = /(aniversario|nascimento|birthday|birth|nasc|dob|data)/;
const NAME_HEADER = /(nome|name|cliente|customer)/;
const PHONE_HEADER = /(telefone|telemovel|celular|contacto|contact|numero|phone|whatsapp|mobile|tel$)/;

function pad(value: string): string {
  return value.padStart(2, "0");
}

// Converte uma data do Excel (objeto Date) ou texto (31/12/1990, 1990-12-31) em AAAA-MM-DD.
// Devolve "" se o valor não parecer uma data.
export function dateToIso(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const y = value.getUTCFullYear();
    return `${y}-${pad(String(value.getUTCMonth() + 1))}-${pad(String(value.getUTCDate()))}`;
  }
  if (typeof value !== "string") return "";
  const text = value.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`; // dia/mês/ano
  return "";
}

function emptyContact(sheetRow: number): SheetContact {
  return { sheetRow, name: "", phone: "", email: "", birthday: "" };
}

type ColumnMap = { name: number; phone: number; email: number; birthday: number };

function mapHeader(cells: string[]): ColumnMap | null {
  const map: ColumnMap = { name: -1, phone: -1, email: -1, birthday: -1 };
  cells.forEach((cell, i) => {
    const header = plain(cell).trim();
    if (!header) return;
    if (map.email < 0 && EMAIL_HEADER.test(header)) map.email = i;
    else if (map.birthday < 0 && BIRTH_HEADER.test(header)) map.birthday = i;
    else if (map.name < 0 && NAME_HEADER.test(header)) map.name = i;
    else if (map.phone < 0 && PHONE_HEADER.test(header)) map.phone = i;
  });
  const found = Object.values(map).some((i) => i >= 0);
  return found ? map : null;
}

function fromMapped(raw: unknown[], map: ColumnMap, sheetRow: number): SheetContact {
  const contact = emptyContact(sheetRow);
  if (map.name >= 0) contact.name = cellToText(raw[map.name]);
  if (map.phone >= 0) contact.phone = cellToText(raw[map.phone]);
  if (map.email >= 0) contact.email = cellToText(raw[map.email]).toLowerCase();
  if (map.birthday >= 0) {
    contact.birthday = dateToIso(raw[map.birthday]) || cellToText(raw[map.birthday]);
  }
  return contact;
}

// Sem cabeçalho: reconhece cada célula pelo aspeto (e-mail, data, número ou nome).
function fromDetected(raw: unknown[], sheetRow: number): SheetContact {
  const contact = emptyContact(sheetRow);
  for (const cell of raw) {
    const iso = dateToIso(cell instanceof Date ? cell : cellToText(cell));
    if (iso) {
      if (!contact.birthday) contact.birthday = iso;
      continue;
    }
    const text = cellToText(cell);
    if (!text) continue;
    if (EMAIL.test(text)) {
      if (!contact.email) contact.email = text.toLowerCase();
      continue;
    }
    if (/^\d{8,}$/.test(text.replace(/[\s().\-+\u00a0]/g, ""))) {
      if (!contact.phone) contact.phone = text;
      continue;
    }
    if (/[A-Za-z\u00c0-\u00ff]/.test(text)) {
      if (!contact.name) contact.name = text;
    }
  }
  return contact;
}

export function parseContactSheet(rows: unknown[][]): SheetParse {
  const result: SheetParse = { contacts: [], rowsRead: 0 };
  let map: ColumnMap | null = null;
  let headerChecked = false;

  rows.forEach((rawRow, index) => {
    const raw = Array.isArray(rawRow) ? rawRow : [];
    const texts = raw.map(cellToText);
    const hasDate = raw.some((cell) => cell instanceof Date);
    if (texts.every((t) => t === "") && !hasDate) return;

    // A primeira linha sem dígitos, sem @ e sem datas é um cabeçalho.
    if (!headerChecked) {
      headerChecked = true;
      if (!hasDate && !texts.some((t) => /\d/.test(t) || t.includes("@"))) {
        map = mapHeader(texts);
        return;
      }
    }

    result.rowsRead++;
    const contact = map ? fromMapped(raw, map, index + 1) : fromDetected(raw, index + 1);
    result.contacts.push(contact);
  });

  return result;
}

// Ficheiros CSV e TXT: deteta o separador (; , ou tabulação) e respeita aspas.
export function parseDelimited(text: string): string[][] {
  const clean = String(text).replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/).find((line) => line.trim()) || "";
  let delimiter = ";";
  let best = 0;
  for (const candidate of [";", "\t", ","]) {
    const count = firstLine.split(candidate).length - 1;
    if (count > best) {
      best = count;
      delimiter = candidate;
    }
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i];
    if (inQuotes) {
      if (char === '"' && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && clean[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
