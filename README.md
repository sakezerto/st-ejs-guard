# ST EJS Guard

一个轻量的 **SillyTavern（酒馆）第三方扩展**：在浏览器 `fetch` 层统一接管第三方扩展与酒馆助手同源 iframe 脚本发出的 LLM 请求，对**未执行的 `<% ... %>` EJS 模板做兜底渲染**，并附带**防烧钱体积熔断器**。

## 解决什么问题？

目前许多大型 RPG / MVU 角色卡会把十几卷主线剧情与各地区设定全部设为 **蓝灯常驻（`constant: true`）**，平时在主聊天里靠 `ST-Prompt-Template` 的 `<%_ if (...) { _%>` 条件裁剪，实际只发当前一卷一章。

但大量侧边/后台外挂插件（例如 `story-oracle` 的诊断模式、`ST-SevenDaysCal` 构画、以及部分酒馆助手脚本）绕开了主聊天生成管线，直接读取世界书原文并发送给模型——导致单次请求瞬间暴涨到 **30W+ tokens**。

**ST EJS Guard** 在请求发出前统一兜底：
- **全插件通吃**：同时接管主窗口 `window.fetch` 与同源 `iframe`（酒馆助手脚本、卡内前端面板）的 `fetch`。
- **多协议兼容**：支持 OpenAI / 酒馆后端转发（`messages`）、Anthropic（`system` + `messages`）、Gemini（`systemInstruction` + `contents`）。
- **零侵入、不毁卡**：自动跳过 `/api/worldinfo/`、`/api/characters/`、`/api/chats/` 等酒馆本地存储接口，绝不改动世界书源文件；无 `<%` 标签的请求零开销秒放行。
- **只读安全保护**：默认跳过包含 `setvar` 等写变量语句的 EJS 块，防止后台请求误改 MVU 存档。
- **防烧钱熔断器**：渲染后若单次请求仍超过设定字符数上限（默认 `150,000` 字），支持 **直接拦截 / 弹窗确认 / 仅警告** 三种策略。

## 安装方式

在 SillyTavern 右上角 **扩展（Extensions）→ 安装扩展（Install extension）** 中，直接填入本仓库地址：

```text
https://github.com/sakezerto/st-ejs-guard
```

安装后刷新页面即可生效（建议同时已安装并启用 `ST-Prompt-Template` 扩展）。

## 设置说明

在 SillyTavern **扩展** 面板中展开 **ST EJS Guard**：
- **启用全局请求接管**：总开关；若你希望用「世界书模式」等工具故意让 AI 查看/修改 EJS 源码，可在此临时关闭。
- **自动兜底渲染 EJS**：调用 `globalThis.EjsTemplate.evalTemplate()` 就地裁剪未执行的 EJS 模板。
- **只读安全保护**：默认开启，跳过含 `setvar` / `setGlobalVar` 等写入调用的块。
- **同步接管同源 iframe**：默认开启，覆盖酒馆助手（TavernHelper）脚本与前端面板的直连请求。
- **防烧钱体积熔断**：可自定义字符数上限与超限动作。
