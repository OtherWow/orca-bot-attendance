# 本机复测

在项目根目录运行以下命令。需要 Orca、Node.js、npm 和安装在系统应用程序目录的 Google Chrome。浏览器脚本使用 Node.js 的 TypeScript 支持，建议使用 Node.js 22.18 或更高版本。

```sh
orca plugin types . --json
mkdir -p .dev
cp tests/dev-package.json .dev/package.json
cp tests/dev-package-lock.json .dev/package-lock.json
npm ci --prefix .dev --ignore-scripts --no-audit --no-fund
.dev/node_modules/.bin/tsc -p .
orca plugin test . --json
orca plugin validate . --json
orca plugin check . --json
node --no-warnings tests/pixels.mjs
node --no-warnings tests/filters.mjs
node --no-warnings tests/tooltip.mjs
```

`worker.test.ts` 使用内存样例和模拟宿主。三个浏览器脚本使用隔离样例，分别验证像素与交互、跨面板筛选和多段提示框。生成的类型文件在 `.orca/`，开发工具和截图在 `.dev/`。

提交代码后，可执行 `orca plugin release-entry . --json` 查看当前提交对应的目录条目。

## 可选的真实数据测试

`node --no-warnings tests/browser.mjs` 使用本机 Orca 名册、轮次和配对主机快照，要求至少有一个包含成员的本机群组。加上 `--stored` 会根据已安装的插件键读取本机插件存储中的工作记录快照。两个模式都在浏览器中拦截页面资源并模拟面板通信，不会安装或加载插件。

该测试的控制台输出和 `.dev/` 中的截图可能包含真实名称，请勿公开。
