import fs from "node:fs";
import path from "node:path";

import type { ProjectStore, WebAssetKind } from "../db/types.js";
import { errorMessage } from "../util.js";

const WEB_ASSET_KINDS: ReadonlySet<WebAssetKind> = new Set([
  "excel",
  "materials",
  "package",
  "reference",
  "scripts"
]);

export interface LegacyAssetImportResult {
  ok: boolean;
  inserted: number;
  skippedExisting: number;
  skippedArchived: number;
  skippedMissing: number;
  skippedOutside: number;
  warnings: string[];
}

interface LegacyAssetCandidate {
  id: string;
  kind: WebAssetKind;
  version: number;
  filename: string;
  sha256: string;
  size: number;
  storagePath: string;
  uploadedBy: string | null;
  createdAt: string;
  metadata: Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function readState(rootPath: string): unknown[] | null {
  const stateFile = path.join(rootPath, ".artemis", "ledger", "state.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
      state?: { webAssets?: unknown };
    };
    return Array.isArray(parsed.state?.webAssets) ? parsed.state.webAssets : null;
  } catch {
    return null;
  }
}

/**
 * 本地文件台账 → 中心 PG 的 Web 资产回流。按 `kind + sha256` 去重（同内容只保留
 * 最新版本），已存在或归档的条目跳过；同一内容不重复堆版本。
 */
export async function importLegacyWebAssets(
  store: ProjectStore,
  rootPath: string
): Promise<LegacyAssetImportResult> {
  const result: LegacyAssetImportResult = {
    ok: true,
    inserted: 0,
    skippedExisting: 0,
    skippedArchived: 0,
    skippedMissing: 0,
    skippedOutside: 0,
    warnings: []
  };
  const projectRoot = path.resolve(rootPath);
  const assetsDir = path.join(projectRoot, ".artemis", "web", "assets");
  const rawAssets = readState(projectRoot);
  if (rawAssets === null) return result;

  const grouped = new Map<string, LegacyAssetCandidate & { secret: boolean }>();
  for (const raw of rawAssets) {
    if (raw === null || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const assetRoot = text(entry.rootPath);
    if (assetRoot === "" || path.resolve(assetRoot) !== projectRoot) continue;
    if (text(entry.archivedAt) !== "") {
      result.skippedArchived += 1;
      continue;
    }
    const kind = text(entry.kind) as WebAssetKind;
    const id = text(entry.id);
    const filename = text(entry.filename);
    const sha256 = text(entry.sha256);
    const size = positiveInteger(entry.size);
    const version = positiveInteger(entry.version);
    const storageRaw = text(entry.storagePath);
    if (
      !WEB_ASSET_KINDS.has(kind) ||
      id === "" ||
      filename === "" ||
      sha256 === "" ||
      size === null ||
      version === null ||
      storageRaw === ""
    ) {
      result.warnings.push(`本地资产记录不完整，已跳过：${id || filename || kind || "unknown"}`);
      continue;
    }
    const storagePath = path.isAbsolute(storageRaw)
      ? path.resolve(storageRaw)
      : path.resolve(projectRoot, storageRaw);
    const relative = path.relative(assetsDir, storagePath);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      result.skippedOutside += 1;
      result.warnings.push(`本地资产路径不在项目资产目录内，已跳过：${storagePath}`);
      continue;
    }
    const metadata =
      entry.metadata !== null && typeof entry.metadata === "object"
        ? { ...(entry.metadata as Record<string, unknown>) }
        : {};
    const candidate = {
      id,
      kind,
      version,
      filename,
      sha256,
      size,
      storagePath,
      uploadedBy: text(entry.uploadedBy) || null,
      createdAt: text(entry.createdAt),
      metadata,
      secret: metadata.secret === true
    };
    const key = `${kind}\u0000${sha256}`;
    const existing = grouped.get(key);
    if (existing === undefined || candidate.version >= existing.version) {
      grouped.set(key, {
        ...candidate,
        secret: candidate.secret || existing?.secret === true,
        metadata: {
          ...metadata,
          ...(candidate.secret || existing?.secret === true ? { secret: true } : {})
        }
      });
    } else if (candidate.secret) {
      existing.secret = true;
      existing.metadata = { ...existing.metadata, secret: true };
    }
  }

  let existingAssets;
  try {
    existingAssets = await store.listWebAssets(projectRoot, undefined, { includeArchived: true });
  } catch (error) {
    result.ok = false;
    result.warnings.push(`读取中心资产失败，跳过本地资产回流：${errorMessage(error)}`);
    return result;
  }
  const existingKeys = new Set(
    existingAssets.map((asset) => `${asset.kind}\u0000${asset.sha256}`)
  );
  const existingIds = new Set(existingAssets.map((asset) => asset.id));

  const pending = [...grouped.entries()].sort((left, right) => {
    const leftTime = left[1].createdAt;
    const rightTime = right[1].createdAt;
    if (leftTime !== rightTime) return leftTime.localeCompare(rightTime);
    return left[1].version - right[1].version;
  });
  for (const [key, asset] of pending) {
    if (existingKeys.has(key)) {
      result.skippedExisting += 1;
      continue;
    }
    let fileSize = asset.size;
    try {
      const stat = fs.statSync(asset.storagePath);
      if (!stat.isFile()) {
        result.skippedMissing += 1;
        result.warnings.push(`本地资产不是文件，已跳过：${asset.storagePath}`);
        continue;
      }
      fileSize = stat.size;
    } catch {
      result.skippedMissing += 1;
      result.warnings.push(`本地资产文件缺失，已跳过：${asset.storagePath}`);
      continue;
    }
    try {
      const record = await store.createWebAsset({
        rootPath: projectRoot,
        kind: asset.kind,
        filename: asset.filename,
        sha256: asset.sha256,
        size: fileSize,
        storagePath: asset.storagePath,
        uploadedBy: asset.uploadedBy,
        metadata: asset.metadata,
        dedupeKey: `ledger:${asset.id}`,
        id: asset.id,
        createdAt: asset.createdAt
      });
      if (existingIds.has(record.id)) {
        result.skippedExisting += 1;
      } else {
        result.inserted += 1;
        existingIds.add(record.id);
      }
      existingKeys.add(key);
    } catch (error) {
      result.ok = false;
      result.warnings.push(`本地资产回流失败（${asset.filename}）：${errorMessage(error)}`);
    }
  }
  return result;
}
