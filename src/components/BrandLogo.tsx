import { useState } from "react";

interface BrandLogoProps {
  size?: "sm" | "md" | "lg" | "xl" | "2xl";
}

export function BrandLogo({ size = "md" }: BrandLogoProps) {
  const [failed, setFailed] = useState(false);

  const dims =
    size === "sm"
      ? "h-10 w-10"
      : size === "lg"
        ? "h-16 w-16"
        : size === "xl"
          ? "h-24 w-24"
          : size === "2xl"
            ? "h-36 w-36"
            : "h-12 w-12";

  if (failed) {
    return (
      <div
        className={`${dims} shrink-0 rounded-full border border-zinc-200 bg-white flex items-center justify-center text-zinc-900 font-bold text-sm tracking-tight`}
        aria-label="Vigor Comercial Lda"
      >
        VC
      </div>
    );
  }

  return (
    <img
      src="/assets/aistudio/image_d953d79c.png"
      alt="Logótipo Departamento de Marketing — Vigor Comercial Lda"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${dims} shrink-0 rounded-full bg-white object-contain ring-2 ring-[#C89B3C]`}
    />
  );
}
