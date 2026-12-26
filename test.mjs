import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext, runInThisContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import guard from './index.js';

const { processLlmPayload: processPayload, createShadowEjsContext, getSettings, mainChatBaseline, stats } = guard;
const side = 'https://example.org/v1/chat/completions';
const backend = '/api/backends/chat-completions/generate';
const body = prompt => JSON.stringify({ prompt });
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Minimal EJS fixture. Each invocation compiles a fresh JS function, including nested bound calls.
function engine(variables = {}) {
    const shared = {};
    const writes = [];
    return {
        shared, writes,
        async prepareContext(options) {
            const env = {
                variables, options,
                getvar: key => variables[key], setvar: (...args) => writes.push(args),
                define: (k, v) => { shared[k] = v; },
                execute: () => writes.push('execute'), activateWorldInfo: () => writes.push('activate'),
                injectPrompt: () => writes.push('inject'),
            };
            const api = this;
            env.getwi = function (text) { return api.evalTemplate(text, this); }.bind(env);
            return env;
        },
        async evalTemplate(text, env) {
            let js = 'let out=""; with(env){', cursor = 0;
            for (const match of text.matchAll(/<%([-=]?)([\s\S]*?)%>/g)) {
                js += 'out+=' + JSON.stringify(text.slice(cursor, match.index)) + ';';
                js += match[1] ? 'out+=String((' + match[2] + ')??"");' : match[2] + ';';
                cursor = match.index + match[0].length;
            }
            js += '}return out+' + JSON.stringify(text.slice(cursor));
            return new AsyncFunction('env', js).call(env, env);
        },
    };
}

test('shadow helpers and nested getwi share a private store', async () => {
    const variables = { stat_data: { hp: 9 }, items: [{ name: 'apple' }], n: 3 };
    const before = structuredClone(variables);
    const api = engine(variables);
    const env = await createShadowEjsContext(api);
    const nested = '<% setvar("stat_data.hp", 42) %><%- getvar("stat_data.hp") %>';
    env.nested = nested;
    const rendered = await api.evalTemplate(`<%
        setvar('items[0].name','orange')
        incvar('n', 5); decvar('n', 2)
        insvar('items', {name:'pear'}, 0); delvar('items', 1)
        define('title','hello')
        await execute('/echo hello'); activateWorldInfo('x'); injectPrompt('x')
    %><%- title %> <%- await getwi(nested) %> <%- variables.items[0].name %> <%- getvar('n') %>`, env);
    assert.equal(rendered, 'hello 42 pear 6');
    assert.deepEqual(variables, before);
    assert.deepEqual(api.writes, []);
    assert.deepEqual(api.shared, {});
    assert.equal(env.getvar('stat_data.hp'), 42);
    assert.equal(env.getvar('items').length, 1);
    env.delvar('n');
    assert.equal(env.getvar('n', { defaults: 7 }), 7);
    assert.equal((await createShadowEjsContext(api, { mode: 'off' })).variables, variables);
});

test('shadow flags, aliases, patches, deep cloning, and path safety', async () => {
    const src = { obj: { x: 2 }, a: [1, 2], fn() {}, big: 3n };
    src.loop = src;
    const api = engine(src);
    api.createInjectionSession = () => ({ private: true });
    const e = await createShadowEjsContext(api);
    assert.ok(e.options.injectionSession.private);
    assert.equal(e.variables.loop, e.variables);
    assert.equal(e.setLocalVar('obj', { y: 3 }, { merge: true, results: 'old' }).x, 2);
    assert.deepEqual(e.getGlobalVar('obj'), { x: 2, y: 3 });
    assert.equal(e.setvar('obj', 4, 'nx'), undefined);
    assert.equal(e.setvar('missing', 1, 'xx'), undefined);
    assert.equal(e.incMessageVar('v', 10, { defaults: 3, max: 11, flags: 'nxs' }), 11);
    assert.equal(e.decGlobalVar('v', 20, { min: 1, flags: 'xxs' }), 1);
    assert.equal(e.setvar('a', 5, { index: 0, results: 'fullcache' }), e.variables);
    assert.equal(e.getvar('a', { index: 0 }), 5);
    e.patchVariables('a', [{ op: 'add', path: '/-', value: 9 }, { op: 'remove', path: '/1' }]);
    assert.deepEqual(e.getvar('a'), [5, 9]);
    e.getvar('a', { clone: true }).push(0);
    assert.deepEqual(e.getvar('a', 'message'), [5, 9]);
    for (const key of ['__proto__.pwn', 'obj.constructor.prototype.pwn', 'a[prototype].pwn']) e.setvar(key, 1);
    e.patchVariables('obj', [{ op: 'add', path: '/__proto__/pwn', value: true }]);
    assert.equal({}.pwn, undefined);
    assert.deepEqual(src.a, [1, 2]);
});

