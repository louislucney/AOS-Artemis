import fs from "node:fs";
import path from "node:path";

export interface DeepLinkEntry {
  screenId?: string;
  screenName?: string;
  url: string;
}

export interface DeepLinkConfig {
  schemaVersion: 1;
  links: DeepLinkEntry[];
}

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function normalizeScreenKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_\-－–—]+/g, "");
}

export function deepLinksPath(configDirAbs: string): string {
  return path.join(configDirAbs, "design", "deep-links.json");
}

export function loadDeepLinks(configDirAbs: string): DeepLinkConfig {
  const empty: DeepLinkConfig = { schemaVersion: 1, links: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(deepLinksPath(configDirAbs), "utf-8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    const record = parsed as { links?: unknown };
    if (!Array.isArray(record.links)) return empty;
    const links: DeepLinkEntry[] = [];
    for (const item of record.links) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as { screenId?: unknown; screenName?: unknown; url?: unknown };
      if (typeof entry.url !== "string") continue;
      const url = entry.url.trim();
      if (url === "" || !SCHEME_RE.test(url)) continue;
      const screenId =
        typeof entry.screenId === "string" && entry.screenId.trim() !== ""
          ? entry.screenId.trim()
          : undefined;
      const screenName =
        typeof entry.screenName === "string" && entry.screenName.trim() !== ""
          ? entry.screenName.trim()
          : undefined;
      if (screenId === undefined && screenName === undefined) continue;
      links.push({
        ...(screenId === undefined ? {} : { screenId }),
        ...(screenName === undefined ? {} : { screenName }),
        url
      });
    }
    return { schemaVersion: 1, links };
  } catch {
    return empty;
  }
}

function uniqueUrl(urls: readonly string[]): string | null {
  const unique = [...new Set(urls)];
  return unique.length === 1 ? unique[0]! : null;
}

export function resolveDeepLinkFromConfig(
  config: DeepLinkConfig,
  screen: { id?: string | null; name?: string | null }
): string | null {
  const id = typeof screen.id === "string" ? screen.id.trim() : "";
  if (id !== "") {
    const byId = uniqueUrl(
      config.links.filter((entry) => entry.screenId === id).map((entry) => entry.url)
    );
    if (byId !== null) return byId;
  }
  const name = typeof screen.name === "string" ? screen.name.trim() : "";
  if (name !== "") {
    const wanted = normalizeScreenKey(name);
    if (wanted !== "") {
      const byName = uniqueUrl(
        config.links
          .filter(
            (entry) =>
              entry.screenName !== undefined && normalizeScreenKey(entry.screenName) === wanted
          )
          .map((entry) => entry.url)
      );
      if (byName !== null) return byName;
    }
  }
  return null;
}

export function resolveDeepLink(
  configDirAbs: string,
  screen: { id?: string | null; name?: string | null }
): string | null {
  return resolveDeepLinkFromConfig(loadDeepLinks(configDirAbs), screen);
}

export { buildAndroidViewIntentArgs } from "../device/android-actions.js";
