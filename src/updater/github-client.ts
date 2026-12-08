/**
 * LinCode - GitHub 版本探测与按需文件拉取客户端
 *
 * 设计要点：
 * 1. 版本探测优先走 `HEAD /releases/latest` 重定向解析（不消耗 GitHub REST API 限流配额），
 *    依次回退到 Releases API（支持 ETag 304）与 Tags API（按 SemVer 取最高版本）；
 * 2. 文件下载严格按需只拉取差量路径，走 `raw.githubusercontent.com` CDN，
 *    且每个下载文件均执行 SHA-256 完整性校验；
 * 3. 支持依赖注入 `fetchImpl`，保证单元测试完全离线可复现。
 */

import { compareSemver, normalizeSemver } from "../core/shared/semver.ts";
import {
  assertSafeRelativePath,
  computeSha256,
  DEFAULT_GITHUB_REPO,
  MANIFEST_FILENAME,
  validateFrameworkManifest,
  type FrameworkManifest
} from "./manifest.ts";

export type ReleaseDiscoverySource =
  | "release-redirect"
  | "release-api"
  | "tags-api"
  | "branch";

export interface LatestReleaseInfo {
  readonly repo: string;
  readonly tag: string;
  readonly version: string;
  readonly releaseUrl: string;
  readonly releaseNotes?: string | undefined;
  readonly etag?: string | undefined;
  readonly notModified?: boolean | undefined;
  readonly source: ReleaseDiscoverySource;
}

export interface GithubClientOptions {
  readonly repo?: string | undefined;
  readonly channel?: "stable" | "main" | undefined;
  readonly mirrorBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly etag?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface DownloadedRemoteFile {
  readonly upstreamPath: string;
  readonly content: Buffer;
  readonly sha256: string;
  readonly size: number;
}

const GITHUB_REPO_RE = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/;

export function parseGithubRepo(repo: string): { owner: string; name: string } {
  const trimmed = repo.trim();
  const match = GITHUB_REPO_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    throw new Error(`非法的 GitHub 仓库标识 '${repo}'，预期格式为 'owner/repo'`);
  }
  return { owner: match[1], name: match[2] };
}

function applyMirrorUrl(targetUrl: string, mirrorBaseUrl?: string): string {
  if (!mirrorBaseUrl || mirrorBaseUrl.trim() === "") {
    return targetUrl;
  }
  const base = mirrorBaseUrl.trim().replace(/\/+$/, "");
  return `${base}/${targetUrl}`;
}

