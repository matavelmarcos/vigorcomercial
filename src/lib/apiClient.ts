export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string | null;
    onUnauthorized?: () => void;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const response = await fetch(path, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (response.status === 401 && options.onUnauthorized) {
    options.onUnauthorized();
  }

  const text = await response.text();
  let parsed: { error?: string } | null = null;
  try {
    parsed = text ? (JSON.parse(text) as { error?: string }) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    throw new ApiError(
      parsed?.error || `Erro na comunicação com o servidor (${response.status}).`,
      response.status
    );
  }

  return parsed as T;
}
