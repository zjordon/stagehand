# Stagehand - Windows 兼容性分析

> 生成时间: 2026-12-05
> 分析基线: 分支 `main` @ `e9c01b351`；`browse` 0.12.0、`@browserbasehq/stagehand` 4.5.0、PyPI `stagehand` 4.5.0、`stagehand-middleware` 0.1.2
> 分析方式: 技能脚本 `windows-compat-checker.sh` 在仓库根与 26 个包目录运行（原始输出见 `out/05-Windows兼容性检查.md`、`out/raw/*-05-wincompat.md`），再逐文件阅读源码并抽查行号。脚本的漏报与误报见文末附录。
> **可信度说明**: 结论来自静态代码审查、CI 配置阅读，以及在**本机（Windows 10.0.26300 x64、Node v24.22.2、pnpm 12.3.4、Git Bash）**上做的 4 个临时目录小实验。**未安装项目依赖，未运行项目的构建与测试**；标注"(实测)"的是本机验证过的，"(推断)"的是基于代码的推断。

## 总体评估

| 指标 | 结果 |
|------|------|
| 总体评级 | **⚠️ 部分兼容** |
| 高危问题 | 0 |
| 中危问题 | 7 |
| 低危问题 | 11 |
| 已正确适配项 | 19 |

**分场景评级**

| 场景 | 评级 | 依据 |
|------|------|------|
| 终端用户使用 `browse` CLI | ✅ 完全兼容 | 官方 CI 在 `windows-2025` 上跑构建、契约测试与真实 Chrome 冒烟 |
| 终端用户使用 TypeScript SDK（本地 / 云模式） | ⚠️ 已适配，未验证 | Chrome 探测、启动、终止均有专门的 `win32` 分支与单测，但 SDK 没有 Windows CI，也未在本机实跑 |
| 终端用户使用 Python SDK（本地 / 云模式） | ⚠️ 已适配，未验证 | 同上；pytest 只在 ubuntu 运行 |
| npm `stagehand-middleware` 保存截图产物 | ⚠️ 可用，防护降级 | `O_NOFOLLOW` 在 Windows 上不存在，标志被静默丢弃，改由 lstat 链检查兜底 |
| PyPI `stagehand-middleware` 保存截图产物 | ❌ 功能不可用 | 依赖 POSIX 的 `O_NOFOLLOW` 与 `dir_fd`，Windows 上直接报错（有意的安全取舍） |
| 在 Windows 上做仓库开发 | ⚠️ 部分兼容 | `pnpm install` / `pnpm build` / 单测主体可用；`just` 的 3 个 recipe、`sdk-ts` 的打包钩子与一个打包契约测试有问题 |
| 从 Windows 发布 | 不适用 | 发布只在 `ubuntu-latest` 的 CI 上执行 |

### 评级说明

| 等级 | 含义 |
|------|------|
| ✅ 完全兼容 | 项目可在 Windows 上正常构建和运行 |
| ⚠️ 部分兼容 | 可构建但部分功能不可用，需少量修复 |
| ❌ 不兼容 | 无法在 Windows 上构建或核心功能不可用 |

## 1. 构建系统兼容性

### 1.1 package.json Scripts

对全部 30 个 `package.json` 逐一检查，只有 2 条脚本含 Unix 专属命令：

| 包 | Script | 命令 | 问题 | 严重程度 |
|----|--------|------|------|----------|
| `packages/sdk-ts` | `prepack` | `rm -f README.md && cp ../../README.md README.md`（`package.json:45`） | `rm`/`cp` 不是 cmd.exe 命令 | 中 |
| `packages/sdk-ts` | `postpack` | `rm -f README.md && ln -s ../../README.md README.md`（`package.json:46`） | `rm`/`ln` 不是 cmd.exe 命令；`ln -s` 也不会产生真正的符号链接 | 中 |

其余脚本（含 `packages/cli/package.json:48-49` 用 `node -e "fs.rmSync(...)"` 清目录、`turbo`/`vitest`/`tsx`/`uv`/`oclif manifest`）都是跨平台的。`&&` 本身 cmd.exe 支持，脚本里标出的 `&& node` 不构成问题。

**实测 1 — pnpm 在本机用哪个 shell 跑脚本**（临时目录）：打印 `%COMSPEC%` 被展开为 `C:\WINDOWS\system32\cmd.exe`、`$0` 原样输出，说明是 **cmd.exe**。同一实验里 `rm`/`cp` 却执行成功，因为本会话是 Git Bash，PATH 上有 Git 自带的 `/usr/bin/rm`、`/usr/bin/cp`。换言之：**在 Git Bash 环境里这两个钩子"碰巧可用"，在普通的 PowerShell/cmd 里会失败**（除非 Git 的 `usr/bin` 被加入 PATH）。

**实测 2 — `ln -s` 经 cmd.exe 调用时的行为**（临时目录）：`cmd.exe /c "ln -s a.txt b.txt"` 退出码 0，但 `b.txt` 是**普通文件副本**而非符号链接（MSYS 对 `ln -s` 的模拟是复制）。所以即使钩子跑通，`postpack` 也会把工作树里的 `packages/sdk-ts/README.md` 变成一份真实副本，`git status` 会显示类型变更。