test('decorator classification, escapes and CRLF', () => {
    const classify = (content, comment) => guard.classifyWorldInfoEntry({ content, comment });
    for (const tag of ['initial_variables', 'only_preload', 'generate_after', 'render_before', 'generate_before', 'render_after']) {
        assert.ok(classify('@@' + tag + '\nx').special);
    }
    for (const comment of ['[InitialVariables]', '[RENDER:BEFORE]', '[GENERATE:AFTER]', '@INJECT']) assert.ok(classify('x', comment).special);
    assert.ok(classify('@@dont_activate').forceDeactivated);
    assert.ok(classify('@@dont_deactivate').forceDeactivated);
    const parsed = classify('@@private\r\n@@if a > 1\r\n@@@activate\r\nx');
    assert.equal(parsed.ifCondition, 'a > 1');
    assert.equal(parsed.cleanContent, '@@activate\nx');
    assert.deepEqual(parsed.decorators, ['@@private', '@@if a > 1']);
    assert.equal(classify('@@unknown\nx').cleanContent, '@@unknown\nx');
});

test('read-only collection deduplicates books and uses embedded fallback', async () => {
    const calls = [];
    const entry = Object.freeze({ uid: 1, content: 'a'.repeat(32) });
    const ctx = {
        characters: [{ data: { extensions: { world: 'base' }, character_book: { entries: [entry] } } }],
        characterId: 0, chatMetadata: { world_info: 'chat' }, powerUserSettings: { persona_description_lorebook: 'persona' },
        chatWorldInfo: { globalSelection: ['global', 'chat'] },
        loadWorldInfo(name) { calls.push(name); return { entries: [entry, entry] }; },
    };
    globalThis.TavernHelper = { getCharLorebooks: () => ({ primary: 'base', additional: ['extra'] }) };
    try {
        const entries = await guard.collectCurrentWorldInfoEntries(ctx);
        assert.equal(entries.length, 5);
        assert.deepEqual(calls, ['base', 'extra', 'chat', 'persona', 'global']);
        assert.equal(entry.world, undefined);
    } finally { delete globalThis.TavernHelper; }
    ctx.loadWorldInfo = () => { throw Error(); };
    assert.equal((await guard.collectCurrentWorldInfoEntries(ctx))[0].world, 'embedded');
});

test('surgery drops headers and repeated dead blocks and isolates duplicate declarations', async () => {
    const entries = [
        { comment: '[InitialVariables]', content: 'vars'.repeat(25) },
        { comment: '[RENDER:BEFORE]', content: '<html>' + 'x'.repeat(100000) + '</html>' },
        { comment: 'false', content: '@@if false\r\nnot visible in the prompt' },
        { comment: 'dead', content: '@@dont_activate\nnever include' },
        { content: '<% const x = "A"; %><%- x %>' },
        { content: '<% const x = "B"; %><%- x %>' },
        { content: '<% if (false) { %>gone<% } %>' }, { content: 'tiny' },
    ].map(Object.freeze);
    const api = engine();
    const index = await guard.compileWorldInfoIndex(entries, { ejsApi: api, shadowEnv: await createShadowEjsContext(api) });
    assert.equal(index.length, 7);
    assert.equal(index[0].rawContent.length, entries[1].content.length);
    const text = entries.map((e, i) => (['[[InitialVariables]]\n', '【[RENDER:BEFORE]】\n', '### false\n', 'dead:\n'][i] || '') + e.content).join('\n')
        + '\n' + entries[0].content;
    const result = guard.applyWorldInfoSurgery(text, index);
    assert.equal(result.text.replace(/\s/g, ''), 'ABtiny');
    assert.equal(result.wiDroppedSpecial, 4);
    assert.equal(result.wiDroppedCondition, 1);
    assert.equal(result.wiDroppedEmpty, 1);
    assert.equal(result.wiRenderedEntries, 2);
    assert.equal(result.wiCharsSaved, text.length - result.text.length);
    assert.equal(guard.applyWorldInfoSurgery('no\r\nmatch', index).text, 'no\r\nmatch');
    assert.equal(guard.applyWorldInfoSurgery('[InitialVariables]\n' + entries[0].content, index).text, '');
});

test('strict parity requires activation evidence and exempts enabled constants and @@activate', async () => {
    const entries = Array.from({ length: 6 }, (_, uid) => ({
        world: 'w', uid, comment: 'c' + uid, constant: uid === 1,
        content: (uid === 2 ? '@@activate\n' : '') + String(uid).repeat(30),
    }));
    delete entries[4].world;
    entries[5].world = '';
    entries.push({ world: 'w', uid: 6, constant: true, disable: true, content: '6'.repeat(30) });
    const options = { settings: { strictWorldInfoParity: true }, mainChatActivatedKeys: new Set() };
    assert.equal((await guard.compileWorldInfoIndex(entries, options)).some(e => e.action === 'drop'), false);
    options.mainChatActivatedKeys = new Set(['w::3', '4', 'c5']);
    const index = await guard.compileWorldInfoIndex(entries, options);
    assert.deepEqual(index.filter(e => e.reason === 'unactivated').map(e => e.uid), [0, 6]);
});

