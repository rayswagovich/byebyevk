// Проверка сериализации списка музыки во все четыре формата так, как это
// делает offscreen: node test/audio_formats.sim.mjs
import { createRequire } from 'node:module';

const P = createRequire(import.meta.url)('../vk_parse.js');

function tuple(id, title, performer, extra = {}) {
    const t = new Array(25).fill('');
    t[0] = id; t[1] = 639313668; t[2] = 'https://sun9.example/audio' + id + '.mp3';
    t[3] = title; t[4] = performer; t[5] = extra.duration ?? 200; t[6] = 0;
    t[16] = extra.subtitle ?? ''; t[19] = extra.album ?? '';
    return t;
}

const data = { payload: [0, [
    tuple(1, 'Группа крови', 'Кино', { album: 'Группа крови', duration: 305 }),
    tuple(2, 'Back in Black', 'AC/DC', { duration: 255 })
]] };

let ok = true;
function check(name, pass, detail = '') {
    console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
    if (!pass) ok = false;
}

// CSV и TXT/JSON собираются без ссылок, M3U8 — со ссылками: так это делает
// content_script.js по формату запуска.
const noUrls = P.normalizeAudios(data);
const withUrls = P.normalizeAudios(data, { needUrl: true });

const csv = P.audiosToText(noUrls, 'csv');
check('CSV: BOM, «;», русские заголовки', csv.charCodeAt(0) === 0xFEFF && csv.split('\r\n')[0].slice(1) === 'Исполнитель;Название;Альбом');
check('CSV: ссылки не попали', !csv.includes('sun9'));

const txt = P.audiosToText(noUrls, 'txt');
check('TXT: две строки, ссылок нет', txt.split('\r\n').filter(Boolean).length === 2 && !txt.includes('sun9'), JSON.stringify(txt.split('\r\n')[0]));

const json = JSON.parse(P.audiosToText(noUrls, 'json'));
check('JSON: два трека, ссылок нет', json.tracks.length === 2 && !JSON.stringify(json).includes('sun9'));

const m3u8 = P.audiosToText(withUrls, 'm3u8');
const urls = m3u8.split('\n').filter((l) => /^https?:/.test(l));
check('M3U8: две ссылки, EXTINF в секундах', urls.length === 2 && m3u8.includes('#EXTINF:305,Кино — Группа крови'));

// Порядок строк: подпись, затем ссылка — иначе плеер проигнорирует трек.
const lines = m3u8.trimEnd().split('\n');
check('M3U8: ссылка идёт сразу за EXTINF', lines[2].startsWith('#EXTINF:') && lines[3] === urls[0]);

const info = P.AUDIO_FORMAT_INFO;
check('MIME и расширения заданы для всех четырёх', ['csv', 'txt', 'json', 'm3u8'].every((f) => info[f].mime && info[f].ext));

// Пустой url не должен давать полупустой плейлист. Кортеж собираем здесь
// руками: tuple() выше всегда подставляет ссылку.
const noUrlTuple = new Array(25).fill('');
noUrlTuple[0] = 3; noUrlTuple[1] = 639313668; noUrlTuple[2] = '';
noUrlTuple[3] = 'No url'; noUrlTuple[4] = 'X'; noUrlTuple[5] = 200; noUrlTuple[6] = 0;
const empty = P.audiosToM3u8(P.normalizeAudios({ payload: [0, [noUrlTuple]] }, { needUrl: true }));
check('M3U8 без ссылок: ни одной строки-трека', !/^https?:/m.test(empty) && empty.includes('пропущено треков: 1'));

console.log(ok ? '✅ ок' : '❌ не сошлось');
process.exit(ok ? 0 : 1);
