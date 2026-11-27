// Проверка ручного id: content_script.js должен брать владельца из поля
// попапа, а не со страницы, и игнорировать альбом из URL чужой страницы.
// node test/manual-id.sim.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function tuple(n) {
    const t = new Array(25).fill('');
    t[0] = n; t[1] = -227717739; t[3] = 'Track ' + n; t[4] = 'Artist'; t[5] = 180;
    return t;
}

const logs = [];
const sent = [];
const requests = [];
let finish;
const finished = new Promise((resolve) => { finish = resolve; });
let listener = null;

const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    // Страница — чужой альбом: без ручного id владелец и альбом пришли бы отсюда.
    location: { origin: 'https://vk.ru', host: 'vk.ru', pathname: '/album123_456', href: 'https://vk.ru/album123_456' },
    document: { title: 'Чужой Профиль | VK', body: null, documentElement: { outerHTML: '' }, querySelectorAll: () => [] },
    crypto: { randomUUID: () => 'job-manual' },
    URLSearchParams, URL, JSON, Math, Date, Promise, Set, Map, Array, Object, Number, String, Error, RegExp,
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
        const offset = Number(fields.offset);
        const rows = offset === 0 ? [tuple(offset + 1)] : [];
        const body = 'for (;;);' + JSON.stringify({ payload: [0, rows] });
        const bytes = Buffer.from(body, 'utf8');
        return {
            status: 200, ok: true, url,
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

await new Promise((resolve) => listener({ type: 'START_EXPORT', sources: ['music'], format: 'csv', ownerId: -227717739 }, {}, resolve));
const status = await finished;

const started = sent.find((m) => m.type === 'EXPORT_STARTED');
const first = requests[0]?.fields || {};
const checks = [
    ['сбор завершился', status === 'EXPORT_COLLECTED'],
    ['владелец из поля, а не со страницы', started?.owner?.ownerId === -227717739],
    ['owner_id запроса — из поля', first.owner_id === '-227717739'],
    ['альбом из URL игнорируется', requests.every((r) => r.url === 'https://vk.ru/al_audio.php')],
    ['журнал говорит про поле ввода', logs.some((l) => /Владелец из поля ввода/.test(l))],
    ['имя владельца со страницы не подставлено', started?.ownerName === null]
];

let ok = true;
for (const [name, pass] of checks) {
    console.log(`${pass ? '✅' : '❌'} ${name}`);
    if (!pass) ok = false;
}
console.log(ok ? '✅ ок' : '❌ не сошлось');
process.exit(ok ? 0 : 1);
