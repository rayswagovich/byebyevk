// Неопределённый знак: страница — альбом, номер в поле совпадает, но ни
// разметка, ни профиль не подтверждают сообщество, и войти в VK не удалось.
// Сбор должен остановиться с понятным текстом, а не угадывать владельца.
// node test/manual-id-guess.sim.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const logs = [];
const sent = [];
const requests = [];
let finish;
const finished = new Promise((resolve) => { finish = resolve; });
let listener = null;

const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    location: { origin: 'https://vk.ru', host: 'vk.ru', pathname: '/album227717739_00', href: 'https://vk.ru/album227717739_00' },
    document: { title: 'Страница | VK', body: null, documentElement: { outerHTML: '' }, querySelectorAll: () => [] },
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
                // В VK никто не вошёл: id пользователя неизвестен.
                const answer = message.type === 'PROBE_INSTALL' ? { installed: false }
                    : message.type === 'CURRENT_USER' ? { status: 'ok', userId: null }
                        : { status: 'ok' };
                cb?.(answer);
            }
        }
    },
    fetch: async (url, init) => {
        const fields = Object.fromEntries(new URLSearchParams(init.body || ''));
        requests.push({ url, fields });
        const body = 'for (;;);' + JSON.stringify({ payload: [0, []] });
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

await new Promise((resolve) => {
    const send = listener;
    listener = (message, sender, sendResponse) => send(message, sender, (answer) => {
        if (process.env.DEBUG_SIM) console.log('ответ на', message.type, JSON.stringify(answer));
        sendResponse(answer);
    });
    listener({ type: 'START_EXPORT', sources: ['albums'], format: 'zip', ownerId: 227717739 }, {}, resolve);
    if (process.env.DEBUG_SIM) {
        setTimeout(() => {
            console.log('через 1 с: sent =', JSON.stringify(sent.map((m) => m.type)));
            console.log('журнал:\n' + logs.join('\n'));
            process.exit(1);
        }, 1000);
    }
});
const status = await finished;
const error = sent.find((m) => m.type === 'EXPORT_ERROR');

const checks = [
    ['сбор не пошёл', requests.length === 0],
    ['вернулась ошибка', status === 'EXPORT_ERROR'],
    ['в тексте объяснено, чего не хватает', /профиль человека или сообщество/.test(error?.error || '')],
    ['не угадано наугад', !/Владелец из поля/.test(logs.join('\n'))]
];

let ok = true;
for (const [name, pass] of checks) {
    console.log(`${pass ? '✅' : '❌'} ${name}`);
    if (!pass) ok = false;
}
if (process.env.DEBUG_SIM) console.log('текст ошибки:', error?.error);
console.log(ok ? '✅ ок' : '❌ не сошлось');
process.exit(ok ? 0 : 1);
