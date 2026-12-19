export type Channel = "whatsapp" | "sms" | "email";

	export type CampaignStatus = "pending" | "completed" | "cancelled";

	export type LogStatus = "enviado" | "falhou" | "ignorado_opt_out";

	export interface RecipientEntry {
	  address: string;
	  sent: boolean;
	  failed: boolean;
	  skipped?: boolean;
	}

	export interface CampaignRecord {
	  id: string;
	  channel: Channel;
	  message: string;
	  subject: string;
	  recipients: RecipientEntry[];
	  scheduledAt: string;
	  status: CampaignStatus;
	  createdAt: string;
	  // Só para WhatsApp: o modelo aprovado que esta campanha usa.
	  templateName?: string;
	  templateLang?: string;
          templateParams?: {
            body: Array<{ name: string; value: string }>;
            buttons: Array<{ index: number; value: string }>;
          };
	}

	export interface LogEntry {
	  id: number;
	  campaignId: string;
	  recipient: string;
	  status: LogStatus;
	  detail: string;
	  at: string;
	}

	export interface OptOutEntry {
	  channel: Channel;
	  address: string;
	  normalizedAddress: string;
	  source: string;
	  createdAt: string;
	}

	export interface OptOutTokenEntry {
	  tokenHash: string;
	  address: string;
	  createdAt: string;
	}

	export interface AdminAuthRecord {
	  username: string;
	  passwordHash: string;
	  salt: string;
	  createdAt: string;
	}

	// Cópia local dos modelos do WhatsApp, para não perguntar à Meta a cada campanha.
	export interface TemplateCacheEntry {
	  name: string;
	  language: string;
	  status: string;
	  category: string;
	  body: string;
	  checkedAt: string; // última vez que a Meta confirmou este estado (ISO)
          bodyVariables?: string[];
          buttons?: Array<{ type: string; text: string; urlVariable?: boolean }>;
	}

	export interface DatabaseSchema {
	  campaigns: CampaignRecord[];
	  logs: LogEntry[];
	  optOuts: OptOutEntry[];
	  optOutTokens: OptOutTokenEntry[];
	  adminAuth?: AdminAuthRecord;
	  templates?: TemplateCacheEntry[];
	  // Nome amigável de cada modelo criado na app (nome interno -> nome escolhido).
	  templateLabels?: Record<string, string>;
  // Horário de envio guardado pela manutenção (dia -> [início, fim] em minutos; null = fechado).
  businessHours?: Record<string, [number, number] | null>;
  // Avisos por e-mail quando um modelo é aprovado/rejeitado (definidos na aba Configuração).
  templateNotify?: {
    enabled: boolean;
    emails: string[];
    notified?: Record<string, string>;
  };
	}

	export const OPT_OUT_KEYWORDS = [
	  "STOP",
	  "STOPALL",
	  "UNSUBSCRIBE",
	  "CANCEL",
	  "END",
	  "QUIT",
	  "PARAR",
	  "CANCELAR",
	  "SAIR",
	] as const;

	export function normalizeAddress(channel: Channel, value: string): string {
	  const address = String(value || "").trim();
	  if (channel === "email") return address.toLowerCase();
	  const digits = address.replace(/\D/g, "");
	  if (address.startsWith("+")) return `+${digits.replace(/^00/, "")}`;
	  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
	  return digits;
	}

	export function normalizePhone(value: string): string {
	  return String(value || "").replace(/[^\d+]/g, "");
	}

	export function isOptOutRequest(value: string | undefined | null): boolean {
	  const command = String(value || "")
	    .trim()
	    .normalize("NFD")
	    .replace(/[\u0300-\u036f]/g, "")
	    .toUpperCase();
	  return (OPT_OUT_KEYWORDS as readonly string[]).includes(command);
	}

	// Números de telefone são comparados sem o "+" inicial: o WhatsApp envia o número
	// de quem responde só com dígitos (258873986667), mas as campanhas guardam +258873986667.
	function sameAddress(channel: Channel, a: string, b: string): boolean {
	  if (channel === "email") return a === b;
	  return a.replace(/^\+/, "") === b.replace(/^\+/, "");
	}

	export function isOptedOut(
	  db: Pick<DatabaseSchema, "optOuts">,
	  channel: Channel,
	  address: string
	): boolean {
	  const normalized = normalizeAddress(channel, address);
	  return db.optOuts.some(
	    (entry) =>
	      entry.channel === channel &&
	      sameAddress(channel, entry.normalizedAddress, normalized)
	  );
	}

	export function registerOptOut(
	  db: Pick<DatabaseSchema, "optOuts">,
	  channel: Channel,
	  address: string,
	  source: string
	): boolean {
	  const normalizedAddress = normalizeAddress(channel, address);
	  if (!normalizedAddress || isOptedOut(db, channel, address)) return false;
	  db.optOuts.push({
	    channel,
	    address: String(address).trim(),
	    normalizedAddress,
	    source,
	    createdAt: new Date().toISOString(),
	  });
	  return true;
	}

	// --- Cache de modelos do WhatsApp ---

	// Substitui a cópia local pela lista mais recente da Meta.
	export function upsertTemplates(
	  db: Pick<DatabaseSchema, "templates">,
	  items: Array<Omit<TemplateCacheEntry, "checkedAt">>,
	  now: Date = new Date()
	): void {
	  const checkedAt = now.toISOString();
	  db.templates = items.map((item) => ({ ...item, checkedAt }));
	}

	// Verdadeiro só se o modelo está aprovado E foi confirmado há pouco tempo.
	export function hasFreshApprovedTemplate(
	  db: Pick<DatabaseSchema, "templates">,
	  name: string,
	  language: string,
	  maxAgeMs: number,
	  now: number = Date.now()
	): boolean {
	  const entry = (db.templates || []).find(
	    (t) => t.name === name && t.language === language
	  );
	  if (!entry || entry.status !== "APPROVED") return false;
	  const checked = Date.parse(entry.checkedAt);
	  return Number.isFinite(checked) && now - checked < maxAgeMs;
	}

	// Obriga a perguntar de novo à Meta na próxima campanha (usado após uma falha de envio).
	export function markTemplateStale(
	  db: Pick<DatabaseSchema, "templates">,
	  name: string,
	  language: string
	): void {
	  const entry = (db.templates || []).find(
	    (t) => t.name === name && t.language === language
	  );
	  if (entry) entry.checkedAt = new Date(0).toISOString();
	}

	export function localParts(
	  date: Date = new Date(),
	  timeZone: string = "Africa/Maputo"
	): { day: string; minutes: number } {
	  const parts = new Intl.DateTimeFormat("en-GB", {
	    timeZone,
	    weekday: "short",
	    hour: "2-digit",
	    minute: "2-digit",
	    hourCycle: "h23",
	  }).formatToParts(date);
	  const get = (t: string) => parts.find((p) => p.type === t)?.value;
	  return {
	    day: get("weekday") || "",
	    minutes: Number(get("hour")) * 60 + Number(get("minute")),
	  };
	}

	// Horário de envio: [início, fim) em minutos. Dia ausente = fechado.
	const HOURS: Record<string, [number, number]> = {
	  Mon: [8 * 60, 19 * 60],
	  Tue: [8 * 60, 19 * 60],
	  Wed: [8 * 60, 19 * 60],
	  Thu: [8 * 60, 19 * 60],
	  Fri: [8 * 60, 19 * 60],
	  Sat: [8 * 60, 23 * 60], // sábado 08:00 às 19:00
	  Sun: [4 * 60, 22 * 60], // domingo fechado (para abrir, ex.: [9 * 60, 13 * 60])
	};

	// Horário de origem (antes de qualquer alteração guardada pela manutenção).
