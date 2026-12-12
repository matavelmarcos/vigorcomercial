export interface TemplateItem {
  name: string;
  language: string;
  status: string;
  category: string;
  body: string;
  label: string;
  headerFormat?: string | null;
  hasImage?: boolean;
  metaUrl?: string;
}
