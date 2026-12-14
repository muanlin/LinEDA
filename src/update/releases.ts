import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = "muanlin/LinEDA";
const FRAMEWORK_REPO = "muanlin/LinCode";
const CACHE_FILE = join(homedir(), ".lineda", "update-check.json");
const CACHE_MS = 15 * 60_000;
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;

export interface UpdateRelease {
  readonly version: string;
  readonly lincodeVersion: string;
  readonly minNodeMajor: number;
  readonly sha256: string;
  readonly compatibility: { readonly windows: true; readonly linux: true };
  readonly archiveAssetId?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compareVersion(left: string, right: string): number {
  const parse = (version: string) => {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error(`无效的正式版本：${version}`);
    const parts = version.split(".").map(Number);
    if (!parts.every(Number.isSafeInteger)) throw new Error("版本数字超出范围");
    return parts;
  };
  const a = parse(left);
  const b = parse(right);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

function readManifest(value: unknown): UpdateRelease {
  if (!isRecord(value)) throw new Error("更新清单必须是对象");
  const { version, lincodeVersion, minNodeMajor, sha256, compatibility } = value;
  if (typeof version !== "string" || typeof lincodeVersion !== "string" ||
      typeof minNodeMajor !== "number" || !Number.isSafeInteger(minNodeMajor) || minNodeMajor < 24 ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("更新清单字段无效");
  compareVersion(version, version);
  compareVersion(lincodeVersion, lincodeVersion);
  if (!isRecord(compatibility) || compatibility["windows"] !== true || compatibility["linux"] !== true) {
    throw new Error(`LinEDA v${version} 缺少 Windows 和 Linux 兼容验收记录`);
  }
  const archiveAssetId = value["archiveAssetId"];
  return { version, lincodeVersion, minNodeMajor, sha256, compatibility: { windows: true, linux: true },
    ...(typeof archiveAssetId === "number" && Number.isSafeInteger(archiveAssetId) && archiveAssetId > 0 ? { archiveAssetId } : {}) };
}

export const releaseAssetName = (version: string): string => `lineda-${version}.tgz`;

export function hasProductUpdateAccess(): boolean {
  return Boolean(process.env["LINEDA_UPDATE_TOKEN"]?.trim());
}

function requireProductToken(): string {
  const token = process.env["LINEDA_UPDATE_TOKEN"]?.trim();
  if (!token) throw new Error("LinEDA 为私有仓库，整包更新需要有仓库 Contents 读取权限的 LINEDA_UPDATE_TOKEN");
  return token;
}

async function readLatestTag(repo: string, fetcher: typeof fetch, token?: string) {
  const label = repo === REPO ? "LinEDA" : "LinCode";
  try {
    const response = await fetcher(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: AbortSignal.timeout(8000), redirect: "error",
      headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
    if (token && (response.status === 401 || response.status === 403 || response.status === 404)) {
      throw new Error(`HTTP ${response.status}，请核对私有仓库读取权限及正式 Release`);
    }
    if (response.status === 404) return undefined;
    if (repo === FRAMEWORK_REPO && (response.status === 429 || (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))))) {
      throw new Error(`GitHub REST API 已限流（HTTP ${response.status}），请稍后重试`);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body["tag_name"] !== "string" || body["draft"] === true || body["prerelease"] === true) {
      throw new Error("未取得有效的正式发布");
    }
    const version = body["tag_name"].replace(/^v/, "");
    compareVersion(version, version);
    return { version, assets: Array.isArray(body["assets"]) ? body["assets"] : [] };
  } catch (error) {
    throw new Error(`查询 ${label} 正式发布失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function fetchProductAsset(id: number, token: string, fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher(`https://api.github.com/repos/${REPO}/releases/assets/${id}`, {
    signal, redirect: "manual", headers: { Accept: "application/octet-stream", Authorization: `Bearer ${token}` }
  });
  if (response.status === 302) {
    const location = response.headers.get("location");
    const url = location ? new URL(location) : undefined;
    if (!url || url.protocol !== "https:" || !url.hostname.endsWith(".githubusercontent.com") || url.username || url.password) {
      throw new Error("GitHub 发布资产重定向地址无效");
    }
    return fetcher(url, { signal, redirect: "error" });
  }
  return response;
}

async function readProductRelease(version: string, assets: readonly unknown[], token: string, fetcher: typeof fetch) {
  const assetId = (name: string) => {
    const asset = assets.find((entry) => isRecord(entry) && entry["name"] === name);
    const id = isRecord(asset) ? asset["id"] : undefined;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`LinEDA v${version} 的正式包尚未发布完整：缺少 ${name}`);
    }
    return id;
  };
  const manifestId = assetId("lineda-update.json");
  const archiveAssetId = assetId(releaseAssetName(version));
  try {
    const response = await fetchProductAsset(manifestId, token, fetcher, AbortSignal.timeout(8000));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const release = readManifest(await response.json());
    if (release.version !== version) throw new Error("发布标签与安装包清单版本不一致");
    return { ...release, archiveAssetId };
  } catch (error) {
    throw new Error(`核对 LinEDA v${version} 安装清单失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function latestFrameworkVersion(fetcher: typeof fetch = fetch): Promise<string | undefined> {
  const releasePath = `/${FRAMEWORK_REPO}/releases/`;
  const latest = new URL(`${releasePath}latest`, "https://github.com");
  try {
    // 与 LinCode 一样优先读取公开发布页的重定向，避免消耗匿名 REST API 配额。
    const response = await fetcher(latest.href, {
      method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(8000)
    });
    const location = response.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      const target = new URL(location, latest);
      const tagPath = `${releasePath}tag/`;
      if (target.origin === latest.origin && !target.username && !target.password &&
          target.pathname.toLowerCase().startsWith(tagPath.toLowerCase())) {
        const version = decodeURIComponent(target.pathname.slice(tagPath.length)).replace(/^v/, "");
        compareVersion(version, version);
        return version;
      }
    }
  } catch {
    // 发布页不可达或标签无效时，继续查询正式发布 API。
  }
  return (await readLatestTag(FRAMEWORK_REPO, fetcher))?.version;
}

export async function checkForUpdate(
  installed: string,
  options: { readonly force?: boolean; readonly fetcher?: typeof fetch; readonly cacheFile?: string } = {}
): Promise<UpdateRelease | undefined> {
  const token = requireProductToken();
  const fetcher = options.fetcher ?? fetch;
  const cacheFile = options.cacheFile ?? CACHE_FILE;
  const newer = (release: UpdateRelease | null) =>
    release && compareVersion(release.version, installed) > 0 ? release : undefined;
  if (!options.force) {
    try {
      const cache: unknown = JSON.parse(await readFile(cacheFile, "utf8"));
      if (isRecord(cache) && cache["installed"] === installed &&
          cache["privateRelease"] === true && typeof cache["checkedAt"] === "number" && cache["checkedAt"] <= Date.now() &&
          Date.now() - cache["checkedAt"] < CACHE_MS) {
        return newer(cache["release"] === null ? null : readManifest(cache["release"]));
      }
    } catch {
      // 缓存缺失或损坏时直接查发布渠道。
    }
  }
  const tag = await readLatestTag(REPO, fetcher, token);
  if (!tag) return undefined;
  const release = compareVersion(tag.version, installed) > 0
    ? await readProductRelease(tag.version, tag.assets, token, fetcher)
    : null;
  try {
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify({ installed, checkedAt: Date.now(), privateRelease: true, release }));
  } catch {
    // 只读主目录仍可更新检查。
  }
  return newer(release);
}

export async function downloadRelease(release: UpdateRelease, fetcher: typeof fetch = fetch): Promise<string> {
  if (Number(process.versions.node.split(".")[0]) < release.minNodeMajor) {
    throw new Error(`新版需要 Node.js ${release.minNodeMajor} 或更高版本`);
  }
  if (!release.archiveAssetId) throw new Error("发布清单缺少整包资产 ID，请重新检查更新");
  const response = await fetchProductAsset(release.archiveAssetId, requireProductToken(), fetcher, AbortSignal.timeout(60_000));
  return saveVerifiedArchive(response, releaseAssetName(release.version), release.sha256);
}

export async function saveVerifiedArchive(response: Response, name: string, expected: string): Promise<string> {
  if (!/^(?:lineda|lincode)-\d+\.\d+\.\d+\.tgz$/.test(name)) throw new Error("无效的安装包文件名");
  if (!response.ok || !response.body) throw new Error(`下载 ${name} 失败（HTTP ${response.status}）`);
  const bytes: Uint8Array[] = [];
  const hash = createHash("sha256");
  let length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_PACKAGE_BYTES) throw new Error("LinEDA 安装包超出大小限制");
      bytes.push(chunk.value);
      hash.update(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (hash.digest("hex") !== expected) throw new Error("安装包 SHA-256 校验失败");
  const stage = await mkdtemp(join(tmpdir(), "lineda-download-"));
  const archive = join(stage, name);
  try {
    await writeFile(archive, Buffer.concat(bytes));
    return archive;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
