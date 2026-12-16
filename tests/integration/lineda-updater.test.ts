import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { CommandRegistryKey } from "lincode/sdk";
import { prepareFrameworkArchive } from "../../src/update/framework-source.ts";
import updater from "../../src/update/tui-plugin.ts";
import { installedPrefix, installFrameworkUpdate, installUpdate, npmCli } from "../../src/update/installer.ts";
import { checkForUpdate, latestFrameworkVersion, compareVersion, downloadRelease, type UpdateRelease } from "../../src/update/releases.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";

const exec = promisify(execFile);
const runtime = "1.4.7";
const compatibility = { windows: true, linux: true } as const;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("框架更新只接受同版本正式包和匹配的校验文件", async (t) => {
  const bytes = Buffer.from("framework");
  const base = "https://github.com/muanlin/LinCode/releases/download/v1.6.0";
  const sumsUrl = `${base}/SHA256SUMS.txt`;
  const url = `${base}/lincode-1.6.0.tgz`;
  const signal = new AbortController().signal;
  const requests: string[] = [];
  const prepare = (checksum: string) => prepareFrameworkArchive("1.6.0", signal, undefined, async (input) => {
    requests.push(String(input));
    return new Response(String(input).endsWith("SHA256SUMS.txt") ? checksum : bytes);
  });
  const sums = [
    `${hash(bytes)}  lincode-1.6.0.tgz`,
    `${"a".repeat(64)}  LinCode-CLI-Setup-1.6.0-x64.exe`,
    `${"b".repeat(64)}  LinCode-Setup-1.6.0-x64.exe`
  ].join("\n") + "\n";
  const result = await prepare(sums);
  t.after(() => rm(dirname(result.archive), { recursive: true, force: true }));
  assert.deepEqual(requests, [sumsUrl, url]);
  assert.deepEqual(await readFile(result.archive), bytes);
  assert.equal(result.sha256, hash(bytes));

  // 旧版未发布 SHA256SUMS.txt 时回退到单包 .sha256 校验文件
  const fallbackRequests: string[] = [];
  const legacyUrl = "https://github.com/muanlin/LinCode/releases/download/v1.5.0/lincode-1.5.0.tgz";
  const legacySumsUrl = "https://github.com/muanlin/LinCode/releases/download/v1.5.0/SHA256SUMS.txt";
  const fallback = await prepareFrameworkArchive("1.5.0", signal, undefined, async (input) => {
    const target = String(input);
    fallbackRequests.push(target);
    if (target === legacySumsUrl) return new Response(null, { status: 404 });
    return new Response(target.endsWith(".sha256") ? `${hash(bytes)}  lincode-1.5.0.tgz\n` : bytes);
  });
  t.after(() => rm(dirname(fallback.archive), { recursive: true, force: true }));
  assert.deepEqual(fallbackRequests, [legacySumsUrl, `${legacyUrl}.sha256`, legacyUrl]);
  assert.equal(fallback.sha256, hash(bytes));

  await assert.rejects(prepare(`${hash(bytes)}  lincode-1.4.9.tgz`), /包名/);
  assert.equal(requests.length, 3);
  await assert.rejects(prepare(`${hash(bytes)}  lincode-1.6.0.tgz\n${"0".repeat(64)}  lincode-1.6.0.tgz\n`), /包名/);
  await assert.rejects(prepare(`${"0".repeat(64)}  lincode-1.6.0.tgz`), /SHA-256/);
  await assert.rejects(prepareFrameworkArchive("1.6.0", signal, undefined, async () =>
    new Response(null, { status: 404 })), /校验文件.*HTTP 404/);
  await assert.rejects(prepareFrameworkArchive("1.6.0", signal, undefined, async () => {
    throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
  }), /校验文件.*ECONNRESET/);
});