### 1.2 生命周期 Hooks

全仓只有 3 个包定义了钩子：

| 包 | Hook | 命令 | Windows 行为 | 严重程度 |
|----|------|------|--------------|----------|
| `packages/sdk-ts` | `prepack` | `rm -f README.md && cp ../../README.md README.md` | 仅在 `pnpm pack`/`publish` 时触发；普通 cmd.exe 下失败 | 中 |
| `packages/sdk-ts` | `postpack` | `rm -f README.md && ln -s ../../README.md README.md` | 同上；成功时留下普通文件而非链接 | 中 |
| `packages/cli` | `prepublishOnly` | `pnpm build` | 跨平台，无问题 | — |
| `packages/integrations/eve` | `prepack` | `pnpm run build` | 跨平台，无问题 | — |

没有 `preinstall` / `install` / `postinstall` / `prepare` 自定义脚本，所以 **`pnpm install` 在 Windows 上不受钩子影响**。

### 1.3 构建工具链

| 工具 | Windows 支持 | 说明 |
|------|-------------|------|
| Node.js >= 22.18 | ✅ | SDK 用到的内建 `WebSocket` 在 Windows 可用 |
| pnpm 11.11.0 | ✅ | 锁文件含 `@pnpm/win-x64`、`win-arm64` |
| turbo | ✅ | `@turbo/windows-64`、`windows-arm64` |
| tsdown / rolldown（vite） | ✅ | `@rolldown/binding-win32-*`（12 个条目） |
| oxc（oxlint / oxfmt / tsgolint） | ✅ | `@oxlint/binding-win32-*`、`@oxfmt/binding-win32-*-msvc` |
| esbuild | ✅ | `@esbuild/win32-{x64,arm64,ia32}` |
| sharp | ✅ | `@img/sharp-win32-*`；锁文件固定 0.35.5 |
| ast-grep | ✅ | `@ast-grep/napi-win32-{x64,arm64,ia32}-msvc` |
| uv / `uv_build` | ✅ | Python SDK 的构建后端 |
| `just` | ⚠️ | 二进制本身支持 Windows，但 justfile 有 3 个 recipe 依赖 POSIX shell（见 §4） |
| `protoc` 35.0 + `protoc-gen-es` | ❌（仅生成脚本） | 只被 `packages/extension/scripts/generate-apc.mjs` 使用，日常构建不触发 |
| Docker | — | 仅 `packages/cli/Dockerfile`（`node:24.22.1-slim`），Linux 容器 |

## 2. 源代码兼容性

### 2.1 child_process 调用

| 文件 | 行号 | 调用方式 | Windows 判定 |
|------|------|----------|-------------|
| `packages/cli/src/lib/driver/daemon/client.ts` | 270-279 | `spawn(process.execPath, [entry, "daemon", …], { detached, windowsHide })` | ✅ 绝对路径 |
| `packages/cli/src/lib/update.ts` | 134 | `spawn(process.execPath, [workerPath])` | ✅ |
| `packages/cli/src/lib/child-process.ts` | 16-20 | `spawnSync(<SystemRoot>\System32\taskkill.exe, ["/PID", pid, "/T", "/F"])` | ✅ Windows 专用树杀 |
| `packages/cli/src/lib/skills/install.ts` | 484-487 | `spawn(npx.cmd 全路径)`，路径由 `findExecutable` 按 PATH × PATHEXT 解析（`:446-470`） | ✅ |
| `packages/cli/src/lib/functions/{init,publish}.ts`、`lib/templates/scaffold.ts` | — | `cross-spawn` 调 `npm`/`pnpm`/`git`/`npx`/`uvx` | ✅ cross-spawn 处理 `.cmd` |
| `packages/cli/src/lib/functions/dev.ts` | 252-266 | `spawn(process.execPath 或 "node", [tsx/cli, "watch", …])` | ⚠️ Bun 运行时下用裸名 `"node"`，依赖 CreateProcess 自动补 `.exe`（推断，通常可行） |
| `packages/cli/src/lib/open-url.ts` | 132 | `spawn("rundll32", ["url.dll,FileProtocolHandler", url], { shell: false })` | ✅ win32 分支（`:70`） |
| `packages/cli/scripts/smoke-package.mjs` | 39、64-71 | cross-spawn 调 `pnpm pack`、`npm install`；win32 取 `browse.cmd` | ✅ |
| `packages/sdk-ts/src/browser/localBrowser.ts` | 87、599 | `spawn(chrome 绝对路径)`、`spawn("taskkill", …)` | ✅ |
| `packages/integrations/*/src/{agent,facade,client}.ts` | — | `process.execPath [stdio-server.mjs]` | ✅ |
| `packages/integrations/eve/harness/src/session.ts` | 125-129 | `process.execPath [eve.js, "dev", …]` | ✅ |
| `packages/integrations/fx/src/session.ts` | 289-294 | `spawn("fx", …)`（裸名，`:146-148`） | ⚠️ 若 fx 以 `.cmd` shim 安装会 ENOENT（推断） |
| `packages/integrations/deepagents-sdk/src/session.ts` | 74-79、185 | `spawn("uv", …)` | ⚠️ `uv` 是原生 exe 时可用；被设为脚本则失败（推断） |
| `packages/evals/core/targets/localChrome.ts` | 120 | `spawn(executablePath, …)` | ✅ 路径来自 `CHROME_PATH` 或 macOS/Linux 候选 |
| `packages/extension/scripts/generate-apc.mjs` | 88-104 | `execFileSync("protoc")`、`execFileSync("pnpm")`，并把插件写成 `node_modules/.bin/protoc-gen-es` | ❌ 无 `.cmd` 后缀，Windows 上找不到（推断） |
| `packages/sdk-ts/tests/packageContract.test.ts` | 19-22 | `execFile("pnpm", ["pack", "--out", …])` | ❌ 不经 shell 无法启动 `.cmd` shim；即使启动，也会触发 `prepack` |
| `packages/sdk-python/scripts/build.py` | 54-64 | `subprocess.run(["uv", "build", …])` | ✅ |

