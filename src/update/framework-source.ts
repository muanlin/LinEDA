import { compareVersion, saveVerifiedArchive } from "./releases.ts";

function parseChecksum(content: string, expectedName: string): string {
  const matched: string[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(?:\.\/)?(\S+)$/u.exec(line);
    if (!match) throw new Error("LinCode 校验文件格式或包名不匹配");
    if (match[2] === expectedName) matched.push(match[1]!.toLowerCase());
  }
  if (matched.length !== 1) throw new Error("LinCode 校验文件格式或包名不匹配");
  return matched[0]!;
}

/** 正式发布自带运行包和校验文件，不在用户机器上克隆仓库或执行上游构建脚本。 */
export async function prepareFrameworkArchive(
  version: string, signal: AbortSignal, onProgress?: (phase: string) => void, fetcher: typeof fetch = fetch
) {
  compareVersion(version, version);
  const name = `lincode-${version}.tgz`;
  const releaseBase = `https://github.com/muanlin/LinCode/releases/download/v${version}`;
  const url = `${releaseBase}/${name}`;
  const sumsUrl = `${releaseBase}/SHA256SUMS.txt`;
  const singleChecksumUrl = `${url}.sha256`;
  const fetchRaw = async (address: string, phase: "校验文件" | "正式包") =>
    fetcher(address, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
      .catch((error: unknown) => {
        signal.throwIfAborted();
        const detail = error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
        throw new Error(`获取 LinCode ${phase}失败（${detail}）`);
      });
  const request = async (address: string, phase: "校验文件" | "正式包") => {
    const response = await fetchRaw(address, phase);
    if (!response.ok) throw new Error(`获取 LinCode ${phase}失败（HTTP ${response.status}）`);
    return response;
  };
  onProgress?.("读取 LinCode 正式包校验文件");
  let checksumResponse = await fetchRaw(sumsUrl, "校验文件");
  if (checksumResponse.status === 404) checksumResponse = await fetchRaw(singleChecksumUrl, "校验文件");
  if (!checksumResponse.ok) throw new Error(`获取 LinCode 校验文件失败（HTTP ${checksumResponse.status}）`);
  const sha256 = parseChecksum(await checksumResponse.text(), name);
  onProgress?.("下载并校验 LinCode 正式包");
  const archive = await saveVerifiedArchive(await request(url, "正式包"), name, sha256);
  return { archive, sha256 };
}
