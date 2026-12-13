/* global SillyTavern, toastr */
(function () {
    'use strict';

    const MODULE_NAME = 'st_ejs_guard';
    const PATCH_FLAG = '__stEjsGuardPatched__';
    const EJS_TAG_RE = /<%[\s\S]*?%>/;
    const EJS_BLOCK_RE = /<%[\s\S]*?%>/g;
    const WRITE_VAR_RE = /\b(?:setvar|setGlobalVar|setLocalVar|delvar|deletevar)\s*\(/;

    // 绝对不拦截的酒馆本地管理/存储接口，避免误伤世界书编辑、角色卡保存、聊天存档等操作
    const NEVER_TOUCH_URL_RE = /\/api\/(?:worldinfo|characters|chats|settings|presets|extensions|backgrounds|avatars|themes|plugins|files|images|sprites|quick-replies|vectors|assets)\b/i;

    const DEFAULT_SETTINGS = {
        enabled: true,
        renderEjs: true,
        readOnlyGuard: true,
        patchIframes: true,
        limitEnabled: true,
        maxChars: 150000,
        limitAction: 'block', // 'block' | 'confirm' | 'warn'
        showToast: true,
        debugLog: false,
    };

    const stats = {
        ejsRenderedRequests: 0,
        totalCharsSaved: 0,
        blockedRequests: 0,
        patchedIframes: 0,
        lastEvent: null,
        history: [],
    };

    function getSTContext() {
        try {
            if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
                return SillyTavern.getContext();
            }
        } catch {
            // ignore
        }
        return null;
    }

    function getSettings() {
        const ctx = getSTContext();
        if (ctx && ctx.extensionSettings) {
            if (!ctx.extensionSettings[MODULE_NAME]) {
                ctx.extensionSettings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
            }
            const s = ctx.extensionSettings[MODULE_NAME];
            for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
                if (typeof s[k] === 'undefined') s[k] = v;
            }
            return s;
        }
        if (!globalThis.__stEjsGuardFallbackSettings) {
            globalThis.__stEjsGuardFallbackSettings = { ...DEFAULT_SETTINGS };
        }
        return globalThis.__stEjsGuardFallbackSettings;
    }

    function saveSettings() {
        const ctx = getSTContext();
        try {
            if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
                ctx.saveSettingsDebounced();
            }
        } catch {
            // ignore
        }
    }

    function notify(level, message, title = 'ST EJS Guard') {
        try {
            if (typeof toastr !== 'undefined' && typeof toastr[level] === 'function') {
                toastr[level](message, title, { timeOut: 4500 });
                return;
            }
        } catch {
            // ignore
        }
        if (level === 'error' || level === 'warning') {
            console.warn(`[ST EJS Guard] ${message}`);
        }
    }

    function getEjsApi() {
        try {
            const api = globalThis.EjsTemplate;
            if (api && typeof api.prepareContext === 'function' && typeof api.evalTemplate === 'function') {
                return api;
            }
        } catch {
            // ignore
        }
        return null;
    }

    function hasWriteVarCall(text) {
        if (!text || !text.includes('<%')) return false;
        const blocks = text.match(EJS_BLOCK_RE);
        if (!blocks) return false;
        return blocks.some((b) => WRITE_VAR_RE.test(b));
    }

    function isLikelyLlmPayload(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
        if (Array.isArray(obj.messages) && obj.messages.length > 0) return true;
        if (Array.isArray(obj.contents) && obj.contents.length > 0) return true;
        if (typeof obj.prompt === 'string' && obj.prompt.length > 0) return true;
        return false;
    }

    /**
     * 遍历 LLM 请求体中所有文本字段（兼容 OpenAI / SillyTavern 后端 / Anthropic / Gemini）。
     * 对每个文本槽位调用 visitor(text) -> Promise<string>
     */
    async function walkLlmPayloadTexts(payload, visitor) {
        let changed = false;

        async function handleStringField(holder, key) {
            if (typeof holder[key] !== 'string' || !holder[key]) return;
            const next = await visitor(holder[key]);
            if (typeof next === 'string' && next !== holder[key]) {
                holder[key] = next;
                changed = true;
            }
        }

        async function handleContentParts(parts) {
            if (!Array.isArray(parts)) return;
            for (const part of parts) {
                if (!part || typeof part !== 'object') continue;
                if (typeof part.text === 'string') {
                    await handleStringField(part, 'text');
                } else if (typeof part.content === 'string') {
                    await handleStringField(part, 'content');
                }
            }
        }

        // OpenAI / SillyTavern / Anthropic messages
        if (Array.isArray(payload.messages)) {
            for (const msg of payload.messages) {
                if (!msg || typeof msg !== 'object') continue;
                if (typeof msg.content === 'string') {
                    await handleStringField(msg, 'content');
                } else if (Array.isArray(msg.content)) {
                    await handleContentParts(msg.content);
                }
            }
        }

        // Anthropic top-level system
        if (typeof payload.system === 'string') {
            await handleStringField(payload, 'system');
        } else if (Array.isArray(payload.system)) {
            await handleContentParts(payload.system);
        }

        // Gemini systemInstruction / system_instruction
        for (const key of ['systemInstruction', 'system_instruction']) {
            const si = payload[key];
            if (si && typeof si === 'object') {
                if (typeof si.text === 'string') await handleStringField(si, 'text');
                if (Array.isArray(si.parts)) await handleContentParts(si.parts);
            }
        }

        // Gemini contents
        if (Array.isArray(payload.contents)) {
            for (const item of payload.contents) {
                if (!item || typeof item !== 'object') continue;
                if (typeof item.text === 'string') await handleStringField(item, 'text');
                if (Array.isArray(item.parts)) await handleContentParts(item.parts);
            }
        }

        // Legacy text completion prompt
        if (typeof payload.prompt === 'string') {
            await handleStringField(payload, 'prompt');
        }

        return changed;
    }

    async function countPayloadChars(payload) {
        let total = 0;
        await walkLlmPayloadTexts(payload, async (text) => {
            total += text.length;
            return text;
        });
        return total;
    }

    function compactBlankLines(text) {
        return text.replace(/\n{4,}/g, '\n\n\n');
    }

    /**
     * 核心处理函数：对单个 LLM JSON 请求体执行 EJS 兜底渲染与字符上限检查。
     */
    async function processLlmPayload(payload, url, settings, { confirmFn } = {}) {
        const s = settings || getSettings();
        if (!s.enabled || !isLikelyLlmPayload(payload)) {
            return { modified: false, blocked: false };
        }

        const beforeChars = await countPayloadChars(payload);
        let ejsHits = 0;
        let skippedWriteEjs = 0;
        let modified = false;

        if (s.renderEjs) {
            const ejs = getEjsApi();
            if (ejs) {
                let env = null;
                let envFailed = false;

                modified = await walkLlmPayloadTexts(payload, async (text) => {
                    if (!EJS_TAG_RE.test(text)) return text;
                    if (s.readOnlyGuard && hasWriteVarCall(text)) {
                        skippedWriteEjs++;
                        if (s.debugLog) {
                            console.warn('[ST EJS Guard] 检测到含写变量调用的 EJS 块，已按只读保护跳过:', url);
                        }
                        return text;
                    }
                    if (!env && !envFailed) {
                        try {
                            env = await ejs.prepareContext({});
                        } catch (e) {
                            envFailed = true;
                            console.warn('[ST EJS Guard] EjsTemplate.prepareContext 失败，跳过渲染:', e);
                            return text;
                        }
                    }
                    if (!env) return text;
                    try {
                        const rendered = await ejs.evalTemplate(text, env);
                        if (typeof rendered === 'string' && rendered !== text) {
                            ejsHits++;
                            return compactBlankLines(rendered);
                        }
                    } catch (e) {
                        if (s.debugLog) {
                            console.warn('[ST EJS Guard] 单段 EJS 渲染失败，保留原文:', e);
                        }
                    }
                    return text;
                });
            }
        }

        const afterChars = modified ? await countPayloadChars(payload) : beforeChars;
        const saved = Math.max(0, beforeChars - afterChars);

        if (modified && ejsHits > 0) {
            stats.ejsRenderedRequests++;
            stats.totalCharsSaved += saved;
            recordEvent({
                type: 'ejs',
                url: shortUrl(url),
                beforeChars,
                afterChars,
                saved,
                skippedWriteEjs,
                time: new Date().toLocaleTimeString(),
            });
            if (s.showToast && saved >= 2000) {
                notify(
                    'info',
                    `已兜底渲染外挂 EJS：${formatNum(beforeChars)} → ${formatNum(afterChars)} 字（省下 ${formatNum(saved)} 字）`
                );
            }
            updateStatsUI();
        }

        // 体积熔断检查
        const limit = Number(s.maxChars) || 0;
        if (s.limitEnabled && limit > 0 && afterChars > limit) {
            const msg = `请求正文共 ${formatNum(afterChars)} 字，超过熔断上限 ${formatNum(limit)} 字（目标：${shortUrl(url)}）。`;
            if (s.limitAction === 'block') {
                stats.blockedRequests++;
                recordEvent({
                    type: 'block',
                    url: shortUrl(url),
                    beforeChars,
                    afterChars,
                    saved,
                    time: new Date().toLocaleTimeString(),
                });
                notify('error', `已拦截超大请求：${msg}`);
                updateStatsUI();
                return { modified, blocked: true, reason: `[ST EJS Guard] ${msg}` };
            }
            if (s.limitAction === 'confirm') {
                const ask = typeof confirmFn === 'function'
                    ? confirmFn
                    : (m) => (typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(m) : false);
                const allow = ask(`[ST EJS Guard] ${msg}\n\n确定仍要发送本次请求吗？`);
                if (!allow) {
                    stats.blockedRequests++;
                    recordEvent({
                        type: 'block',
                        url: shortUrl(url),
                        beforeChars,
                        afterChars,
                        saved,
                        time: new Date().toLocaleTimeString(),
                    });
                    updateStatsUI();
                    return { modified, blocked: true, reason: `[ST EJS Guard] 用户取消发送超大请求（${formatNum(afterChars)} 字）` };
                }
            } else if (s.limitAction === 'warn') {
                notify('warning', `超大请求提醒：${msg}`);
            }
        }

        return { modified, blocked: false, beforeChars, afterChars, saved, ejsHits };
    }

    function recordEvent(ev) {
        stats.lastEvent = ev;
        stats.history.unshift(ev);
        if (stats.history.length > 20) stats.history.length = 20;
    }

    function shortUrl(url) {
        const raw = String(url || '');
        if (raw.length <= 64) return raw;
        return raw.slice(0, 61) + '...';
    }

    function formatNum(n) {
        return Number(n || 0).toLocaleString();
    }

    function extractUrl(input) {
        if (typeof input === 'string') return input;
        if (input && typeof input.url === 'string') return input.url;
        return String(input || '');
    }

    async function extractJsonBody(input, init) {
        let rawBody = init && typeof init.body !== 'undefined' ? init.body : undefined;
        let fromRequest = false;

        if (rawBody === undefined && typeof Request !== 'undefined' && input instanceof Request) {
            const method = String(input.method || 'GET').toUpperCase();
            if (method === 'GET' || method === 'HEAD') return null;
            try {
                rawBody = await input.clone().text();
                fromRequest = true;
            } catch {
                return null;
            }
        }

        if (typeof rawBody !== 'string') {
            if (rawBody instanceof Uint8Array && typeof TextDecoder === 'function') {
                rawBody = new TextDecoder().decode(rawBody);
            } else {
                return null;
            }
        }

        const trimmed = rawBody.trim();
        if (!trimmed.startsWith('{')) return null;

        try {
            const parsed = JSON.parse(trimmed);
            return { parsed, fromRequest };
        } catch {
            return null;
        }
    }

    function patchWindowFetch(targetWin, isIframe = false) {
        if (!targetWin || typeof targetWin.fetch !== 'function') return false;
        if (targetWin.fetch[PATCH_FLAG]) return false;

        const origFetch = targetWin.fetch.bind(targetWin);

        const wrappedFetch = async function stEjsGuardFetch(input, init) {
            const s = getSettings();
            if (!s.enabled || (isIframe && !s.patchIframes)) {
                return origFetch(input, init);
            }

            const url = extractUrl(input);
            if (NEVER_TOUCH_URL_RE.test(url)) {
                return origFetch(input, init);
            }

            const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            if (method === 'GET' || method === 'HEAD') {
                return origFetch(input, init);
            }

            const extracted = await extractJsonBody(input, init);
            if (!extracted || !isLikelyLlmPayload(extracted.parsed)) {
                return origFetch(input, init);
            }

            const result = await processLlmPayload(extracted.parsed, url, s);
            if (result.blocked) {
                throw new Error(result.reason || '[ST EJS Guard] 请求已被熔断拦截');
            }

            if (!result.modified) {
                return origFetch(input, init);
            }

            const nextBody = JSON.stringify(extracted.parsed);
            if (extracted.fromRequest && typeof Request !== 'undefined' && input instanceof Request) {
                const nextReq = new Request(input, { body: nextBody });
                return origFetch(nextReq);
            }
            const nextInit = { ...(init || {}), body: nextBody };
            return origFetch(input, nextInit);
        };

        wrappedFetch[PATCH_FLAG] = true;
        wrappedFetch.__origFetch = origFetch;

        try {
            targetWin.fetch = wrappedFetch;
            if (isIframe) stats.patchedIframes++;
            return true;
        } catch {
            return false;
        }
    }

    function tryPatchIframe(iframe) {
        if (!iframe || iframe.tagName !== 'IFRAME') return;
        const doPatch = () => {
            try {
                const win = iframe.contentWindow;
                if (!win) return;
                // 访问 win.fetch 若跨域会抛 SecurityError，安全跳过
                patchWindowFetch(win, true);
            } catch {
                // cross-origin iframe, ignore
            }
        };
        doPatch();
        if (!iframe.__stEjsGuardLoadHooked) {
            iframe.__stEjsGuardLoadHooked = true;
            iframe.addEventListener('load', doPatch);
        }
    }

    function installIframeObserver() {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

        const scanAll = () => {
            document.querySelectorAll('iframe').forEach(tryPatchIframe);
        };

        if (document.body) {
            scanAll();
        } else {
            document.addEventListener('DOMContentLoaded', scanAll, { once: true });
        }

        const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (!node || node.nodeType !== 1) continue;
                    if (node.tagName === 'IFRAME') {
                        tryPatchIframe(node);
                    } else if (typeof node.querySelectorAll === 'function') {
                        node.querySelectorAll('iframe').forEach(tryPatchIframe);
                    }
                }
            }
        });

        observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    function renderStatsText() {
        const ejsAvailable = Boolean(getEjsApi());
        const last = stats.lastEvent
            ? `${stats.lastEvent.time} · ${stats.lastEvent.type === 'block' ? '已熔断' : '已渲染'}（${formatNum(stats.lastEvent.beforeChars)} → ${formatNum(stats.lastEvent.afterChars)} 字）`
            : '暂无拦截记录';
        return [
            `EJS 引擎状态：${ejsAvailable ? '✅ 已检测到 ST-Prompt-Template' : '⚠ 未检测到 ST-Prompt-Template（仅熔断生效）'}`,
            `已兜底渲染：${stats.ejsRenderedRequests} 次 ｜ 累计省下：${formatNum(stats.totalCharsSaved)} 字`,
            `已熔断拦截：${stats.blockedRequests} 次 ｜ 已接管同源 iframe：${stats.patchedIframes} 个`,
            `最近事件：${last}`,
        ].join('<br>');
    }

    function updateStatsUI() {
        if (typeof document === 'undefined') return;
        const el = document.getElementById('st-eg-stats-box');
        if (el) el.innerHTML = renderStatsText();
    }

    function mountSettingsUI() {
        if (typeof document === 'undefined') return;
        const host = document.getElementById('extensions_settings');
        if (!host) {
            setTimeout(mountSettingsUI, 800);
            return;
        }
        if (document.getElementById('st-ejs-guard-panel')) return;

        const s = getSettings();
        const wrap = document.createElement('div');
        wrap.id = 'st-ejs-guard-panel';
        wrap.className = 'st-ejs-guard-settings';
        wrap.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>ST EJS Guard（外挂 EJS 兜底 &amp; 熔断）</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="st-eg-check">
                        <input id="st-eg-enabled" type="checkbox">
                        <span>启用全局请求接管（拦截外挂未渲染的 EJS 模板与超大请求）</span>
                    </label>
                    <label class="st-eg-check">
                        <input id="st-eg-render-ejs" type="checkbox">
                        <span>自动兜底渲染未执行的 <code>&lt;% ... %&gt;</code> EJS 模板</span>
                    </label>
                    <label class="st-eg-check">
                        <input id="st-eg-readonly" type="checkbox">
                        <span>只读安全保护：跳过包含 <code>setvar</code> 等写变量语句的 EJS 块</span>
                    </label>
                    <label class="st-eg-check">
                        <input id="st-eg-iframes" type="checkbox">
                        <span>同步接管同源 iframe（覆盖酒馆助手脚本与卡内前端面板的直连请求）</span>
                    </label>
                    <label class="st-eg-check">
                        <input id="st-eg-limit-enabled" type="checkbox">
                        <span>启用防烧钱体积熔断（渲染后仍超限时触发保护）</span>
                    </label>
                    <div class="st-eg-row">
                        <span>单次请求最大字符数</span>
                        <input id="st-eg-max-chars" class="text_pole st-eg-num" type="number" min="10000" step="10000">
                    </div>
                    <div class="st-eg-row">
                        <span>超限时动作</span>
                        <select id="st-eg-limit-action" class="text_pole st-eg-select">
                            <option value="block">直接拦截并报错</option>
                            <option value="confirm">弹窗让我确认</option>
                            <option value="warn">仅提示警告并放行</option>
                        </select>
                    </div>
                    <label class="st-eg-check">
                        <input id="st-eg-toast" type="checkbox">
                        <span>省下超过 2,000 字时弹出轻量提示</span>
                    </label>
                    <div class="st-eg-hint">
                        说明：仅在 LLM 请求体里检测到未执行的 <code>&lt;% ... %&gt;</code> 时才介入，不影响主聊天正常发送，也绝不改动本地世界书源文件。如果要在某些工具里故意让 AI 查看/修改 EJS 源码，临时取消上方「启用全局请求接管」即可。
                    </div>
                    <div id="st-eg-stats-box" class="st-eg-stats">${renderStatsText()}</div>
                    <div class="st-eg-stats-actions">
                        <button id="st-eg-refresh" type="button" class="menu_button">刷新状态</button>
                        <button id="st-eg-reset" type="button" class="menu_button">清空统计</button>
                    </div>
                </div>
            </div>
        `;
        host.appendChild(wrap);

        const bindCheck = (id, key) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.checked = Boolean(s[key]);
            el.addEventListener('change', () => {
                s[key] = el.checked;
                saveSettings();
            });
        };

        bindCheck('st-eg-enabled', 'enabled');
        bindCheck('st-eg-render-ejs', 'renderEjs');
        bindCheck('st-eg-readonly', 'readOnlyGuard');
        bindCheck('st-eg-iframes', 'patchIframes');
        bindCheck('st-eg-limit-enabled', 'limitEnabled');
        bindCheck('st-eg-toast', 'showToast');

        const maxEl = document.getElementById('st-eg-max-chars');
        if (maxEl) {
            maxEl.value = String(s.maxChars);
            maxEl.addEventListener('change', () => {
                const v = Number(maxEl.value);
                if (Number.isFinite(v) && v >= 1000) {
                    s.maxChars = Math.round(v);
                    saveSettings();
                }
            });
        }

        const actEl = document.getElementById('st-eg-limit-action');
        if (actEl) {
            actEl.value = s.limitAction;
            actEl.addEventListener('change', () => {
                s.limitAction = actEl.value;
                saveSettings();
            });
        }

        const refreshBtn = document.getElementById('st-eg-refresh');
        if (refreshBtn) refreshBtn.addEventListener('click', updateStatsUI);

        const resetBtn = document.getElementById('st-eg-reset');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                stats.ejsRenderedRequests = 0;
                stats.totalCharsSaved = 0;
                stats.blockedRequests = 0;
                stats.lastEvent = null;
                stats.history = [];
                updateStatsUI();
            });
        }
    }

    // 浏览器环境立即接管主窗口 fetch 与 iframe
    if (typeof window !== 'undefined') {
        patchWindowFetch(window, false);
        installIframeObserver();
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', mountSettingsUI, { once: true });
        } else {
            mountSettingsUI();
        }
    }

    // 暴露调试与测试接口
    const exported = {
        DEFAULT_SETTINGS,
        stats,
        getSettings,
        hasWriteVarCall,
        isLikelyLlmPayload,
        walkLlmPayloadTexts,
        processLlmPayload,
        patchWindowFetch,
        NEVER_TOUCH_URL_RE,
    };

    if (typeof globalThis !== 'undefined') {
        globalThis.StEjsGuard = exported;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = exported;
    }
})();