const HOURS_KEYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DEFAULT_HOURS: Record<string, [number, number]> = JSON.parse(JSON.stringify(HOURS));

export type HoursTable = Record<string, [number, number] | null>;

export function getHoursTable(): HoursTable {
  const out: HoursTable = {};
  for (const key of HOURS_KEYS) {
    const h = HOURS[key];
    out[key] = h ? [h[0], h[1]] : null;
  }
  return out;
}

export function getDefaultHoursTable(): HoursTable {
  const out: HoursTable = {};
  for (const key of HOURS_KEYS) {
    const h = DEFAULT_HOURS[key];
    out[key] = h ? [h[0], h[1]] : null;
  }
  return out;
}

// Valida um horário vindo de fora. Devolve null se for inválido.
export function parseHoursTable(value: unknown): HoursTable | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const out: HoursTable = {};
  for (const key of HOURS_KEYS) {
    const v = input[key];
    if (v === null || v === undefined) {
      out[key] = null;
      continue;
    }
    if (!Array.isArray(v) || v.length !== 2) return null;
    const s = v[0] as unknown;
    const e = v[1] as unknown;
    if (typeof s !== "number" || typeof e !== "number") return null;
    if (!Number.isInteger(s) || !Number.isInteger(e)) return null;
    if (s < 0 || e > 24 * 60 || s >= e) return null;
    out[key] = [s, e];
  }
  if (!Object.values(out).some(Boolean)) return null;
  return out;
}

