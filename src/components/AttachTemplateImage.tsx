import { useState, type ChangeEvent } from "react";
import { ImagePlus } from "lucide-react";
import { apiRequest } from "../lib/apiClient";

interface AttachTemplateImageProps {
  templateName: string;
  token: string | null;
  onUnauthorized: () => void;
  onDone?: () => void;
}

const MAX_BYTES = 5 * 1024 * 1024;

// Para um modelo aprovado na Meta cuja imagem não está guardada neste servidor:
// o utilizador escolhe a imagem e o servidor passa a usá-la em cada envio.
export function AttachTemplateImage({
  templateName,
  token,
  onUnauthorized,
  onDone,
}: AttachTemplateImageProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    setDone(false);

    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      setError("A imagem tem de ser JPEG ou PNG.");
      return;
    }
    if (file.size > MAX_BYTES) {
      setError("A imagem é demasiado grande (máximo 5 MB).");
      return;
    }

    setBusy(true);
    try {
      const upload = await fetch("/api/template-images/pending", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": file.type },
        body: file,
      });
      if (upload.status === 401) onUnauthorized();
      const uploaded = (await upload.json().catch(() => null)) as {
        imageId?: string;
        error?: string;
      } | null;
      if (!upload.ok || !uploaded?.imageId) {
        throw new Error(uploaded?.error || "Não foi possível enviar a imagem.");
      }
      await apiRequest("/api/template-images/attach", {
        method: "POST",
        token,
        onUnauthorized,
        body: { name: templateName, imageId: uploaded.imageId },
      });
      setDone(true);
      onDone?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível guardar a imagem.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-zinc-800">
      <p className="font-medium">Adicionar a imagem a este modelo</p>
      <p className="mt-1 text-zinc-700">
        Escolha a imagem (JPEG ou PNG, até 5 MB) que este modelo vai enviar. Fica guardada neste
        servidor e substitui a anterior, se existir.
      </p>

      <label className="mt-3 inline-flex min-h-[36px] cursor-pointer items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800">
        <ImagePlus className="h-4 w-4" aria-hidden="true" />
        {busy ? "A enviar..." : "Escolher imagem"}
        <input
          type="file"
          accept="image/jpeg,image/png"
          className="sr-only"
          onChange={handleFile}
          disabled={busy}
        />
      </label>

      {done && (
        <p className="mt-3 font-medium text-emerald-800">
          Imagem guardada. Clique em Atualizar e escolha o modelo outra vez.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 font-medium text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}