test('strict parity scopes activated UIDs and comments to their book', async () => {
    const bus = new EventEmitter();
    guard.bindStEvents({ eventSource: bus, chatId: 'books' });
    const entry = { world: 'BookA', uid: 0, comment: 'shared', content: 'x'.repeat(30) };
    bus.emit('GENERATION_STARTED', 'normal');
    try {
        bus.emit('WORLD_INFO_ACTIVATED', [entry]);
        const keys = mainChatBaseline.activatedKeys;
        assert.deepEqual(keys, new Set(['BookA::0', 'BookA::comment::shared']));
        const index = await guard.compileWorldInfoIndex([
            entry, { ...entry, world: 'BookB' }, { ...entry, uid: 1 },
        ], { settings: { strictWorldInfoParity: true }, mainChatActivatedKeys: keys });
        assert.deepEqual(index.map(e => [e.world, e.uid, e.action, e.reason]),
            [['BookB', 0, 'drop', 'unactivated']]);
    } finally {
        bus.emit('GENERATION_ENDED');
        bus.emit('CHAT_CHANGED');
    }
});

test('fallback retains broken fragments and salvages balanced if and duplicate const', async () => {
    const good = '<% if (true) { %>yes\n\n<%- 2 %><% } %>';
    const broken = '<% bad !!! %>';
    const prompt = [good, broken, '<% const x=3 %><%- x %>', '<% const x=4 %><%- x %>'].join('\n---\n');
    assert.equal(guard.splitBalancedEjsSegments(prompt).join(''), prompt);
    const p = { prompt };
    await processPayload(p, side, {}, { ejsApi: engine() });
    assert.equal(p.prompt, ['yes\n\n2', broken, '3', '4'].join('\n---\n'));
});

test('skip_writes and shadow mode', async () => {
    const p = { prompt: '<% setvar("n", 8) %><%- getvar("n") %>' };
    const api = engine({ n: 2 });
    const result = await processPayload(p, side, { readOnlyMode: 'skip_writes' }, { ejsApi: api });
    assert.equal(result.skippedWriteEjs, 1);
    await processPayload(p, side, {}, { ejsApi: api });
    assert.equal(p.prompt, '8');
    assert.deepEqual(api.writes, []);
});

test('a malformed declaration does not suppress an adjacent independent expression', async () => {
    const p = { prompt: '<% const = ; %><%- 6 * 7 %>' };
    await processPayload(p, side, {}, { ejsApi: engine() });
    assert.equal(p.prompt, '<% const = ; %>42');
});

test('cached books replay local writes on each request without writing to live variables', async () => {
    const content = '<% setvar("state", 99) %>ready';
    const live = { state: 1 };
    const ejsApi = engine(live);
    let reads = 0;
    const ctx = { chatId: 'cache-test', chatMetadata: { world_info: 'book' },
        loadWorldInfo() { reads++; return { entries: [{ content }] }; } };
    for (let i = 0; i < 2; i++) {
        const p = { prompt: content + ' <%- getvar("state") %>' };
        await processPayload(p, side, {}, { ejsApi, ctx });
        assert.equal(p.prompt, 'ready 99');
        assert.equal(live.state, 1);
    }
    assert.equal(reads, 1);
});

test('noise hygiene preserves MVU and defaults to retaining thought', () => {
    const mvu = '<UpdateVariable><script>keep</script></UpdateVariable>';
    const raw = '{{//bye\nbye}}\n@@if false\n<style>x</style><script>y</script>data:image/png;base64,' +
        'a'.repeat(1005) + '<think>reason</think>' + mvu;
    assert.equal(guard.cleanSidePluginNoise(raw).trim(), '[inline image omitted]<think>reason</think>' + mvu);
    assert.equal(guard.cleanSidePluginNoise(raw, { stripThinking: true }).trim(), '[inline image omitted]' + mvu);
    assert.equal(guard.cleanSidePluginNoise('@@unknown\n\n\n\nx'), '@@unknown\n\n\nx');
    assert.equal(guard.cleanSidePluginNoise('data:image/png;base64,' + 'a'.repeat(1024) + '\nKeep this text'),
        '[inline image omitted]\nKeep this text');
});

test('protocol walker visits only text, with role and part labels', async () => {
    const p = {
        messages: [{ role: 'system', content: 'a' }, { content: [{ text: 'b' }, { content: 'c' }, { image_url: 'raw' }] }],
        instructions: 'd', input: [{ content: 'e' }, { content: [{ text: 'f' }] }, { text: 'g' }],
        system: [{ text: 'h' }], systemInstruction: { parts: [{ text: 'i' }] },
        system_instruction: 'j', contents: [{ parts: [{ text: 'k' }] }], prompt: 'l',
    };
    assert.ok(guard.isLikelyLlmPayload(p));
    assert.ok(guard.isLikelyLlmPayload({ input: 'string' }));
    assert.ok(guard.isLikelyLlmPayload({ system: 'x', messages: [] }));
    assert.equal(guard.isLikelyLlmPayload({ content: 'x' }), false);
    assert.ok(await guard.walkLlmPayloadTexts(p, x => x.toUpperCase()));
    const segments = guard.inspectPayloadSegments(p);
    assert.equal(segments.map(x => x.preview).join(''), 'ABCDEFGHIJKL');
    assert.equal(segments[0].slot, 'messages[0] (system)');
    assert.equal(p.messages[1].content[2].image_url, 'raw');
});

