import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { FileSpreadsheet, Trash2, Upload } from "lucide-react";
import { readSheet } from "read-excel-file/browser";
import { ApiError, apiRequest } from "../lib/apiClient";
import {
  parseContactSheet,
  parseDelimited,
  type SheetContact,
} from "../lib/contactSheet";

interface ListsViewProps {
  token: string | null;
  onUnauthorized: () => void;
}

interface ListSummary {
  id: string;
  name: string;
  createdAt: string;
  total: number;
  withPhone: number;
  withEmail: number;
}

interface ServerProblem {
  row: number;
  value: string;
  reason: string;
}

interface SaveResponse {
  list: ListSummary;
  duplicates: number;
  problemsCount: number;
  problems: ServerProblem[];
}

interface SaveReport {
  name: string;
  saved: number;
  duplicates: number;
  problemsCount: number;
  problems: Array<ServerProblem & { sheetRow: number }>;
}

const MAX_FILE_BYTES = 20 * 1024 * 1024;

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function downloadProblems(report: SaveReport) {
  const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    ["Linha", "Dados", "Motivo"].map(esc).join(";"),
    ...report.problems.map((p) => [p.sheetRow, p.value, p.reason].map(esc).join(";")),
  ];
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `erros-${report.name.replace(/[^\w-]+/g, "_")}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function ListsView({ token, onUnauthorized }: ListsViewProps) {
  // O App pode criar uma nova função a cada render; guardamos a última sem repetir pedidos.
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;
  const handleUnauthorized = useCallback(() => unauthorizedRef.current(), []);

  const [lists, setLists] = useState<ListSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState<{
    fileName: string;
    contacts: SheetContact[];
  } | null>(null);
  const [listName, setListName] = useState("");
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState<SaveReport | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const loadLists = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiRequest<ListSummary[]>("/api/contact-lists", {
        token,
        onUnauthorized: handleUnauthorized,
      });
      setLists(data);
    } catch (err) {
      setError(messageOf(err, "Não foi possível carregar as listas."));
    } finally {
      setLoading(false);
    }
  }, [token, handleUnauthorized]);

  useEffect(() => {
    void loadLists();
  }, [loadLists]);

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    setReport(null);
    setPending(null);

    const lowerName = file.name.toLowerCase();
    if (lowerName.endsWith(".xls")) {
      setError(
        "O formato antigo .xls não é suportado. No Excel, use Guardar como e escolha .xlsx ou CSV."
      );
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError("O ficheiro é demasiado grande (máximo 5 MB).");
      return;
    }

    setReading(true);
    try {
      // Excel: só a primeira folha. CSV e TXT: texto do ficheiro.
      const rows = lowerName.endsWith(".xlsx")
        ? ((await readSheet(file)) as unknown[][])
        : parseDelimited(await file.text());
      const parsed = parseContactSheet(rows);
      if (parsed.contacts.length === 0) {
        setError("Não foi encontrado nenhum contacto no ficheiro.");
        return;
      }
      setPending({ fileName: file.name, contacts: parsed.contacts });
      setListName(file.name.replace(/\.[^.]+$/, ""));
    } catch {
      setError(
        "Não foi possível ler o ficheiro. Confirme que é um .xlsx válido ou um CSV/TXT."
      );
    } finally {
      setReading(false);
    }
  }

  async function saveList() {
    if (!pending) return;
    const name = listName.trim();
    if (!name) {
      setError("Dê um nome à lista.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await apiRequest<SaveResponse>("/api/contact-lists", {
        method: "POST",
        token,
        onUnauthorized: handleUnauthorized,
        body: { name, contacts: pending.contacts },
      });
      setReport({
        name: res.list.name,
        saved: res.list.total,
        duplicates: res.duplicates,
        problemsCount: res.problemsCount,
        problems: res.problems.map((p) => ({
          ...p,
          sheetRow: pending.contacts[p.row - 1]?.sheetRow ?? p.row,
        })),
      });
      setPending(null);
      setListName("");
      await loadLists();
    } catch (err) {
      setError(messageOf(err, "Não foi possível guardar a lista."));
    } finally {
      setSaving(false);
    }
  }

  async function deleteList(id: string) {
    setError(null);
    try {
      await apiRequest<{ message: string }>(`/api/contact-lists/${encodeURIComponent(id)}`, {
        method: "DELETE",
        token,
        onUnauthorized: handleUnauthorized,
      });
      setConfirmDelete(null);
      await loadLists();
    } catch (err) {
      setError(messageOf(err, "Não foi possível apagar a lista."));
    }
  }

  const previewWithPhone = pending?.contacts.filter((c) => c.phone).length ?? 0;
  const previewWithEmail = pending?.contacts.filter((c) => c.email).length ?? 0;
  const previewWithBirthday = pending?.contacts.filter((c) => c.birthday).length ?? 0;

  return (
    <div className="space-y-6">
      {error && (
        <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      <section className="rounded-xl border border-zinc-200 bg-white p-5">
        <h3 className="text-base font-semibold text-zinc-950">Nova lista</h3>
        <p className="mt-1 text-sm text-zinc-600">
          Ficheiro .xlsx, .csv ou .txt com o nome e o contacto (já com indicativo, por exemplo
          +258841234567). Pode incluir também e-mail e data de aniversário. Só é lida a
          primeira folha do Excel.
        </p>

        <label className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800">
          <Upload className="h-4 w-4" aria-hidden="true" />
          {reading ? "A ler..." : "Escolher ficheiro"}
          <input
            type="file"
            accept=".xlsx,.csv,.txt"
            className="sr-only"
            onChange={handleFile}
            disabled={reading || saving}
          />
        </label>

        {pending && (
          <div className="mt-5 space-y-4">
            <div className="text-sm text-zinc-700">
              <span className="font-medium">{pending.fileName}</span>:{" "}
              {pending.contacts.length} linha(s) lida(s), {previewWithPhone} com número,{" "}
              {previewWithEmail} com e-mail, {previewWithBirthday} com aniversário.
            </div>

            <div className="overflow-x-auto rounded-lg border border-zinc-200">
              <table className="min-w-full text-left text-sm">
                <thead className="bg-zinc-50 text-xs uppercase text-zinc-500">
                  <tr>
                    <th className="px-3 py-2">Nome</th>
                    <th className="px-3 py-2">Contacto</th>
                    <th className="px-3 py-2">E-mail</th>
                    <th className="px-3 py-2">Aniversário</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.contacts.slice(0, 5).map((c) => (
                    <tr key={c.sheetRow} className="border-t border-zinc-100">
                      <td className="px-3 py-2">{c.name || "-"}</td>
                      <td className="px-3 py-2 font-mono">{c.phone || "-"}</td>
                      <td className="px-3 py-2">{c.email || "-"}</td>
                      <td className="px-3 py-2 font-mono">{c.birthday || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pending.contacts.length > 5 && (
              <p className="text-xs text-zinc-500">
                Mostradas as 5 primeiras linhas. A validação completa é feita ao guardar.
              </p>
            )}

            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[14rem] flex-1">
                <label htmlFor="list-name" className="block text-sm font-medium text-zinc-800">
                  Nome da lista
                </label>
                <input
                  id="list-name"
                  type="text"
                  value={listName}
                  maxLength={80}
                  onChange={(e) => setListName(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm"
                />
              </div>
              <button
                type="button"
                onClick={() => void saveList()}
                disabled={saving}
                className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
              >
                {saving ? "A guardar..." : "Guardar lista"}
              </button>
              <button
                type="button"
                onClick={() => setPending(null)}
                disabled={saving}
                className="rounded-lg border border-zinc-300 px-4 py-2 text-sm text-zinc-700 hover:bg-zinc-50"
              >
                Cancelar
              </button>
            </div>
          </div>
        )}

        {report && (
          <div className="mt-5 rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            <p className="font-medium">
              Lista “{report.name}” guardada com {report.saved} contacto(s).
            </p>
            {report.duplicates > 0 && <p>{report.duplicates} repetido(s) ignorado(s).</p>}
            {report.problemsCount > 0 && (
              <div className="mt-2">
                <p className="font-medium text-amber-900">
                  {report.problemsCount} linha(s) não guardada(s):
                </p>
                <button
                  type="button"
                  onClick={() => downloadProblems(report)}
                  className="mt-2 rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100"
                >
                  Descarregar erros (CSV)
                </button>
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-amber-900">
                  {report.problems.map((p) => (
                    <li key={`${p.row}-${p.value}`}>
                      Linha {p.sheetRow} ({p.value}): {p.reason}
                    </li>
                  ))}
                </ul>
                {report.problemsCount > report.problems.length && (
                  <p className="mt-1 text-amber-900">
                    ...e mais {report.problemsCount - report.problems.length}.
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-5">
        <div className="flex items-center gap-2">
          <FileSpreadsheet className="h-5 w-5 text-zinc-700" aria-hidden="true" />
          <h3 className="text-base font-semibold text-zinc-950">Listas guardadas</h3>
        </div>

        {loading ? (
          <p className="mt-3 text-sm text-zinc-600">A carregar...</p>
        ) : lists.length === 0 ? (
          <p className="mt-3 text-sm text-zinc-600">
            Ainda não há listas. Escolha um ficheiro acima para criar a primeira.
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="text-xs uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">Lista</th>
                  <th className="px-3 py-2">Contactos</th>
                  <th className="px-3 py-2">Com número</th>
                  <th className="px-3 py-2">Com e-mail</th>
                  <th className="px-3 py-2">Criada em</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {lists.map((list) => (
                  <tr key={list.id} className="border-t border-zinc-100">
                    <td className="px-3 py-2 font-medium text-zinc-900">{list.name}</td>
                    <td className="px-3 py-2 font-mono tabular-nums">{list.total}</td>
                    <td className="px-3 py-2 font-mono tabular-nums">{list.withPhone}</td>
                    <td className="px-3 py-2 font-mono tabular-nums">{list.withEmail}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {new Date(list.createdAt).toLocaleDateString("pt-PT")}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {confirmDelete === list.id ? (
                        <span className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void deleteList(list.id)}
                            className="rounded-md bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-700"
                          >
                            Apagar
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(null)}
                            className="rounded-md border border-zinc-300 px-3 py-1 text-xs text-zinc-700"
                          >
                            Cancelar
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(list.id)}
                          aria-label={`Apagar a lista ${list.name}`}
                          className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-red-600"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
