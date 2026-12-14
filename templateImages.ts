// Imagens dos modelos de WhatsApp. Cada modelo com imagem tem uma imagem guardada
// neste servidor (pasta template-images, fora do git). Serve de exemplo para a Meta
// aprovar o modelo e é a imagem enviada em cada mensagem.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import type { Express, Request, Response } from "express";
import { uploadMedia } from "./whatsapp.ts";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MEDIA_ID_MAX_AGE_MS = 25 * 24 * 60 * 60 * 1000;
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NAME_PATTERN = /^[a-z0-9_]{1,200}$/;
const PENDING_ID_PATTERN = /^[a-f0-9]{32}$/;

export interface ImageData {
  buffer: Buffer;
  mime: string;
  ext: string;
}
interface ImageEntry {
  file: string;
  mime: string;
  mediaId?: string;
  mediaIdAt?: number;
}
type ImageIndex = Record<string, ImageEntry>;

const imagesDir = (dir: string) => path.join(dir, "template-images");
const pendingDir = (dir: string) => path.join(imagesDir(dir), "pending");
const indexFile = (dir: string) => path.join(imagesDir(dir), "index.json");

function ensureDirs(dir: string): void {
  fs.mkdirSync(pendingDir(dir), { recursive: true, mode: 0o700 });
}

// O tipo vem do conteúdo do ficheiro, nunca do que o browser diz.
export function detectImage(buffer: Buffer): { mime: string; ext: string } | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(png)) {
    return { mime: "image/png", ext: "png" };
  }
  return null;
}