结论：`src/` 里**没有**"用原生 spawn 直接调 `npm`/`npx`/`git`"的问题用法，CLI 的包管理器调用全部走 `cross-spawn`。有问题的两处都在测试/生成脚本里。

### 2.2 平台相关代码

| 文件 | 行号 | 分支 |
|------|------|------|
| `packages/sdk-ts/src/browser/localBrowser.ts` | 134 | `detached: platform !== "win32"` |
| 同上 | 289-298 | win32 Chrome 候选路径 |
| 同上 | 311 | win32 跳过 `X_OK` 检查 |
| 同上 | 369 | 仅 linux + root 才因 uid 加 `--no-sandbox` |
| 同上 | 570-573 | win32 走 `taskkill`，否则向进程组发信号 |
| `packages/sdk-python/src/stagehand/browser.py` | 936、1098-1102、1239-1255、1276-1278 | 与 TS 完全对应的四个分支 |
| `packages/sdk-python/src/stagehand/browser.py` | 1202-1207 | `getattr(os, "getuid", None)`，Windows 上为 None |
| `packages/cli/src/lib/child-process.ts` | 10 | win32 树杀 |
| `packages/cli/src/lib/driver/daemon/paths.ts` | 36、48-51、168-170、203-205 | 跳过属主校验、改用命名管道、跳过 chmod |
| `packages/cli/src/lib/driver/local-cdp-discovery.ts` | 38-69 | 三平台 Chrome 用户数据目录 |
| `packages/cli/src/lib/identity.ts` | 100-109 | 旧版遥测 ID 迁移路径 |
| `packages/cli/src/lib/skills/install.ts` | 453-455 | win32 用 `PATHEXT` |
| `packages/cli/src/lib/open-url.ts` | 63-71 | `open` / `rundll32` / `xdg-open` |
| `packages/integrations/core/src/facade/tools.ts` | 192-193 | win32 拒绝 artifact 路径里含 `:` 的分量 |
| `packages/integrations/fx/src/session.ts` | 211、293 | 进程组 kill 与 `detached` 仅非 win32 |
| `packages/integrations/deepagents-sdk/src/session.ts` | 73、97-106 | 同上 |
| `packages/integrations/core/python/src/stagehand_middleware/facade/tools.py` | 458 | `os.name == "nt"` 时拒绝含 `:` 的路径分量 |

### 2.3 Unix 专用 API

| API / 机制 | 文件 | Windows 上的实际行为 | 影响 |
|-----------|------|---------------------|------|
| `process.kill(-pid, signal)`（进程组） | `packages/sdk-ts/src/browser/localBrowser.ts:574` | 不走此分支（win32 用 taskkill） | 无 |
| `os.killpg` | `packages/sdk-python/src/stagehand/browser.py:1102` | 不走此分支 | 无 |
| `os.supports_dir_fd` / `dir_fd` / `O_NOFOLLOW` / `O_DIRECTORY` | `packages/integrations/core/python/src/stagehand_middleware/facade/tools.py:48`、`:310-312` | Windows 上全部不可用 → 抛 `SCREENSHOT_ARTIFACT_NO_FOLLOW_ERROR` | **截图产物无法保存**（中） |
| `fs.constants.O_NOFOLLOW` | `packages/integrations/core/src/facade/tools.ts:485-487` | **实测**：本机 Node 中该常量为 `undefined`，按位或时被当作 0 | 打开文件时**没有**"不跟随链接"保护，只剩 lstat 链检查（中） |
| `start_new_session` | `packages/sdk-python/src/stagehand/browser.py:936` | 仅非 win32 传入 | 无 |
| `signal.signal(SIGTERM, …)` | `packages/integrations/deepagents/runner/run_eval.py:728` | 可注册，但外部 `SIGTERM` 不会送达；父进程的 `child.kill("SIGTERM")` 是直接终止 | 优雅收尾逻辑在 Windows 上不生效（低） |
| `signal 0` 存活探测 | `packages/cli/src/lib/driver/daemon/process.ts` | Windows 可用 | 无 |

