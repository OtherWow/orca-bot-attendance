# 本机复测

在项目根目录运行以下命令，支持 **macOS** 与 **Windows**。需要 Orca、Node.js（建议 22.18 或更高版本，支持原生 TypeScript 擦除与 `node:sqlite`）、npm，以及已安装的 Google Chrome（如安装在自定义路径，可通过环境变量 `CHROME_PATH` 指定可执行文件）。

## macOS / POSIX

```sh
orca plugin types . --json
mkdir -p .dev
cp tests/dev-package.json .dev/package.json
cp tests/dev-package-lock.json .dev/package-lock.json
npm ci --prefix .dev --ignore-scripts --no-audit --no-fund
.dev/node_modules/.bin/tsc -p .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
node --no-warnings tests/pixels.mjs
node --no-warnings tests/filters.mjs
node --no-warnings tests/tooltip.mjs
node --no-warnings tests/i18n.mjs
node --no-warnings tests/workflow.mjs
node tests/readme.mjs
```

## Windows (PowerShell)

```powershell
orca plugin types . --json
New-Item -ItemType Directory -Path .dev -Force | Out-Null
Copy-Item tests/dev-package.json .dev/package.json -Force
Copy-Item tests/dev-package-lock.json .dev/package-lock.json -Force
npm.cmd ci --prefix .dev --ignore-scripts --no-audit --no-fund
.dev\node_modules\.bin\tsc.cmd -p .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
node --no-warnings tests/pixels.mjs
node --no-warnings tests/filters.mjs
node --no-warnings tests/tooltip.mjs
node --no-warnings tests/i18n.mjs
node --no-warnings tests/workflow.mjs
node tests/readme.mjs
```

`worker.test.ts` 使用内存样例、临时文件夹与合成数据库模拟双平台宿主。`i18n.test.ts` 检查语言匹配、缺失译文、词典键与占位符、数字和北京时间。四个浏览器脚本用隔离样例检查像素与交互、跨面板筛选、多段提示框和国际化。`i18n.mjs` 在浏览器中模拟宿主延迟提供或切换语言及重新打开，检查 280–1440 像素的浅深色布局、卡片键盘操作和长列表滚动。它也运行 `shared-locale.mjs`，让两个浏览器页面共用 `src/worker.ts` 的实际处理逻辑，验证旧快照、重开、隐藏恢复和 Worker 重启期间的状态栏与命令反馈。宿主、采集、存储和窗口操作均使用合成数据与模拟接口。`readme.mjs` 在本机检查三份文档的互链、锚点、图片地址、版本与命令。它不联网获取图片。生成的类型文件在 `.orca/`，开发工具和截图在 `.dev/`。

合成名册测试已包含在 `orca plugin test` 和 `tests/pixels.mjs` 中。前者验证 15 个常规 Bot、6 个 DSH 和 1 个 CodeBuddy 的合并、头像访问边界和 3,600 条记录的保存与恢复。后者覆盖头像切换、缺图回退、窄栏布局和搜索。

提交代码后，可执行 `orca plugin release-entry . --json` 查看当前提交对应的目录条目。

## 可选的真实数据测试

`node --no-warnings tests/browser.mjs` 使用本机 Orca 名册、轮次和配对主机快照，要求至少有一个包含成员的本机群组。加上 `--stored` 会根据已安装的插件键读取本机插件存储中的工作记录快照。两个模式都在浏览器中拦截页面资源并模拟面板通信，不会安装或加载插件。

使用 `node --no-warnings tests/browser.mjs --stored --preview` 可在内存中合并本机最新名册和工作记录，同时验证上传头像与内置头像。测试不会写回工作记录。该测试的 `.dev/` 截图可能包含真实名称，请勿公开。
