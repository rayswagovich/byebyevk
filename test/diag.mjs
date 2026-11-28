// Разовая диагностика: почему сценарий «неопределённый знак» виснет.
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const logs = [];
let listener = null;
let answered = [];

const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    location: { origin: 'https://vk.ru', host: 'vk.ru', pathname: '/album227717739_00', href: 'https://vk.ru/album227717739_00' },
    document: { title: 'X', body: null, documentElement: { outerHTML: '' }, querySelectorAll: () => [] },
    crypto: { randomUUID: () => 'job-1' },
    URLSearchParams, URL, JSON, Math, Date, Promise, Set, Map, Array, Object, Number, String, Error, RegExp,
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout, setInterval: () => 0, clearInterval: () => {},
    chrome: {
        runtime: {
            lastError: undefined,
            onMessage: { addListener: (fn) => { console.log('addListener вызван'); listener = fn; } },
            sendMessage: (message, cb) => {
                if (message.type !== 'LOG') console.log('sendMessage:', message.type);
                if (message.type === 'LOG') logs.push(message.text);
                const answer = message.type === 'PROBE_INSTALL' ? { installed: false }
                    : message.type === 'CURRENT_USER' ? { status: 'ok', userId: null }
                        : { status: 'ok' };
                cb?.(answer);
            }
        }
    },
    fetch: async (url, init) => {
        const body = 'for (;;);' + JSON.stringify({ payload: [0, []] });
        const bytes = Buffer.from(body, 'utf8');
        return {
            status: 200, ok: true, url,
            headers: { get: () => 'application/json; charset=utf-8' },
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

console.log('listener установлен:', typeof listener === 'function');
const wrapped = (message, sender, sendResponse) => {
    console.log('<-', message.type);
    listener(message, sender, (answer) => {
        answered.push(message.type);
        console.log('->', message.type, JSON.stringify(answer));
        sendResponse(answer);
    });
};
wrapped({ type: 'START_EXPORT', sources: ['albums'], format: 'zip', ownerId: 227717739 }, {}, () => {});
setTimeout(() => {
    console.log('ответов:', JSON.stringify(answered));
    console.log('журнал:\n' + logs.join('\n'));
    process.exit(0);
}, 800);