## 3. 文件系统兼容性

### 3.1 路径处理

| 问题 | 文件 | 说明 | 严重程度 |
|------|------|------|----------|
| 无硬编码 Unix 路径 | 全部生产代码 | 用的是 `os.tmpdir()`/`mkdtemp`/`path.join`（如 `localBrowser.ts:178`、`daemon/paths.ts:12`） | — |
| PATH 切分 | `packages/sdk-ts/src/browser/localBrowser.ts:300`、`packages/cli/src/lib/skills/install.ts:457` | 用 `path.delimiter`，Windows 上是 `;` | — |
| 配置目录不符合 Windows 惯例 | `packages/cli/src/lib/identity.ts:90-96` | 用 `$XDG_CONFIG_HOME ?? ~/.config` + `browserbase`，Windows 上落在 `C:\Users\<user>\.config\browserbase`，而不是 `%APPDATA%` | 低 |
| `--auto-connect` 的 profile 候选 | `packages/cli/src/lib/driver/local-cdp-discovery.ts:58-69` | 基于 `os.homedir()/AppData/Local`，不读 `LOCALAPPDATA`；profile 被重定向时找不到 | 低 |
| `HOME` 注入子进程 | `packages/integrations/codex/src/isolation.ts:12`、`:27`；`packages/integrations/fx/src/session.ts:456` | Unix 惯例；Windows 上对应程序是否读取 `HOME` 未确认（推断） | 低 |
| 权限位 `0o700`/`0o600` | `daemon/paths.ts:8-9`、`localBrowser.ts:175` 等 | Windows 上被忽略或显式跳过 | 无 |

### 3.2 符号链接

| 文件 | 说明 | Windows 处理 |
|------|------|--------------|
| `packages/sdk-ts/README.md` | **git 符号链接**（`git ls-tree` 模式 `120000` → `../../README.md`，全仓唯一） | **实测**：本机 `core.symlinks=false`，检出为 15 字节的普通文本文件，内容是字面量 `../../README.md`。配合 `prepack`/`postpack` 的 `rm`/`cp`/`ln -s`，构成 §1.1 的问题（中） |
| `packages/cli/src/lib/driver/daemon/paths.ts:33`、`:44`、`:79`、`:82`、`:123`、`:156` | 脚本报"未处理 junction"。实际是**防护**逻辑：`O_NOFOLLOW` 打开目录、逐级校验属主与粘滞位、手动展开符号链接（注释："Never realpath first: that would hide replaceable symlink ancestors"） | 整段在 win32 短路（`:36`），Windows 分支只 `lstat` 确认是目录（`:48-51`）。**不是问题** |
| `packages/integrations/core/src/facade/{bundle,contract,tools}.ts` | 脚本报 6 处"symlink 未处理"。实际是文档注释、错误文案常量与 `artifactRoot` 选项说明 | 不创建任何链接；实现处用 lstat 链检查（`tools.ts:443-478`）。**不是问题** |

## 4. Shell 和脚本兼容性

### 4.1 Shell 脚本

| 类型 | 数量 | 说明 |
|------|------|------|
| `.sh` / `.ps1` / `.cmd` / `.bat` | **0** | 全仓（排除 `.git`、`node_modules`）没有任何 shell 脚本文件 |
| 带 shebang 的文件 | 3 | `packages/cli/bin/run.js`、`packages/docs/scripts/sync-sdk-docs.js`、`packages/integrations/core/src/facade/stdio-server.ts`，均为 `#!/usr/bin/env node` |

`justfile`（Windows 上 `just` 默认经 `sh` 执行；没有 `sh` 时回退 cmd.exe）：

| Recipe | 行号 | Unix 假设 | Windows（Git Bash 在 PATH） | Windows（纯 PowerShell） |
|--------|------|-----------|---------------------------|--------------------------|
| `install` `generate` `check` `test` `docs` `example` `cookbook*` `fmt` … | — | 无，全是 `pnpm`/`uv`/`just` 命令链 | ✅ | ✅ |
| `build` | `:94` | `$(pnpm exec tsx …)` 命令替换 | ✅ | ❌ |
| `check-deepagents` | `:77-78` | `PYTHON_DOTENV_DISABLED=1 uv …` 环境变量前缀 | ✅ | ❌ |
| `_version`（内部发布用） | `:100-111` | `#!/usr/bin/env bash` + `set -euo pipefail` + `gh auth token` | ✅ | ❌ |

`scripts/` 目录下的脚本全部是 `.ts` / `.mjs` / `.py`，例如根 `scripts/test-integration.ts` 用 `spawnSync(process.execPath, …)`，跨平台。

### 4.2 环境变量