test("正式发布检查、缓存隔离、资产和下载完整性", async (t) => {
  const oldToken = process.env["LINEDA_UPDATE_TOKEN"];
  delete process.env["LINEDA_UPDATE_TOKEN"];
  t.after(() => {
    if (oldToken === undefined) delete process.env["LINEDA_UPDATE_TOKEN"];
    else process.env["LINEDA_UPDATE_TOKEN"] = oldToken;
  });
  await assert.rejects(checkForUpdate("1.2.9", { fetcher: async () => {
    assert.fail("缺少私有令牌时不应请求 GitHub");
  } }), /LINEDA_UPDATE_TOKEN/);
  process.env["LINEDA_UPDATE_TOKEN"] = "offline-release-token";
  const root = await mkdtemp(join(tmpdir(), "lineda-update-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheFile = join(root, "update.json");
  const bytes = Buffer.from("test package");
  const release: UpdateRelease = { version: "1.2.10", lincodeVersion: runtime, minNodeMajor: 24, sha256: hash(bytes), compatibility,
    archiveAssetId: 12 };
  let requests = 0;
  const fetcher: typeof fetch = async (url, init) => {
    requests++;
    const path = String(url);
    const auth = new Headers(init?.headers).get("Authorization");
    if (path.endsWith("LinCode/releases/latest")) {
      assert.equal(auth, null);
      return Response.json({ tag_name: "v1.5.0" });
    }
    if (path.endsWith("LinEDA/releases/latest")) {
      assert.equal(auth, "Bearer offline-release-token");
      return Response.json({ tag_name: "v1.2.10", assets: [{ name: "lineda-update.json", id: 11 }, { name: "lineda-1.2.10.tgz", id: 12 }] });
    }
    if (path.endsWith("/assets/11")) {
      assert.equal(auth, "Bearer offline-release-token");
      return Response.json(release);
    }
    if (path.endsWith("/assets/12")) {
      assert.equal(auth, "Bearer offline-release-token");
      assert.equal(init?.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/fixture" } });
    }
    assert.equal(path, "https://release-assets.githubusercontent.com/fixture");
    assert.equal(auth, null);
    return new Response(new Uint8Array(bytes));
  };
  assert.ok(compareVersion("1.2.10", "1.2.9") > 0);
  assert.equal(await checkForUpdate("1.2.10", { fetcher, cacheFile }), undefined);
  assert.deepEqual(await checkForUpdate("1.2.9", { fetcher, cacheFile }), release);
  assert.deepEqual(await checkForUpdate("1.2.9", { fetcher, cacheFile }), release);
  assert.equal(requests, 3);
  assert.equal(await latestFrameworkVersion(fetcher), "1.5.0");
  await assert.rejects(checkForUpdate("1.2.9", {
    force: true,
    cacheFile,
    fetcher: async () => Response.json({ tag_name: "v1.2.10", assets: [] })
  }), /缺少/);
  await assert.rejects(checkForUpdate("1.2.9", {
    force: true, cacheFile,
    fetcher: async (url, init) => String(url).endsWith("/assets/11")
      ? Response.json({ ...release, compatibility: undefined })
      : fetcher(url, init)
  }), /缺少 Windows 和 Linux 兼容验收记录/);
  const archive = await downloadRelease(release, fetcher);
  t.after(() => rm(dirname(archive), { recursive: true, force: true }));
  assert.deepEqual(await readFile(archive), bytes);
  await assert.rejects(downloadRelease({ ...release, sha256: "0".repeat(64) }, fetcher), /SHA-256/);
});

test("/update rely 出现在补全菜单并且只请求 LinCode", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lineda-update-slash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = await startEdaTestRuntime(root, [{ id: "commands" }], [{ plugin: updater }]);
  try {
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      requests.push(url);
      if (url === "https://api.github.com/repos/muanlin/LinCode/releases/latest") {
        return new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
      }
      assert.equal(url, "https://github.com/muanlin/LinCode/releases/latest");
      assert.equal(init?.method, "HEAD");
      assert.equal(init?.redirect, "manual");
      assert.equal(new Headers(init?.headers).has("Authorization"), false);
      return Response.redirect("https://github.com/muanlin/LinCode/releases/tag/v1.4.7");
    });
    const lines: string[] = [];
    const capture = (line: string) => { lines.push(line); };
    const io = { info: capture, warn: capture, error: capture, raw: capture };
    const commands = app.getService(CommandRegistryKey);
    assert.ok(commands.search("/up").some((command) => command.name === "/update rely"));
    assert.deepEqual(await commands.executeWithResult("/update rely", root, io), { handled: true, action: "none" });
    assert.deepEqual(requests, ["https://github.com/muanlin/LinCode/releases/latest"]);
    assert.match(lines.join("\n"), /上游正式版 v1\.4\.7/);
    assert.deepEqual(await commands.executeWithResult("/update", root, io), { handled: true, action: "none" });
    assert.equal(requests.length, 1);

    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("\x1b[31mCommand failed: fixture-private-command\r\nfixture-stderr\x1b[0m");
    });
    assert.deepEqual(await commands.executeWithResult("/update rely", root, io), { handled: true, action: "none" });
    assert.match(lines.at(-1) ?? "", /LinCode 框架更新失败/u);
    assert.doesNotMatch(lines.at(-1) ?? "", /fixture|\x1b|\r|\n/u);
  } finally {
    await app.shutdown();
  }
});

