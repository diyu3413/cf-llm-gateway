# 网关管理台浏览器回归

`npm test` 继续运行离线 Node / DOM 桩回归；`npm run test:browser` 额外使用真实 Chromium 验证布局、焦点、模型字段校验和保存后回读。全部 API 由本机随机端口模拟，无需账号和真实模型。

## 执行

需要 Node 22.13+。可复用已安装的 Playwright 和 Chrome/Edge：

```bash
PLAYWRIGHT_MODULE_PATH=/absolute/path/to/playwright/index.mjs \
BROWSER_EXECUTABLE=/absolute/path/to/chromium-or-edge \
npm run test:browser
```

或者在临时测试环境准备依赖和浏览器（不改项目清单/锁文件）：

```bash
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm run test:browser
```

CI 可在允许联网下载浏览器的独立任务中使用上述安装步骤；现有离线 CI 未改动。脚本只监听 127.0.0.1，结束会关闭浏览器和服务。可设置 `BROWSER_OUTPUT_DIR=/absolute/output/path` 保存截图。

## 覆盖

- 320/390/768/840/841/1280px 的概览、提供商、模型、设置页面无页面级横向溢出。
- 当前导航语义、移动导航焦点隔离和 Escape 返回。
- 模型详情展开、启用状态和窗口来源。
- 非法窗口值不提交；错误与字段关联并定位焦点；修正后以整数/manual 来源提交，重新打开正确回读。
- 320px 模型编辑对话框无横向溢出；确认工具能力不支持后，保存与重新打开均保留该状态。
- 320px Gemini 原生提供商对话框：选择支持文本、工具和图片理解的预设、固定官方地址和鉴权、保存后重开回读，密钥输入框不回填。
- 「请求改写」中视觉、生图、STT 三个选择器顺序；仅展示兼容专用模型；保存内部 ID、刷新回显、失效引用警告与清空修复；320/390/768/1024/1440px 布局。
- 减弱动效；最终截图使用虚构测试数据，不包含配置密钥。

模拟接口不验证 Cloudflare 部署、上游模型行为、真实移动设备键盘和辅助技术。内嵌 Agent 的浏览器回归复用同级 cf-agent-web 的脚本，见该仓库 `test/browser.md`。