| 变量 | 文件 | 说明 |
|------|------|------|
| `HOME` | `packages/integrations/codex/src/isolation.ts:12`、`:27` | 读取 `source.HOME ?? os.homedir()`，有回退；写入子进程 env 时设 `HOME` |
| `HOME` | `packages/integrations/fx/src/session.ts:456` | 向 fx 子进程注入 `HOME` |
| `LOCALAPPDATA` / `PROGRAMFILES` / `PROGRAMFILES(X86)` | `packages/sdk-ts/src/browser/localBrowser.ts:290` | SDK 正确使用 |
| `APPDATA` / `LOCALAPPDATA` | `packages/cli/src/lib/identity.ts:101` | 仅用于迁移旧版遥测 ID |
| `SystemRoot` | `packages/cli/src/lib/child-process.ts:12` | 拼 `taskkill.exe` 绝对路径，有默认值 |
| `PATHEXT` | `packages/cli/src/lib/skills/install.ts:454` | 有默认值 `.EXE;.CMD;.BAT;.COM` |

SDK 自身不读取 `HOME`，用 `os.tmpdir()` 取临时目录。

## 5. 测试和 CI/CD 兼容性

### 5.1 CI 配置

| 工作流 | Job（Runner） | Windows 支持 |
|--------|---------------|-------------|
| `ci.yml` | `determine-changes`、`load-pr-context`、`docs`、`check`、`cancel-after-check-failure`、`build`、`unit-ts`、`browser-ts`、`python-checks`、`deepagents-runner-checks`、`integrations-python-checks`、`python-wheel-smoke`、`discover-integration`、`integration`、`regression-evals`（均为 `ubuntu-latest`） | — 仅 Linux |
| `ci.yml` | **`browse-build`**（矩阵：`ubuntu-latest` + `windows-2025`，`:333-346`） | ✅ |
| `ci.yml` | **`browse-contracts`**（同矩阵，`:386-399`；Windows 上设 `SHELL: pwsh`，避免 oclif 每次调用都拉起 PowerShell 探测 shell，`:417-421`） | ✅ |
| `ci.yml` | **`browse-chrome-smoke`**（同矩阵，`:423-436`；装 Chrome 后跑 `test:smoke:package`，`:451-457`） | ✅ |
| `release.yml` | 8 个 job，全部 `ubuntu-latest` | — |
| `publish-python.yml` | 2 个 job，全部 `ubuntu-latest`；wheel 在单一 Linux + 固定 Python 版本上构建，纯 Python 包无需平台矩阵 | 不适用 |
| `docs-preview.yml`、`external-contributor-pr*.yml` | 全部 `ubuntu-latest` | — |

没有 macOS runner。唯一的显式 Windows 特判是上面那条 `SHELL: pwsh`。

### 5.2 测试覆盖

| 测试类型 | Windows 是否覆盖 | 说明 |
|----------|-----------------|------|
| `browse` 构建 + 契约测试 | ✅ CI 覆盖 | `browse-contracts` |
| `browse` 真实 Chrome 冒烟（打包后安装） | ✅ CI 覆盖 | `browse-chrome-smoke`，经 `setup-chrome-verified` 安装 Chrome |
| TS SDK 单元测试 | ❌ 仅 ubuntu | `unit-ts`；win32 分支靠依赖注入在 Linux 上测（`localBrowser.test.ts:280-284`、`:491-508`） |
| TS SDK 浏览器运行时 / 集成测试 | ❌ 仅 ubuntu | `browser-ts`、`integration`；其中 `clientLifecycle.test.ts:55` 在 win32 上主动跳过（需要 POSIX 信号） |
| Python pytest | ❌ 仅 ubuntu | `python-checks`；win32 分支同样靠注入平台参数在 Linux 上测（`packages/sdk-python/tests/test_browser.py:1285-1293`、`:1536-1547`） |
| Python live 测试 | ❌ win32 跳过 | `tests/test_client_lifecycle_live.py:13-15` |
| CLI 的 POSIX 专属用例 | 设计上跳过 | `tests/helpers/platform.ts:3-4` 的 `itPosix` / `describePosix`（守护进程目录安全、父目录校验等） |
| facade conformance | 部分 | 支持 `notApplicable.windows`（`core/tests/facade-conformance.test.ts:260-262`、`core/python/tests/test_conformance.py:32-39`） |
| `sdk-ts` 打包契约测试 | ⚠️ 不可靠 | `tests/packageContract.test.ts:19-22`，见 §2.1 |

## 6. 依赖兼容性

### 6.1 原生模块

| 依赖 | 是否需要编译 | Windows 支持 |
|------|-------------|-------------|
| `@oxlint/binding`、`@oxfmt/binding`、`@oxlint-tsgolint/win32-*` | 否（预编译 napi） | ✅ 锁文件 14 个 win32 条目 |
| `@rolldown/binding`、`lightningcss` | 否 | ✅ 12 + 4 个 win32 条目 |
| `@esbuild/win32-*` | 否 | ✅ |
| `@img/sharp-win32-*` | 否 | ✅（`overrides` 固定 0.35.5） |
| `@ast-grep/napi-win32-*` | 否 | ✅ |
| `@turbo/windows-*`、`@pnpm/win-*` | 否 | ✅ |
| `@cursor/sdk-win32-x64`、`@anthropic-ai/claude-agent-sdk-win32-*`、`@openai/codex…-win32-*`、`@braintrust/bt-win32-*`、`@reflink/reflink-win32-*` | 否 | ✅ |
| `ffmpeg-static` | 否（安装时下载二进制） | 推断可用；`allowBuilds` 允许其安装脚本 |
| `@bufbuild/protobuf` | 否（纯 JS） | ✅ |
| `fsevents` | macOS 专用可选包 | Windows 上不安装，无影响 |