test("公开发布页回退只接受 LinCode 的正式发布，保留 REST 限流提示", async () => {
  const webUrl = "https://github.com/muanlin/LinCode/releases/latest";
  const apiUrl = "https://api.github.com/repos/muanlin/LinCode/releases/latest";
  const probe = (location: string, api: Response): typeof fetch => async (url, init) => {
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    if (url === webUrl) return new Response(null, { status: 302, headers: { location } });
    assert.equal(url, apiUrl);
    return api;
  };
  const wrongRepo = "https://github.com/muanlin/other/releases/tag/v9.9.9";
  assert.equal(await latestFrameworkVersion(probe(wrongRepo, Response.json({ tag_name: "v1.5.0" }))), "1.5.0");
  assert.equal(await latestFrameworkVersion(probe("/muanlin/LinCode/releases/tag/v9.9.9-rc.1",
    new Response(null, { status: 404 }))), undefined);
  await assert.rejects(latestFrameworkVersion(probe("https://example.com/muanlin/LinCode/releases/tag/v9.9.9",
    new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))), /GitHub REST API 已限流/u);
});

test("npm 全局前缀整包升级，切换后失败时恢复原包", { timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lineda updater prefix "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = join(root, "installed");
  const app = join(prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", "lineda");
  const shim = process.platform === "win32" ? join(prefix, "lineda.cmd") : join(prefix, "bin", "lineda");
  const npm = await npmCli();
  const runNpm = (args: string[], cwd = root) => exec(process.execPath, [
    npm, ...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(root, "cache")
  ], { cwd, timeout: 30_000 });
  const entry = (path: string) => join(path, "dist", "bin", "lineda.js");
  const pack = async (version: string, failAfterSwitch = false, frameworkVersion = runtime) => {
    const fixture = join(root, version);
    await mkdir(dirname(entry(fixture)), { recursive: true });
    const lcRoot = join(fixture, "node_modules", "lincode");
    await mkdir(lcRoot, { recursive: true });
    await writeFile(join(lcRoot, "package.json"), JSON.stringify({ name: "lincode", version: frameworkVersion }));
    await writeFile(join(fixture, "package.json"), JSON.stringify({
      name: "lineda", version, type: "module", bin: { lineda: "./dist/bin/lineda.js" },
      dependencies: { lincode: frameworkVersion }, bundleDependencies: ["lincode"]
    }));
    await mkdir(join(fixture, "configs"));
    await writeFile(join(fixture, "configs", "eda-mock-tui.yaml"), "plugins: []\n");
    await mkdir(join(fixture, "vendor"));
    await writeFile(join(fixture, "vendor", "fixture.txt"), "vendor fixture\n");
    await writeFile(entry(fixture), `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const runtime = createRequire(import.meta.url)('lincode/package.json');
if (process.argv.includes("--version")) console.log("LinEDA v${version} (LinCode runtime v" + runtime.version + ")");
else if (process.env.LINEDA_DEFAULT_PROFILE !== "mock" || !process.argv.includes("--no-local-config") ||
    !readFileSync(process.argv[process.argv.indexOf("--config") + 1], "utf8").includes("plugins:")) process.exitCode = 25;
else if (${failAfterSwitch} && !import.meta.url.includes(".lineda-stage-")) process.exitCode = 26;
else if (runtime.broken && !import.meta.url.includes(".lineda-framework-stage-")) process.exitCode = 27;
else console.log("已就绪 LinEDA");
`);
    await runNpm(["pack", "--pack-destination", root], fixture);
    const archive = join(root, `lineda-${version}.tgz`);
    return { archive, release: { version, lincodeVersion: frameworkVersion, minNodeMajor: 24, sha256: hash(await readFile(archive)), compatibility } };
  };
  const currentVersion = async () => (await exec(process.execPath, [entry(app), "--version"])).stdout.trim();
  const old = await pack("1.2.2");
  await runNpm(["install", "--global", "--prefix", prefix, old.archive]);
  assert.equal(installedPrefix(app), prefix);
  const originalShim = await readFile(shim);
  await writeFile(join(app, ".env"), "DEEPSEEK_API_KEY=offline-updater-test\n");
  const workspace = join(root, "work.eprj3");
  const sessions = join(root, ".lineda");
  await mkdir(sessions);
  await writeFile(workspace, "existing project");
  await writeFile(join(sessions, "existing-session.json"), "existing session");
  const outputFiles = {
    "Example/Example.eprj3": "native project",
    "Example/sch/Main/P1.esch2": "schematic",
    "Example/pcb/Board.epcb2": "PCB",
    "Example/bom/bom.csv": "manufacturing BOM"
  };
  async function seedOutput(dir: string) {
    for (const [name, content] of Object.entries(outputFiles)) {
      const file = join(dir, "output", name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  }
  async function checkOutput(dir: string) {
    for (const [name, content] of Object.entries(outputFiles)) {
      assert.deepEqual(await readFile(join(dir, "output", name)), Buffer.from(content));
    }
  }
  await seedOutput(root);
  await seedOutput(app);

  const good = await pack("1.2.3");
  await installUpdate({ ...good, appRoot: app, installedVersion: "1.2.2" });
  await checkOutput(root);
  await checkOutput(app);
  assert.equal(await currentVersion(), "LinEDA v1.2.3 (LinCode runtime v1.4.7)");
  const broken = await pack("1.2.4", true);
  await assert.rejects(installUpdate({ ...broken, appRoot: app, installedVersion: "1.2.3" }), /已恢复 LinEDA v1\.2\.3/);
  assert.equal(await currentVersion(), "LinEDA v1.2.3 (LinCode runtime v1.4.7)");
  assert.deepEqual(await readFile(shim), originalShim);
  assert.equal(await readFile(join(app, ".env"), "utf8"), "DEEPSEEK_API_KEY=offline-updater-test\n");
  assert.equal(await readFile(workspace, "utf8"), "existing project");
  assert.equal(await readFile(join(sessions, "existing-session.json"), "utf8"), "existing session");
  await checkOutput(app);

  const packFramework = async (version: string, broken = false) => {
    const fixture = join(root, `lin-${version}`);
    await mkdir(fixture);
    await writeFile(join(fixture, "package.json"), JSON.stringify({ name: "lincode", version, broken }));
    await runNpm(["pack", "--pack-destination", root], fixture);
    const archive = join(root, `lincode-${version}.tgz`);
    return { archive, sha256: hash(await readFile(archive)), frameworkVersion: version };
  };
  const installedUpdate = { kind: "framework", appRoot: app, installedVersion: "1.2.3", installedFrameworkVersion: "1.4.7" } as const;
  const next = await packFramework("1.4.8");
  const invalid = await packFramework("1.4.9", true);
  await installFrameworkUpdate({ ...installedUpdate, ...next });
  await checkOutput(app);
  await checkOutput(root);
  assert.equal(await currentVersion(), "LinEDA v1.2.3 (LinCode runtime v1.4.8)");
  await assert.rejects(installFrameworkUpdate({ ...installedUpdate, ...invalid, installedFrameworkVersion: "1.4.8" }), /保留原 LinCode v1\.4\.8/);
  assert.equal(await currentVersion(), "LinEDA v1.2.3 (LinCode runtime v1.4.8)");
  assert.equal(await readFile(join(app, ".env"), "utf8"), "DEEPSEEK_API_KEY=offline-updater-test\n");
  assert.deepEqual(await readFile(shim), originalShim);

  const checkout = join(root, "checkout");
  for (const dir of ["bin", "src", "configs", "vendor", "deps"]) await mkdir(join(checkout, dir), { recursive: true });
  await seedOutput(checkout);
  await copyFile(entry(app), join(checkout, "bin", "lineda.ts"));
  await copyFile(join(app, "configs", "eda-mock-tui.yaml"), join(checkout, "configs", "eda-mock-tui.yaml"));
  const starting = await packFramework("1.4.7");
  const initialDependency = "file:deps/lincode-1.4.7-multiline.tgz";
  await copyFile(starting.archive, join(checkout, "deps", "lincode-1.4.7-multiline.tgz"));
  const checkoutPackage = join(checkout, "package.json");
  const checkoutLock = join(checkout, "package-lock.json");
  await writeFile(checkoutPackage, JSON.stringify({
    name: "lineda", version: "1.2.3", type: "module", bin: { lineda: "./dist/bin/lineda.js" },
    dependencies: { lincode: initialDependency }
  }));
  await runNpm(["install"], checkout);

  const originalLock = await readFile(checkoutLock, "utf8");
  const mismatchedLock = originalLock.replace('"resolved": "' + initialDependency + '"', '"resolved": "file:deps/other.tgz"');
  assert.notEqual(mismatchedLock, originalLock);
  await writeFile(checkoutLock, mismatchedLock);
  await assert.rejects(installFrameworkUpdate({ ...installedUpdate, ...next, appRoot: checkout }), /依赖声明、锁文件.*不一致/);
  assert.equal(await readFile(checkoutLock, "utf8"), mismatchedLock);
  assert.equal(JSON.parse(await readFile(join(checkout, "node_modules/lincode/package.json"), "utf8")).version, "1.4.7");
  await writeFile(checkoutLock, originalLock);

  const workerDir = join(root, "worker");
  await mkdir(workerDir);
  const deferredArchive = join(workerDir, "lincode-1.4.8.tgz");
  await copyFile(next.archive, deferredArchive);
  const queuedUpdate = { ...installedUpdate, ...next, archive: deferredArchive, appRoot: checkout };
  const installer = new URL("../../src/update/installer.ts", import.meta.url).href;
  const queued = await exec(process.execPath, ["--input-type=module", "-e",
    `import { scheduleInstall } from ${JSON.stringify(installer)}; console.log(await scheduleInstall(${JSON.stringify(queuedUpdate)}));`
  ], { cwd: root, timeout: 15_000 });
  const logPath = queued.stdout.trim();
  assert.equal(logPath, join(workerDir, "update.log"));
  for (let attempt = 0; attempt < 60 && existsSync(deferredArchive); attempt++) await delay(250);
  const log = await readFile(logPath, "utf8");
  assert.match(log, /等待 LinEDA 退出[\s\S]*正在离线验收并安装[\s\S]*已升级 LinCode 到 v1\.4\.8，LinEDA 保持 v1\.2\.3/u);
  assert.equal(JSON.parse(await readFile(checkoutPackage, "utf8")).dependencies.lincode, "file:deps/lincode-1.4.8.tgz");
  const nextLock = JSON.parse(await readFile(checkoutLock, "utf8"));
  assert.equal(nextLock.packages[""].dependencies.lincode, "file:deps/lincode-1.4.8.tgz");
  assert.equal(nextLock.packages["node_modules/lincode"].resolved, "file:deps/lincode-1.4.8.tgz");
  assert.equal(nextLock.packages["node_modules/lincode"].version, "1.4.8");
  assert.equal(hash(await readFile(join(checkout, "deps/lincode-1.4.7-multiline.tgz"))), starting.sha256);
  await checkOutput(checkout);
  const savedLock = await readFile(checkoutLock);
  await assert.rejects(installFrameworkUpdate({ ...installedUpdate, ...invalid, appRoot: checkout,
    installedFrameworkVersion: "1.4.8" }), /保留原 LinCode v1\.4\.8/);
  assert.deepEqual(await readFile(checkoutLock), savedLock);
  await checkOutput(checkout);
});
