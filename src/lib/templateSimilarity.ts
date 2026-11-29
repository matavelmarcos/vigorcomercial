// Funções partilhadas (servidor e ecrã) para nomes de modelos e para
// descobrir se um texto novo já existe, ou é muito parecido, num modelo.

// Estados em que um modelo igual NÃO impede criar outro com o mesmo texto.
const NON_BLOCKING_STATUSES = ["REJECTED", "DISABLED"];

export function blocksNewTemplate(status: string): boolean {
  return !NON_BLOCKING_STATUSES.includes(status);
}

// Minúsculas, sem acentos, sem pontuação, espaços únicos.
export function normalizeForCompare(text: string): string {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function textsAreEqual(a: string, b: string): boolean {
  const left = normalizeForCompare(a);
  return left !== "" && left === normalizeForCompare(b);
}

// 0 = nada em comum, 1 = mesmas palavras. Compara conjuntos de palavras.
export function similarity(a: string, b: string): number {
  const left = normalizeForCompare(a);
  const right = normalizeForCompare(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const wordsA = new Set(left.split(" "));
  const wordsB = new Set(right.split(" "));
  let shared = 0;
  for (const word of wordsA) {
    if (wordsB.has(word)) shared++;
  }
  return (2 * shared) / (wordsA.size + wordsB.size);
}

export interface TemplateMatch<T> {
  template: T;
  score: number;
  exact: boolean;
}

// Modelos cujo texto é igual, ou parecido (a partir do limite), ao rascunho.
export function findSimilarTemplates<T extends { body: string }>(
  draft: string,
  templates: T[],
  threshold: number = 0.8
): Array<TemplateMatch<T>> {
  if (!normalizeForCompare(draft)) return [];
  return templates
    .map((template) => ({
      template,
      score: similarity(draft, template.body),
      exact: textsAreEqual(draft, template.body),
    }))
    .filter((match) => match.exact || match.score >= threshold)
    .sort((a, b) => b.score - a.score);
}

// "Promoção de Natal" -> "promocao_de_natal" (a Meta só aceita minúsculas, números e _).
export function slugifyTemplateName(label: string): string {
  const slug = String(label || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60)
    .replace(/_+$/g, "");
  return slug || "modelo";
}

// Se o nome já existe, acrescenta _2, _3, ...
export function uniqueTemplateName(base: string, existing: string[]): string {
  const used = new Set(existing);
  if (!used.has(base)) return base;
  let counter = 2;
  while (used.has(`${base}_${counter}`)) counter++;
  return `${base}_${counter}`;
}

// "promocao_de_natal" -> "Promocao de natal" (para modelos criados fora da app).
export function prettifyTemplateName(name: string): string {
  const spaced = String(name || "").replace(/_/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : name;
}