锁文件按后缀统计的平台包：`win32` 58 项、`darwin` 56 项、`linux` 162 项。没有需要在 Windows 上本地编译的 node-gyp 模块。

### 6.2 可疑依赖

| 依赖 | 问题 | 说明 |
|------|------|------|
| `puppeteer` | 会在安装时下载 Chrome | `allowBuilds.puppeteer: false` 显式禁止（`pnpm-workspace.yaml:104`），实际只有 `puppeteer-core` 作为传递依赖出现 |
| `keytar` | 需要原生编译 | 构建被禁，且锁文件里没有它的条目 |
| `bufferutil` | `ws` 的可选加速 | 构建被禁，`ws` 回退纯 JS |
| `cross-spawn` | — | CLI 主动引入，用于 Windows 上正确启动 `.cmd` shim（`packages/cli/package.json:73`） |

## 7. 已正确处理的适配

| 适配项 | 文件 | 行号 | 处理方式 |
|--------|------|------|----------|
| 跨平台 CI | `.github/workflows/ci.yml` | 333-457 | `browse` 的构建、契约、Chrome 冒烟在 `windows-2025` 上运行 |
| 命名管道 | `packages/cli/src/lib/driver/daemon/paths.ts` | 166-173 | win32 用 `\\.\pipe\browse-driver-<session>`，其他平台用 Unix socket |
| 进程树终止 | `packages/cli/src/lib/child-process.ts` | 8-24 | 绝对路径 `taskkill.exe /PID n /T /F`，再回退 `child.kill` |
| `.cmd` shim 解析 | `packages/cli/src/lib/skills/install.ts` | 446-470 | 手工按 PATH × PATHEXT 找 `npx.cmd` |
| 守护进程自举 | `packages/cli/src/lib/driver/daemon/client.ts` | 262-281 | `process.execPath` + `detached` + `windowsHide` |
| 权限与属主检查 | `packages/cli/src/lib/driver/daemon/paths.ts` | 36、48-51、203-206 | win32 跳过 uid 校验、`O_NOFOLLOW`、chmod |
| 清理目录 | `packages/cli/package.json` | 48-49 | `node -e "fs.rmSync(…)"` 取代 `rm -rf` |
| 打包冒烟 | `packages/cli/scripts/smoke-package.mjs` | 39 | win32 取 `.bin/browse.cmd` |
| 测试里的 `.cmd` 调用 | `packages/cli/tests/package-manifest.test.ts` | 29-38 | `cmd.exe /d /s /c npm …` |
| Chrome 探测（TS） | `packages/sdk-ts/src/browser/localBrowser.ts` | 289-298 | `LOCALAPPDATA` / `PROGRAMFILES*` × `Chrome SxS` / `Chrome`，`path.win32.join` |
| Chrome 终止（TS） | 同上 | 570-573、597-610 | `taskkill /PID n /T [/F]` |
| Chrome 探测与终止（Python） | `packages/sdk-python/src/stagehand/browser.py` | 936、1098-1124、1239-1255、1276-1278 | 与 TS 对应的四个分支 |
| win32 分支单测 | `packages/sdk-ts/tests/browser/localBrowser.test.ts`、`packages/sdk-python/tests/test_browser.py` | 280-284、491-508；1285-1293、1536-1547 | 注入 `platform: "win32"` 与假 taskkill |
| 打开外链 | `packages/cli/src/lib/open-url.ts` | 63-71、88-94 | `rundll32 url.dll,FileProtocolHandler`；识别 WSL |
| artifact 路径检查 | `packages/integrations/core/src/facade/tools.ts` | 192-193 | win32 拒绝含 `:` 的路径分量（防 NTFS 备用数据流 / 盘符绕过） |
| conformance 跳过标记 | `packages/integrations/core/tests/facade-conformance.test.ts`、`core/python/tests/test_conformance.py` | 260-262；32-39 | `notApplicable.windows` |
| 无 shell 脚本 | 全仓 | — | 脚本均为 `.ts` / `.mjs` / `.py` |
| 浏览器内运行时 | `packages/extension`、`packages/protocol`、`packages/shared/browser-api` | — | 运行时代码零 OS 分支，平台无关 |
| 历史投入 | git log | — | 24 个提交提及 Windows，如 #3408 "add Windows support fixes and cross-platform CI for browse"（2026-11-10）、#2250 "quote win32 npx spawn"（2026-06-25） |

## 8. 修复建议

### 8.1 必须修复 (HIGH)

无。对终端用户没有构建或运行阻断项：`pnpm install` 不触发任何有问题的钩子，`browse` CLI 有 Windows CI 背书，SDK 的本地启动链路都有 `win32` 分支。

