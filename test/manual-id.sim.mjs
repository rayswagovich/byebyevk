// Ручной id из поля против адреса страницы. Три случая:
//   same   — номер в поле и в ссылке совпадает: качается открытый альбом,
//            знак определяется по разметке (главный сценарий пользователя);
//   own    — номер совпал с профилем вошедшего, и это не сообщество: сбор
//            идёт по профилю, а не падает;
//   differ — номер в поле другой: страница игнорируется, качается введённый.
// node test/manual-id.sim.mjs [same|own|differ]
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const scenario = process.argv[2] || 'same';

const SETUP = {
    // Ссылка без минуса, но страница — сообщество: знак берётся из разметки.
    same: { path: '/album227717739_00', manual: 227717739, html: '<a href="/club227717739">', vkId: 639313668 },
    // Тот же номер, но это сам пользователь: сообществом не считается.
    own: { path: '/album227717739_00', manual: 227717739, html: '', vkId: 227717739 },
    // Поле не совпадает со страницей: идём по введённому номеру.
    differ: { path: '/album111_5', manual: -227717739, html: '', vkId: 639313668 }
}[scenario];

function tuple(n) {
    const t = new Array(25).fill('');
    t[0] = n; t[1] = SETUP.manual; t[3] = 'Track ' + n; t[4] = 'Artist'; t[5] = 180;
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
    location: { origin: 'https://vk.ru', host: 'vk.ru', pathname: SETUP.path, href: 'https://vk.ru' + SETUP.path },
    document: { title: 'Страница | VK', body: null, documentElement: { outerHTML: SETUP.html }, querySelectorAll: () => [] },
    crypto: { randomUUID: () => 'job-1' },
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
                const answer = message.type === 'PROBE_INSTALL' ? { installed: false }
                    : message.type === 'CURRENT_USER' ? { status: 'ok', userId: SETUP.vkId }
                        : { status: 'ok' };
                cb?.(answer);
            }
        }
    },
    fetch: async (url, init) => {
        const fields = Object.fromEntries(new URLSearchParams(init.body || ''));
        requests.push({ url, fields });
        // Один трек на запрос, дальше пусто: цель — увидеть, к кому ушёл запрос.
        const body = 'for (;;);' + JSON.stringify(
            fields.act === 'load_section' && fields.offset === '0' ? { payload: [0, [tuple(1)]] } : { payload: [0, []] }
        );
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

await new Promise((resolve) => listener(
    { type: 'START_EXPORT', sources: ['music'], format: 'csv', ownerId: SETUP.manual }, {}, resolve
));
const status = await finished;

const audio = requests.find((r) => r.url.includes('al_audio'));
const errors = sent.filter((m) => m.type === 'EXPORT_ERROR');
const checks = {
    same: [
        ['сбор завершился', status === 'EXPORT_COLLECTED'],
        ['запрос ушёл к сообществу -227717739', audio?.fields.owner_id === '-227717739'],
        ['минус взят из разметки', logs.some((l) => /без минуса — это сообщество/.test(l))],
        ['id из поля назван ненужным', logs.some((l) => /для этого не нужен/.test(l))]
    ],
    own: [
        ['сбор завершился', status === 'EXPORT_COLLECTED'],
        ['запрос ушёл к профилю 227717739', audio?.fields.owner_id === '227717739'],
        ['номер распознан как свой', logs.some((l) => /ваш собственный номер/.test(l))]
    ],
    differ: [
        ['сбор завершился', status === 'EXPORT_COLLECTED'],
        ['качается введённый номер, а не страница', audio?.fields.owner_id === '-227717739'],
        ['альбом со страницы не тронут', requests.every((r) => !String(r.fields.list || '').includes('album111'))]
    ]
}[scenario];

let ok = true;
for (const [name, pass] of checks) {
    console.log(`${pass ? '✅' : '❌'} ${name}`);
    if (!pass) ok = false;
}
if (process.env.DEBUG_SIM) {
    console.log(logs.join('\n'));
    console.log(JSON.stringify(requests.map((r) => r.fields)));
    console.log(JSON.stringify(errors));
}
console.log(ok ? '✅ ок' : '❌ не сошлось');
process.exit(ok ? 0 : 1);
