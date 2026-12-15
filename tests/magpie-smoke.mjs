// 隔离沙箱端到端烟雾测试：使用真实 Magpie CLI 验证插件加载、模型选择、思考程度（effort）设置与断开还原
// 不会触碰用户的真实 Magpie 配置或真实 Netcatty 数据目录。
// 运行方式：MAGPIE_BIN=/Applications/magpie.app/Contents/MacOS/magpie node tests/magpie-smoke.mjs

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const bin = process.env.MAGPIE_BIN || "/Applications/magpie.app/Contents/MacOS/magpie";
const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-netcatty-smoke-"));

try {
  const fakeHome = path.join(tmpDir, "home");
  const bridgeStateDir = path.join(fakeHome, ".config", "magpie-netcatty");
  const fakeConfigPath = path.join(bridgeStateDir, "agent.json");
  const fakeNetcattyDir = path.join(fakeHome, "Library", "Application Support", "netcatty");
  // 严格模拟真实环境：仅存在 Netcatty 数据目录，不预先创建 ~/.config/magpie-netcatty 或 agent.json
  await fs.mkdir(path.join(fakeNetcattyDir, "Skills"), { recursive: true });
  await fs.writeFile(path.join(fakeNetcattyDir, "Preferences"), "{}\n", "utf8");

  const env = {
    ...process.env,
    HOME: fakeHome,
    XDG_CONFIG_HOME: path.join(tmpDir, "xdg"),
    XDG_CACHE_HOME: path.join(tmpDir, "cache"),
    NETCATTY_USER_DATA_DIR: fakeNetcattyDir,
    MAGPIE_ADDR: "127.0.0.1:3497",
    MAGPIE_NO_ACCOUNTS: "1",
    DO_NOT_TRACK: "1",
  };

  const run = async (...args) => {
    const result = await execFileAsync(bin, args, { env });
    return `${result.stdout}\n${result.stderr}`;
  };

  // 1. 添加插件与模拟供应商
  await run("plugin", "add", pluginRoot);
  await run(
    "provider",
    "add",
    "smoke",
    "url=http://127.0.0.1:19999/v1",
    "key=smoke-provider-key",
    "models=alpha,beta",
  );

  // 2. 验证 netcatty agent 在 magpie agents 中被直接检测为已安装（非 not detected），且同时支持 model 与 effort 字段
  const agentsOut = await run("agents");
  const netcattyLine = agentsOut.split("\n").find((line) => /\bNetcatty\b/.test(line)) || "";
  assert.ok(netcattyLine, "Expected Netcatty line in `magpie agents`");
  assert.doesNotMatch(netcattyLine, /not detected/i);
  assert.match(netcattyLine, /effort/);

  const helpOut = await run("netcatty", "--help");
  assert.match(helpOut, /Netcatty/);
  assert.match(helpOut, /fields:\s*model,\s*effort/);

  // 3. 选择第一个模型并检查 ~/.config/magpie-netcatty/agent.json 写入内容
  await run("netcatty", "smoke/alpha");
  const afterFirst = JSON.parse(await fs.readFile(fakeConfigPath, "utf8"));
  assert.equal(afterFirst.enabled, true);
  assert.equal(afterFirst.model, "smoke/alpha");
  assert.match(afterFirst.gatewayV1, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.match(afterFirst.apiKey, /^magpie-/);
  assert.equal(afterFirst.reasoningEffort, null);
  assert.ok(Array.isArray(afterFirst.models));
  assert.ok(afterFirst.models.some((m) => m.id === "smoke/alpha"));

  // 4. 切换第二个模型并设置思考程度（effort）
  await run("netcatty", "smoke/beta");
  await run("netcatty", "effort", "high");

  const afterSecond = JSON.parse(await fs.readFile(fakeConfigPath, "utf8"));
  assert.equal(afterSecond.model, "smoke/beta");

  const showOut = await run("netcatty");
  assert.match(showOut, /smoke\/beta/);
  assert.match(showOut, /effort high/);

  // 5. 断开连接，验证配置被清理还原
  await run("netcatty", "default");
  const existsAfterRestore = await fs
    .access(fakeConfigPath)
    .then(() => true)
    .catch(() => false);
  if (existsAfterRestore) {
    const afterRestore = JSON.parse(await fs.readFile(fakeConfigPath, "utf8"));
    assert.equal(afterRestore.enabled, undefined);
    assert.equal(afterRestore.apiKey, undefined);
    assert.equal(afterRestore.model, undefined);
  }

  console.log(
    "PASS: Magpie Netcatty agent plugin load, detection, model switch, effort selection, and disconnect restoration verified.",
  );
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
