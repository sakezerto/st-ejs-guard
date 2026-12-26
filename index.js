(function () {
    'use strict';

    const PATCH_FLAG = '__stEjsGuardPatched__';
    const NEVER_TOUCH_URL_RE = /\/api\/(?:worldinfo|characters|chats|settings|presets|extensions|backgrounds|avatars|themes|plugins|files|images|sprites|quick-replies|vectors|assets)\b/i;
    const DEFAULT_SETTINGS = Object.freeze({
        enabled: true, compileWorldInfo: true, strictWorldInfoParity: false, renderEjs: true,
        readOnlyGuard: true, readOnlyMode: 'shadow', stripNoise: true, stripThinking: false,
        patchIframes: true, patchXhr: true, guardMainChatEjs: false, limitMainChat: false,
        limitEnabled: true, maxChars: 150000, limitAction: 'block', relativeLimitEnabled: false,
        maxMainChatMultiplier: 3, relativeMinChars: 40000, showToast: true, debugLog: false, bypassPatterns: '',
    });
    const stats = {
        processedRequests: 0, ejsRenderedRequests: 0, totalCharsSaved: 0, totalTokensSaved: 0,
        blockedRequests: 0, patchedIframes: 0, history: [], lastEvent: null,
    };
    const mainChatBaseline = { chatId: null, chars: 0, tokens: 0, activatedKeys: new Set() };
    let activeMainGeneration, cache;
    function context() {
        try { return globalThis.SillyTavern?.getContext?.(); } catch { return null; }
    }
    function migrate(s) {
        s.readOnlyMode ??= s.readOnlyGuard === false ? 'off' : 'shadow';
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) s[k] ??= v;
        return s;
    }
    function getSettings() {
        const settings = context()?.extensionSettings;
        return migrate(settings ? settings.st_ejs_guard ??= {} : globalThis.__stEjsGuardFallbackSettings ??= {});
    }
    function estimateTokens(text) {
        let units = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            if (c === 0x20 || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
                units += 27;
            } else if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) ||
                (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xffef)) {
                units += 85;
            } else {
                units += 50;
                if (c >= 0xd800 && c <= 0xdbff) {
                    const next = text.charCodeAt(i + 1);
                    if (next >= 0xdc00 && next <= 0xdfff) i++;
                }
            }
        }
        return Math.ceil(units / 100);
    }
    function redactSecrets(text) {
        return String(text).replace(/(Bearer\s+|api[_-]?key["']?\s*[:=]\s*["']?)[^\s&"'<>;,]+/gi, '$1[REDACTED]')
            .replace(/(?:sk-|hsk_|AIza)[\w.+/=-]+/gi, '[REDACTED]');
    }
    function hasWriteVarCall(text) {
        return (text.match(/<%[\s\S]*?%>/g) || []).some(tag =>
            /\b(?:(?:set|inc|dec|del|delete|ins|insert)(?:Local|Global|Message)?var|patchVariables|define|execute|activewi|activateWorldInfo(?:ByKeywords)?|activateRegex|setVariableSchema|injectPrompt)\s*\(/i.test(tag));
    }

    // Copy data only. Never retain live object references when structured cloning fails.
    const safeKey = k => !['__proto__', 'constructor', 'prototype'].includes(k);
    function copy(value, seen) {
        if (typeof value === 'function') return undefined;
        if (!value || typeof value !== 'object') return value;
        if (!seen) {
            try { return structuredClone(value); } catch { seen = new Map(); }
        }
        if (seen.has(value)) return seen.get(value);
        const out = Array.isArray(value) ? [] : {};
        seen.set(value, out);
        try {
            for (const k of Object.keys(value)) {
                if (safeKey(k)) {
                    try { out[k] = copy(value[k], seen); } catch { /* skip inaccessible properties */ }
                }
            }
        } catch { /* opaque host object */ }
        return out;
    }
    function pathOf(key, index) {
        const parts = Array.isArray(key) ? key.map(String)
            : String(key).replace(/\[['"]?([^'"\]]+)['"]?\]/g, '.$1').replace(/^\./, '').split('.');
        if (index != null) parts.push(String(index));
        return parts.length && parts.every(k => k && safeKey(k)) ? parts : null;
    }
    function getPath(obj, parts) {
        for (const k of parts) {
            if (obj == null || !Object.hasOwn(obj, k)) return undefined;
            obj = obj[k];
        }
        return obj;
    }
    function setPath(obj, parts, value) {
        for (let i = 0; i < parts.length - 1; i++) {
            const k = parts[i];
            if (!Object.hasOwn(obj, k) || !obj[k] || typeof obj[k] !== 'object') {
                obj[k] = /^\d+$/.test(parts[i + 1]) ? [] : {};
            }
            obj = obj[k];
        }
        obj[parts.at(-1)] = value;
    }
    function unsetPath(obj, parts) {
        const parent = getPath(obj, parts.slice(0, -1));
        const k = parts.at(-1);
        if (!parent || typeof parent !== 'object') return;
        if (Array.isArray(parent) && /^\d+$/.test(k)) parent.splice(Number(k), 1);
        else delete parent[k];
    }
    function mergeData(old, value, seen = new Set()) {
        if (!value || typeof value !== 'object' || seen.has(value)) return copy(value);
        seen.add(value);
        const out = old && typeof old === 'object' && Array.isArray(old) === Array.isArray(value)
            ? copy(old) : Array.isArray(value) ? [] : {};
        for (const k of Object.keys(value)) {
            if (safeKey(k)) out[k] = mergeData(Object.hasOwn(out, k) ? out[k] : undefined, value[k], seen);
        }
        return out;
    }
    function options(o) {
        if (typeof o !== 'string') return o || {};
        if (/^(nx|xx|nxs|xxs|n)$/.test(o)) return { flags: o };
        return /^(old|new|fullcache)$/.test(o) ? { results: o } : { scope: o };
    }
    async function createShadowEjsContext(ejsApi, { mode = 'shadow' } = {}) {
        const session = typeof ejsApi.createInjectionSession === 'function' ? ejsApi.createInjectionSession() : null;
        const env = await ejsApi.prepareContext(session ? { injectionSession: session } : {});
        if (mode !== 'shadow') return env;
        const store = copy(env.variables ?? ejsApi.allVariables?.() ?? {}) ?? {};
        const touched = new Set(), scopeChanges = new Map();
        const original = { cache: env.getvar, local: env.getLocalVar, global: env.getGlobalVar, message: env.getMessageVar };
        Object.defineProperty(env, 'variables', { configurable: true, enumerable: true, get: () => store });

        function read(key, o) {
            const path = pathOf(key, o.index);
            if (!path) return undefined;
            let value = getPath(store, path);
            if (value === undefined && !touched.has(path[0])) {
                const getter = Object.hasOwn(original, o.scope) ? original[o.scope] ?? original.cache : original.cache;
                try {
                    const fallback = getter?.call(env, key, { ...o, defaults: undefined, index: undefined });
                    value = copy(o.index == null ? fallback : getPath(fallback, [String(o.index)]));
                    if (value !== undefined) setPath(store, path, value);
                } catch { /* missing scope */ }
            }
            if (value === undefined) value = o.defaults;
            return o.clone ? copy(value) : value;
        }
        function write(key, value, o, remove = false) {
            const path = pathOf(key, o.index);
            if (!path) return;
            const old = read(key, { ...o, defaults: undefined });
            const scope = o.scope ?? 'message';
            const scopeKey = JSON.stringify([scope, ...path]);
            let exists = old !== undefined;
            if (o.flags === 'nxs' || o.flags === 'xxs') {
                if (scopeChanges.has(scopeKey)) exists = scopeChanges.get(scopeKey);
                else if (Object.hasOwn(original, scope) && typeof original[scope] === 'function' && scope !== 'cache') {
                    const scoped = original[scope].call(env, key, { ...o, defaults: undefined });
                    exists = scoped !== undefined;
                }
            }
            if (/^nxs?$/.test(o.flags) && exists || /^xxs?$/.test(o.flags) && !exists) return;
            if (remove) unsetPath(store, path);
            else setPath(store, path, o.merge ? mergeData(old, value) : copy(value));
            touched.add(path[0]);
            scopeChanges.set(scopeKey, !remove && value !== undefined);
            return o.results === 'old' ? old : o.results === 'fullcache' ? store : getPath(store, path);
        }
        function edit(key, value, index, opt, remove) {
            if (index && typeof index === 'object') { opt = index; index = opt.index; }
            const o = { ...opt, index: undefined };
            if (remove && index == null) return write(key, undefined, o, true);
            let data = copy(read(key, o));
            const i = index ?? data?.length;
            if (Array.isArray(data) || typeof data === 'string') {
                if (!Number.isInteger(+i) || +i < 0 || +i > data.length - Number(remove)) return;
                if (Array.isArray(data)) data.splice(+i, Number(remove), ...(remove ? [] : [value]));
                else data = data.slice(0, +i) + (remove ? '' : value) + data.slice(+i + Number(remove));
            } else if (data && typeof data === 'object' && index != null && safeKey(String(index))) {
                if (remove) delete data[index];
                else data[index] = value;
            } else return;
            return write(key, data, o);
        }
        for (const name of ['', 'Local', 'Global', 'Message']) {
            const suffix = name ? name + 'Var' : 'var';
            const opts = o => name ? { ...options(o), scope: name.toLowerCase() } : options(o);
            env['get' + suffix] = (k, o) => read(k, opts(o));
            env['set' + suffix] = (k, v, o) => write(k, v, opts(o));
            env['del' + suffix] = (k, i, o) => edit(k, null, i, opts(o), true);
            env[(name ? 'insert' : 'ins') + suffix] = (k, v, i, o) => edit(k, v, i, opts(o), false);
            for (const [fn, sign] of [['inc', 1], ['dec', -1]]) {
                env[fn + suffix] = (k, delta = 1, o) => {
                    if (typeof delta === 'object') { o = delta; delta = 1; }
                    const p = opts(o);
                    const n = Number(read(k, { ...p, scope: p.inscope ?? p.scope }) ?? 0) + sign * Number(delta);
                    return write(k, Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, n)), { ...p, scope: p.outscope ?? p.scope });
                };
            }
        }
        env.deletevar = env.delvar;
        env.patchVariables = (key, changes, opt) => {
            if (key && typeof key === 'object' && !Array.isArray(key)) {
                for (const [k, v] of Object.entries(key)) write(k, v, { merge: true });
                return store;
            }
            const o = options(opt);
            if (!Array.isArray(changes)) return write(key, changes, { ...o, merge: true });
            const root = { data: copy(read(key, o)) };
            const pointer = p => pathOf(['data', ...p.split('/').slice(1).map(k => k.replace(/~1/g, '/').replace(/~0/g, '~'))]);
            for (const { op, path, value, from } of changes) {
                const dest = pointer(path);
                if (!dest) return;
                if (op === 'remove') unsetPath(root, dest);
                else if (op === 'test') {
                    if (JSON.stringify(getPath(root, dest)) !== JSON.stringify(value)) return;
                } else {
                    let v = copy(value);
                    if (op === 'move' || op === 'copy') {
                        const src = pointer(from);
                        if (!src) return;
                        v = copy(getPath(root, src));
                        if (op === 'move') unsetPath(root, src);
                    } else if (op !== 'add' && op !== 'replace') return;
                    const parent = getPath(root, dest.slice(0, -1));
                    if (Array.isArray(parent) && op !== 'replace') parent.splice(dest.at(-1) === '-' ? parent.length : +dest.at(-1), 0, v);
                    else setPath(root, dest, v);
                }
            }
            return write(key, root.data, o);
        };
        env.define = (name, value, merge) => {
            if (typeof name === 'string' && safeKey(name) && name !== 'variables') {
                env[name] = merge ? mergeData(env[name], value) : value;
            }
        };
        env.execute = async () => '';
        env.activewi = env.activateRegex = env.setVariableSchema = () => null;
        env.activateWorldInfo = env.activateWorldInfoByKeywords = () => [];
        if (!session) env.injectPrompt = () => '';
        return env;
    }

    const known = new Set(('activate dont_activate dont_deactivate message_formatting generate_before generate_after ' +
        'render_before render_after dont_preload initial_variables always_enabled only_preload preload iframe preprocessing if private')
        .split(' ').map(name => '@@' + name));
    const normalize = text => text.replace(/\r\n/g, '\n');
    const compactBlankLines = text => text.replace(/\n{4,}/g, '\n\n\n');
    function parseDecorators(content) {
        const lines = normalize(content).split('\n');
        const decorators = [];
        let i = 0;
        for (; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line.startsWith('@@@')) {
                lines[i] = lines[i].replace('@@@', '@@');
                break;
            }
            if (!known.has(line.split(/\s/, 1)[0])) break;
            decorators.push(line);
        }
        const cleanContent = lines.slice(i).join('\n');
        return { decorators, cleanContent, content: cleanContent };
    }
    function isSpecialEntry(entry, parsed) {
        return /\[InitialVariables\]|@INJECT|\[(?:GENERATE|RENDER):/i.test(entry.comment || '') ||
            parsed.decorators.some(d => /^@@(?:initial_variables|only_preload|generate_before|generate_after|render_before|render_after)\b/.test(d));
    }
    function isForceDeactivated(parsed) {
        return parsed.decorators.some(d => /^@@dont_(?:de)?activate\b/.test(d));
    }
    function getIfCondition(parsed) {
        return parsed.decorators.find(d => /^@@if\s/.test(d))?.slice(4).trim();
    }
    function classifyWorldInfoEntry(entry) {
        const parsed = parseDecorators(entry.content || '');
        return { ...parsed, special: isSpecialEntry(entry, parsed), forceDeactivated: isForceDeactivated(parsed),
            ifCondition: getIfCondition(parsed), activate: parsed.decorators.some(d => /^@@activate\b/.test(d)) };
    }
    async function optional(fn) {
        try { return await fn(); } catch { return undefined; }
    }
    async function collectCurrentWorldInfoEntries(ctx = context()) {
        const helper = globalThis.TavernHelper;
        const char = ctx?.characters?.[ctx.characterId];
        const books = await optional(() => helper?.getCharLorebooks?.());
        const settings = await optional(() => helper?.getLorebookSettings?.());
        const globals = settings?.selected_global_lorebooks ?? ctx?.chatWorldInfo?.globalSelection ?? globalThis.world_info?.globalSelect;
        const names = [books?.primary || char?.data?.extensions?.world, books?.additional, ctx?.chatMetadata?.world_info,
            ctx?.powerUserSettings?.persona_description_lorebook, globals].flat().filter(n => typeof n === 'string' && n);
        const unique = new Map();
        function add(book, world) {
            for (const [id, entry] of Object.entries(book?.entries ?? {})) {
                if (typeof entry?.content !== 'string') continue;
                const uid = entry.uid ?? entry.id ?? id;
                unique.set(world + '::' + uid, { ...entry, world, uid });
            }
        }
        for (const name of new Set(names)) add(await optional(() => ctx?.loadWorldInfo?.(name)), name);
        const embedded = char?.data?.character_book ?? char?.character_book;
        if (!unique.size) add(embedded, embedded?.name || 'embedded');
        return [...unique.values()];
    }
    function entryKeys(entry) {
        const { world, uid, comment } = entry;
        const keys = [];
        if (typeof world === 'string' && world) {
            if (uid != null) keys.push(world + '::' + uid);
            if (comment) keys.push(world + '::comment::' + comment);
        } else {
            if (uid != null) keys.push(String(uid));
            if (comment) keys.push(comment);
        }
        return keys;
    }
    async function compileWorldInfoIndex(entries, { ejsApi, shadowEnv, settings = {}, mainChatActivatedKeys } = {}) {
        const index = [];
        const evaluate = async code => {
            if (!ejsApi || !shadowEnv || settings.readOnlyMode === 'skip_writes' && hasWriteVarCall(code)) return;
            return optional(() => ejsApi.evalTemplate(code, shadowEnv));
        };
        for (const entry of entries) {
            const rawContent = normalize(entry.content || '');
            if (rawContent.trim().length < 24) continue;
            const { special, forceDeactivated, ifCondition, activate, cleanContent, decorators } = classifyWorldInfoEntry(entry);
            let reason, renderedContent = cleanContent;
            if (special || forceDeactivated) reason = 'special';
            else if (ifCondition && String(await evaluate('<%- !!(' + ifCondition + ') %>')).trim() === 'false') reason = 'condition';
            else if (settings.strictWorldInfoParity && mainChatActivatedKeys?.size && !(entry.constant && !entry.disable) && !activate &&
                !entryKeys(entry).some(k => mainChatActivatedKeys.has(k))) reason = 'unactivated';
            else {
                if (cleanContent.includes('<%')) {
                    const rendered = await evaluate(cleanContent);
                    if (typeof rendered === 'string') renderedContent = rendered;
                } else if (!decorators.length && rawContent === cleanContent) continue;
                renderedContent = compactBlankLines(renderedContent.trim());
                if (!renderedContent) reason = 'ejs_empty';
            }
            const { world, uid, comment } = entry;
            index.push({ world, uid, comment, reason, action: reason ? 'drop' : 'render', rawContent,
                renderedContent: reason ? '' : renderedContent });
        }
        return index.sort((a, b) => b.rawContent.length - a.rawContent.length);
    }
    function metrics() {
        return { wiDroppedSpecial: 0, wiDroppedCondition: 0, wiDroppedUnactivated: 0, wiDroppedEmpty: 0,
            wiRenderedEntries: 0, wiCharsSaved: 0, ejsHits: 0, skippedWriteEjs: 0, noiseCharsSaved: 0 };
    }
    function applyWorldInfoSurgery(text, compiledIndex) {
        const m = metrics();
        const input = normalize(text);
        // Reserve original spans so smaller entries cannot rewrite another entry's output.
        const hits = [];
        for (const entry of compiledIndex) {
            const raw = entry.rawContent, trimmed = raw.trim();
            const needle = trimmed.length >= 24 ? trimmed : raw;
            if (!needle) continue;
            const offset = raw.indexOf(needle);
            for (let pos = input.indexOf(needle); pos !== -1; pos = input.indexOf(needle, pos + needle.length)) {
                const full = pos >= offset && input.startsWith(raw, pos - offset);
                let start = full ? pos - offset : pos;
                const end = start + (full ? raw.length : needle.length);
                if (hits.some(h => start < h.end && end > h.start)) continue;
                const drop = entry.action === 'drop';
                if (!drop && input.slice(start, end) === entry.renderedContent) continue;
                if (drop && entry.comment) {
                    const line = input.lastIndexOf('\n', start - 1);
                    if (line >= 0 && !input.slice(line + 1, start).trim()) {
                        const prev = line ? input.lastIndexOf('\n', line - 1) + 1 : 0;
                        const header = input.slice(prev, line).trim();
                        const c = entry.comment.trim();
                        if (['[' + c + ']', '【' + c + '】', c + ':', c + '：'].includes(header) ||
                            header === c && /^(?:\[.*\]|【.*】)$/.test(c) ||
                            /^#{1,6}\s*/.test(header) && header.replace(/^#{1,6}\s*/, '') === c) start = prev;
                    }
                }
                const counter = { special: 'wiDroppedSpecial', condition: 'wiDroppedCondition', unactivated: 'wiDroppedUnactivated' };
                m[drop ? counter[entry.reason] || 'wiDroppedEmpty' : 'wiRenderedEntries']++;
                hits.push({ start, end, value: drop ? '' : entry.renderedContent });
            }
        }
        let result = text;
        if (hits.length) {
            let cursor = 0;
            const parts = [];
            for (const h of hits.sort((a, b) => a.start - b.start)) {
                parts.push(input.slice(cursor, h.start), h.value);
                cursor = h.end;
            }
            result = parts.join('') + input.slice(cursor);
            m.wiCharsSaved = text.length - result.length;
        }
        return { text: result, modified: result !== text, metrics: m, ...m };
    }

    function splitBalancedEjsSegments(text, groupDeclarations = true) {
        const segments = [];
        let depth = 0, start = 0, last = 0, declaration = false;
        for (const tag of text.matchAll(/<%([\s\S]*?)%>/g)) {
            const gap = text.slice(last, tag.index);
            const separator = /\r?\n(?:---)?\r?\n/.exec(gap);
            if (last && !depth && (separator || !groupDeclarations || !declaration || /^\s*(const|let|var)\b/.test(tag[1]))) {
                const cut = separator ? last + separator.index : last;
                segments.push(text.slice(start, cut));
                start = cut;
            }
            const code = tag[1].replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|(['"\x60])(?:\\.|(?!\1)[^\\])*\1/g, '');
            for (const brace of code.match(/[{}]/g) || []) depth = Math.max(0, depth + (brace === '{' ? 1 : -1));
            declaration = !depth && /^\s*(const|let|var)\b/.test(code);
            last = tag.index + tag[0].length;
        }
        if (start < text.length) segments.push(text.slice(start));
        return segments;
    }
    async function residual(text, api, env, s, m) {
        if (!s.renderEjs || !api || !env || !text.includes('<%')) return text;
        if (s.readOnlyMode === 'skip_writes' && hasWriteVarCall(text)) {
            m.skippedWriteEjs++;
            return text;
        }
        async function render(chunk, retry) {
            try {
                const out = await api.evalTemplate(chunk, env);
                if (typeof out === 'string' && out !== chunk) { m.ejsHits++; return out; }
            } catch {
                if (retry) {
                    let segments = splitBalancedEjsSegments(chunk, retry === 2);
                    if (retry === 2 && segments.length < 2) {
                        segments = splitBalancedEjsSegments(chunk, false);
                        retry = 1;
                    }
                    if (segments.length > 1) {
                        let joined = '';
                        for (const seg of segments) joined += await render(seg, retry - 1);
                        return joined;
                    }
                }
            }
            return chunk;
        }
        return render(text, 2);
    }
    function cleanSidePluginNoise(text, settings = DEFAULT_SETTINGS) {
        function clean(part) {
            if (settings.stripNoise !== false) {
                part = part.replace(/\{\{\/\/[\s\S]*?\}\}/g, '')
                    .replace(/^[ \t]*(@@\w+)(?:[ \t]+[^\r\n]*)?\r?$/gm, (line, name) => known.has(name) ? '' : line)
                    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
                    // Accept wrapped base64 lines without eating the prose after an image.
                    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+(?:\r?\n[A-Za-z0-9+/]{32,})*={0,2}/gi,
                        uri => uri.length - uri.indexOf(',') - 1 >= 1000 ? '[inline image omitted]' : uri);
            }
            if (settings.stripThinking) part = part.replace(/<(think|thinking|thought|think_nya)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
            return compactBlankLines(part);
        }
        return text.split(/(<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>)/gi)
            .map((part, i) => i % 2 ? part : clean(part)).join('');
    }

    function stackFrames(stack) {
        const frames = [];
        for (const line of stack.split('\n')) {
            if (!line.trim() || /^\s*Error(?:$|:|\s*$)/.test(line)) continue;
            // V8 uses "at fn (url:line:column)", Firefox uses "fn@url:line:column".
            const raw = line.trim().replace(/^at\s+(?:async\s+)?/, '').replace(/\)$/, '');
            const location = raw.match(/(?:^|[(@\s])((?:[\w+-]+:\/\/|\/).*)$/)?.[1] || raw;
            const position = location.match(/:(\d+)(?::\d+)?$/);
            const path = location.slice(0, position?.index).split(/[?#]/)[0];
            const loc = position ? path + ':' + position[1] : path;
            const thirdPartyExt = path.match(/\/extensions\/third-party\/([^/'"?\s]+)\//i)?.[1];
            if (/^st-ejs-guard$/i.test(thirdPartyExt)) continue;
            const builtinExt = path.match(/\/scripts\/extensions\/(?!third-party\/)([^/'"?\s]+)\//i)?.[1];
            const isCoreSt = !thirdPartyExt && !builtinExt &&
                /(?:^|\/)(?:script\.js|scripts\/(?:extensions\/shared\.js|[^/'"?\s]+\.js)|lib\/jquery)/i.test(path);
            frames.push({ loc, thirdPartyExt, builtinExt, isCoreSt });
        }
        return frames;
    }
    function wrapperLearner() {
        const wrappers = new WeakMap();
        return (fn, url) => {
            if (typeof fn !== 'function') return;
            let entry = wrappers.get(fn);
            if (!entry) {
                entry = { observations: 0, wrapperFrames: new Set() };
                wrappers.set(fn, entry);
            }
            if (entry.observations >= 6) return entry;
            entry.observations++;
            const stack = new Error().stack || '';
            const frames = stackFrames(stack);
            const end = frames.findIndex(f => !f.thirdPartyExt);
            const core = frames[end]?.isCoreSt;
            for (const [i, frame] of frames.entries()) {
                if (!frame.thirdPartyExt) break;
                if (frames.slice(i + 1).some(f => f.thirdPartyExt === frame.thirdPartyExt)) break;
                if (core || (i === 0 && NEVER_TOUCH_URL_RE.test(url))) entry.wrapperFrames.add(frame.loc);
            }
            return { stack, wrapperFrames: entry.wrapperFrames };
        };
    }
    function identifyCaller({ url = '', isIframe, iframeLabel, stack = '', isMainChatActive, hasOuterWrapper = false, wrapperFrames = null }) {
        const frames = stackFrames(stack);
        let first = 0;
        while (first < frames.length && wrapperFrames?.has(frames[first].loc)) first++;
        const remaining = frames.slice(first);
        // Earlier third-party frames already lose to the outermost one. Only
        // that last frame can still be a wrapper over a core or built-in call.
        const last = remaining.findLastIndex(f => f.thirdPartyExt);
        if (last >= 0) {
            const { thirdPartyExt: name, loc } = remaining[last];
            const wrapper = hasOuterWrapper && remaining.slice(0, last).every(f => f.thirdPartyExt)
                && remaining.slice(last + 1).some(f => f.isCoreSt || f.builtinExt)
                && !frames.some(f => f.thirdPartyExt === name && f.loc !== loc);
            if (!wrapper) return { source: name, kind: 'extension' };
        }
        if (isIframe) return { source: iframeLabel ? 'iframe:' + iframeLabel : 'iframe', kind: 'iframe' };
        const generation = /\/api\/backends\/|\/api\/generate\b/i.test(url);
        if (isMainChatActive && generation) return { source: 'main-chat', kind: 'main' };
        const builtin = remaining.findLast(f => f.builtinExt);
        if (builtin) return { source: 'st:' + builtin.builtinExt, kind: 'extension' };
        if (generation && remaining.some(f => f.isCoreSt)) return { source: 'sillytavern-core', kind: 'core' };
        let source;
        try { source = new URL(url).hostname; } catch { source = String(url).split(/[?#]/)[0]; }
        return { source: source || 'external', kind: 'external' };
    }
    function matchesBypass(caller, url, settings) {
        const targets = [caller.source, url].map(v => String(v).toLowerCase());
        return (settings.bypassPatterns || '').toLowerCase().split('\n').some(line => {
            const p = line.trim();
            return p && !p.startsWith('#') && targets.some(t => t.includes(p));
        });
    }
    function textSlots(payload) {
        const slots = [];
        function visit(holder, key, slot) {
            const value = holder?.[key];
            if (typeof value === 'string') slots.push({ holder, key, slot });
            else if (Array.isArray(value)) {
                value.forEach((part, i) => visit(value, i, slot + '[' + i + ']' + (part?.role ? ' (' + part.role + ')' : '')));
            } else if (value && typeof value === 'object') {
                for (const field of ['text', 'content', 'parts']) {
                    if (value[field] != null) visit(value, field, slot + (typeof value[field] === 'string' ? '' : '.' + field));
                }
            }
        }
        for (const k of ['messages', 'instructions', 'input', 'system', 'systemInstruction', 'system_instruction', 'contents', 'prompt']) {
            visit(payload, k, k);
        }
        return slots;
    }
    function isLikelyLlmPayload(payload) {
        return !!payload && typeof payload === 'object' && !Array.isArray(payload) && textSlots(payload).length > 0;
    }
    async function walkLlmPayloadTexts(payload, visitor) {
        let changed = false;
        for (const { holder, key, slot } of textSlots(payload)) {
            const next = await visitor(holder[key], slot);
            if (typeof next === 'string' && next !== holder[key]) {
                holder[key] = next;
                changed = true;
            }
        }
        return changed;
    }
    function inspectPayloadSegments(payload) {
        return textSlots(payload).map(({ holder, key, slot }) => ({
            slot: redactSecrets(slot), chars: holder[key].length, tokens: estimateTokens(holder[key]),
            preview: redactSecrets(holder[key]).trim().slice(0, 120),
        })).sort((a, b) => b.chars - a.chars);
    }
    function measure(segments) {
        let chars = 0, tokens = 0;
        for (const seg of segments) { chars += seg.chars; tokens += seg.tokens; }
        return { chars, tokens };
    }
    const chatId = ctx => ctx?.getCurrentChatId?.() ?? ctx?.chatId ?? ctx?.characters?.[ctx.characterId]?.chat ?? null;
    let revision = 0;
    function invalidate() { cache = null; revision++; }
    function resetChat(ctx) {
        activeMainGeneration = null;
        Object.assign(mainChatBaseline, { chatId: chatId(ctx), chars: 0, tokens: 0, activatedCount: 0, activatedKeys: new Set() });
        invalidate();
        updateStatsUI();
    }
    const bound = new WeakSet();
    function bindStEvents(ctx = context()) {
        const bus = ctx?.eventSource;
        if (!bus?.on || bound.has(bus)) return;
        bound.add(bus);
        const types = ctx.eventTypes || ctx.event_types || globalThis.event_types || {};
        const on = (key, fn) => bus.on(types[key] ?? key, fn);
        const current = () => context() ?? ctx;
        on('GENERATION_STARTED', (type, options, dryRun) => {
            if (chatId(current()) !== mainChatBaseline.chatId) resetChat(current());
            activeMainGeneration = type === 'quiet' || dryRun || options?.dryRun ? null : { type, dryRun: false, startedAt: Date.now() };
        });
        for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED']) on(name, () => { activeMainGeneration = null; });
        on('WORLD_INFO_ACTIVATED', data => {
            if (!activeMainGeneration) return;
            const keys = new Set();
            for (const e of Array.isArray(data) ? data : data?.entries || []) {
                for (const k of entryKeys(e)) keys.add(k);
            }
            Object.assign(mainChatBaseline, { activatedKeys: keys, activatedCount: Array.isArray(data) ? data.length : data?.entries?.length });
            invalidate();
            updateStatsUI();
        });
        for (const name of ['CHAT_COMPLETION_PROMPT_READY', 'CHAT_COMPLETION_SETTINGS_READY', 'GENERATE_AFTER_DATA']) {
            on(name, data => {
                if (!activeMainGeneration || data?.dryRun || data?.type === 'quiet') return;
                const prompt = data?.chat || data?.messages || data?.prompt || data;
                const size = measure(inspectPayloadSegments({ prompt }));
                if (size.chars) Object.assign(mainChatBaseline, size);
                updateStatsUI();
            });
        }
        on('CHAT_CHANGED', () => resetChat(current()));
        for (const name of ['WORLDINFO_UPDATED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED']) on(name, invalidate);
    }
    function snapshotHash(data) {
        const seen = new WeakSet();
        const json = JSON.stringify(data, (_, value) => {
            if (typeof value === 'bigint') return String(value) + 'n';
            if (value && typeof value === 'object') {
                if (seen.has(value)) return '[ref]';
                seen.add(value);
            }
            return value;
        }) || '';
        let hash = 0;
        for (let i = 0; i < json.length; i++) hash = Math.imul(31, hash) + json.charCodeAt(i) | 0;
        return hash;
    }
    async function worldIndex(ctx, api, env, settings, opts) {
        const keys = opts.mainChatActivatedKeys ?? (mainChatBaseline.chatId == null || chatId(ctx) === mainChatBaseline.chatId
            ? mainChatBaseline.activatedKeys : null);
        const args = { ejsApi: api, shadowEnv: env, settings, mainChatActivatedKeys: keys };
        if (opts.entries) return compileWorldInfoIndex(opts.entries, args);
        const version = revision;
        const key = JSON.stringify([chatId(ctx), ctx?.chat?.length, ctx?.chat?.at(-1)?.swipe_id,
            snapshotHash(env?.variables ?? api?.allVariables?.()), !!env, settings, [...keys || []]]);
        const hit = cache?.key === key && cache.api === api;
        if (hit && !cache.stateful) return cache.index;
        // Replay stateful templates against each fresh env. Reusing only their text
        // would lose shadow writes and local defines needed by residual tags.
        const entries = hit ? cache.entries : await collectCurrentWorldInfoEntries(ctx);
        const stateful = entries.some(e => hasWriteVarCall(e.content) || /\bvariables\b|@@if.*\(/.test(e.content));
        const index = await compileWorldInfoIndex(entries, args);
        if (version === revision) cache = { key, api, index, entries, stateful };
        return index;
    }

    function start(payload, url, settings, opts) {
        const s = settings ? migrate({ ...settings }) : getSettings();
        if (!s.enabled || NEVER_TOUCH_URL_RE.test(url) || !isLikelyLlmPayload(payload)) return null;
        const caller = opts.caller || identifyCaller({ url, isMainChatActive: !!activeMainGeneration, ...opts });
        const bypass = matchesBypass(caller, url, s);
        const before = inspectPayloadSegments(payload);
        const { chars: beforeChars, tokens: beforeTokens } = measure(before);
        return { payload, url, opts, s, caller, bypass, main: caller.kind === 'main', before, beforeChars, beforeTokens, ...metrics() };
    }
    function finish(state, modified) {
        const { s, caller, main, bypass, payload, beforeChars, beforeTokens, opts, url } = state;
        if (!main && !bypass) {
            for (const { holder, key } of textSlots(payload)) {
                const next = cleanSidePluginNoise(holder[key], s);
                if (next !== holder[key]) {
                    state.noiseCharsSaved += holder[key].length - next.length;
                    holder[key] = next;
                    modified = true;
                }
            }
        }
        const segments = modified ? inspectPayloadSegments(payload) : state.before;
        const { chars: afterChars, tokens: afterTokens } = measure(segments);
        const saved = Math.max(0, beforeChars - afterChars);
        const savedTokens = Math.max(0, beforeTokens - afterTokens);
        const limits = [];
        if (!bypass && (!main || s.limitMainChat)) {
            if (s.limitEnabled && s.maxChars > 0 && afterChars > s.maxChars) limits.push('绝对上限 ' + s.maxChars);
            const relative = Math.max(s.relativeMinChars || 40000, Math.round(mainChatBaseline.chars * (s.maxMainChatMultiplier || 3)));
            if (s.relativeLimitEnabled && mainChatBaseline.chars > 0 && afterChars > relative) limits.push('相对上限 ' + relative);
        }
        if (main) Object.assign(mainChatBaseline, { chars: afterChars, tokens: afterTokens });
        let blocked = false, reason = '';
        if (limits.length) {
            reason = '[ST EJS Guard] 请求共 ' + afterChars + ' 字，超过' + limits.join('、') + ' 字';
            const confirm = opts.confirmFn || (msg => globalThis.confirm?.(msg));
            blocked = s.limitAction === 'confirm' ? !confirm(reason + '，继续发送？') : s.limitAction !== 'warn';
        }
        const event = {
            time: new Date().toLocaleTimeString(), transport: opts.transport || 'fetch',
            caller: { kind: caller.kind, source: redactSecrets(caller.source) }, url: redactSecrets(String(url).split(/[?#]/)[0]),
            modified, bypass, blocked, reason, beforeChars, afterChars, beforeTokens, afterTokens, saved, savedTokens,
            segments: segments.slice(0, 3),
        };
        for (const k of Object.keys(metrics())) event[k] = state[k];
        stats.processedRequests++;
        if (event.ejsHits || event.wiRenderedEntries) stats.ejsRenderedRequests++;
        stats.totalCharsSaved += saved;
        stats.totalTokensSaved += savedTokens;
        if (blocked) stats.blockedRequests++;
        stats.lastEvent = event;
        stats.history.unshift(event);
        stats.history.length = Math.min(15, stats.history.length);
        if (s.debugLog) console.debug('[ST EJS Guard]', event);
        if (blocked || limits.length && s.limitAction === 'warn') {
            const level = blocked ? 'error' : 'warning';
            if (globalThis.toastr?.[level]) globalThis.toastr[level](reason);
            else if (!blocked) globalThis.alert?.(reason);
        } else if (s.showToast && saved >= 2000) globalThis.toastr?.info?.('ST EJS Guard 已节省 ' + saved + ' 字');
        updateStatsUI();
        return event;
    }
    async function processLlmPayload(payload, url = '', settings, opts = {}) {
        const state = start(payload, url, settings, opts);
        if (!state) return { modified: false, blocked: false };
        const { main, bypass, s } = state;
        if (bypass || main && !s.guardMainChatEjs) return finish(state, false);
        const api = opts.ejsApi ?? globalThis.EjsTemplate;
        const compile = !main && s.compileWorldInfo;
        const env = opts.shadowEnv ?? (api && (compile || s.renderEjs) ?
            await optional(() => createShadowEjsContext(api, { mode: s.readOnlyMode })) : null);
        const index = compile ? opts.compiledIndex ?? await optional(() => worldIndex(opts.ctx ?? context(), api, env, s, opts)) : null;
        const modified = await walkLlmPayloadTexts(payload, async text => {
            if (index?.length) {
                const result = applyWorldInfoSurgery(text, index);
                for (const [key, count] of Object.entries(result.metrics)) state[key] += count;
                text = result.text;
            }
            return residual(text, api, env, s, state);
        });
        return finish(state, modified);
    }

    function parseBody(body) {
        if (Object.prototype.toString.call(body) === '[object Uint8Array]') body = new TextDecoder().decode(body);
        if (typeof body !== 'string' || !/^\s*\{/.test(body)) return;
        try {
            const obj = JSON.parse(body);
            if (isLikelyLlmPayload(obj)) return obj;
        } catch { /* non-JSON request */ }
    }
    function cleanHeaders(headers) {
        const keep = ([name]) => name.toLowerCase() !== 'content-length';
        if (Array.isArray(headers)) return headers.filter(keep);
        if (typeof headers?.entries === 'function') {
            const updated = new Headers(headers);
            updated.delete('content-length');
            return updated;
        }
        return Object.fromEntries(Object.entries(headers || {}).filter(keep));
    }
    function skipTransport(url, method, iframe, s) {
        return !s.enabled || iframe && !s.patchIframes || NEVER_TOUCH_URL_RE.test(url) || /^(GET|HEAD)$/i.test(method);
    }
    function patchWindowFetch(targetWin, isIframe = false, iframeLabel) {
        const origFetch = targetWin.fetch;
        if (typeof origFetch !== 'function' || origFetch[PATCH_FLAG]) return;
        const observe = wrapperLearner();
        async function guardedFetch(input, init) {
            const url = String(input?.url ?? input);
            const outer = targetWin.fetch;
            const hasOuterWrapper = outer !== guardedFetch;
            const probe = hasOuterWrapper ? observe(outer, url) : null;
            const s = getSettings();
            if (!skipTransport(url, init?.method ?? input?.method, isIframe, s)) {
                const stack = probe?.stack ?? new Error().stack;
                const isMainChatActive = !!activeMainGeneration;
                const body = init?.body ?? (input?.clone ? await optional(() => input.clone().text()) : null);
                const payload = parseBody(body);
                if (payload) {
                    const result = await processLlmPayload(payload, url, s, { isIframe, iframeLabel, stack, isMainChatActive,
                        hasOuterWrapper, wrapperFrames: probe?.wrapperFrames, transport: 'fetch' });
                    if (result.blocked) throw new Error(result.reason);
                    if (result.modified) {
                        return origFetch.call(targetWin, input, { ...init, body: JSON.stringify(payload),
                            headers: cleanHeaders(init?.headers ?? input?.headers) });
                    }
                }
            }
            return origFetch.apply(targetWin, arguments);
        }
        guardedFetch[PATCH_FLAG] = true;
        targetWin.fetch = guardedFetch;
    }
    function patchWindowXHR(targetWin, isIframe = false, iframeLabel) {
        const proto = targetWin.XMLHttpRequest?.prototype;
        if (!proto?.send || proto.send[PATCH_FLAG]) return;
        const { open, send, abort } = proto;
        proto.open = function (method, url, async = true) {
            if (this._stEgMeta) this._stEgMeta.aborted = true;
            this._stEgMeta = { method, url: String(url), async, aborted: false };
            return open.apply(this, arguments);
        };
        proto.abort = function () {
            if (this._stEgMeta) this._stEgMeta.aborted = true;
            return abort.apply(this, arguments);
        };
        const observe = wrapperLearner();
        proto.send = function guardedSend(body) {
            const meta = this._stEgMeta;
            const outer = proto.send;
            const hasOuterWrapper = outer !== guardedSend;
            const probe = hasOuterWrapper ? observe(outer, meta?.url) : null;
            const s = getSettings();
            if (!meta || !s.patchXhr || skipTransport(meta.url, meta.method, isIframe, s)) return send.apply(this, arguments);
            const payload = parseBody(body);
            if (!payload) return send.apply(this, arguments);
            const opts = { transport: 'XHR', stack: probe?.stack ?? new Error().stack, isIframe, iframeLabel,
                hasOuterWrapper, wrapperFrames: probe?.wrapperFrames, isMainChatActive: !!activeMainGeneration };
            if (meta.async === false) {
                const state = start(payload, meta.url, s, opts);
                const result = state && finish(state, false);
                if (result?.blocked) throw new Error(result.reason);
                return send.call(this, result?.modified ? JSON.stringify(payload) : body);
            }
            const fail = () => {
                if (meta.aborted) return;
                const EventClass = targetWin.ProgressEvent || targetWin.Event || Event;
                for (const type of ['error', 'loadend']) {
                    const event = new EventClass(type);
                    // Native XHR dispatches property handlers itself. Lightweight shims may not.
                    if (this.dispatchEvent) this.dispatchEvent(event);
                    if (!this.dispatchEvent || !('on' + type in proto)) this['on' + type]?.(event);
                }
            };
            processLlmPayload(payload, meta.url, s, opts).then(result => {
                if (meta.aborted) return;
                if (result.blocked) return fail();
                try { send.call(this, result.modified ? JSON.stringify(payload) : body); }
                catch { fail(); }
            }, fail);
        };
        proto.send[PATCH_FLAG] = true;
    }

    const documents = new WeakSet(), frames = new WeakSet();
    function installIframeObserver(rootDoc = globalThis.document) {
        if (!rootDoc || documents.has(rootDoc)) return;
        documents.add(rootDoc);
        function attach(frame) {
            function patch() {
                try {
                    const win = frame.contentWindow;
                    if (!win?.document) return;
                    const label = frame.id || frame.title || frame.name || frame.src?.split(/[?#]/)[0].slice(0, 80) || 'srcdoc';
                    patchWindowFetch(win, true, label);
                    patchWindowXHR(win, true, label);
                    installIframeObserver(win.document);
                } catch { /* cross-origin or sandboxed */ }
            }
            if (!frames.has(frame)) {
                frames.add(frame);
                frame.addEventListener('load', patch);
                try { if (frame.contentWindow?.document) stats.patchedIframes++; } catch { /* cross-origin */ }
            }
            patch();
        }
        function scan(node) {
            if (node.tagName === 'IFRAME') attach(node);
            node.querySelectorAll?.('iframe').forEach(attach);
        }
        scan(rootDoc);
        const Observer = rootDoc.defaultView?.MutationObserver || globalThis.MutationObserver;
        if (Observer) new Observer(records => {
            for (const record of records) record.addedNodes.forEach(scan);
        }).observe(rootDoc, { childList: true, subtree: true });
    }

    const escapeHtml = v => String(v).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
    const sections = {
        '核心编译与净化': {
            enabled: '总开关', compileWorldInfo: '世界书条目级精准剔除与隔离渲染',
            strictWorldInfoParity: '严格主聊天世界书对齐', renderEjs: '残余 EJS 兜底渲染',
            readOnlyMode: '写变量保护模式', stripNoise: '外挂噪音清理', stripThinking: '剥离思维链',
        },
        '传输接管与双熔断': {
            patchIframes: '接管同源 iframe', patchXhr: '接管 XHR / $.ajax',
            limitEnabled: '绝对上限熔断', maxChars: '绝对字符上限', relativeLimitEnabled: '相对主聊天倍率熔断',
            maxMainChatMultiplier: '主聊天倍率', relativeMinChars: '相对上限最低字符数', limitAction: '超限动作',
            guardMainChatEjs: '主聊天也兜底渲染 EJS', limitMainChat: '主聊天也启用熔断',
        },
        '提示、日志与白名单': {
            showToast: '轻量提示', debugLog: '调试日志', bypassPatterns: '白名单跳过规则',
        },
    };
    const choices = {
        readOnlyMode: { shadow: '沙盒只读（推荐）', skip_writes: '跳过含写入块', off: '关闭保护' },
        limitAction: { block: '拦截', confirm: '询问', warn: '仅警告' },
    };
    function control([key, label]) {
        const id = `st-eg-${key}`;
        if (key === 'bypassPatterns') {
            const hint = '每行一个插件名或 URL 片段，# 开头为注释';
            return `<label class="st-eg-field"><span>${label}（${hint}）</span><textarea id="${id}" class="text_pole" rows="3" placeholder="${hint}"></textarea></label>`;
        }
        if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
            return `<label class="checkbox_label st-eg-check"><input id="${id}" type="checkbox"><span>${label}</span></label>`;
        }
        const field = choices[key]
            ? `<select id="${id}" class="text_pole st-eg-select" aria-label="${label}">${Object.entries(choices[key])
                .map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}</select>`
            : `<input id="${id}" class="text_pole st-eg-num" type="number" min="0" step="any" aria-label="${label}">`;
        return `<div class="st-eg-row"><span>${label}</span>${field}</div>`;
    }
    function auditRow(e) {
        const drops = e.wiDroppedSpecial + e.wiDroppedCondition + e.wiDroppedUnactivated + e.wiDroppedEmpty;
        const pct = e.beforeChars ? (100 * e.saved / e.beforeChars).toFixed(1) : 0;
        const status = e.bypass ? '白名单' : e.blocked ? '拦截' : e.reason ? '超限放行' : '';
        return `<article><b>${escapeHtml(e.caller.source)}</b> ${escapeHtml(e.transport)} · ${escapeHtml(e.time)} ${status}
            <div>${e.beforeChars} → ${e.afterChars} 字 · ≈${e.beforeTokens} → ${e.afterTokens} tokens · 节省 ${pct}%</div>
            <small>剔除世界书 ${drops}（特殊 ${e.wiDroppedSpecial} / 条件 ${e.wiDroppedCondition} / 未激活 ${e.wiDroppedUnactivated} / 空 ${e.wiDroppedEmpty}） · 条目 EJS ${e.wiRenderedEntries} · 兜底 EJS ${e.ejsHits} · 跳过写入 ${e.skippedWriteEjs} · 噪音清理 ${e.noiseCharsSaved} 字</small>
            ${e.segments.map(p => `<p>${escapeHtml(p.slot)} · ${p.chars} 字 ≈${p.tokens} tokens<br>${escapeHtml(p.preview)}</p>`).join('')}</article>`;
    }
    function updateStatsUI() {
        const box = globalThis.document?.getElementById('st-eg-stats');
        if (!box) return;
        const s = getSettings(), b = mainChatBaseline;
        const engine = globalThis.EjsTemplate?.evalTemplate ? '就绪' : '未连接';
        const compiler = !s.compileWorldInfo ? '关闭' : cache ? '已索引 ' + cache.index.length + ' 条' : '待编译';
        const transport = [globalThis.fetch?.[PATCH_FLAG] && 'fetch', s.patchXhr && globalThis.XMLHttpRequest?.prototype.send?.[PATCH_FLAG] && 'XHR',
            s.patchIframes && 'iframe × ' + stats.patchedIframes].filter(Boolean).join(' + ');
        box.textContent = `EJS 引擎 ${engine} · 世界书编译器 ${compiler}
主聊天基准 ${b.chars} 字 ≈${b.tokens} tokens · 激活世界书 ${b.activatedCount ?? b.activatedKeys.size} 条
累计处理 ${stats.processedRequests} 次 · 拦截 ${stats.blockedRequests} 次
节省 ${stats.totalCharsSaved} 字 ≈${stats.totalTokensSaved} tokens
已接管 ${transport || '无'}`;
        const history = document.getElementById('st-eg-history');
        if (history) history.innerHTML = stats.history.map(auditRow).join('') || '尚无请求';
    }
    function mountSettingsUI() {
        bindStEvents();
        const host = document.getElementById('extensions_settings') || document.getElementById('extensions_settings2');
        if (!host || document.getElementById('st-ejs-guard-panel')) return;
        const panel = document.createElement('div');
        panel.id = 'st-ejs-guard-panel';
        panel.className = 'st-ejs-guard-settings';
        panel.innerHTML = `<div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>ST EJS Guard（世界书编译 &amp; 请求审计）</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div id="st-eg-stats"></div>
                <details class="st-eg-xray">
                    <summary>🔍 最近请求透视（X-Ray 审计）</summary>
                    <div class="st-eg-actions">
                        <button type="button" class="menu_button" id="st-eg-copy">复制诊断报告</button>
                        <button type="button" class="menu_button" id="st-eg-reset">清空统计</button>
                    </div>
                    <div id="st-eg-history"></div>
                </details>
                ${Object.entries(sections).map(([title, controls]) =>
                    `<div class="st-eg-section">${title}</div>${Object.entries(controls).map(control).join('')}`).join('')}
            </div>
        </div>`;
        host.appendChild(panel);
        const s = getSettings();
        for (const key of Object.values(sections).flatMap(Object.keys)) {
            const el = document.getElementById('st-eg-' + key);
            if (!el) continue;
            const property = typeof s[key] === 'boolean' ? 'checked' : 'value';
            el[property] = s[key];
            const numeric = typeof DEFAULT_SETTINGS[key] === 'number';
            const save = () => {
                s[key] = numeric ? Math.max(0, Number(el.value) || 0) : el[property];
                invalidate();
                context()?.saveSettingsDebounced?.();
                updateStatsUI();
            };
            el.addEventListener('change', save);
            if (numeric || key === 'bypassPatterns') el.addEventListener('input', save);
        }
        document.getElementById('st-eg-reset')?.addEventListener('click', () => {
            stats.processedRequests = stats.ejsRenderedRequests = stats.blockedRequests = 0;
            stats.totalCharsSaved = stats.totalTokensSaved = 0;
            stats.history.length = 0;
            stats.lastEvent = null;
            updateStatsUI();
        });
        const button = document.getElementById('st-eg-copy');
        button?.addEventListener('click', async () => {
            try {
                const { chars, tokens, activatedCount } = mainChatBaseline;
                const report = { version: '2.0.2', baseline: { chars, tokens, activatedCount }, history: stats.history };
                await navigator.clipboard.writeText(JSON.stringify(report, (_, v) => typeof v === 'string' ? redactSecrets(v) : v, 2));
                button.textContent = '已复制诊断报告';
            } catch { button.textContent = '复制失败，请检查剪贴板权限'; }
        });
        updateStatsUI();
    }

    const exported = {
        DEFAULT_SETTINGS, stats, mainChatBaseline, getSettings, estimateTokens, redactSecrets, hasWriteVarCall,
        parseDecorators, classifyWorldInfoEntry, isSpecialEntry, isForceDeactivated, getIfCondition,
        createShadowEjsContext, collectCurrentWorldInfoEntries, compileWorldInfoIndex, applyWorldInfoSurgery,
        splitBalancedEjsSegments, cleanSidePluginNoise, identifyCaller, matchesBypass, isLikelyLlmPayload,
        walkLlmPayloadTexts, inspectPayloadSegments, processLlmPayload, patchWindowFetch, patchWindowXHR,
        NEVER_TOUCH_URL_RE, bindStEvents, installIframeObserver, mountSettingsUI, updateStatsUI,
    };
    globalThis.StEjsGuard = exported;
    if (typeof module !== 'undefined' && module.exports) module.exports = exported;
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        patchWindowFetch(window);
        patchWindowXHR(window);
        installIframeObserver();
        bindStEvents();
        function ready() {
            mountSettingsUI();
            if (!document.getElementById('st-ejs-guard-panel') && globalThis.MutationObserver) {
                const observer = new MutationObserver(() => {
                    mountSettingsUI();
                    if (document.getElementById('st-ejs-guard-panel')) observer.disconnect();
                });
                observer.observe(document, { childList: true, subtree: true });
            }
        }
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
        else ready();
    }
})();