test('caller priority, main pass through, and case insensitive bypass', async () => {
    const stack = '/extensions/third-party/st-ejs-guard/index.js\n/extensions/third-party/story-oracle/main.js';
    const opts = { url: backend, isMainChatActive: true };
    const plugin = guard.identifyCaller({ ...opts, stack, isIframe: true });
    assert.equal(plugin.source, 'story-oracle');
    assert.equal(guard.identifyCaller({ ...opts, isIframe: true, iframeLabel: 'a' }).source, 'iframe:a');
    assert.equal(guard.identifyCaller({ url: side }).source, 'example.org');
    const caller = guard.identifyCaller(opts);
    assert.equal(caller.kind, 'main');
    const p = { prompt: '<script>keep</script><%- 1 %>' };
    const settings = { maxChars: 2, bypassPatterns: '#test\n \nORACLE\nexample.org' };
    const main = await processPayload(p, backend, settings, { caller, ejsApi: engine() });
    assert.ok(!main.modified && !main.blocked);
    assert.equal(mainChatBaseline.chars, p.prompt.length);
    for (const [url, source] of [[backend, plugin], [side, { source: 'other' }]]) {
        const r = await processPayload(p, url, settings, { caller: source });
        assert.ok(r.bypass && !r.modified && !r.blocked);
    }
    assert.ok((await processPayload(p, backend, { ...settings, limitMainChat: true }, { caller })).blocked);
});

test('absolute and relative limits are strict, post-cleanup, and support confirm and warn', async () => {
    const run = (n, settings, ok) => processPayload({ prompt: 'x'.repeat(n) + '<script>xxx</script>' }, side,
        { maxChars: 10, ...settings }, { confirmFn: () => ok });
    assert.equal((await run(10)).blocked, false);
    assert.equal((await run(11)).blocked, true);
    assert.equal((await run(11, { limitAction: 'warn' })).blocked, false);
    for (const ok of [true, false]) assert.equal((await run(11, { limitAction: 'confirm' }, ok)).blocked, !ok);
    mainChatBaseline.chars = 20;
    const relative = { limitEnabled: false, relativeLimitEnabled: true, maxMainChatMultiplier: 2, relativeMinChars: 25 };
    assert.equal((await run(40, relative)).blocked, false);
    assert.equal((await run(41, relative)).blocked, true);
    assert.equal((await run(41, { ...relative, relativeMinChars: 50 })).blocked, false);
});

test('events ignore quiet and dry runs, track baseline, invalidate cached entries and reset on chat change', async () => {
    const bus = new EventEmitter();
    let reads = 0;
    const content = '@@only_preload\n' + 'a'.repeat(30);
    const ctx = { eventSource: bus, chatId: 'one', chat: [{ swipe_id: 0 }], chatMetadata: { world_info: 'w' },
        loadWorldInfo() { reads++; return { entries: [{ content }] }; } };
    guard.bindStEvents(ctx);
    guard.bindStEvents(ctx);
    for (const [type, dry] of [['quiet', false], ['normal', true]]) {
        bus.emit('GENERATION_STARTED', type, {}, dry);
        bus.emit('CHAT_COMPLETION_PROMPT_READY', { prompt: 'skip' });
        assert.equal(mainChatBaseline.chars, 0);
    }
    bus.emit('GENERATION_STARTED', 'normal', {}, false);
    bus.emit('WORLD_INFO_ACTIVATED', [{ world: 'w', uid: 1, comment: 'c' }]);
    bus.emit('GENERATE_AFTER_DATA', { chat: [{ content: 'hey' }] });
    assert.equal(mainChatBaseline.chars, 3);
    assert.ok(mainChatBaseline.activatedKeys.has('w::1'));
    assert.equal((await processPayload({ prompt: content }, backend)).caller.kind, 'main');
    bus.emit('GENERATION_STOPPED');
    const vars = { a: 1 };
    const ejsApi = engine(vars);
    const run = () => processPayload({ prompt: content }, backend, {}, { ctx, ejsApi });
    assert.equal((await run()).afterChars, 0);
    await run();
    assert.equal(reads, 1);
    vars.a++;
    await run();
    ctx.chat[0].swipe_id++;
    await run();
    bus.emit('WORLDINFO_UPDATED');
    await run();
    assert.equal(reads, 4);
    bus.emit('CHAT_CHANGED');
    assert.equal(mainChatBaseline.chars, 0);
    assert.equal(mainChatBaseline.activatedKeys.size, 0);
});

