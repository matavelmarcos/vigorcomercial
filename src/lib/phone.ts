// Funções de telefone partilhadas pelo ecrã (importação de listas) e pelo servidor.
// Todos os números válidos ficam no formato internacional: +258873986667

export type PhoneResult =
  | { ok: true; phone: string }
  | { ok: false; reason: string };

export interface ImportProblem {
  row: number;
  value: string;
  reason: string;
}

export interface ImportResult {
  phones: string[];
  problems: ImportProblem[];
  duplicates: number;
  rowsRead: number;
}

// Regras dos países deste cliente. Outros países usam apenas a regra geral (8 a 15 dígitos).
const COUNTRY_RULES: Record<
  string,
  { name: string; lengths: number[]; first: RegExp; firstText: string }
> = {
  "258": { name: "Moçambique", lengths: [9], first: /^8/, firstText: "8" },
  "351": { name: "Portugal", lengths: [9], first: /^9/, firstText: "9" },
};

const SEPARATORS = /[\s().\-\u00a0]/g;
const SCI = /^\d+(?:[.,]\d+)?e[+-]?\d+$/i;
const SCI_REASON =
  "O Excel converteu o número para notação científica. Formate a coluna como Texto e escreva os números outra vez.";

function fail(reason: string): PhoneResult {
  return { ok: false, reason };
}

// Converte o valor de uma célula (texto, número...) em texto limpo.
export function cellToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (value instanceof Date) return "";
  return String(value)
    .replace(/^\uFEFF/, "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

// Verifica o tamanho e as regras do país. "digits" não leva o sinal +.
function validateDigits(digits: string): PhoneResult {
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return fail("Tamanho inválido: o número completo, com indicativo, tem 8 a 15 dígitos.");
  }
  for (const code of Object.keys(COUNTRY_RULES)) {
    if (!digits.startsWith(code)) continue;
    const rule = COUNTRY_RULES[code];
    const national = digits.slice(code.length);
    if (!rule.lengths.includes(national.length)) {
      return fail(
        `${rule.name}: depois de +${code} o número deve ter ${rule.lengths.join(" ou ")} dígitos.`
      );
    }
    if (!rule.first.test(national)) {
      return fail(`${rule.name}: depois de +${code} o número deve começar por ${rule.firstText}.`);
    }
  }
  return { ok: true, phone: `+${digits}` };
}

// Um número completo: +258873986667, 00258873986667 ou 258873986667.
export function toE164(raw: unknown): PhoneResult {
  const text = cellToText(raw);
  if (!text) return fail("Número vazio.");
  if (SCI.test(text)) return fail(SCI_REASON);
  const compact = text.replace(SEPARATORS, "");
  if (!/^\+?\d+$/.test(compact)) return fail("Contém caracteres que não são números.");

  if (compact.startsWith("+")) return validateDigits(compact.slice(1));
  if (compact.startsWith("00")) return validateDigits(compact.slice(2));

  // Sem + nem 00: só aceitamos se já começa por um indicativo conhecido e está completo.
  const hasKnownCode = Object.keys(COUNTRY_RULES).some(
    (code) => compact.startsWith(code) && validateDigits(compact).ok
  );
  if (!hasKnownCode) {
    return fail("Falta o indicativo do país (por exemplo +258 para Moçambique).");
  }
  return validateDigits(compact);
}

// Indicativo numa coluna e número noutra: 258 + 873986667.
export function combineCountryAndNumber(codeRaw: unknown, numberRaw: unknown): PhoneResult {
  const codeText = cellToText(codeRaw);
  const numberText = cellToText(numberRaw);
  if (!numberText) return fail("Número vazio.");
  if (SCI.test(numberText) || SCI.test(codeText)) return fail(SCI_REASON);

  const numberCompact = numberText.replace(SEPARATORS, "");
  const code = codeText.replace(SEPARATORS, "").replace(/^(\+|00)/, "");

  // Se o número já traz o seu próprio + ou 00, está completo.
  if (numberCompact.startsWith("+") || numberCompact.startsWith("00")) {
    const full = toE164(numberText);
    if (!full.ok) return full;
    if (code && !full.phone.slice(1).startsWith(code)) {
      return fail(`O indicativo (${code}) não corresponde ao número (${full.phone}).`);
    }
    return full;
  }

  if (!/^[1-9]\d{0,2}$/.test(code)) {
    return fail("Indicativo inválido: use 1 a 3 dígitos, por exemplo 258.");
  }
  if (!/^\d+$/.test(numberCompact)) {
    return fail("O número contém caracteres que não são dígitos.");
  }

  let national = numberCompact.replace(/^0+/, "");
  const rule = COUNTRY_RULES[code];
  const maxLength = rule ? Math.max(...rule.lengths) : 15 - code.length;
  // O indicativo foi escrito duas vezes (258 | 258873986667).
  if (national.startsWith(code) && national.length > maxLength) {
    national = national.slice(code.length);
  }
  return validateDigits(`${code}${national}`);
}

