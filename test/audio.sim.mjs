// Сквозная симуляция сбора музыки: запускает настоящий content_script.js в
// песочнице с поддельными chrome/fetch и отдаёт ему ответы al_audio.php.
// node test/audio.sim.mjs [shapeB | shapeA | empty | unknown]
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const scenario = process.argv[2] || 'shapeB';

function tuple(n) {
    const t = new Array(25).fill('');
    t[0] = n; t[1] = 639313668; t[3] = 'Track ' + n; t[4] = 'Artist ' + (n % 7); t[5] = 180;
    return t;
}
const TOTAL = 230, PAGE = 100;

// Что отвечает «VK» на запрос с данным offset.
function vkAnswer(fields) {
    const offset = Number(fields.offset);
    if (scenario === 'empty') return { payload: [0, []] };
    if (scenario === 'unknown') return { payload: [0, [{ items: [1, 2, 3] }]] };
    const rows = [];
    for (let i = offset; i < Math.min(offset + PAGE, TOTAL); i++) rows.push(tuple(i + 1));
    if (scenario === 'shapeA') return { payload: [0, rows] };
    const hasMore = offset + PAGE < TOTAL ? 1 : 0;
    return { payload: [0, [{ list: rows, hasMore, nextOffset: offset + PAGE, totalCount: TOTAL }]] };
}

const logs = [];
const sent = [];
let finish;
const finished = new Promise((resolve) => { finish = resolve; });
const requests = [];
let listener = null;

const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    location: { origin: 'https://vk.ru', host: 'vk.ru', pathname: '/audios639313668', href: 'https://vk.ru/audios639313668' },
    document: { title: '', body: null, documentElement: { outerHTML: '' }, querySelectorAll: () => [] },
    crypto: { randomUUID: () => 'job-1' },
    URLSearchParams, URL, JSON, Math, Date, Promise, Set, Map, Array, Object, Number, String, Error, RegExp,
    // В песочнице vm нет ни TextDecoder, ни Uint8Array с нужными свойствами:
    // без них чтение тела падало с «response.arrayBuffer is not a function»
    // и «TextDecoder is not defined». В браузере оба есть всегда.
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout, setInterval: () => 0, clearInterval: () => {},
    chrome: {
        runtime: {
            lastError: undefined,
            onMessage: { addListener: (fn) => { listener = fn; } },
            sendMessage: (message, cb) => {
                if (message.type === 'LOG') logs.push(message.text);
                else sent.push(message);
                if (message.type === 'EXPORT_COLLECTED' || message.type === 'EXPORT_ERROR') finish(message.type);
                cb?.(message.type === 'PROBE_INSTALL' ? { installed: false } : { status: 'ok' });
            }
        }
    },
    fetch: async (url, init) => {
        const fields = Object.fromEntries(new URLSearchParams(init.body));
        requests.push({ url, fields });
        // Мок повторяет интерфейс настоящего Response: content_script читает
        // тело байтами (arrayBuffer) и декодирует по заголовку, поэтому
        // одного text() здесь мало — симуляция без него падала.
        const body = 'for (;;);' + JSON.stringify(vkAnswer(fields));
        const bytes = Buffer.from(body, 'utf8');
        return {
            status: 200,
            ok: true,
            url,
            headers: { get: (name) => (/content-type/i.test(name) ? 'application/json; charset=utf-8' : null) },
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            text: async () => body
        };
    }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'vk_parse.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'content_script.js'), 'utf8'), sandbox);

// Обработчик отвечает 'started' сразу, а сбор идёт следом: конец ждём по
// сообщению EXPORT_COLLECTED / EXPORT_ERROR, как это видит service worker.
await new Promise((resolve) => listener({ type: 'START_EXPORT', sources: ['music'] }, {}, resolve));
const result = { status: (await finished) === 'EXPORT_COLLECTED' ? 'collected' : 'error' };
const audios = sent.filter((m) => m.type === 'EXPORT_AUDIOS').flatMap((m) => m.audios);
const first = requests[0]?.fields || {};
console.log(`сценарий=${scenario} статус=${result.status} запросов=${requests.length} треков=${audios.length}`);
console.log('поля 1-го запроса:', JSON.stringify(first));
console.log(logs.filter((l) => /load_section|Музыка:/.test(l)).slice(0, 3).join('\n'));

const expect = {
    shapeB: () => audios.length === TOTAL && requests.length === 3,
    shapeA: () => audios.length === TOTAL,
    empty: () => audios.length === 0 && requests.length === 1,
    unknown: () => audios.length === 0 && requests.length === 1
}[scenario];
const fieldsOk = first.type === 'playlist' && first.playlist_id === '-1' && first.act === 'load_section';
const ok = expect() && fieldsOk && result.status === 'collected';
console.log(ok ? '✅ ок' : '❌ не сошлось');
process.exit(ok ? 0 : 1);