const pluginFile = name => 'http://host/scripts/extensions/third-party/' + name + '/index.js';
const oracle = pluginFile('story-oracle');
const coreFile = 'http://host/scripts/openai.js';
const mainCaller = { source: 'main-chat', kind: 'main' };
const extensionCaller = source => ({ source, kind: 'extension' });

test('caller strips only leading wrappers and preserves outermost extension priority', () => {
    const wrapper = oracle + '?v=7:7007:25';
    const probe = pluginFile('other-probe') + ':17:2';
    const core = coreFile + ':1234:15';
    const own = oracle + ':8357:9';
    const plugin = pluginFile('st-kb-research') + ':512:9';
    const identify = (lines, options) => guard.identifyCaller({
        url: backend, isMainChatActive: true, hasOuterWrapper: true,
        stack: ['Error', '    at guardedFetch (' + pluginFile('ST-EJS-GUARD') + ':692:31)', ...lines].join('\n'),
        ...options,
    });
    for (const prefix of [[wrapper], [wrapper, probe]]) {
        assert.deepEqual(identify([...prefix, core]), mainCaller);
        assert.deepEqual(identify([...prefix, plugin]), extensionCaller('st-kb-research'));
    }
    assert.deepEqual(identify([wrapper, own, core]), extensionCaller('story-oracle'));
    assert.deepEqual(identify([wrapper, core, own]), extensionCaller('story-oracle'));
    assert.deepEqual(identify([plugin], { hasOuterWrapper: false }), extensionCaller('st-kb-research'));
    assert.deepEqual(identify([wrapper, plugin], { hasOuterWrapper: false }), extensionCaller('st-kb-research'));
    const wrapperFrames = new Set([oracle + ':7007']);
    assert.deepEqual(identify(['wrapped@' + wrapper], { wrapperFrames }), mainCaller);
    assert.deepEqual(identify([wrapper, own, core], { wrapperFrames }), extensionCaller('story-oracle'));
    assert.deepEqual(identify([wrapper, core], { isIframe: true }), { source: 'iframe', kind: 'iframe' });
    const quiet = { isMainChatActive: false };
    for (const file of [core, '/script.js:1', '/lib/jquery.min.js:5', '/scripts/extensions/shared.js:2']) {
        assert.deepEqual(identify([wrapper, file], quiet), { source: 'sillytavern-core', kind: 'core' });
    }
    const builtin = '/scripts/extensions/summarize/index.js:82:1';
    assert.deepEqual(identify([wrapper, builtin, core]), mainCaller);
    assert.deepEqual(identify([wrapper, '/scripts/extensions/regex/index.js:1', builtin, core], quiet),
        extensionCaller('st:summarize'));
});

// Give real V8 stack frames the URLs they would have in SillyTavern.
const guardCode = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
function browserGuard(globals = {}) {
    const api = runInNewContext(guardCode + '\nStEjsGuard', { URL, ...globals }, { filename: pluginFile('st-ejs-guard') });
    const bus = new EventEmitter();
    api.bindStEvents({ eventSource: bus });
    bus.emit('GENERATION_STARTED', 'normal');
    return api;
}
const fromFile = (filename, code, line = 1) => runInThisContext(code, { filename, lineOffset: line - 1 });
const forward = (file, next, line) => fromFile(file, 'next => function wrapped(...args) { return next.apply(this, args); }', line)(next);

for (const count of [1, 2]) {
    test('fetch preserves main baseline and extension callers through ' + count + ' wrapper(s)', async () => {
        const api = browserGuard();
        const win = { fetch(url, init) { return init.body; } };
        api.patchWindowFetch(win);
        win.fetch = forward(oracle, win.fetch, 7007);
        if (count === 2) win.fetch = forward(pluginFile('other-probe'), win.fetch);
        const prompt = 'chat<script>keep</script><%- 1 %>{{//note}}';
        assert.equal(await forward(coreFile, win.fetch)(backend, { body: body(prompt) }), body(prompt));
        assert.deepEqual({ ...api.stats.lastEvent.caller }, mainCaller);
        assert.equal(api.stats.lastEvent.modified, false);
        assert.equal(api.mainChatBaseline.chars, prompt.length);
        for (const name of ['ST-SevenDaysCal', 'st-kb-research', 'story-oracle']) {
            const call = forward(pluginFile(name), win.fetch, 8357);
            assert.equal(await call(backend, { body: body('ok{{//note}}') }), body('ok'));
            assert.deepEqual({ ...api.stats.lastEvent.caller }, extensionCaller(name));
            assert.equal(api.mainChatBaseline.chars, prompt.length);
        }
    });
}

test('fetch learns a truncated async wrapper on a protected GET and scopes learning to its reference', async () => {
    const api = browserGuard();
    const win = { fetch() {} };
    api.patchWindowFetch(win);
    const wrap = fromFile(oracle + '?v=1', 'next => (...args) => Promise.resolve().then(() => next(...args))', 7007);
    const guarded = win.fetch;
    win.fetch = wrap(guarded);
    await win.fetch('/api/settings/get', { method: 'GET' });
    const init = { body: body('ok') };
    await win.fetch(backend, init);
    assert.deepEqual({ ...api.stats.lastEvent.caller }, mainCaller);
    await win.fetch(side, init);
    assert.deepEqual({ ...api.stats.lastEvent.caller }, { kind: 'external', source: 'example.org' });
    win.fetch = wrap(guarded);
    await win.fetch(side, init);
    assert.deepEqual({ ...api.stats.lastEvent.caller }, extensionCaller('story-oracle'));
});

