import {
  useState,
  useMemo,
  useEffect,
  type FormEvent,
  type ChangeEvent,
} from "react";
import {
  Send,
  Upload,
  CheckCircle2,
  AlertTriangle,
  MessageSquare,
  Mail,
  Users,
  Calendar,
  Check,
  ArrowLeft,
  MoreVertical,
  Wifi,
  Battery,
  X,
  ImagePlus,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import { readSheet } from "read-excel-file/browser";
import { apiRequest } from "../lib/apiClient";
import {
  extractEmailsFromRows,
  parseContactRows,
  parseDelimitedText,
  toE164,
  type ImportProblem,
} from "../lib/phone";
import {
  normalizeAddress,
  withinBusinessHours,
  nextAllowedTime,
  getBusinessSchedule,
  formatResumeTime,
  type Channel,
} from "../lib/messagingRules";
import type { CreateCampaignResponse, StatusResponse } from "../types/api";
import type { TemplateItem } from "../types/templates";
import { BrandLogo } from "./BrandLogo";
import { textsAreEqual } from "../lib/templateSimilarity";
import { TemplateManager } from "./TemplateManager";

type EmailBlock =
  | { id: string; kind: "main" }
  | { id: string; kind: "text"; text: string }
  | { id: string; kind: "image"; file: File; url: string };

interface CapacityResponse {
  newCount: number;
  remaining: number | null;
  overflow: number;
  firstFreeAt: string | null;
  tooLong: boolean;
}

const MAX_EMAIL_IMAGES = 6;
const MAX_EMAIL_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_EMAIL_TOTAL_BYTES = 4 * 1024 * 1024;

async function uploadPendingImage(
  file: File,
  token: string,
  onUnauthorized: () => void
): Promise<string> {
  const response = await fetch("/api/template-images/pending", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": file.type },
    body: file,
  });
  if (response.status === 401) onUnauthorized();
  const data = (await response.json().catch(() => null)) as {
    imageId?: string;
    error?: string;
  } | null;
  if (!response.ok || !data?.imageId) {
    throw new Error(data?.error || "Não foi possível enviar a imagem.");
  }
  return data.imageId;
}

interface CampaignComposerProps {
  token: string;
  status: StatusResponse | null;
  onUnauthorized: () => void;
  onCreated: () => void;
}

interface SavedListSummary {
  id: string;
  name: string;
  total: number;
  withPhone: number;
  withEmail: number;
}

interface ImportReport {
  fileName: string;
  added: number;
  duplicates: number;
  problems: ImportProblem[];
}

function parseRecipientText(raw: string, channel: Channel): string[] {
  const tokens = raw
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const token of tokens) {
    const key = normalizeAddress(channel, token);
    if (key && !seen.has(key)) {
      seen.add(key);
      unique.push(token);
    }
  }
  return unique;
}

// Botão "Testar Mensagem" da página Envio em Massa.
// false = escondido, true = visível.
const SHOW_TEST_BUTTON = false;

// Mostra o editor de texto para criar modelos novos nesta app (WhatsApp).
// false = só se escolhem modelos aprovados e a criação é feita na Meta.
const SHOW_TEMPLATE_EDITOR = false;

const OPEN_ROWS = getBusinessSchedule().filter((row) => row.hours !== "Fechado");

const DEFAULT_SAMPLE_MESSAGE =
  "Olá, prezado cliente!\nA Vigor Comercial Lda agradece a sua preferência!\nEstamos sempre ao seu dispor para oferecer as melhores soluções.\n\n+351 913 678 209\n\nJuntos, construímos um futuro melhor!\nVigor Comercial Lda";