// Aplica um horário em memória (usado pelo servidor e pelos ecrãs).
export function setBusinessHours(value: unknown): boolean {
  const table = parseHoursTable(value);
  if (!table) return false;
  for (const key of Object.keys(HOURS)) delete HOURS[key];
  for (const key of Object.keys(table)) {
    const h = table[key];
    if (h) HOURS[key] = [h[0], h[1]];
  }
  return true;
}


        export function withinBusinessHours(
	  date: Date = new Date(),
	  timeZone: string = "Africa/Maputo"
	): boolean {
	  if (typeof process !== "undefined" && process.env?.IGNORE_HOURS === "true") {
	    return true;
	  }
	  const { day, minutes } = localParts(date, timeZone);
	  const h = HOURS[day];
	  return !!h && minutes >= h[0] && minutes < h[1];
	}

	export function nextAllowedTime(
	  from: Date = new Date(),
	  timeZone: string = "Africa/Maputo"
	): Date {
	  let d = new Date(from);
	  for (let i = 0; i < 8 * 24 * 60; i++, d = new Date(d.getTime() + 60000)) {
	    if (withinBusinessHours(d, timeZone)) return d;
	  }
	  throw new Error("Não foi possível encontrar o próximo horário de atendimento.");
	}

// Os ecrãs leem os horários daqui (HOURS é o único sítio onde se definem).
const DAY_KEYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_NAMES_PT = ["Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado", "Domingo"];

function clockText(minutes: number): string {
  if (minutes >= 24 * 60) return "24:00";
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mm = String(minutes % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function hoursOf(key: string): string {
  const table = HOURS as unknown as Record<string, [number, number] | undefined>;
  const h = table[key];
  return h && h[0] < h[1] ? `${clockText(h[0])}h às ${clockText(h[1])}h` : "Fechado";
}

export interface ScheduleRow {
  label: string;
  hours: string;
}

// Junta os dias seguidos com o mesmo horário: "Segunda a Sábado", "Domingo".
export function getBusinessSchedule(): ScheduleRow[] {
  const entries = DAY_KEYS.map((key, i) => ({ name: DAY_NAMES_PT[i], hours: hoursOf(key) }));
  const rows: ScheduleRow[] = [];
  let start = 0;
  for (let i = 1; i <= entries.length; i++) {
    if (i === entries.length || entries[i].hours !== entries[start].hours) {
      const first = entries[start].name;
      const last = entries[i - 1].name;
      rows.push({
        label: start === i - 1 ? first : `${first} a ${last}`,
        hours: entries[start].hours,
      });
      start = i;
    }
  }
  return rows;
}

// Formato usado por /api/status e pelo ecrã de Configurações.
export function getHoursSummary(): { weekdays: string; saturday: string; sunday: string } {
  const weekdays = Array.from(
    new Set(["Mon", "Tue", "Wed", "Thu", "Fri"].map((key) => hoursOf(key)))
  ).join(" / ");
  return { weekdays, saturday: hoursOf("Sat"), sunday: hoursOf("Sun") };
}

// "às 14:35" se for hoje, "a 20/12 às 03:10" se for outro dia (no fuso indicado).
export function formatResumeTime(
  when: Date | string | number,
  timeZone: string = "Africa/Maputo"
): string {
  const date = new Date(when);
  const dayKey = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
  const time = new Intl.DateTimeFormat("pt-PT", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  if (dayKey(date) === dayKey(new Date())) return `às ${time}`;
  const day = new Intl.DateTimeFormat("pt-PT", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
  }).format(date);
  return `a ${day} às ${time}`;
}