test('skipped requests capture at most six stacks per outer function', async () => {
    let captures = 0;
    class CountingError extends Error {
        constructor() { super(); captures++; }
    }
    const api = browserGuard({ Error: CountingError });
    const win = { fetch() {}, XMLHttpRequest: class { open() {} send() {} } };
    api.patchWindowFetch(win);
    api.patchWindowXHR(win);
    const xhr = new win.XMLHttpRequest();
    xhr.open('GET', '/api/settings/get');
    const proto = win.XMLHttpRequest.prototype;
    const guarded = win.fetch;
    await guarded('/api/chats/get');
    xhr.send();
    assert.equal(captures, 0);
    win.fetch = forward(oracle, guarded);
    proto.send = forward(oracle, proto.send);
    for (let i = 0; i < 9; i++) await win.fetch('/api/chats/get');
    assert.equal(captures, 6);
    for (let i = 0; i < 9; i++) xhr.send();
    assert.equal(captures, 12);
    win.fetch = forward(oracle, guarded);
    await win.fetch('/api/chats/get');
    assert.equal(captures, 13);
});

test('wrapped XHR distinguishes main chat, other extensions and learned truncated calls', async () => {
    const api = browserGuard();
    class RequestStub {
        open() {}
        send(raw) { this.sent = raw; }
    }
    api.patchWindowXHR({ XMLHttpRequest: RequestStub });
    const proto = RequestStub.prototype;
    proto.send = forward(oracle, proto.send, 7007);
    const prompt = 'chat{{//note}}';
    for (const [file, caller] of [[coreFile, mainCaller], [pluginFile('ST-SevenDaysCal'), extensionCaller('ST-SevenDaysCal')],
        [oracle, extensionCaller('story-oracle')], [null, mainCaller]]) {
        const xhr = new RequestStub();
        xhr.open('POST', backend);
        const send = file ? forward(file, xhr.send, 8357) : xhr.send;
        send.call(xhr, body(prompt));
        await tick();
        assert.deepEqual({ ...api.stats.lastEvent.caller }, caller);
        assert.equal(xhr.sent, body(caller.kind === 'main' ? prompt : 'chat'));
        assert.equal(api.mainChatBaseline.chars, prompt.length);
    }
});

test('fetch Request, URL, bytes, stale headers, protected routes, block, and idempotence', async () => {
    const calls = [];
    const win = { fetch(...args) { calls.push(args); return args; } };
    guard.patchWindowFetch(win);
    const patched = win.fetch;
    guard.patchWindowFetch(win);
    assert.equal(win.fetch, patched);
    const original = body('ok<script>x</script>');
    const headers = { 'CONTENT-Length': '98', 'X-Test': '1' };
    for (const h of [headers, new Headers(headers), Object.entries(headers)]) {
        const [, init] = await win.fetch(new URL(side), { method: 'POST', body: new TextEncoder().encode(original), headers: h });
        assert.equal(init.body, body('ok'));
        assert.equal(new Headers(init.headers).has('content-length'), false);
        assert.equal(new Headers(init.headers).get('x-test'), '1');
    }
    const request = new Request(side, { method: 'POST', headers, body: original });
    const [, init] = await win.fetch(request);
    assert.equal(init.body, body('ok'));
    assert.ok(!init.headers.has('content-length'));
    assert.equal(await request.text(), original);
    for (const path of ['plugins/test', 'worldinfo/edit', 'characters/save', 'chats/save']) {
        const untouched = { body: original };
        assert.equal((await win.fetch('/api/' + path, untouched))[1], untouched);
    }
    const n = calls.length;
    getSettings().maxChars = 1;
    try { await assert.rejects(win.fetch(side, { body: original }), /ST EJS Guard/); }
    finally { getSettings().maxChars = 150000; }
    assert.equal(calls.length, n);
});

class Xhr {
    events = [];
    open() {}
    send(data) { this.sent = data; }
    abort() { this.cancelled = true; }
    dispatchEvent(e) { this.events.push(e.type); }
}
test('XHR captures main chat state before payload processing', async () => {
    const bus = new EventEmitter();
    guard.bindStEvents({ eventSource: bus });
    guard.patchWindowXHR({ XMLHttpRequest: Xhr });
    const xhr = new Xhr();
    xhr.open('POST', backend);
    const settings = getSettings();
    // End generation when start() copies the settings, before caller identification.
    Object.defineProperty(settings, 'endOnCopy', { configurable: true, enumerable: true,
        get() { bus.emit('GENERATION_ENDED'); return true; } });
    try {
        bus.emit('GENERATION_STARTED', 'normal');
        const raw = body('ok{{//note}}');
        xhr.send(raw);
        await tick();
        assert.equal(stats.lastEvent.caller.kind, 'main');
        assert.equal(xhr.sent, raw);
    } finally {
        delete settings.endOnCopy;
        bus.emit('GENERATION_ENDED');
    }
});

