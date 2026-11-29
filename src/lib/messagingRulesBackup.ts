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

export interface DatabaseSchema {
  campaigns: CampaignRecord[];
  logs: LogEntry[];
  optOuts: OptOutEntry[];
  optOutTokens: OptOutTokenEntry[];
  adminAuth?: AdminAuthRecord;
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

export function isOptedOut(
  db: Pick<DatabaseSchema, "optOuts">,
  channel: Channel,
  address: string
): boolean {
  const normalized = normalizeAddress(channel, address);
  return db.optOuts.some(
    (entry) => entry.channel === channel && entry.normalizedAddress === normalized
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
  Sat: [8 * 60, 23 * 60], // sábado 08:00 às 23:00
  // Sun: [9 * 60, 13 * 60], // tire o // para abrir ao domingo
};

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
