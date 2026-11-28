// Альбом сообщества: VK раскладывает его по профилям участников и отдаёт
// продолжение в payload[1][4]. Проверяем, что сбор идёт по этой цепочке,
// а не обрывается на первом пакете.
// node test/group_album.sim.mjs [minus|no-minus]
//   minus    — адрес /album-227717739_00 (минус в ссылке есть);
//   no-minus — адрес /album227717739_00, как их нередко пишет VK; знак
//              владельца расширение восстанавливает само.
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const scenario = process.argv[2] || 'minus';
const CLUB = -227717739;
const PAGE_PATH = scenario === 'no-minus' ? '/album227717739_00' : '/album-227717739_00';
// Разметка страницы профиля сообщества: по ссылке на клуб знак и находится.
const PAGE_HTML = scenario === 'no-minus' ? '<a href="/club227717739">Сообщество</a>' : '';
// Два участника и финальный пакет без продолжений.
const SEGMENTS = [
    { owner: CLUB, from: 0, count: 3, next: [{ id: CLUB, offset: 3 }, { id: -111, offset: 0 }] },
    { owner: CLUB, from: 3, count: 2, next: [{ id: -111, offset: 0 }] },
    { owner: -111, from: 0, count: 2, next: null }
];

let photoId = 5000;
function photo(owner) {
    photoId += 1;
    return { id: `${owner}_${photoId}`, w_src: `https://sun9.example/${photoId}.jpg`, w: [0, 800, 600] };
}

// Ответ al_photos.php на запрос с такими полями.
function answer(fields) {
    const offset = Number(fields.offset);
    const actor = Number(fields.actor_id || fields.owner_id || CLUB);
    const segment = SEGMENTS.find((s) => s.owner === actor && offset >= s.from && offset < s.from + s.count);
    if (!segment) return { payload: [0, [CLUB, 7, offset, [], null]] };
    const rows = [];
    for (let i = 0; i < segment.count; i++) rows.push(photo(actor));
    return { payload: [0, [CLUB, 7, offset, rows, segment.next]] };
}

const logs = [];
const sent = [];
const requests = [];
let finish;
const finished = new Promise((resolve) => { finish = resolve; });
let listener = null;

const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    // Открыт ровно альбом сообщества из отчёта пользователя.
    location: { origin: 'https://vk.ru', host: 'vk.ru', pathname: PAGE_PATH, href: 'https://vk.ru' + PAGE_PATH },
    document: { title: 'Сообщество | VK', body: null, documentElement: { outerHTML: PAGE_HTML }, querySelectorAll: () => [] },
    crypto: { randomUUID: () => 'job-club' },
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
        const fields = Object.fromEntries(new URLSearchParams(init.body || ''));
        requests.push({ url, fields });
        const payload = url.includes('al_photos.php')
            ? 'for (;;);' + JSON.stringify(fields.act === 'show_albums' ? { payload: [['', null]] } : answer(fields))
            : '<html></html>';
        const bytes = Buffer.from(payload, 'utf8');
        return {
            status: 200, ok: true, url,
            headers: { get: (name) => (/content-type/i.test(name) ? 'application/json; charset=utf-8' : null) },
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            text: async () => payload
        };
    }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'vk_parse.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'content_script.js'), 'utf8'), sandbox);

await new Promise((resolve) => listener({ type: 'START_EXPORT', sources: ['albums'], format: 'zip', ownerId: null }, {}, resolve));
const status = await finished;

const showCalls = requests.filter((r) => r.fields.act === 'show');
const photos = sent.filter((m) => m.type === 'EXPORT_BATCH').flatMap((m) => m.photos);
const errors = sent.filter((m) => m.type === 'EXPORT_ERROR');

const checks = [
    ['сбор завершился без ошибки', status === 'EXPORT_COLLECTED' && errors.length === 0],
    ['собраны все 7 фото из двух сеансов', photos.length === 7],
    ['переходы к сообществам попали в журнал', logs.some((l) => /продолжение по сообществам/.test(l))],
    ['второй сеанс просит владельца-сообщество', showCalls.some((r) => r.fields.owner_id === String(CLUB) && r.fields.actor_id === String(CLUB))],
    // Первый сеанс — ровно альбом «00» сообщества; дальше list законно
    // меняется на альбом участника, но номер альбома остаётся тем же.
    ['первый list — album-227717739_00', showCalls[0]?.fields.list === 'album-227717739_00'],
    ['номер альбома «00» сохраняется во всех переходах', showCalls.every((r) => /_00$/.test(r.fields.list))],
    ['ни одного пустого запроса в конце', showCalls.length <= 6]
];

let ok = true;
for (const [name, pass] of checks) {
    console.log(`${pass ? '✅' : '❌'} ${name}`);
    if (!pass) ok = false;
}
console.log(`запросов al_photos.php: ${showCalls.length}, фото: ${photos.length}`);
if (process.env.DEBUG_SIM) {
    console.log('--- журнал ---');
    console.log(logs.join('\n'));
    console.log('--- запросы ---');
    console.log(requests.map((r) => JSON.stringify(r.fields)).join('\n'));
    console.log('--- ошибки ---');
    console.log(JSON.stringify(errors));
}
console.log(ok ? '✅ ок' : '❌ не сошлось');
process.exit(ok ? 0 : 1);