test('XHR handles synchronous passthrough, deferred rewrite, abort, reuse and rejection', async () => {
    const win = { XMLHttpRequest: Xhr };
    guard.patchWindowXHR(win);
    guard.patchWindowXHR(win);
    const xhr = async => { const x = new Xhr(); x.open('POST', side, async); return x; };
    const raw = body('ok{{//note}}');
    const a = xhr(true);
    a.send(new TextEncoder().encode(raw));
    assert.equal(a.sent, undefined);
    await tick();
    assert.equal(a.sent, body('ok'));
    const b = xhr(true);
    b.send(raw);
    b.abort();
    const reused = xhr(true);
    reused.send(raw);
    reused.open('GET', '/other');
    await tick();
    assert.equal(b.sent, undefined);
    assert.equal(reused.sent, undefined);
    const c = xhr(false);
    c.send(raw);
    assert.equal(c.sent, body('ok'));
    for (const raw of ['not json', '{"save":"yes"}']) {
        const x = xhr(true);
        x.send(raw);
        assert.equal(x.sent, raw);
    }
    getSettings().maxChars = 1;
    try {
        assert.throws(() => xhr(false).send(raw), /ST EJS Guard/);
        const x = xhr(true);
        let errors = 0;
        x.onerror = () => errors++;
        x.send(raw);
        await tick();
        assert.equal(x.sent, undefined);
        assert.equal(errors, 1);
        assert.deepEqual(x.events, ['error', 'loadend']);
    } finally { getSettings().maxChars = 150000; }
});

test('nested iframe observation handles insertion and load', async () => {
    function doc(frames) {
        const d = { querySelectorAll: () => frames };
        d.defaultView = { MutationObserver: class { constructor(fn) { d.insert = node => fn([{ addedNodes: [node] }]); } observe() {} } };
        return d;
    }
    function frame(children = []) {
        return { tagName: 'IFRAME', contentWindow: { document: doc(children), fetch: (_, init) => init.body, XMLHttpRequest: class extends Xhr {} },
            addEventListener(type, fn) { this[type] = fn; } };
    }
    const child = frame(), parent = frame([child]), added = frame();
    guard.installIframeObserver(doc([parent]));
    parent.contentWindow.document.insert(added);
    for (const f of [parent, child, added]) {
        assert.equal(await f.contentWindow.fetch(side, { body: body('x{{//a}}') }), body('x'));
        assert.equal(stats.lastEvent.caller.source, 'iframe:srcdoc');
    }
    added.contentWindow = frame().contentWindow;
    added.load();
    assert.equal(await added.contentWindow.fetch(side, { body: body('x{{//a}}') }), body('x'));
});

test('weighted tokens, secret redaction and migration', () => {
    assert.equal(guard.estimateTokens('a'.repeat(100)), 27);
    assert.equal(guard.estimateTokens('中文'.repeat(50)), 85);
    assert.equal(guard.estimateTokens('!?'), 1);
    for (const c of '09AZaz ') assert.equal(guard.estimateTokens(c.repeat(100)), 27);
    for (const c of '\u2e80\u9fff\uac00\ud7af\uf900\ufaff\ufe30\ufe4f\uff00\uffef')
        assert.equal(guard.estimateTokens(c.repeat(100)), 85);
    for (const c of ['😀', '𠀀', '\ud800', '\udfff', '\u2e7f', '\ufff0'])
        assert.equal(guard.estimateTokens(c.repeat(100)), 50);
    const raw = 'Bearer hideme sk-hideme hsk_hideme AIzahideme api-key=hideme api_key=hideme apiKey=hideme';
    assert.ok(!guard.inspectPayloadSegments({ prompt: raw })[0].preview.includes('hideme'));
    for (const readOnlyGuard of [true, false]) {
        globalThis.__stEjsGuardFallbackSettings = { readOnlyGuard, maxChars: 123 };
        assert.equal(getSettings().readOnlyMode, readOnlyGuard ? 'shadow' : 'off');
        assert.equal(getSettings().maxChars, 123);
    }
    delete globalThis.__stEjsGuardFallbackSettings;
    assert.equal(globalThis.StEjsGuard, guard);
});

