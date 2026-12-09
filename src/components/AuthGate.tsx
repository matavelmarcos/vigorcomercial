import { getHoursSummary } from "../lib/messagingRules";
import { useState, type FormEvent } from "react";
import { Eye, EyeOff, Lock, ShieldCheck } from "lucide-react";
import { BrandLogo } from "./BrandLogo";
import { apiRequest } from "../lib/apiClient";
import type { AuthSuccessResponse } from "../types/api";

interface AuthGateProps {
  requiresSetup: boolean;
  envConfigured: boolean;
  onAuthenticated: (token: string, user: string) => void;
}

const AUTH_HOURS = getHoursSummary();

export function AuthGate({
  requiresSetup,
  envConfigured,
  onAuthenticated,
}: AuthGateProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (requiresSetup) {
      if (username.trim().length < 3) {
        setError("O utilizador deve ter pelo menos 3 caracteres.");
        return;
      }
      if (password.length < 8) {
        setError("A palavra-passe deve ter pelo menos 8 caracteres.");
        return;
      }
      if (password !== confirmPassword) {
        setError("As palavras-passe não coincidem.");
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = requiresSetup ? "/api/auth/setup" : "/api/auth/login";
      const result = await apiRequest<AuthSuccessResponse>(endpoint, {
        method: "POST",
        body: {
          username: username.trim(),
          password,
        },
      });
      onAuthenticated(result.token, result.user);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Não foi possível autenticar."
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F5F6F8] flex items-center justify-center p-4 sm:p-8 lg:p-12">
      <div className="w-full max-w-5xl bg-white border border-zinc-200 rounded-2xl overflow-hidden grid grid-cols-1 lg:grid-cols-12">
        <div className="lg:col-span-5 bg-gradient-to-b from-[#14243D] to-[#1A2E4D] text-slate-100 p-8 sm:p-10 flex flex-col justify-between gap-8">
          <div className="flex flex-col items-center lg:items-start text-center lg:text-left">
            <BrandLogo size="2xl" />
            <h1 className="mt-6 text-2xl font-bold tracking-tight text-white text-balance">
              Vigor Comercial Lda
            </h1>
            <p className="mt-1.5 text-sm text-slate-300">
              Departamento de Marketing das Lojas · Gestão de Mensagens
            </p>
          </div>

          <div className="pt-6 border-t border-[#C89B3C]/35 space-y-4">
            <div className="text-xs font-semibold text-[#E8C87A]">
              Horário de Atendimento Automático
            </div>
            <dl className="space-y-2 text-xs">
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-300">Segunda a sexta-feira</dt>
                <dd className="font-mono text-white tabular-nums">
                  {AUTH_HOURS.weekdays}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-300">Sábado</dt>
                <dd className="font-mono text-white tabular-nums">
                  {AUTH_HOURS.saturday}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-300">Domingo</dt>
                <dd className="text-slate-400">Fechado</dd>
              </div>
            </dl>
            <div className="pt-3 border-t border-white/10 text-xs text-slate-300 flex items-center justify-between gap-2">
              <span>WhatsApp</span>
              <span className="font-mono text-[#E8C87A] tabular-nums">
                +351 913 678 209
              </span>
            </div>
          </div>
        </div>

        <div className="lg:col-span-7 p-8 sm:p-12 flex flex-col justify-center">
          <div className="max-w-md w-full mx-auto">
            <div>
              <h2 className="text-xl font-semibold text-zinc-950 tracking-tight">
                {requiresSetup
                  ? "Configuração Inicial de Administrador"
                  : "Iniciar Sessão no Painel"}
              </h2>
              <p className="text-sm text-zinc-600 mt-1.5 leading-relaxed">
                {requiresSetup
                  ? "Defina o utilizador e a palavra-passe iniciais para proteger o acesso às campanhas, contactos e relatórios."
                  : envConfigured
                    ? "Introduza as credenciais configuradas nas variáveis de ambiente para aceder ao painel."
                    : "Introduza as suas credenciais de administrador para gerir campanhas e envios."}
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="mt-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
              >
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-7 space-y-5">
              <div>
                <label
                  htmlFor="auth-username"
                  className="block text-sm font-medium text-zinc-800 mb-1.5"
                >
                  Utilizador
                </label>
                <input
                  id="auth-username"
                  type="text"
                  autoComplete="username"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="ex.: eduardo.silva"
                  className="w-full min-h-[44px] rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#B8892E] focus:outline-none focus:ring-2 focus:ring-[#B8892E]/15"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="auth-password"
                    className="block text-sm font-medium text-zinc-800"
                  >
                    Palavra-passe
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-pressed={showPassword}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600 hover:text-zinc-950 cursor-pointer"
                  >
                    {showPassword ? (
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{showPassword ? "Ocultar" : "Mostrar"}</span>
                  </button>
                </div>
                <input
                  id="auth-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={requiresSetup ? "new-password" : "current-password"}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    requiresSetup
                      ? "Mínimo de 8 caracteres"
                      : "Introduza a palavra-passe"
                  }
                  className="w-full min-h-[44px] rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#B8892E] focus:outline-none focus:ring-2 focus:ring-[#B8892E]/15"
                />
              </div>

              {requiresSetup && (
                <div>
                  <label
                    htmlFor="auth-confirm-password"
                    className="block text-sm font-medium text-zinc-800 mb-1.5"
                  >
                    Confirmar palavra-passe
                  </label>
                  <input
                    id="auth-confirm-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repita a palavra-passe"
                    className="w-full min-h-[44px] rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#B8892E] focus:outline-none focus:ring-2 focus:ring-[#B8892E]/15"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#C89B3C] via-[#B8892E] to-[#A47620] px-5 py-2.5 text-sm font-semibold text-white hover:brightness-95 disabled:opacity-60 transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#B8892E] cursor-pointer whitespace-nowrap"
              >
                {requiresSetup ? (
                  <ShieldCheck className="h-4 w-4 shrink-0" />
                ) : (
                  <Lock className="h-4 w-4 shrink-0" />
                )}
                <span>
                  {submitting
                    ? "A validar..."
                    : requiresSetup
                      ? "Guardar e aceder ao painel"
                      : "Entrar no painel"}
                </span>
              </button>
            </form>

            <p className="mt-6 text-xs text-zinc-500 italic">
              Conectando a sua empresa com os seus clientes!
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
