import { compareVersion, saveVerifiedArchive } from "./releases.ts";

/** 正式发布自带运行包和校验文件，不在用户机器上克隆仓库或执行上游构建脚本。 */
export async function prepareFrameworkArchive(
  version: string, signal: AbortSignal, onProgress?: (phase: string) => void, fetcher: typeof fetch = fetch
) {
  compareVersion(version, version);
  const name = `lincode-${version}.tgz`;
  const url = `https://github.com/muanlin/LinCode/releases/download/v${version}/${name}`;
  const request = async (address: string) => {
    const phase = address.endsWith(".sha256") ? "校验文件" : "正式包";
    const response = await fetcher(address, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
      .catch((error: unknown) => {
        signal.throwIfAborted();
        const detail = error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
        throw new Error(`获取 LinCode ${phase}失败（${detail}）`);
      });
    if (!response.ok) throw new Error(`获取 LinCode ${phase}失败（HTTP ${response.status}）`);
    return response;
  };
  onProgress?.("读取 LinCode 正式包校验文件");
  const checksum = await (await request(url + ".sha256")).text();
  const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)$/u.exec(checksum.trim());
  if (!match || match[2] !== name) throw new Error("LinCode 校验文件格式或包名不匹配");
  const sha256 = match[1]!.toLowerCase();
  onProgress?.("下载并校验 LinCode 正式包");
  const archive = await saveVerifiedArchive(await request(url), name, sha256);
  return { archive, sha256 };
}