### 8.2 建议修复 (MEDIUM)

**M1 — 统一 facade 截图产物在 Windows 上的策略**（`packages/integrations/core/python/src/stagehand_middleware/facade/tools.py:33-35`、`:310-312`；`packages/integrations/core/src/facade/tools.ts:485-487`）
Python 端因缺少 `O_NOFOLLOW`/`dir_fd` 整体拒写，TS 端却因 `constants.O_NOFOLLOW` 为 `undefined` 而静默失去该保护，两端行为不对称。建议二选一：让 Python 在 Windows 上改用等价检查（解析最终路径、拒绝 reparse point）后放行；或让 TS 也显式检测该常量，缺失时告警/拒绝，并在文档里注明。

**M2 — 把 `sdk-ts` 的 `prepack`/`postpack` 改成跨平台脚本**（`packages/sdk-ts/package.json:45-46`）
用 `node scripts/copy-readme.mjs` 之类的 Node 脚本替代 `rm`/`cp`/`ln -s`。同时处理 `README.md` 是 git 符号链接这件事：在 `core.symlinks=false` 的检出里它是 15 字节的文本桩。发布只在 ubuntu CI 执行，所以这不影响用户，只影响在 Windows 上执行 `pnpm pack` 的贡献者。

**M3 — 修正打包契约测试**（`packages/sdk-ts/tests/packageContract.test.ts:19-22`）
参照 CLI 的做法（`packages/cli/tests/package-manifest.test.ts:29-38`）：win32 下经 `cmd.exe /d /s /c` 调用 `pnpm`，或在 win32 上跳过。否则 `turbo run test:unit` 在 Windows 上会多一个失败用例。

**M4 — 给 SDK 补 Windows CI**
`browser-ts`、`integration`、`python-checks`、`python-wheel-smoke` 目前只在 ubuntu。至少为本地 Chrome 启动/连接的冒烟用例增加 `windows-latest` 矩阵，把"已适配"变成"已验证"。

**M5 — 让 `justfile` 在纯 PowerShell 下可用**（`justfile:77-78`、`:94`、`:100-111`）
把 `$(…)`、`VAR=x cmd` 前缀与 bash shebang recipe 改写为 Node/Python 脚本，或在 CONTRIBUTING 里注明 Windows 需要 Git Bash/WSL。

**M6 — 评测与适配器的 Windows 路径**（`packages/evals/core/targets/localChrome.ts:17-23`；`fx/src/session.ts:146-148`；`deepagents-sdk/src/session.ts:185`）
给 evals 增加 Windows Chrome 候选路径；适配器用 `cross-spawn` 启动 `fx`/`uv`；Windows 上用 `taskkill /T` 结束子进程树，而不是依赖收不到的 `SIGTERM`。

**M7 — 让 `generate-apc.mjs` 可在 Windows 运行**（`packages/extension/scripts/generate-apc.mjs:88-104`）
经 `cross-spawn` 调用 `protoc`/`pnpm`，插件路径补 `.cmd`。生成物已入库，所以优先级低于前几项。

### 8.3 可选改进 (LOW)

1. `browse` 的配置目录在 Windows 上改用 `%APPDATA%`（`packages/cli/src/lib/identity.ts:90-96`），并迁移旧位置。
2. `--auto-connect` 的 Windows profile 候选改读 `LOCALAPPDATA`（`packages/cli/src/lib/driver/local-cdp-discovery.ts:58-69`），与 SDK 的 chrome.exe 探测保持一致。
3. 守护进程在 Windows 上不会收到 `SIGTERM`/`SIGINT`（`packages/cli/src/lib/driver/daemon/server.ts:47-52`）；现状靠 `browse stop` 与下次启动清理残留文件，可在文档中说明。
4. facade stdio server 的 `SIGTERM` 处理器在 Windows 上不会触发（`packages/integrations/core/src/facade/stdio-server.ts:220-223`）；实际关停走 stdin 关闭，已可跨平台，无需改动，仅提示不要依赖该信号。
5. 文档里的 `export VAR=…`、`cp .env.example .env`、`curl | bash`（`README.md:508`、`CONTRIBUTING.md:76`）可补 PowerShell 写法 `$env:VAR = "…"`。
6. MCP 配置模板里的 POSIX 风格路径（`packages/integrations/fx/mcp.json` 的 `/absolute/path/to/…`、`packages/integrations/cursor/.cursor/mcp.json`、`packages/integrations/codex/config.toml`）在 Windows 需改成盘符路径，可在 README 注明。
7. 适配器向子进程注入 `HOME`（`packages/integrations/codex/src/isolation.ts:27`、`packages/integrations/fx/src/session.ts:456`），可同时设置 `USERPROFILE`。
8. `packages/cli/src/lib/functions/dev.ts:252-266` 在 Bun 运行时下用裸名 `"node"` 启动子进程，可改用 `cross-spawn`。
9. `Dockerfile` 只有 Linux 版本——这是有意的瘦客户端设计，仅作记录。
10. Windows 上被跳过的测试（`clientLifecycle.test.ts:55`、`test_client_lifecycle_live.py:13-15`、CLI 的 `itPosix` 系列）意味着"客户端丢失 → 浏览器回收"这条路径没有 Windows 覆盖。
11. `0o700`/`0o600` 权限位在 Windows 上无效（已被跳过或静默忽略），无需处理，仅作记录。