function isCountryCodeCell(value: string): boolean {
  return /^(\+|00)?[1-9]\d{0,2}$/.test(value.replace(SEPARATORS, ""));
}

function plain(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const CODE_HEADER = /(codigo|indicativo|prefixo|pais|country|code|ddi)/;
const NUMBER_HEADER = /(numero|telefone|telemovel|celular|phone|contacto|contact|whatsapp|mobile|number)/;

// Lê as linhas de uma folha do Excel (ou de um CSV já dividido em células).
// Formatos aceites, com ou sem linha de cabeçalho:
//   duas colunas: indicativo | número         (258 | 873986667)
//   uma coluna:   número completo             (+258873986667)
export function parseContactRows(rows: unknown[][]): ImportResult {
  const result: ImportResult = { phones: [], problems: [], duplicates: 0, rowsRead: 0 };
  const seen = new Set<string>();
  let codeCol = -1;
  let numberCol = -1;
  let headerChecked = false;

  const accept = (res: PhoneResult, row: number, original: string) => {
    if (!res.ok) {
      result.problems.push({ row, value: original, reason: res.reason });
      return;
    }
    if (seen.has(res.phone)) {
      result.duplicates++;
      return;
    }
    seen.add(res.phone);
    result.phones.push(res.phone);
  };

  rows.forEach((rawRow, index) => {
    const rowNumber = index + 1;
    const cells = (Array.isArray(rawRow) ? rawRow : []).map(cellToText);
    if (cells.every((cell) => cell === "")) return;

    // A primeira linha sem nenhum dígito é um cabeçalho (ex.: "Código | Número").
    if (!headerChecked) {
      headerChecked = true;
      if (!cells.some((cell) => /\d/.test(cell))) {
        cells.forEach((cell, i) => {
          const header = plain(cell);
          if (codeCol < 0 && CODE_HEADER.test(header)) codeCol = i;
          else if (numberCol < 0 && NUMBER_HEADER.test(header)) numberCol = i;
        });
        if (numberCol < 0) {
          const filled = cells.filter(Boolean).length;
          if (filled >= 2) {
            codeCol = 0;
            numberCol = 1;
          } else {
            codeCol = -1;
            numberCol = cells.findIndex(Boolean);
          }
        }
        return;
      }
    }

    result.rowsRead++;
    const original = cells.filter(Boolean).join(" | ");

    if (numberCol >= 0) {
      const code = codeCol >= 0 ? cells[codeCol] ?? "" : "";
      const number = cells[numberCol] ?? "";
      accept(code ? combineCountryAndNumber(code, number) : toE164(number), rowNumber, original);
      return;
    }

    // Sem cabeçalho: só consideramos células com dígitos (nomes e outros textos são ignorados).
    const withDigits = cells.filter((cell) => /\d/.test(cell));
    if (withDigits.length === 0) {
      result.problems.push({ row: rowNumber, value: original, reason: "Linha sem número." });
    } else if (withDigits.length === 1) {
      accept(toE164(withDigits[0]), rowNumber, original);
    } else if (isCountryCodeCell(withDigits[0])) {
      accept(combineCountryAndNumber(withDigits[0], withDigits[1]), rowNumber, original);
    } else {
      // Várias células, cada uma com um número completo (ex.: "+351912345678, +258841234567").
      withDigits.forEach((cell) => accept(toE164(cell), rowNumber, cell));
    }
  });

  return result;
}

// Ficheiros CSV e TXT: cada linha é dividida em células por ; , ou tabulação.
export function parseDelimitedText(text: string): ImportResult {
  const rows = String(text)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.split(/[;\t,]/));
  return parseContactRows(rows);
}

// Para o canal de e-mail: apanha todas as células que parecem endereços de e-mail.
export function extractEmailsFromRows(rows: unknown[][]): string[] {
  const found = new Set<string>();
  for (const row of rows) {
    for (const cell of Array.isArray(row) ? row : []) {
      const text = cellToText(cell).toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) found.add(text);
    }
  }
  return Array.from(found);
}
