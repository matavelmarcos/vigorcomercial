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