function buildAuthHeaders(token?: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "LinCode-Updater",
    ...(extra ?? {})
  };
  const resolvedToken = token ?? process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
  if (resolvedToken && resolvedToken.trim() !== "") {
    headers["Authorization"] = `Bearer ${resolvedToken.trim()}`;
  }
  return headers;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`请求超时 (${timeoutMs}ms): ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测 GitHub 仓库最新可用版本（默认走 Releases/Tags，自动避开 API 匿名限流）。
 */
export async function fetchLatestReleaseInfo(
  options: GithubClientOptions = {}
): Promise<LatestReleaseInfo> {
  const repo = options.repo?.trim() || DEFAULT_GITHUB_REPO;
  const { owner, name } = parseGithubRepo(repo);
  const channel = options.channel ?? "stable";
  const timeoutMs = options.timeoutMs ?? 2500;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (channel === "main") {
    const rawPkgUrl = applyMirrorUrl(
      `https://raw.githubusercontent.com/${owner}/${name}/main/package.json`,
      options.mirrorBaseUrl
    );
    const res = await fetchWithTimeout(
      fetchImpl,
      rawPkgUrl,
      { method: "GET", headers: buildAuthHeaders(options.token) },
      timeoutMs
    );
    if (!res.ok) {
      throw new Error(`无法读取 main 分支 package.json (HTTP ${res.status})`);
    }
    const pkg = (await res.json()) as { version?: unknown };
    const norm = typeof pkg.version === "string" ? normalizeSemver(pkg.version) : undefined;
    if (!norm) {
      throw new Error("main 分支 package.json 缺少合法版本号");
    }
    return {
      repo: `${owner}/${name}`,
      tag: "main",
      version: norm,
      releaseUrl: `https://github.com/${owner}/${name}/tree/main`,
      source: "branch"
    };
  }

  // 1. 优先尝试 HEAD /releases/latest 重定向解析（不消耗 API 配额）
  const latestWebUrl = applyMirrorUrl(
    `https://github.com/${owner}/${name}/releases/latest`,
    options.mirrorBaseUrl
  );
  try {
    const headRes = await fetchWithTimeout(
      fetchImpl,
      latestWebUrl,
      {
        method: "HEAD",
        redirect: "manual",
        headers: buildAuthHeaders(options.token)
      },
      timeoutMs
    );
    const location = headRes.headers.get("location") ?? "";
    const tagMatch = /\/releases\/tag\/([^/?#]+)/.exec(location);
    if (tagMatch?.[1]) {
      const tag = decodeURIComponent(tagMatch[1]);
      const version = normalizeSemver(tag);
      if (version) {
        return {
          repo: `${owner}/${name}`,
          tag,
          version,
          releaseUrl: `https://github.com/${owner}/${name}/releases/tag/${encodeURIComponent(tag)}`,
          source: "release-redirect"
        };
      }
    }
  } catch {
    // 忽略重定向探测失败，回退至 GitHub REST API
  }

  // 2. 回退至 GitHub Releases API（支持 ETag 304 避免配额浪费）
  const releaseApiUrl = `https://api.github.com/repos/${owner}/${name}/releases/latest`;
  const apiHeaders = buildAuthHeaders(options.token, {
    Accept: "application/vnd.github+json",
    ...(options.etag ? { "If-None-Match": options.etag } : {})
  });
  const releaseRes = await fetchWithTimeout(
    fetchImpl,
    releaseApiUrl,
    { method: "GET", headers: apiHeaders },
    timeoutMs
  );
  if (releaseRes.status === 304) {
    return {
      repo: `${owner}/${name}`,
      tag: "",
      version: "",
      releaseUrl: `https://github.com/${owner}/${name}/releases`,
      etag: options.etag,
      notModified: true,
      source: "release-api"
    };
  }
  if (releaseRes.ok) {
    const payload = (await releaseRes.json()) as {
      tag_name?: unknown;
      html_url?: unknown;
      body?: unknown;
    };
    const tag = typeof payload.tag_name === "string" ? payload.tag_name.trim() : "";
    const version = normalizeSemver(tag);
    if (version) {
      const etag = releaseRes.headers.get("etag") ?? undefined;
      return {
        repo: `${owner}/${name}`,
        tag,
        version,
        releaseUrl:
          typeof payload.html_url === "string" && payload.html_url.trim() !== ""
            ? payload.html_url.trim()
            : `https://github.com/${owner}/${name}/releases/tag/${encodeURIComponent(tag)}`,
        releaseNotes: typeof payload.body === "string" ? payload.body : undefined,
        etag,
        source: "release-api"
      };
    }
  }

  // 3. 仅有 Git Tag 尚无正式 Release 时，回退至 Tags API 并取最高 SemVer Tag
  const tagsApiUrl = `https://api.github.com/repos/${owner}/${name}/tags?per_page=30`;
  const tagsRes = await fetchWithTimeout(
    fetchImpl,
    tagsApiUrl,
    {
      method: "GET",
      headers: buildAuthHeaders(options.token, { Accept: "application/vnd.github+json" })
    },
    timeoutMs
  );
  if (!tagsRes.ok) {
    throw new Error(
      `无法从 GitHub 获取 ${owner}/${name} 的最新版本信息 (releases HTTP ${releaseRes.status}, tags HTTP ${tagsRes.status})`
    );
  }
  const tagsPayload = (await tagsRes.json()) as unknown;
  if (!Array.isArray(tagsPayload)) {
    throw new Error("GitHub Tags API 返回格式异常");
  }

  let best: { tag: string; version: string } | undefined;
  for (const item of tagsPayload) {
    if (typeof item !== "object" || item === null) continue;
    const tagName = (item as { name?: unknown }).name;
    if (typeof tagName !== "string") continue;
    const norm = normalizeSemver(tagName);
    if (!norm) continue;
    if (!best || compareSemver(norm, best.version) > 0) {
      best = { tag: tagName.trim(), version: norm };
    }
  }

  if (!best) {
    throw new Error(`仓库 ${owner}/${name} 未找到任何合法的 SemVer Release 或 Tag`);
  }

  return {
    repo: `${owner}/${name}`,
    tag: best.tag,
    version: best.version,
    releaseUrl: `https://github.com/${owner}/${name}/releases/tag/${encodeURIComponent(best.tag)}`,
    source: "tags-api"
  };
}

/**
 * 拉取并校验目标版本对应的 `lincode-manifest.json`（优先 raw 仓库文件，回退 Release Asset）。
 */
export async function fetchRemoteManifest(options: {
  readonly repo?: string | undefined;
  readonly tag: string;
  readonly mirrorBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<FrameworkManifest> {
  const repo = options.repo?.trim() || DEFAULT_GITHUB_REPO;
  const { owner, name } = parseGithubRepo(repo);
  const timeoutMs = options.timeoutMs ?? 10000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const encodedTag = encodeURIComponent(options.tag);

  const candidates = [
    applyMirrorUrl(
      `https://raw.githubusercontent.com/${owner}/${name}/${encodedTag}/${MANIFEST_FILENAME}`,
      options.mirrorBaseUrl
    ),
    applyMirrorUrl(
      `https://github.com/${owner}/${name}/releases/download/${encodedTag}/${MANIFEST_FILENAME}`,
      options.mirrorBaseUrl
    )
  ];

  let lastStatus = 0;
  let lastError = "";
  for (const url of candidates) {
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        url,
        { method: "GET", headers: buildAuthHeaders(options.token) },
        timeoutMs
      );
      if (res.ok) {
        const json = (await res.json()) as unknown;
        return validateFrameworkManifest(json);
      }
      lastStatus = res.status;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const detail = lastStatus > 0 ? `HTTP ${lastStatus}` : lastError || "未知网络错误";
  throw new Error(
    `无法获取目标版本 '${options.tag}' 的框架清单 ${MANIFEST_FILENAME} (${detail})；请确认该版本已发布清单文件`
  );
}

/**
 * 并发按需拉取差量文件集合，并强制校验每个文件的 SHA-256 完整性。
 */
export async function fetchRemoteFiles(options: {
  readonly repo?: string | undefined;
  readonly tag: string;
  readonly files: readonly { readonly upstreamPath: string; readonly expectedSha256: string }[];
  readonly mirrorBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<{
  readonly downloaded: readonly DownloadedRemoteFile[];
  readonly totalBytes: number;
}> {
  if (options.files.length === 0) {
    return { downloaded: [], totalBytes: 0 };
  }

  const repo = options.repo?.trim() || DEFAULT_GITHUB_REPO;
  const { owner, name } = parseGithubRepo(repo);
  const timeoutMs = options.timeoutMs ?? 15000;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 6, 12));
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const encodedTag = encodeURIComponent(options.tag);

  const results: DownloadedRemoteFile[] = new Array(options.files.length);
  let cursor = 0;
  let totalBytes = 0;

  const worker = async (): Promise<void> => {
    while (cursor < options.files.length) {
      const idx = cursor;
      cursor += 1;
      const item = options.files[idx]!;
      const safePath = assertSafeRelativePath(item.upstreamPath, "远程文件路径");
      const encodedPath = safePath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const url = applyMirrorUrl(
        `https://raw.githubusercontent.com/${owner}/${name}/${encodedTag}/${encodedPath}`,
        options.mirrorBaseUrl
      );

      const res = await fetchWithTimeout(
        fetchImpl,
        url,
        { method: "GET", headers: buildAuthHeaders(options.token) },
        timeoutMs
      );
      if (!res.ok) {
        throw new Error(`下载框架文件 '${safePath}' 失败 (HTTP ${res.status})`);
      }
      const arrayBuf = await res.arrayBuffer();
      const content = Buffer.from(arrayBuf);
      const actualSha256 = computeSha256(content);
      if (actualSha256 !== item.expectedSha256.toLowerCase()) {
        throw new Error(
          `安全校验失败: 文件 '${safePath}' SHA-256 不匹配 (预期 ${item.expectedSha256.slice(0, 12)}..., 实际 ${actualSha256.slice(0, 12)}...)`
        );
      }
      totalBytes += content.byteLength;
      results[idx] = {
        upstreamPath: safePath,
        content,
        sha256: actualSha256,
        size: content.byteLength
      };
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, options.files.length) }, () => worker());
  await Promise.all(workers);

  return {
    downloaded: results,
    totalBytes
  };
}
