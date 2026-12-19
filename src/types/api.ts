import type {
  CampaignStatus,
  Channel,
  LogStatus,
  RecipientEntry,
} from "../lib/messagingRules";

export interface SessionResponse {
  authenticated: boolean;
  user?: string;
  requiresSetup: boolean;
  envConfigured: boolean;
}

export interface AuthSuccessResponse {
  token: string;
  user: string;
}

export interface ProvidersStatus {
  whatsappConfigured: boolean;
  whatsappWebhookConfigured: boolean;
  smsConfigured: boolean;
  smsWebhookConfigured: boolean;
  emailConfigured: boolean;
  publicBaseUrlConfigured: boolean;
}

export interface StatusResponse {
  company: string;
  whatsapp: string;
  timeZone: string;
  isWithinBusinessHours: boolean;
  nextAllowedTime: string | null;
  hours: {
    weekdays: string;
    saturday: string;
    sunday: string;
  };
  campaigns: number;
  pendingCampaigns: number;
  optOutsCount: number;
  logsCount: number;
  providers: ProvidersStatus;
  whatsappLimit?: {
    budget: number | null;
    allowed: number | null;
    used: number;
    remaining: number | null;
    reserve: number;
    blocked: boolean;
    resumesAt: string | null;
  } | null;
}

export interface CampaignSummary {
  id: string;
  channel: Channel;
  subject: string;
  message: string;
  status: CampaignStatus;
  scheduledAt: string;
  createdAt: string;
  total: number;
  sent: number;
  failed: number;
  skipped: number;
}

export interface CampaignDetail {
  id: string;
  channel: Channel;
  subject: string;
  message: string;
  status: CampaignStatus;
  scheduledAt: string;
  createdAt: string;
  recipients: RecipientEntry[];
  templateName?: string;
  templateHasImage?: boolean;
  legacyEmailImage?: boolean;
  emailLayout?: string;
  emailTextAfter?: string;
  emailBlocks?: Array<
    { type: "text"; text: string } | { type: "image"; key: string; name?: string }
  >;
}

export interface CreateCampaignResponse {
  message: string;
  campaign: {
    id: string;
    channel: Channel;
    status: CampaignStatus;
    scheduledAt: string;
    total: number;
    excludedOptOutCount: number;
  };
}

export interface LogItem {
  id: number;
  campaignId: string;
  recipient: string;
  status: LogStatus;
  detail: string;
  at: string;
}

export interface OptOutItem {
  channel: Channel;
  address: string;
  normalizedAddress: string;
  source: string;
  createdAt: string;
}

export interface CreateOptOutResponse {
  message: string;
  added: number;
  alreadyOptedOut: number;
}

export interface NotificationSettings {
  enabled: boolean;
  emails: string[];
}