test('settings DOM mounts once, updates, escapes previews, and exports 15 redacted events', async () => {
    const nodes = {};
    function node() { return { addEventListener(type, fn) { this[type] = fn; } }; }
    nodes.extensions_settings = { appendChild(el) {
        assert.ok(!nodes[el.id], 'panel mounted twice');
        nodes[el.id] = el;
        for (const [, id] of el.innerHTML.matchAll(/id="([^"]+)"/g)) {
            assert.ok(!nodes[id], 'duplicate ID ' + id);
            nodes[id] = node();
        }
    } };
    globalThis.document = { getElementById: id => nodes[id], createElement: node };
    let report, saves = 0;
    globalThis.SillyTavern = { getContext: () => ({ saveSettingsDebounced() { saves++; } }) };
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText(text) { report = text; } } } });
    try {
        guard.mountSettingsUI();
        guard.mountSettingsUI();
        const panel = nodes['st-ejs-guard-panel'];
        assert.equal(panel.className, 'st-ejs-guard-settings');
        const markup = panel.innerHTML.replace(/>\s+</g, '><');
        assert.ok(markup.startsWith('<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header">'
            + '<b>ST EJS Guard（世界书编译 &amp; 请求审计）</b>'
            + '<div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>'
            + '<div class="inline-drawer-content"><div id="st-eg-stats"></div><details class="st-eg-xray">'));
        assert.ok(markup.includes('<div class="st-eg-actions">'));
        assert.ok(markup.includes('<div id="st-eg-history"></div></details>'));
        assert.ok(markup.endsWith('</textarea></label></div></div>'));
        const groups = markup.split('<div class="st-eg-section">').slice(1);
        const expected = {
            '核心编译与净化': ['enabled', 'compileWorldInfo', 'strictWorldInfoParity', 'renderEjs', 'readOnlyMode', 'stripNoise', 'stripThinking'],
            '传输接管与双熔断': ['patchIframes', 'patchXhr', 'limitEnabled', 'maxChars', 'relativeLimitEnabled', 'maxMainChatMultiplier',
                'relativeMinChars', 'limitAction', 'guardMainChatEjs', 'limitMainChat'],
            '提示、日志与白名单': ['showToast', 'debugLog', 'bypassPatterns'],
        };
        assert.equal(groups.length, 3);
        for (const [i, [title, keys]] of Object.entries(expected).entries()) {
            assert.ok(groups[i].startsWith(title + '</div>'));
            assert.deepEqual(Array.from(groups[i].matchAll(/id="st-eg-([^"]+)"/g), m => m[1]), keys);
        }
        const values = { readOnlyMode: 'skip_writes', limitAction: 'warn', bypassPatterns: 'example-plugin' };
        for (const key of Object.values(expected).flat()) {
            const id = 'st-eg-' + key;
            const el = nodes[id], initial = getSettings()[key];
            const checkbox = typeof initial === 'boolean', numeric = typeof initial === 'number';
            if (checkbox) assert.ok(markup.includes(`<label class="checkbox_label st-eg-check"><input id="${id}" type="checkbox"><span>`));
            else if (numeric) assert.ok(markup.includes(`<input id="${id}" class="text_pole st-eg-num" type="number" min="0" step="any"`));
            else if (key === 'bypassPatterns') assert.ok(markup.includes(`<textarea id="${id}" class="text_pole" rows="3"`));
            else assert.ok(markup.includes(`<select id="${id}" class="text_pole st-eg-select"`));
            const property = checkbox ? 'checked' : 'value';
            assert.equal(el[property], initial, key);
            el[property] = checkbox ? !initial : numeric ? '12345' : values[key];
            if (numeric || key === 'bypassPatterns') el.input();
            else el.change();
            assert.equal(getSettings()[key], numeric ? 12345 : el[property], key);
            el[property] = initial;
            el.change();
            assert.equal(getSettings()[key], initial, key);
        }
        assert.equal(saves, 40);
        assert.match(nodes['st-eg-stats'].textContent, /主聊天基准/);
        for (let i = 0; i < 16; i++) await processPayload({ prompt: '<img src=x> Bearer hideme' }, side + '?api_key=hideme');
        const html = nodes['st-eg-history'].innerHTML;
        assert.match(html, /&lt;img/);
        assert.doesNotMatch(html, /hideme|<img/);
        await nodes['st-eg-copy'].click();
        assert.doesNotMatch(report, /hideme/);
        assert.equal(JSON.parse(report).history.length, 15);
        const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
        assert.equal(manifest.version, '2.0.2');
        assert.equal(JSON.parse(report).version, manifest.version);
        const counters = ['processedRequests', 'ejsRenderedRequests', 'totalCharsSaved', 'totalTokensSaved', 'blockedRequests'];
        for (const key of counters) stats[key] = 42;
        const frames = stats.patchedIframes;
        nodes['st-eg-reset'].click();
        for (const key of counters) assert.equal(stats[key], 0);
        assert.equal(stats.patchedIframes, frames);
        assert.deepEqual(stats.history, []);
        assert.equal(stats.lastEvent, null);
        assert.equal(nodes['st-eg-history'].innerHTML, '尚无请求');
        assert.match(nodes['st-eg-stats'].textContent, /累计处理 0 次 · 拦截 0 次/);
    } finally {
        delete globalThis.SillyTavern;
        delete globalThis.document;
        if (previous) Object.defineProperty(globalThis, 'navigator', previous);
        else delete globalThis.navigator;
    }
});