## 9. 兼容性流程图

```mermaid
flowchart TD
    START["在 Windows 上使用 Stagehand"] --> Q1{"用哪条路径？"}

    Q1 -->|browse CLI| CLI["✅ 可用<br/>CI 在 windows-2025 验证"]
    Q1 -->|TS / Python SDK| SDK
    Q1 -->|框架集成 / facade| FAC
    Q1 -->|仓库开发| DEV

    SDK --> Q2{"设置了 CHROME_PATH<br/>或 Chrome 装在默认位置？"}
    Q2 -->|是| SDKOK["✅ 本地启动链路有 win32 分支<br/>⚠️ 无官方 Windows CI 验证"]
    Q2 -->|否| SDKFIX["设置 CHROME_PATH"]

    FAC --> Q3{"用哪种宿主？"}
    Q3 -->|MCP stdio<br/>node 绝对路径| FACOK["✅ 可用"]
    Q3 -->|TS StagehandFacadeTools<br/>保存截图| FACTS["⚠️ 可用<br/>O_NOFOLLOW 保护缺失"]
    Q3 -->|Python StagehandFacadeTools<br/>保存截图| FACPY["❌ 报 NO_FOLLOW 错误<br/>不传 path 仍可拿到 base64"]

    DEV --> Q4{"shell 环境？"}
    Q4 -->|Git Bash / WSL| DEVOK["✅ install / build / test 基本可用<br/>⚠️ packageContract 测试与 pnpm pack 不可靠"]
    Q4 -->|纯 PowerShell| DEVFIX["⚠️ just build / check-deepagents 失败<br/>改用 pnpm 命令或安装 Git Bash"]

    style CLI fill:#e1ffe1
    style SDKOK fill:#fff4e1
    style FACOK fill:#e1ffe1
    style FACTS fill:#fff4e1
    style FACPY fill:#ffe1e1
    style DEVOK fill:#fff4e1
    style DEVFIX fill:#ffe1e1
    style START fill:#e1f5ff
    style Q1 fill:#e1f5ff
    style Q2 fill:#e1f5ff
    style Q3 fill:#e1f5ff
    style Q4 fill:#e1f5ff
```

## 附录: 技能脚本的漏报与误报

`windows-compat-checker.sh` 是为单包项目设计的，直接结果不能照单全收：

| 类型 | 脚本输出 | 实际情况 |
|------|----------|----------|
| 漏报 | `ci.yml` 标为"仅 Linux/macOS" | 脚本只读每个工作流前 5 行 `runs-on`；`ci.yml` 第 333 行起有 3 个 `windows-2025` 矩阵 job |
| 漏报 | 根目录"未发现生命周期 hooks" | 钩子在各包里；且脚本的钩子清单不含 `postpack` |
| 误报 | `daemon/paths.ts` 6 处"symlink 未处理" | 是 POSIX 专属的符号链接**防护**，已在 win32 短路 |
| 误报 | `facade/{bundle,contract,tools}.ts` 6 处"symlink 未处理" | 是注释、错误文案与选项说明 |
| 误报 | `cli`、`integrations/core` 的 `&& node` 被标为"可疑 bash 语法" | `&&` 在 cmd.exe 可用 |
| 误报 | `sdk-ts` 的 `spawn(...)` 被列为"可能缺少 shell:true" | 启动的是 Chrome 绝对路径与 `taskkill`，不需要 shell |
| 环境限制 | 入口点、依赖表为空 | 本机没有 `jq`；已用 Node 脚本补齐（`out/06-工作区包清单.md`） |
| 环境限制 | §2–§7 只在存在 `src/` 的目录执行 | 已对 26 个包逐个重跑（`out/raw/`） |

**本机实验小结**（均在系统临时目录中进行，未改动仓库）：

| 实验 | 结果 |
|------|------|
| `git ls-tree HEAD packages/sdk-ts/README.md` | 模式 `120000`（符号链接）；`core.symlinks=false`；落盘为 15 字节文本 |
| 临时包里 `pnpm run` 打印 `$0` 与 `%COMSPEC%` | `%COMSPEC%` 被展开 → 脚本由 **cmd.exe** 执行 |
| 临时包里经 pnpm 执行 `rm -f … && cp …` | 成功（Git Bash 的 `/usr/bin` 在 PATH 上） |
| `cmd.exe /c "ln -s a.txt b.txt"` | 退出码 0，`b.txt` 是**普通文件副本** |
| `node -e "require('fs').constants.O_NOFOLLOW"` | `undefined`（`O_DIRECTORY` 同样为 `undefined`） |
| `cmd.exe /c "node --test tests/*.test.mjs"` | Node 自己展开 glob，两个文件都跑到——因此 cookbook 的 `tsx --test tests/*.test.ts` 不构成 Windows 问题 |