function readIndex(dir: string): ImageIndex {
  let content: string;
  try {
    content = fs.readFileSync(indexFile(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed = JSON.parse(content) as ImageIndex | null;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function writeIndex(dir: string, index: ImageIndex): void {
  ensureDirs(dir);
  const tmp = `${indexFile(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, indexFile(dir));
}

function cleanupPending(dir: string): void {
  try {
    for (const name of fs.readdirSync(pendingDir(dir))) {
      const file = path.join(pendingDir(dir), name);
      if (Date.now() - fs.statSync(file).mtimeMs > PENDING_MAX_AGE_MS) fs.unlinkSync(file);
    }
  } catch {
    // Limpeza é só arrumação; não deve impedir o envio.
  }
}

export function savePendingImage(dir: string, buffer: Buffer): string {
  ensureDirs(dir);
  cleanupPending(dir);
  const id = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(pendingDir(dir), `${id}.bin`), buffer, { mode: 0o600 });
  return id;
}

export function readPendingImage(dir: string, id: string): ImageData | null {
  if (!PENDING_ID_PATTERN.test(id)) return null;
  try {
    const buffer = fs.readFileSync(path.join(pendingDir(dir), `${id}.bin`));
    const kind = detectImage(buffer);
    return kind ? { buffer, ...kind } : null;
  } catch {
    return null;
  }
}

export function removePendingImage(dir: string, id: string): void {
  if (!PENDING_ID_PATTERN.test(id)) return;
  try {
    fs.unlinkSync(path.join(pendingDir(dir), `${id}.bin`));
  } catch {
    // Já não existe.
  }
}

export function saveTemplateImage(dir: string, name: string, image: ImageData): void {
  if (!NAME_PATTERN.test(name)) throw new Error("Nome de modelo inválido.");
  ensureDirs(dir);
  const file = `${name}.${image.ext}`;
  fs.writeFileSync(path.join(imagesDir(dir), file), image.buffer, { mode: 0o600 });
  const index = readIndex(dir);
  index[name] = { file, mime: image.mime };
  writeIndex(dir, index);
}

// Caminho e tipo da imagem guardada de um modelo (para a servir por ligação pública).
export function getTemplateImageFile(
  dir: string,
  name: string
): { fullPath: string; mime: string } | null {
  if (!NAME_PATTERN.test(name)) return null;
  try {
    const entry = readIndex(dir)[name];
    if (!entry) return null;
    const fullPath = path.join(imagesDir(dir), path.basename(entry.file));
    return fs.existsSync(fullPath) ? { fullPath, mime: entry.mime } : null;
  } catch {
    return null;
  }
}

export function hasTemplateImage(dir: string, name: string): boolean {
  if (!NAME_PATTERN.test(name)) return false;
  try {
    const entry = readIndex(dir)[name];
    return Boolean(entry) && fs.existsSync(path.join(imagesDir(dir), path.basename(entry.file)));
  } catch {
    return false;
  }
}

// ID da imagem na Meta para usar no cabeçalho. A Meta guarda a imagem 30 dias,
// por isso reutilizamos o ID durante 25 dias e depois enviamos de novo.
export async function getHeaderImageId(dir: string, name: string): Promise<string | undefined> {
  if (!NAME_PATTERN.test(name)) return undefined;
  const entry = readIndex(dir)[name];
  if (!entry) return undefined;
  if (entry.mediaId && entry.mediaIdAt && Date.now() - entry.mediaIdAt < MEDIA_ID_MAX_AGE_MS) {
    return entry.mediaId;
  }
  const file = path.basename(entry.file);
  const buffer = fs.readFileSync(path.join(imagesDir(dir), file));
  const mediaId = await uploadMedia(buffer, entry.mime, file);
  const fresh = readIndex(dir);
  if (fresh[name]) {
    fresh[name] = { ...fresh[name], mediaId, mediaIdAt: Date.now() };
    writeIndex(dir, fresh);
  }
  return mediaId;
}

export function registerTemplateImageRoutes(app: Express, deps: { dir: string }): void {
  app.post(
    "/api/template-images/pending",
    express.raw({ type: ["image/jpeg", "image/png"], limit: MAX_IMAGE_BYTES }),
    (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: "Envie uma imagem JPEG ou PNG." });
        return;
      }
      if (!detectImage(body)) {
        res.status(400).json({ error: "A imagem tem de ser JPEG ou PNG." });
        return;
      }
      try {
        res.status(201).json({ imageId: savePendingImage(deps.dir, body) });
      } catch {
        res.status(500).json({ error: "Não foi possível guardar a imagem." });
      }
    }
  );

  app.get("/api/template-images/:name", (req: Request, res: Response) => {
    const name = String(req.params.name);
    if (!NAME_PATTERN.test(name)) {
      res.status(404).json({ error: "Imagem não encontrada." });
      return;
    }
    try {
      const entry = readIndex(deps.dir)[name];
      if (!entry) {
        res.status(404).json({ error: "Imagem não encontrada." });
        return;
      }
      const buffer = fs.readFileSync(
        path.join(imagesDir(deps.dir), path.basename(entry.file))
      );
      res.set({
        "Content-Type": entry.mime === "image/png" ? "image/png" : "image/jpeg",
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      });
      res.send(buffer);
    } catch {
      res.status(404).json({ error: "Imagem não encontrada." });
    }
  });

  // Liga uma imagem a um modelo que já existe na Meta (por exemplo criado no site da Meta).
  app.post("/api/template-images/attach", (req: Request, res: Response) => {
    const body = (req.body || {}) as { name?: unknown; imageId?: unknown };
    const name = typeof body.name === "string" ? body.name : "";
    const imageId = typeof body.imageId === "string" ? body.imageId : "";
    if (!NAME_PATTERN.test(name)) {
      res.status(400).json({ error: "Nome de modelo inválido." });
      return;
    }
    const image = readPendingImage(deps.dir, imageId);
    if (!image) {
      res.status(400).json({ error: "A imagem expirou ou não é válida. Escolha-a outra vez." });
      return;
    }
    try {
      const previous = readIndex(deps.dir)[name];
      saveTemplateImage(deps.dir, name, image);
      removePendingImage(deps.dir, imageId);
      if (previous && path.basename(previous.file) !== `${name}.${image.ext}`) {
        try {
          fs.unlinkSync(path.join(imagesDir(deps.dir), path.basename(previous.file)));
        } catch {
          // O ficheiro antigo já não existia.
        }
      }
      res.status(201).json({ message: "Imagem guardada para o modelo." });
    } catch {
      res.status(500).json({ error: "Não foi possível guardar a imagem." });
    }
  });
}

// ---------- Imagens de campanhas de e-mail ----------

const CAMPAIGN_ID_PATTERN = /^VIG-[0-9A-Za-z-]{1,40}$/;
const emailDir = (dir: string) => path.join(imagesDir(dir), "email");

export function saveCampaignImage(dir: string, campaignId: string, image: ImageData): void {
  if (!CAMPAIGN_ID_PATTERN.test(campaignId)) throw new Error("ID de campanha inválido.");
  fs.mkdirSync(emailDir(dir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(emailDir(dir), `${campaignId}.${image.ext}`), image.buffer, {
    mode: 0o600,
  });
}

export function readCampaignImage(dir: string, campaignId: string): ImageData | null {
  if (!CAMPAIGN_ID_PATTERN.test(campaignId)) return null;
  for (const ext of ["jpg", "png"]) {
    try {
      const buffer = fs.readFileSync(path.join(emailDir(dir), `${campaignId}.${ext}`));
      const kind = detectImage(buffer);
      if (kind) return { buffer, ...kind };
    } catch {
      // Tenta a extensão seguinte.
    }
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Monta o e-mail com a imagem (anexada com o cid) na posição escolhida.
export function buildEmailHtml(options: {
  layout: unknown;
  text: string;
  textAfter: string;
  unsubscribeUrl: string;
  cid: string;
}): string {
  const block = (value: string) =>
    `<div style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#222222;">${escapeHtml(value).replace(/\r?\n/g, "<br>")}</div>`;
  const image = `<img src="cid:${options.cid}" alt="Imagem" style="display:block;max-width:100%;height:auto;border:0;margin:0 0 16px;">`;
  let parts: string[];
  if (options.layout === "text-first") {
    parts = [block(options.text), image];
  } else if (options.layout === "text-image-text") {
    parts = [block(options.text), image];
    if (options.textAfter) parts.push(block(options.textAfter));
  } else {
    parts = [image, block(options.text)];
  }
  const url = escapeHtml(options.unsubscribeUrl);
  return `<!DOCTYPE html><html><body style="margin:0;padding:16px;background:#ffffff;"><div style="max-width:600px;margin:0 auto;font-family:Arial,Helvetica,sans-serif;">${parts.join("")}<p style="margin:24px 0 0;font-size:12px;color:#666666;">Para deixar de receber estes e-mails, <a href="${url}">confirme o cancelamento aqui</a>.</p></div></body></html>`;
}

// ---------- Imagem dos e-mails de aniversário ----------

function birthdayFile(dir: string, ext: string): string {
  return path.join(emailDir(dir), `birthday.${ext}`);
}

export function removeBirthdayImage(dir: string): void {
  for (const ext of ["jpg", "png"]) {
    try {
      fs.unlinkSync(birthdayFile(dir, ext));
    } catch {
      // Não existe.
    }
  }
}

export function saveBirthdayImage(dir: string, image: ImageData): void {
  fs.mkdirSync(emailDir(dir), { recursive: true, mode: 0o700 });
  removeBirthdayImage(dir);
  fs.writeFileSync(birthdayFile(dir, image.ext), image.buffer, { mode: 0o600 });
}

export function readBirthdayImage(dir: string): ImageData | null {
  for (const ext of ["jpg", "png"]) {
    try {
      const buffer = fs.readFileSync(birthdayFile(dir, ext));
      const kind = detectImage(buffer);
      if (kind) return { buffer, ...kind };
    } catch {
      // Tenta a extensão seguinte.
    }
  }
  return null;
}

export function hasBirthdayImage(dir: string): boolean {
  return readBirthdayImage(dir) !== null;
}

// ---------- E-mail com blocos (texto e várias imagens) ----------

export interface BlocksEmail {
  html: string;
  attachments: Array<{
    filename: string;
    content: Buffer;
    contentType: string;
    cid: string;
    contentDisposition: "inline";
  }>;
}

// Monta o e-mail pela ordem dos blocos guardados na campanha (emailBlocks).
// Devolve null se a campanha não usa blocos.
export function buildBlocksEmail(
  dir: string,
  campaign: unknown,
  unsubscribeUrl: string
): BlocksEmail | null {
  const source = campaign as { id?: unknown; emailBlocks?: unknown } | undefined;
  if (!source || typeof source.id !== "string" || !Array.isArray(source.emailBlocks)) {
    return null;
  }
  const parts: string[] = [];
  const attachments: BlocksEmail["attachments"] = [];
  for (const raw of source.emailBlocks) {
    const block = (raw && typeof raw === "object" ? raw : {}) as {
      type?: unknown;
      text?: unknown;
      key?: unknown;
    };
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(
        `<div style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#222222;">${escapeHtml(block.text).replace(/\r?\n/g, "<br>")}</div>`
      );
    } else if (block.type === "image" && typeof block.key === "string") {
      const image = readCampaignImage(dir, `${source.id}-${block.key}`);
      if (!image) throw new Error("Imagem do e-mail não encontrada neste servidor.");
      const cid = `vigor-image-${attachments.length}`;
      attachments.push({
        filename: `imagem-${attachments.length + 1}.${image.ext}`,
        content: image.buffer,
        contentType: image.mime,
        cid,
        contentDisposition: "inline",
      });
      parts.push(
        `<img src="cid:${cid}" alt="Imagem" style="display:block;max-width:100%;height:auto;border:0;margin:0 0 16px;">`
      );
    }
  }
  const url = escapeHtml(unsubscribeUrl);
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:16px;background:#ffffff;"><div style="max-width:600px;margin:0 auto;font-family:Arial,Helvetica,sans-serif;">${parts.join("")}<p style="margin:24px 0 0;font-size:12px;color:#666666;">Para deixar de receber estes e-mails, <a href="${url}">confirme o cancelamento aqui</a>.</p></div></body></html>`;
  return { html, attachments };
}