export function CampaignComposer({
  token,
  status,
  onUnauthorized,
  onCreated,
}: CampaignComposerProps) {
  const [channel, setChannel] = useState<Channel>("whatsapp");
  const [subject, setSubject] = useState("Mensagem da Vigor Comercial Lda");
  const [message, setMessage] = useState(DEFAULT_SAMPLE_MESSAGE);
  const [clearedMessage, setClearedMessage] = useState<string | null>(null);
  const [capacityWarning, setCapacityWarning] = useState<CapacityResponse | null>(null);
  const [recipientsRaw, setRecipientsRaw] = useState("");
  const [scheduleEnabled, setScheduleEnabled] = useState(true);
  const [scheduledLocal, setScheduledLocal] = useState("");
  const [consentConfirmed, setConsentConfirmed] = useState(true);
  const [selectedTemplate, setSelectedTemplate] =
    useState<TemplateItem | null>(null);
  const [draftImageUrl, setDraftImageUrl] = useState<string | null>(null);
  const [approvedImageUrl, setApprovedImageUrl] = useState<string | null>(null);
  const [emailBlocks, setEmailBlocks] = useState<EmailBlock[]>([
    { id: "main", kind: "main" },
  ]);

  const [importing, setImporting] = useState(false);
  const [savedLists, setSavedLists] = useState<SavedListSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);

  const [testModalOpen, setTestModalOpen] = useState(false);
  const [testRecipient, setTestRecipient] = useState("");
  const [testSending, setTestSending] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdResult, setCreatedResult] =
    useState<CreateCampaignResponse | null>(null);

  const timeZone = status?.timeZone || "Africa/Maputo";

  const [varValues, setVarValues] = useState<string[]>([]);
  const [btnValues, setBtnValues] = useState<Record<number, string>>({});
  const tplExtra = selectedTemplate as unknown as
    | (TemplateItem & {
        bodyVariables?: string[];
        buttons?: Array<{ type: string; text: string; urlVariable?: boolean }>;
      })
    | null;
  const bodyVars: string[] = tplExtra?.bodyVariables ?? [];
  const urlButtons = (tplExtra?.buttons ?? [])
    .map((b, index) => ({ b, index }))
    .filter((x) => x.b.urlVariable);

  const approvedImageName =
    selectedTemplate && selectedTemplate.hasImage ? selectedTemplate.name : null;
  useEffect(() => {
    setApprovedImageUrl(null);
    if (!approvedImageName) return;
    let cancelled = false;
    let url: string | null = null;
    fetch(`/api/template-images/${encodeURIComponent(approvedImageName)}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (cancelled || !blob) return;
        url = URL.createObjectURL(blob);
        setApprovedImageUrl(url);
      })
      .catch(() => {
        // Sem imagem na pré-visualização; o envio não é afetado.
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [approvedImageName, token]);

  const parsedRecipients = useMemo(
    () => parseRecipientText(recipientsRaw, channel),
    [recipientsRaw, channel]
  );

  // Texto que aparece na pré-visualização e que será realmente enviado.
  // No WhatsApp é o texto do modelo aprovado; nos outros canais é a mensagem.
  // Rascunho: o texto da caixa (e a imagem escolhida) ainda não foi aprovado.
  const showingDraft =
    channel === "whatsapp" &&
    SHOW_TEMPLATE_EDITOR &&
    (draftImageUrl !== null ||
      !selectedTemplate ||
      !textsAreEqual(message, selectedTemplate.body));
  const previewText =
    channel === "whatsapp"
      ? showingDraft
        ? message.trim()
        : selectedTemplate?.body || ""
      : message.trim();
  const previewImageUrl =
    channel === "whatsapp"
      ? showingDraft
        ? draftImageUrl
        : approvedImageUrl
      : null;
  const previewMissingImage =
    channel === "whatsapp" &&
    !showingDraft &&
    selectedTemplate?.headerFormat === "IMAGE" &&
    !selectedTemplate.hasImage;

  const scheduleEstimate = useMemo(() => {
    const requested =
      scheduleEnabled && scheduledLocal
        ? new Date(scheduledLocal)
        : new Date();
    if (Number.isNaN(requested.getTime())) {
      return {
        valid: false,
        adjusted: false,
        formatted: "Data inválida",
      };
    }
    const isInside = withinBusinessHours(requested, timeZone);
    const effective = isInside
      ? requested
      : nextAllowedTime(requested, timeZone);
    const formatted = new Intl.DateTimeFormat("pt-PT", {
      timeZone,
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(effective);
    return {
      valid: true,
      adjusted: !isInside,
      formatted,
    };
  }, [scheduleEnabled, scheduledLocal, timeZone]);

  const providerMissing = useMemo(() => {
    if (!status) return false;
    if (channel === "whatsapp") return !status.providers.whatsappConfigured;
    if (channel === "sms") return !status.providers.smsConfigured;
    return (
      !status.providers.emailConfigured ||
      !status.providers.publicBaseUrlConfigured
    );
  }, [channel, status]);

  function appendRecipients(content: string) {
    if (!content.trim()) return;
    setRecipientsRaw((prev) => (prev.trim() ? `${prev.trim()}\n${content}` : content));
  }

  useEffect(() => {
    let cancelled = false;
    apiRequest<SavedListSummary[]>("/api/contact-lists", { token, onUnauthorized })
      .then((data) => {
        if (!cancelled) setSavedLists(data);
      })
      .catch(() => {
        // Sem listas guardadas o envio manual continua a funcionar.
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function handleSelectList(id: string) {
    if (!id) return;
    setError(null);
    setListNotice(null);
    setLoadingList(true);
    try {
      const data = await apiRequest<{ name: string; addresses: string[] }>(
        `/api/contact-lists/${encodeURIComponent(id)}?channel=${channel}`,
        { token, onUnauthorized }
      );
      if (data.addresses.length === 0) {
        setListNotice(
          channel === "email"
            ? `A lista "${data.name}" não tem endereços de e-mail.`
            : `A lista "${data.name}" não tem números de telefone.`
        );
      } else {
        appendRecipients(data.addresses.join("\n"));
        setListNotice(
          `${data.addresses.length} contacto(s) da lista "${data.name}" adicionado(s). Os repetidos são ignorados.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível carregar a lista.");
    } finally {
      setLoadingList(false);
    }
  }

  async function handleFileImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    setImportReport(null);

    const lowerName = file.name.toLowerCase();
    if (lowerName.endsWith(".xls")) {
      setError(
        "O formato antigo .xls não é suportado. No Excel, use Guardar como e escolha .xlsx ou CSV."
      );
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError("O ficheiro é demasiado grande (máximo 5 MB).");
      return;
    }

    setImporting(true);
    try {
      // Excel: lê só a primeira folha. CSV e TXT: lê o texto do ficheiro.
      const isExcel = lowerName.endsWith(".xlsx");
      const rows = isExcel ? ((await readSheet(file)) as unknown[][]) : null;
      const text = isExcel ? "" : await file.text();

      if (channel === "email") {
        const emails = rows ? extractEmailsFromRows(rows) : [];
        appendRecipients(rows ? emails.join("\n") : text);
        setImportReport({
          fileName: file.name,
          added: rows ? emails.length : text.split(/[\n,;]+/).filter((v) => v.trim()).length,
          duplicates: 0,
          problems: [],
        });
        return;
      }

      const result = rows ? parseContactRows(rows) : parseDelimitedText(text);
      appendRecipients(result.phones.join("\n"));
      setImportReport({
        fileName: file.name,
        added: result.phones.length,
        duplicates: result.duplicates,
        problems: result.problems,
      });
    } catch {
      setError(
        "Não foi possível ler o ficheiro. Confirme que é um .xlsx válido ou um CSV/TXT."
      );
    } finally {
      setImporting(false);
    }
  }

  function newBlockId(): string {
    return `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  function addTextBlock() {
    setEmailBlocks((prev) => [...prev, { id: newBlockId(), kind: "text", text: "" }]);
  }

  function addImageBlocks(files: File[]) {
    let count = 0;
    let total = 0;
    for (const block of emailBlocks) {
      if (block.kind === "image") {
        count += 1;
        total += block.file.size;
      }
    }
    const accepted: EmailBlock[] = [];
    for (const file of files) {
      if (count + accepted.length >= MAX_EMAIL_IMAGES) {
        setError(`No máximo ${MAX_EMAIL_IMAGES} imagens por e-mail.`);
        break;
      }
      if (file.type !== "image/jpeg" && file.type !== "image/png") {
        setError("As imagens têm de ser JPEG ou PNG.");
        continue;
      }
      if (file.size > MAX_EMAIL_IMAGE_BYTES) {
        setError("Cada imagem do e-mail pode ter no máximo 2 MB.");
        continue;
      }
      if (total + file.size > MAX_EMAIL_TOTAL_BYTES) {
        setError("As imagens juntas podem ter no máximo 4 MB.");
        break;
      }
      total += file.size;
      accepted.push({ id: newBlockId(), kind: "image", file, url: URL.createObjectURL(file) });
    }
    if (accepted.length > 0) setEmailBlocks((prev) => [...prev, ...accepted]);
  }

  function removeEmailBlock(id: string) {
    setEmailBlocks((prev) => {
      const target = prev.find((b) => b.id === id);
      if (target && target.kind === "image") URL.revokeObjectURL(target.url);
      return prev.filter((b) => b.id !== id);
    });
  }

  function moveEmailBlock(id: string, delta: -1 | 1) {
    setEmailBlocks((prev) => {
      const index = prev.findIndex((b) => b.id === id);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function updateTextBlock(id: string, text: string) {
    setEmailBlocks((prev) =>
      prev.map((b) => (b.id === id && b.kind === "text" ? { ...b, text } : b))
    );
  }

  function resetEmailBlocks() {
    setEmailBlocks((prev) => {
      for (const b of prev) {
        if (b.kind === "image") URL.revokeObjectURL(b.url);
      }
      return [{ id: "main", kind: "main" }];
    });
  }

  // Envia as imagens e devolve os blocos pela ordem escolhida (null = e-mail simples).
  async function buildEmailBlocksPayload(): Promise<{
    blocks: Array<{ type: "text"; text: string } | { type: "image"; imageId: string; name: string }>;
    plainText: string;
  } | null> {
    if (emailBlocks.length <= 1) return null;
    const blocks: Array<{ type: "text"; text: string } | { type: "image"; imageId: string; name: string }> = [];
    const texts: string[] = [];
    for (const block of emailBlocks) {
      if (block.kind === "image") {
        blocks.push({
          type: "image",
          imageId: await uploadPendingImage(block.file, token, onUnauthorized),
          name: block.file.name,
        });
      } else {
        const value = (block.kind === "main" ? message : block.text).trim();
        if (!value) continue;
        blocks.push({ type: "text", text: value });
        texts.push(value);
      }
    }
    const plainText =
      texts.join("\n\n") || subject.trim() || "Mensagem da Vigor Comercial Lda";
    return { blocks, plainText };
  }

  async function handleSubmit(event: FormEvent | null, skipCapacityCheck: boolean = false) {
    event?.preventDefault();
    setError(null);
    setCreatedResult(null);
    setCapacityWarning(null);

    if (channel === "whatsapp") {
      if (!selectedTemplate) {
        setError(
          "Escolha um modelo aprovado do WhatsApp antes de agendar a campanha."
        );
        return;
      }
    } else if (!message.trim() && !(channel === "email" && emailBlocks.length > 1)) {
      setError("Escreva o conteúdo da mensagem antes de agendar.");
      return;
    }
    if (parsedRecipients.length === 0) {
      setError("Adicione pelo menos um destinatário na lista.");
      return;
    }

    // WhatsApp e SMS: cada número precisa de indicativo (+258...). Guardamos o formato internacional.
    let recipientsToSend = parsedRecipients;
    if (channel !== "email") {
      const invalid: string[] = [];
      const fixed: string[] = [];
      for (const entry of parsedRecipients) {
        const result = toE164(entry);
        if (result.ok) fixed.push(result.phone);
        else invalid.push(`${entry} (${result.reason})`);
      }
      if (invalid.length > 0) {
        setError(
          `${invalid.length} número(s) inválido(s). Primeiro: ${invalid[0]}${
            invalid.length > 1 ? ` — e mais ${invalid.length - 1}.` : ""
          }`
        );
        return;
      }
      recipientsToSend = Array.from(new Set(fixed));
    }
    if (
      channel === "whatsapp" &&
      (bodyVars.some((_, i) => !(varValues[i] ?? "").trim()) ||
        urlButtons.some((x) => !(btnValues[x.index] ?? "").trim()))
    ) {
      setError("Preencha todas as variáveis do modelo.");
      return;
    }
    if (!consentConfirmed) {
      setError(
        "Confirme que todos os destinatários autorizaram comunicações por este canal."
      );
      return;
    }

    if (channel === "whatsapp" && !skipCapacityCheck) {
      try {
        const capacity = await apiRequest<CapacityResponse>("/api/whatsapp/capacity", {
          method: "POST",
          body: { recipients: recipientsToSend },
          token,
          onUnauthorized,
        });
        if (capacity.overflow > 0) {
          setCapacityWarning(capacity);
          return;
        }
      } catch {
        // Se a verificação falhar, a campanha segue e o servidor controla o ritmo.
      }
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        channel,
        message:
          channel === "whatsapp" && selectedTemplate
            ? selectedTemplate.body
            : message.trim(),
        recipients: recipientsToSend,
      };
      if (channel === "whatsapp" && selectedTemplate) {
        payload.templateName = selectedTemplate.name;
        payload.templateLang = selectedTemplate.language;
        if (bodyVars.length > 0 || urlButtons.length > 0) {
          payload.templateParams = {
            body: bodyVars.map((_, i) => varValues[i] ?? ""),
            buttons: btnValues,
          };
        }
      }
      if (channel === "email") {
        payload.subject = subject.trim() || "Mensagem da Vigor Comercial Lda";
        const blocksPayload = await buildEmailBlocksPayload();
        if (blocksPayload) {
          payload.emailBlocks = blocksPayload.blocks;
          payload.message = blocksPayload.plainText;
        }
      }
      if (scheduleEnabled && scheduledLocal) {
        payload.scheduledAt = new Date(scheduledLocal).toISOString();
      }
      const res = await apiRequest<CreateCampaignResponse>("/api/campaigns", {
        method: "POST",
        body: payload,
        token,
        onUnauthorized,
      });
      setCreatedResult(res);
      resetEmailBlocks();
      setRecipientsRaw("");
      setImportReport(null);
      setScheduledLocal("");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro ao criar a campanha."
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSendTest(event: FormEvent) {
    event.preventDefault();
    if (!testRecipient.trim()) return;
    setError(null);
    setTestNotice(null);

    if (channel === "whatsapp") {
      if (!selectedTemplate) {
        setTestModalOpen(false);
        setError(
          "Escolha um modelo aprovado do WhatsApp antes de enviar o teste."
        );
        return;
      }
    } else if (!message.trim()) {
      return;
    }

    let testAddress = testRecipient.trim();
    if (channel !== "email") {
      const result = toE164(testAddress);
      if (!result.ok) {
        setTestModalOpen(false);
        setError(`Número de teste inválido: ${result.reason}`);
        return;
      }
      testAddress = result.phone;
    }

    setTestSending(true);
    try {
      const payload: Record<string, unknown> = {
        channel,
        message:
          channel === "whatsapp" && selectedTemplate
            ? selectedTemplate.body
            : message.trim(),
        recipients: [testAddress],
      };
      if (channel === "whatsapp" && selectedTemplate) {
        payload.templateName = selectedTemplate.name;
        payload.templateLang = selectedTemplate.language;
        if (bodyVars.length > 0 || urlButtons.length > 0) {
          payload.templateParams = {
            body: bodyVars.map((_, i) => varValues[i] ?? ""),
            buttons: btnValues,
          };
        }
      }
      if (channel === "email") {
        payload.subject = `[Teste] ${subject.trim() || "Mensagem da Vigor Comercial Lda"}`;
        const blocksPayload = await buildEmailBlocksPayload();
        if (blocksPayload) {
          payload.emailBlocks = blocksPayload.blocks;
          payload.message = blocksPayload.plainText;
        }
      }
      const res = await apiRequest<CreateCampaignResponse>("/api/campaigns", {
        method: "POST",
        body: payload,
        token,
        onUnauthorized,
      });
      setTestNotice(
        `Mensagem de teste colocada em fila (${res.campaign.id}) para ${testRecipient.trim()}.`
      );
      setTestRecipient("");
      setTestModalOpen(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Não foi possível agendar o teste."
      );
    } finally {
      setTestSending(false);
    }
  }

  const nowTime = useMemo(() => {
    try {
      return new Intl.DateTimeFormat("pt-PT", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date());
    } catch {
      return "11:20";
    }
  }, [timeZone]);

  const smsSegments =
    channel === "sms" && message.length > 0
      ? Math.ceil(message.length / 160)
      : 0;

  const emailMainText =
    message.trim() ||
    "Escreva o conteúdo do e-mail para pré-visualizar a apresentação.";

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
      <form
        onSubmit={handleSubmit}
        className="xl:col-span-7 bg-white border border-zinc-200 rounded-2xl p-6 space-y-5 shadow-xs"
      >
        <div className="flex items-center gap-3 pb-2">
          <span className="h-7 w-7 rounded-full bg-[#B8892E] text-white text-xs font-bold flex items-center justify-center shrink-0 tabular-nums">
            1
          </span>
          <h2 className="text-lg font-semibold text-zinc-950">
            Criar Campanha
          </h2>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            {error}
          </div>
        )}

        {testNotice && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 flex items-center justify-between gap-3">
            <span>{testNotice}</span>
            <button
              type="button"
              onClick={() => setTestNotice(null)}
              className="text-emerald-700 hover:text-emerald-950 p-1 cursor-pointer"
              aria-label="Fechar aviso"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {createdResult && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3.5 text-sm text-emerald-900 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
              <div>
                <div className="font-medium">
                  Campanha {createdResult.campaign.id} agendada
                </div>
                <div className="text-xs text-emerald-800 mt-0.5 font-mono tabular-nums">
                  {createdResult.campaign.total} elegíveis ·{" "}
                  {createdResult.campaign.excludedOptOutCount} excluídos por
                  cancelamento
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onCreated}
              className="text-xs font-semibold text-emerald-900 underline underline-offset-2 hover:text-emerald-700 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Ver em Campanhas
            </button>
          </div>
        )}

        <div>
          <label className="block text-sm font-semibold text-zinc-900 mb-2.5">
            Canais de Envio
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <button
              type="button"
              onClick={() => setChannel("whatsapp")}
              className={`relative min-h-[52px] flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-xl border text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
                channel === "whatsapp"
                  ? "border-[#C89B3C] bg-[#FDFBF6] text-zinc-950 ring-1 ring-[#C89B3C]"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span className="h-6 w-6 rounded-full bg-[#25D366] text-white flex items-center justify-center shrink-0">
                <MessageSquare className="h-3.5 w-3.5" />
              </span>
              <span>WhatsApp</span>
              {channel === "whatsapp" && (
                <span className="absolute -top-2 -right-2 h-5 w-5 rounded-full bg-[#B8892E] text-white flex items-center justify-center">
                  <Check className="h-3 w-3" />
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setChannel("sms")}
              className={`relative min-h-[52px] flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-xl border text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
                channel === "sms"
                  ? "border-[#C89B3C] bg-[#FDFBF6] text-zinc-950 ring-1 ring-[#C89B3C]"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span className="h-6 w-6 rounded-md bg-sky-600 text-white flex items-center justify-center shrink-0">
                <MessageSquare className="h-3.5 w-3.5" />
              </span>
              <span>SMS</span>
              {channel === "sms" && (
                <span className="absolute -top-2 -right-2 h-5 w-5 rounded-full bg-[#B8892E] text-white flex items-center justify-center">
                  <Check className="h-3 w-3" />
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setChannel("email")}
              className={`relative min-h-[52px] flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-xl border text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
                channel === "email"
                  ? "border-[#C89B3C] bg-[#FDFBF6] text-zinc-950 ring-1 ring-[#C89B3C]"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span className="h-6 w-6 rounded-md bg-blue-600 text-white flex items-center justify-center shrink-0">
                <Mail className="h-3.5 w-3.5" />
              </span>
              <span>E-mail</span>
              {channel === "email" && (
                <span className="absolute -top-2 -right-2 h-5 w-5 rounded-full bg-[#B8892E] text-white flex items-center justify-center">
                  <Check className="h-3 w-3" />
                </span>
              )}
            </button>
          </div>
        </div>

        {channel === "email" && (
          <div>
            <label
              htmlFor="campaign-subject"
              className="block text-sm font-semibold text-zinc-900 mb-1.5"
            >
              Assunto do E-mail
            </label>
            <input
              id="campaign-subject"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Mensagem da Vigor Comercial Lda"
              className="w-full min-h-[42px] rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-sm text-zinc-900 focus:border-[#B8892E] focus:outline-none focus:ring-2 focus:ring-[#B8892E]/15"
            />
          </div>
        )}

        <div className={channel === "whatsapp" && !SHOW_TEMPLATE_EDITOR ? "hidden" : undefined}>
          <div className="flex items-center justify-between gap-4 mb-1.5">
            <label
              htmlFor="campaign-message"
              className="block text-sm font-semibold text-zinc-900"
            >
              {channel === "whatsapp" ? "Texto do novo modelo" : "Mensagem"}
            </label>
            <div className="flex items-center gap-3">
              {message.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setClearedMessage(message);
                    setMessage("");
                  }}
                  className="text-xs font-medium text-zinc-600 underline underline-offset-2 hover:text-zinc-950 cursor-pointer"
                >
                  Limpar tudo
                </button>
              ) : (
                clearedMessage !== null && (
                  <button
                    type="button"
                    onClick={() => {
                      setMessage(clearedMessage);
                      setClearedMessage(null);
                    }}
                    className="text-xs font-medium text-zinc-600 underline underline-offset-2 hover:text-zinc-950 cursor-pointer"
                  >
                    Desfazer
                  </button>
                )
              )}
              <span className="text-xs text-zinc-500 font-mono tabular-nums">
                {message.length}/1024
                {channel === "sms" && smsSegments > 0
                  ? ` · ${smsSegments} seg.`
                  : ""}
              </span>
            </div>
          </div>
          <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 flex flex-col sm:flex-row gap-4 items-center">
            <textarea
              id="campaign-message"
              rows={6}
              maxLength={1024}
              value={message}
              onChange={(e) => {
                setMessage(e.target.value);
                setClearedMessage(null);
              }}
              placeholder="Escreva a mensagem comercial da Vigor Comercial Lda..."
              className="w-full flex-1 rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#B8892E] focus:outline-none focus:ring-2 focus:ring-[#B8892E]/15"
            />
            <div className="hidden sm:flex shrink-0 flex-col items-center justify-center px-2">
              <BrandLogo size="xl" />
            </div>
          </div>
        </div>

        {channel === "email" && (
          <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900">
                Estrutura do e-mail (imagens e textos)
              </h3>
              <p className="mt-1 text-[11px] text-zinc-500 leading-relaxed">
                O e-mail mostra os blocos pela ordem desta lista. A caixa Mensagem acima é o
                bloco Mensagem principal; use as setas para o pôr antes ou depois das imagens.
              </p>
            </div>
            <ul className="space-y-2">
              {emailBlocks.map((block, index) => (
                <li
                  key={block.id}
                  className="flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50 p-2"
                >
                  <div className="min-w-0 flex-1">
                    {block.kind === "main" && (
                      <div className="py-1 text-xs text-zinc-700">
                        <span className="font-semibold">Mensagem principal</span> (o texto da
                        caixa acima)
                      </div>
                    )}
                    {block.kind === "text" && (
                      <textarea
                        rows={3}
                        maxLength={2000}
                        value={block.text}
                        onChange={(e) => updateTextBlock(block.id, e.target.value)}
                        placeholder="Texto adicional"
                        aria-label="Texto adicional"
                        className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900"
                      />
                    )}
                    {block.kind === "image" && (
                      <div className="flex items-center gap-3">
                        <img
                          src={block.url}
                          alt=""
                          className="h-14 w-14 rounded-lg border border-zinc-200 object-cover"
                        />
                        <span className="min-w-0 flex-1 truncate text-xs text-zinc-600">
                          {block.file.name}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => moveEmailBlock(block.id, -1)}
                      disabled={index === 0}
                      aria-label="Mover para cima"
                      className="p-1.5 text-zinc-600 hover:text-zinc-950 disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowUp className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveEmailBlock(block.id, 1)}
                      disabled={index === emailBlocks.length - 1}
                      aria-label="Mover para baixo"
                      className="p-1.5 text-zinc-600 hover:text-zinc-950 disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowDown className="h-4 w-4" />
                    </button>
                    {block.kind !== "main" && (
                      <button
                        type="button"
                        onClick={() => removeEmailBlock(block.id)}
                        aria-label="Remover bloco"
                        className="p-1.5 text-zinc-500 hover:text-red-600 cursor-pointer"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={addTextBlock}
                className="min-h-[40px] inline-flex items-center rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 cursor-pointer"
              >
                + Texto
              </button>
              <label className="min-h-[40px] inline-flex items-center gap-2 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 cursor-pointer">
                <ImagePlus className="h-3.5 w-3.5" />
                <span>Adicionar imagens</span>
                <input
                  type="file"
                  multiple
                  accept="image/jpeg,image/png"
                  className="sr-only"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    if (files.length === 0) return;
                    setError(null);
                    addImageBlocks(files);
                  }}
                />
              </label>
            </div>
            <p className="text-[11px] text-zinc-500 leading-relaxed">
              JPEG ou PNG, até 2 MB cada, no máximo 6 imagens e 4 MB no total. As imagens vão
              dentro de cada e-mail, por isso prefira imagens leves.
            </p>
          </div>
        )}

        {channel === "whatsapp" && (
          <TemplateManager
            token={token}
            onUnauthorized={onUnauthorized}
            draft={message}
            selected={selectedTemplate}
            onDraftImageChange={setDraftImageUrl}
            showCreator={SHOW_TEMPLATE_EDITOR}
            onSelect={(template) => {
              setSelectedTemplate(template);
              setVarValues([]);
              setBtnValues({});
              if (template) setMessage(template.body);
            }}
          />
        )}

        {channel === "whatsapp" &&
          selectedTemplate &&
          (bodyVars.length > 0 || urlButtons.length > 0) && (
            <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900">
                  Variáveis do modelo
                </h3>
                <p className="mt-1 text-[11px] text-zinc-500 leading-relaxed">
                  O mesmo valor é usado para todos os destinatários desta campanha.
                </p>
              </div>
              {bodyVars.map((name, i) => (
                <div key={`v-${name}`}>
                  <label
                    htmlFor={`tpl-var-${i}`}
                    className="block text-xs font-semibold text-zinc-900 mb-1.5"
                  >
                    {`Texto da variável {{${name}}}`}
                  </label>
                  <input
                    id={`tpl-var-${i}`}
                    type="text"
                    maxLength={200}
                    value={varValues[i] ?? ""}
                    onChange={(e) =>
                      setVarValues((prev) => {
                        const next = [...prev];
                        next[i] = e.target.value;
                        return next;
                      })
                    }
                    className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 focus:border-[#B8892E] focus:outline-none"
                  />
                </div>
              ))}
              {urlButtons.map((x) => (
                <div key={`b-${x.index}`}>
                  <label
                    htmlFor={`tpl-btn-${x.index}`}
                    className="block text-xs font-semibold text-zinc-900 mb-1.5"
                  >
                    {`Parte final do link do botão "${x.b.text}"`}
                  </label>
                  <input
                    id={`tpl-btn-${x.index}`}
                    type="text"
                    maxLength={200}
                    value={btnValues[x.index] ?? ""}
                    onChange={(e) =>
                      setBtnValues((prev) => ({ ...prev, [x.index]: e.target.value }))
                    }
                    className="w-full min-h-[40px] rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 font-mono focus:border-[#B8892E] focus:outline-none"
                  />
                </div>
              ))}
            </div>
          )}

        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label
              htmlFor="campaign-recipients"
              className="inline-flex items-center gap-2 text-sm font-semibold text-zinc-900"
            >
              <Users className="h-4 w-4 text-zinc-700" />
              <span>Lista de Destinatários</span>
            </label>

            <div className="flex items-center gap-3">
              <span className="text-xs font-mono text-zinc-600 tabular-nums">
                {parsedRecipients.length} contacto(s)
              </span>
              <select
                value=""
                onChange={(e) => void handleSelectList(e.target.value)}
                disabled={loadingList || savedLists.length === 0}
                aria-label="Adicionar contactos de uma lista guardada"
                className="min-h-[36px] max-w-[14rem] rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 disabled:opacity-60"
              >
                <option value="">
                  {savedLists.length === 0
                    ? "Sem listas guardadas"
                    : loadingList
                      ? "A carregar..."
                      : "Listas guardadas..."}
                </option>
                {savedLists.map((list) => (
                  <option key={list.id} value={list.id}>
                    {list.name} ({channel === "email" ? list.withEmail : list.withPhone})
                  </option>
                ))}
              </select>
              <label className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 cursor-pointer whitespace-nowrap">
                <Upload className="h-3.5 w-3.5" />
                <span>{importing ? "A ler..." : "Escolher Lista"}</span>
                <input
                  type="file"
                  accept=".xlsx,.csv,.txt"
                  onChange={handleFileImport}
                  className="sr-only"
                />
              </label>
            </div>
          </div>

          <textarea
            id="campaign-recipients"
            rows={3}
            value={recipientsRaw}
            onChange={(e) => setRecipientsRaw(e.target.value)}
            placeholder={
              channel === "email"
                ? "Cole os endereços de e-mail ou importe um ficheiro CSV/TXT (ex.: cliente@empresa.pt)"
                : "Cole os números internacionais ou importe um ficheiro CSV/TXT (ex.: +351912345678, +258841234567)"
            }
            className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-[#B8892E] focus:outline-none focus:ring-2 focus:ring-[#B8892E]/15"
          />

          <p className="text-xs text-zinc-500 leading-relaxed">
            {channel === "email"
              ? "Ficheiros .xlsx, .csv ou .txt com endereços de e-mail."
              : "Ficheiros .xlsx, .csv ou .txt. Use duas colunas, indicativo e número (por exemplo 258 e 873986667), ou uma coluna com o número completo (+258873986667). No Excel só é lida a primeira folha."}
          </p>

          {listNotice && <p className="text-xs font-medium text-emerald-700">{listNotice}</p>}

          {parsedRecipients.length > 50000 && (
            <p className="text-xs font-medium text-red-700">
              O máximo é 50000 contactos por campanha.
            </p>
          )}

          {importReport && (
            <div className="rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-xs text-zinc-800 space-y-1.5">
              <div className="font-semibold truncate">{importReport.fileName}</div>
              <div>
                {importReport.added} contacto(s) válido(s) adicionado(s)
                {importReport.duplicates > 0
                  ? ` · ${importReport.duplicates} repetido(s) ignorado(s)`
                  : ""}
                {importReport.problems.length > 0
                  ? ` · ${importReport.problems.length} com erro (não adicionados)`
                  : ""}
              </div>
              {importReport.problems.length > 0 && (
                <ul className="list-disc pl-4 space-y-0.5 text-red-800">
                  {importReport.problems.slice(0, 8).map((problem, i) => (
                    <li key={`${problem.row}-${i}`}>
                      Linha {problem.row}: {problem.value} — {problem.reason}
                    </li>
                  ))}
                  {importReport.problems.length > 8 && (
                    <li>… e mais {importReport.problems.length - 8}.</li>
                  )}
                </ul>
              )}
            </div>
          )}
        </div>

        <div className="space-y-3">
          <div className="flex items-center justify-between gap-4">
            <div className="inline-flex items-center gap-2 text-sm font-semibold text-zinc-900">
              <Calendar className="h-4 w-4 text-zinc-700" />
              <span>Agendar Envio (Opcional)</span>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={scheduleEnabled}
              onClick={() => setScheduleEnabled((v) => !v)}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-150 cursor-pointer ${
                scheduleEnabled ? "bg-[#16A34A]" : "bg-zinc-300"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-xs transition-transform duration-150 ${
                  scheduleEnabled ? "translate-x-5" : "translate-x-0.5"
                }`}
              />
            </button>
          </div>

          {scheduleEnabled && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
              <input
                id="campaign-schedule"
                type="datetime-local"
                value={scheduledLocal}
                onChange={(e) => setScheduledLocal(e.target.value)}
                className="w-full min-h-[40px] rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 font-mono focus:border-[#B8892E] focus:outline-none"
              />
              <div className="text-xs text-zinc-600 font-mono tabular-nums">
                Início previsto: {scheduleEstimate.formatted}
              </div>
            </div>
          )}

          <div className="rounded-xl border border-[#BCE2C2] bg-[#EAF6EC] px-4 py-3 flex items-start gap-3">
            <span className="h-6 w-6 rounded-full bg-[#16A34A] text-white flex items-center justify-center shrink-0 mt-0.5">
              <Check className="h-3.5 w-3.5" />
            </span>
            <p className="text-xs text-zinc-800 leading-relaxed">
              O envio será feito automaticamente, dentro do horário de
              atendimento:{" "}
              {OPEN_ROWS.map((row, i) => (
                <span key={row.label}>
                  {i === 0 ? "" : i === OPEN_ROWS.length - 1 ? " e " : ", "}
                  <span className="font-semibold">{row.hours}</span> ({row.label})
                </span>
              ))}
              .
            </p>
          </div>
        </div>

        {providerMissing && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              As credenciais deste canal ainda não estão preenchidas no servidor.
              A campanha ficará agendada, mas o envio real requer configuração
              em <span className="font-medium">Configurações</span>.
            </div>
          </div>
        )}

        <label className="flex items-start gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={consentConfirmed}
            onChange={(e) => setConsentConfirmed(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-zinc-300 text-[#B8892E] focus:ring-[#B8892E]"
          />
          <span className="text-xs text-zinc-600 leading-relaxed">
            Confirmo o consentimento prévio dos destinatários para receber
            comunicações da Vigor Comercial Lda neste canal.
          </span>
        </label>

        {capacityWarning && (
          <div
            role="alert"
            className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 space-y-2.5"
          >
            <p className="font-semibold">Limite diário do WhatsApp</p>
            <p className="text-xs leading-relaxed">
              Restam {capacityWarning.remaining ?? 0} envios dentro do limite de 24 horas.
              Esta campanha tem {capacityWarning.newCount} contacto(s) novo(s):{" "}
              {Math.max(0, capacityWarning.newCount - capacityWarning.overflow)} seguem agora
              e {capacityWarning.overflow} ficam em espera
              {capacityWarning.firstFreeAt
                ? `, com a primeira vaga ${formatResumeTime(capacityWarning.firstFreeAt, timeZone)}`
                : ""}
              . A campanha continua sozinha
              {capacityWarning.tooLong ? " e vai demorar mais de um dia" : ""}.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleSubmit(null, true)}
                className="min-h-[40px] rounded-lg bg-[#B8892E] px-4 py-2 text-xs font-semibold text-white hover:bg-[#A47620] cursor-pointer"
              >
                Continuar mesmo assim
              </button>
              <button
                type="button"
                onClick={() => setCapacityWarning(null)}
                className="min-h-[40px] rounded-lg border border-zinc-300 bg-white px-4 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 cursor-pointer"
              >
                Cancelar
              </button>
            </div>
          </div>
        )}

        <div
          className={`grid grid-cols-1 gap-3 pt-1 ${
            SHOW_TEST_BUTTON ? "sm:grid-cols-2" : ""
          }`}
        >
          {SHOW_TEST_BUTTON && (
            <button
              type="button"
              onClick={() => setTestModalOpen(true)}
              className="min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl border border-zinc-200 bg-white px-5 py-2.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 transition-colors duration-150 whitespace-nowrap cursor-pointer"
            >
              <Send className="h-4 w-4 shrink-0" />
              <span>Testar Mensagem</span>
            </button>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#C89B3C] via-[#B8892E] to-[#A47620] px-5 py-2.5 text-sm font-semibold text-white hover:brightness-95 disabled:opacity-60 transition-all duration-150 whitespace-nowrap cursor-pointer shadow-xs"
          >
            <Send className="h-4 w-4 shrink-0" />
            <span>{submitting ? "A agendar..." : "Agendar Campanha"}</span>
          </button>
        </div>
      </form>

      <aside className="xl:col-span-5 flex flex-col items-center">
        <div className="w-full max-w-[380px]">
          <div className="rounded-xl bg-gradient-to-r from-[#D4A74A] via-[#C19235] to-[#A87A22] px-4 py-2.5 text-center text-sm font-semibold text-white shadow-xs mb-3">
            Pré-visualização da Mensagem
          </div>

          <div className="rounded-[32px] border-[8px] border-[#1E2E48] bg-white shadow-sm overflow-hidden">
            <div className="bg-[#075E54] text-white px-4 pt-2 pb-1 flex items-center justify-between text-[11px] font-mono">
              <span className="tabular-nums">{nowTime}</span>
              <div className="flex items-center gap-1.5">
                <Wifi className="h-3 w-3" />
                <Battery className="h-3.5 w-3.5" />
              </div>
            </div>

            {channel === "whatsapp" && (
              <>
                <div className="bg-[#075E54] text-white px-3 py-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <ArrowLeft className="h-4 w-4 shrink-0" />
                    <BrandLogo size="sm" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold truncate">
                        Vigor Comercial Lda
                      </div>
                      <div className="text-[11px] text-emerald-100 font-mono tabular-nums truncate">
                        {status?.whatsapp || "+351 913 678 209"}
                      </div>
                    </div>
                  </div>
                  <MoreVertical className="h-4 w-4 shrink-0 text-white/80" />
                </div>

                <div className="bg-[#EFEAE2] min-h-[420px] p-4 flex flex-col justify-start">
                  {showingDraft && (
                    <p className="ml-auto max-w-[92%] mb-1.5 text-right text-[10px] text-amber-800">
                      Rascunho: ainda não enviado para aprovação
                    </p>
                  )}
                  <div className="ml-auto max-w-[92%] rounded-xl rounded-tr-none bg-[#DCF8C6] px-3.5 py-3 text-xs text-zinc-900 shadow-xs space-y-2">
                    {previewImageUrl && (
                      <img
                        src={previewImageUrl}
                        alt="Imagem do modelo"
                        className="w-full max-h-48 rounded-lg object-cover"
                      />
                    )}
                    {previewMissingImage && (
                      <div className="rounded-lg bg-zinc-200 px-3 py-6 text-center text-[11px] text-zinc-600">
                        Imagem não guardada neste servidor
                      </div>
                    )}
                    <p className="whitespace-pre-wrap leading-relaxed">
                      {previewText ||
                        (SHOW_TEMPLATE_EDITOR
                          ? "Escreva o texto do modelo para ver como o cliente vai receber a mensagem no WhatsApp."
                          : "Escolha um modelo aprovado para ver como o cliente vai receber a mensagem no WhatsApp.")}
                    </p>
                    <div className="flex items-center justify-end gap-1 text-[10px] text-zinc-500 font-mono tabular-nums">
                      <span>{nowTime}</span>
                      <span className="text-sky-600 font-bold">✓✓</span>
                    </div>
                  </div>
                </div>
              </>
            )}

            {channel === "sms" && (
              <>
                <div className="bg-zinc-100 border-b border-zinc-200 px-3 py-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <ArrowLeft className="h-4 w-4 text-zinc-600 shrink-0" />
                    <BrandLogo size="sm" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-zinc-900 truncate">
                        Vigor Comercial Lda
                      </div>
                      <div className="text-[11px] text-zinc-500">
                        Mensagem SMS
                      </div>
                    </div>
                  </div>
                </div>

                <div className="bg-white min-h-[420px] p-4 flex flex-col justify-start">
                  <div className="text-center text-[11px] text-zinc-400 mb-3 font-mono tabular-nums">
                    Hoje · {nowTime}
                  </div>
                  <div className="ml-auto max-w-[92%] rounded-2xl rounded-tr-xs bg-sky-600 px-3.5 py-3 text-xs text-white leading-relaxed whitespace-pre-wrap">
                    {message.trim() ||
                      "Escreva o texto da mensagem para visualizar a prévia de SMS."}
                  </div>
                  <div className="mt-2 text-right text-[10px] text-zinc-400 font-mono tabular-nums">
                    {smsSegments} segmento(s) SMS
                  </div>
                </div>
              </>
            )}

            {channel === "email" && (
              <>
                <div className="bg-zinc-50 border-b border-zinc-200 px-4 py-3 space-y-1">
                  <div className="text-xs font-semibold text-zinc-900 truncate">
                    {subject.trim() || "Mensagem da Vigor Comercial Lda"}
                  </div>
                  <div className="text-[11px] text-zinc-500 truncate">
                    De: Vigor Comercial Lda
                  </div>
                </div>

                <div className="bg-white min-h-[420px] p-4 flex flex-col justify-between text-xs text-zinc-800">
                  <div className="space-y-3">
                    {emailBlocks.map((block) => {
                      if (block.kind === "image") {
                        return (
                          <img
                            key={block.id}
                            src={block.url}
                            alt="Imagem do e-mail"
                            className="w-full max-h-48 rounded-lg object-cover"
                          />
                        );
                      }
                      const value =
                        block.kind === "main" ? emailMainText : block.text.trim();
                      return value ? (
                        <p key={block.id} className="whitespace-pre-wrap leading-relaxed">
                          {value}
                        </p>
                      ) : null;
                    })}
                  </div>
                  <div className="pt-4 mt-6 border-t border-zinc-200 text-[11px] text-zinc-500">
                    Para deixar de receber estes e-mails, confirme o
                    cancelamento aqui: https://.../unsubscribe/...
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </aside>

      {testModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-zinc-200 rounded-2xl p-6 space-y-4 shadow-lg">
            <div className="flex items-center justify-between gap-4">
              <h3 className="text-base font-semibold text-zinc-950">
                Enviar Mensagem de Teste
              </h3>
              <button
                type="button"
                onClick={() => setTestModalOpen(false)}
                className="p-1 text-zinc-400 hover:text-zinc-800 cursor-pointer"
                aria-label="Fechar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-600 leading-relaxed">
              Escreva o seu próprio contacto, o número que vai receber o teste.
              O remetente é o número configurado no servidor. Canal
              selecionado: {channel.toUpperCase()}.
            </p>
            <form onSubmit={handleSendTest} className="space-y-4">
              <input
                type="text"
                required
                value={testRecipient}
                onChange={(e) => setTestRecipient(e.target.value)}
                placeholder={
                  channel === "email"
                    ? "seu-email@empresa.pt"
                    : "+351912345678"
                }
                className="w-full min-h-[42px] rounded-xl border border-zinc-300 px-3.5 py-2 font-mono text-xs text-zinc-900 focus:border-[#B8892E] focus:outline-none"
              />
              <div className="flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setTestModalOpen(false)}
                  className="min-h-[40px] px-4 py-2 rounded-xl border border-zinc-200 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={testSending}
                  className="min-h-[40px] px-4 py-2 rounded-xl bg-[#B8892E] text-xs font-semibold text-white hover:bg-[#A47620] disabled:opacity-60 cursor-pointer"
                >
                  {testSending ? "A enviar..." : "Enviar teste"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
