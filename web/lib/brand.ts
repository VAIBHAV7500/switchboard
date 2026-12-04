/**
 * Which well-known service a URL belongs to (pure), so Artifacts can show that service's mark next to the link.
 * Matching is by host (a domain or its subdomains), never by substring, so look-alikes such as github.com.evil.io
 * get no mark. Atlassian and Google Docs also look at the path to tell their products apart.
 */
export type Brand =
  | "github"
  | "gitlab"
  | "slack"
  | "jira"
  | "confluence"
  | "googledocs"
  | "googlesheets"
  | "googleslides"
  | "googledrive"
  | "notion"
  | "figma"
  | "linear"
  | "postman"
  | "sentry";

export const BRAND_NAME: Record<Brand, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  slack: "Slack",
  jira: "Jira",
  confluence: "Confluence",
  googledocs: "Google Docs",
  googlesheets: "Google Sheets",
  googleslides: "Google Slides",
  googledrive: "Google Drive",
  notion: "Notion",
  figma: "Figma",
  linear: "Linear",
  postman: "Postman",
  sentry: "Sentry",
};

/** Domains each brand serves from; a subdomain (www., gist., acme.) matches too. */
const DOMAINS: [domain: string, brand: Brand][] = [
  ["github.com", "github"],
  ["gitlab.com", "gitlab"],
  ["slack.com", "slack"],
  ["drive.google.com", "googledrive"],
  ["notion.so", "notion"],
  ["notion.site", "notion"],
  ["notion.com", "notion"],
  ["figma.com", "figma"],
  ["linear.app", "linear"],
  ["postman.com", "postman"],
  ["postman.co", "postman"],
  ["sentry.io", "sentry"],
];
/** Self-hosted installs are usually named after the product: gitlab.acme.io, jira.acme.io, confluence.acme.io. */
const SELF_HOSTED: Brand[] = ["gitlab", "jira", "confluence"];
/** docs.google.com/<app>/d/…; other apps there (Forms, …) fall back to Drive, which holds them all. */
const GOOGLE_APPS = new Map<string, Brand>([
  ["document", "googledocs"],
  ["spreadsheets", "googlesheets"],
  ["presentation", "googleslides"],
]);

const isOrUnder = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** The service an http(s) URL points at; undefined for other services, file paths and anything that isn't a URL. */
export function brandOf(url: string): Brand | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
  const host = u.hostname;
  const segments = u.pathname.split("/").filter(Boolean);
  if (isOrUnder(host, "atlassian.net")) return segments[0] === "wiki" ? "confluence" : "jira";
  if (host === "docs.google.com") return segments.map((s) => GOOGLE_APPS.get(s)).find(Boolean) ?? "googledrive";
  const known = DOMAINS.find(([domain]) => isOrUnder(host, domain));
  if (known) return known[1];
  const labels = host.split(".");
  return SELF_HOSTED.find((b) => labels.includes(b));
}
