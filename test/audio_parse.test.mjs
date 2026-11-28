// Тесты разбора списка музыки: node --test test/audio_parse.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const P = createRequire(import.meta.url)('../vk_parse.js');

// Кортеж по карте EAudioTupleIndex: 0 id, 1 owner, 2 url, 3 title, 4 performer,
// 5 duration, 6 album_id, ..., 16 subtitle, 19 album.
function tuple(id, title, performer, extra = {}) {
    const t = new Array(25).fill('');
    t[0] = id; t[1] = 639313668; t[2] = 'https://example.invalid/secret.m3u8';
    t[3] = title; t[4] = performer; t[5] = extra.duration ?? 200; t[6] = 0;
    t[16] = extra.subtitle ?? ''; t[19] = extra.album ?? '';
    return t;
}

test('форма A: payload[1] = массив кортежей', () => {
    const data = { payload: [0, [tuple(1, 'Song', 'Band'), tuple(2, 'Two', 'Band')]] };
    assert.equal(P.normalizeAudios(data).length, 2);
    assert.equal(P.getAudioPaging(data).hasMore, null);
});

test('форма B: payload[1] = [ { list, hasMore, totalCount } ]', () => {
    const data = { payload: [0, [{ list: [tuple(1, 'Song', 'Band')], hasMore: 0, totalCount: 1 }]] };
    const audios = P.normalizeAudios(data);
    assert.equal(audios.length, 1);
    assert.equal(audios[0].title, 'Song');
    assert.equal(P.getAudioTotal(data), 1);
    assert.deepEqual(P.getAudioPaging(data), { hasMore: false, nextOffset: null });
});

test('форма B без обёртки-массива: payload[1] = { list }', () => {
    const data = { payload: [0, { list: [tuple(1, 'Song', 'Band')], hasMore: 1, nextOffset: 50 }] };
    assert.equal(P.normalizeAudios(data).length, 1);
    assert.deepEqual(P.getAudioPaging(data), { hasMore: true, nextOffset: 50 });
});

test('пустые и чужие ответы не падают', () => {
    assert.equal(P.normalizeAudios({ payload: [0, []] }).length, 0);
    assert.deepEqual(P.getAudioList({ payload: [0, []] }), []);
    assert.equal(P.normalizeAudios({ payload: ['3'] }).length, 0);
    assert.equal(P.normalizeAudios(null).length, 0);
    assert.equal(P.getAudioList(null), null);
});

test('строки без признаков трека отбрасываются, но считаются в list', () => {
    const data = { payload: [0, [{ list: [{ not: 'a tuple' }, [], null] }]] };
    assert.equal(P.getAudioList(data).length, 3);
    assert.equal(P.normalizeAudios(data).length, 0);
});

test('нормализованный трек не хранит ссылку на файл и обложку', () => {
    const [audio] = P.normalizeAudios({ payload: [0, [tuple(1, 'Song', 'Band')]] });
    assert.equal('url' in audio, false);
    assert.equal('coverUrl' in audio, false);
    assert.equal(JSON.stringify(audio).includes('secret'), false);
});

test('ссылка на файл появляется только по явному запросу (нужна M3U8)', () => {
    const data = { payload: [0, [tuple(1, 'Song', 'Band')]] };
    const [withUrl] = P.normalizeAudios(data, { needUrl: true });
    assert.equal(withUrl.url, 'https://example.invalid/secret.m3u8');
    const [without] = P.normalizeAudios(data);
    assert.equal('url' in without, false);
});

test('describeShape: ключи и типы, без значений', () => {
    const data = { payload: [0, [{ list: [tuple(1, 'СекретноеНазвание', 'Band')], hasMore: 0 }]] };
    const shape = P.describeShape(data);
    assert.ok(shape.includes('list'));
    assert.ok(shape.includes('hasMore:number'));
    assert.equal(shape.includes('СекретноеНазвание'), false);
    assert.equal(shape.includes('secret'), false);
});

test('CSV: русские заголовки, BOM и «;» — открывается в Excel без кракозябр', () => {
    const audios = P.normalizeAudios({ payload: [0, [
        tuple(1, 'A, "B"', 'Band', { subtitle: 'Remix', album: 'LP' }),
        tuple(2, 'Plain', 'Solo')
    ]] });
    const csv = P.audiosToCsv(audios);
    // BOM обязателен: без него Excel на Windows читает UTF-8 как cp1251.
    assert.equal(csv.charCodeAt(0), 0xFEFF);
    const lines = csv.slice(1).split('\r\n');
    assert.equal(lines[0], 'Исполнитель;Название;Альбом');
    assert.equal(lines[1], 'Band;"A, ""B""";LP');
    assert.equal(lines[2], 'Solo;Plain;');
    assert.equal(csv.includes('http'), false);
    assert.equal(csv.endsWith('\r\n'), true);
});

test('CSV с кириллицей: байты UTF-8 и BOM, без U+FFFD', () => {
    const audios = P.normalizeAudios({ payload: [0, [
        tuple(1, 'Группа крови', 'Кино', { album: 'Группа крови' })
    ]] });
    const csv = P.audiosToCsv(audios);
    assert.ok(csv.includes('Кино;Группа крови;Группа крови'));
    assert.equal(csv.includes('\uFFFD'), false);
    const bytes = Buffer.from(csv, 'utf8');
    assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
});

test('decodeBody: UTF-8 читается верно', () => {
    const bytes = Buffer.from('Кино — Группа крови', 'utf8');
    const { text, encoding } = P.decodeBody(bytes, 'application/json');
    assert.equal(encoding, 'utf-8');
    assert.equal(text, 'Кино — Группа крови');
});

test('decodeBody: cp1251 без заголовка определяется по невалидному UTF-8', () => {
    const bytes = Buffer.from([0xCA, 0xE8, 0xED, 0xEE]); // «Кино» в cp1251
    const { text, encoding } = P.decodeBody(bytes, null);
    assert.equal(encoding, 'windows-1251');
    assert.equal(text, 'Кино');
});

test('decodeBody: заголовок charset имеет приоритет — нет, решает проверка байтов', () => {
    // Проверено живьём: VK указывает charset неверно, поэтому заголовку
    // доверять нельзя — иначе «Кино» превращается в мусор.
    const utf = Buffer.from('Кино', 'utf8');
    const cp = Buffer.from([0xCA, 0xE8, 0xED, 0xEE]);
    assert.equal(P.decodeBody(utf, 'application/json; charset=windows-1251').text, 'Кино');
    assert.equal(P.decodeBody(cp, 'application/json; charset=utf-8').text, 'Кино');
    assert.equal(P.charsetOf('text/csv; charset="UTF-8"'), 'utf-8');
    assert.equal(P.charsetOf('application/json'), null);
});

test('response.text() действительно ломает cp1251 — регрессия зафиксирована', () => {
    const bytes = Buffer.from([0xCA, 0xE8, 0xED, 0xEE]);
    assert.equal(new TextDecoder('utf-8').decode(bytes), '\uFFFD\uFFFD\uFFFD\uFFFD');
    assert.equal(P.decodeBody(bytes, null).text, 'Кино');
});

test('TXT: строка на трек, альбом в квадратных скобках, без заголовков', () => {
    const audios = P.normalizeAudios({ payload: [0, [
        tuple(1, 'Группа крови', 'Кино', { album: 'Группа крови' }),
        tuple(2, 'Instrumental', '', { album: '' })
    ]] });
    const txt = P.audiosToTxt(audios);
    assert.equal(txt, 'Кино — Группа крови [Группа крови]\r\nInstrumental\r\n');
    assert.equal(txt.startsWith('\uFEFF'), false);
});

test('audioLabel не дублирует исполнителя, уже входящего в название', () => {
    assert.equal(P.audioLabel({ performer: 'Кино', title: 'Кино — Группа крови' }), 'Кино — Группа крови');
    assert.equal(P.audioLabel({ performer: 'Кино', title: 'Группа крови' }), 'Кино — Группа крови');
    assert.equal(P.audioLabel({ performer: '', title: 'Без исполнителя' }), 'Без исполнителя');
});

test('JSON: служебные поля, позиции и длительность; ссылок нет', () => {
    const audios = P.normalizeAudios({ payload: [0, [
        tuple(1, 'Группа крови', 'Кино', { album: 'Группа крови', duration: 305 })
    ]] });
    const data = JSON.parse(P.audiosToJson(audios, { exportedAt: '2026-11-27T20:00:00.000Z' }));
    assert.equal(data.format, 'byebyevk-music');
    assert.equal(data.count, 1);
    assert.equal(data.exportedAt, '2026-11-27T20:00:00.000Z');
    assert.deepEqual(data.tracks[0], {
        position: 1,
        id: '639313668_1',
        performer: 'Кино',
        title: 'Группа крови',
        album: 'Группа крови',
        duration: 305,
        subtitle: null
    });
    assert.equal(JSON.stringify(data).includes('secret'), false);
});

test('M3U8: EXTINF по секундам, ссылка после подписи, без ссылки — пропуск', () => {
    const withUrls = P.normalizeAudios({ payload: [0, [
        tuple(1, 'Группа крови', 'Кино', { duration: 305 }),
        [2, 639313668, '', 'Без файла', 'Кино', 100, 0]
    ]] }, { needUrl: true });
    const m3u8 = P.audiosToM3u8(withUrls, { playlistName: 'VK Music' });
    const lines = m3u8.trimEnd().split('\n');
    assert.equal(lines[0], '#EXTM3U');
    assert.equal(lines[1], '#PLAYLIST:VK Music');
    assert.equal(lines[2], '#EXTINF:305,Кино — Группа крови');
    assert.equal(lines[3], 'https://example.invalid/secret.m3u8');
    // Трек без ссылки в плейлист не попадает, но его число видно в файле.
    assert.equal(m3u8.includes('Без файла'), false);
    assert.equal(m3u8.includes('# Без ссылки на файл пропущено треков: 1'), true);
});

test('единая точка выгрузки: формат, MIME и расширение согласованы', () => {
    const audios = P.normalizeAudios({ payload: [0, [tuple(1, 'Song', 'Band')]] }, { needUrl: true });
    for (const format of P.AUDIO_FORMATS) {
        const text = P.audiosToText(audios, format, { exportedAt: '2026-11-27T20:00:00.000Z' });
        assert.equal(typeof text, 'string');
        assert.ok(text.length > 0, `пустой ${format}`);
        assert.ok(P.AUDIO_FORMAT_INFO[format].ext, `нет расширения для ${format}`);
    }
    assert.equal(P.AUDIO_FORMAT_INFO.m3u8.ext, 'm3u8');
    assert.equal(P.AUDIO_FORMATS.includes('zip'), false);
    // CSV остаётся прежним: BOM и «;».
    assert.equal(P.audiosToText(audios, 'csv').charCodeAt(0), 0xFEFF);
});

test('detectOwner понимает страницу «Музыка»: /audios<id> и /audios-<id>', () => {
    assert.deepEqual(P.detectOwner('https://vk.ru/audios639313668'), { ownerId: 639313668, kind: 'audios' });
    assert.deepEqual(P.detectOwner('https://vk.com/audios-227717739'), { ownerId: -227717739, kind: 'audios' });
});

test('ссылка на альбом сообщества: отрицательный владелец и строка «00»', () => {
    // Живой пример из задачи: /album-227717739_00. «00» нельзя превращать
    // в число 0 — это другой альбом.
    assert.deepEqual(P.albumFromPagePath('/album-227717739_00'), { ownerId: -227717739, albumId: '00' });
    assert.equal(P.buildListParam(-227717739, '00'), 'album-227717739_00');
    const owner = P.detectOwner('https://vk.ru/album-227717739_00');
    assert.equal(owner.ownerId, -227717739);
    assert.equal(owner.kind, 'albums');
});

test('ссылка без минуса разбирается, а знак восстанавливается по разметке', () => {
    // Минус в ссылке есть не всегда: у сообщества встречается и
    // album227717739_00. Разбор отдаёт число как есть, а превратить его в
    // сообщество должен вызывающий — по ссылке /club<id> на странице.
    const owner = P.detectOwner('https://vk.ru/album227717739_00');
    assert.equal(owner.ownerId, 227717739);
    assert.equal(owner.albumId, '00');
    assert.equal(P.negateCommunityOwner(227717739, '<a href="/club227717739">'), -227717739);
    // Человек с тем же номером остаётся человеком: public-ссылки на него нет.
    assert.equal(P.negateCommunityOwner(227717739, ''), 227717739);
    assert.equal(P.buildListParam(-227717739, '00'), 'album-227717739_00');
});

test('продолжения альбома сообщества: payload[1][4] как таблица и как массив', () => {
    const asTable = { payload: [0, [-227717739, 4, 0, [], { 0: { id: -227717739, offset: 4 } }]] };
    assert.deepEqual(P.getPhotoDonors(asTable), [{ ownerId: -227717739, offset: 4 }]);
    const asArray = { payload: [0, [-227717739, 4, 0, [], [{ id: -639313668, offset: 12 }]]] };
    assert.deepEqual(P.getPhotoDonors(asArray), [{ ownerId: -639313668, offset: 12 }]);
});

test('продолжений нет — обычный случай, а не ошибка', () => {
    // У своего профиля на месте payload[1][4] стоит null.
    assert.deepEqual(P.getPhotoDonors({ payload: [0, [7, 2, 0, [], null]] }), []);
    assert.deepEqual(P.getPhotoDonors({ payload: [0, [7, 2, 0, []]] }), []);
    assert.deepEqual(P.getPhotoDonors(null), []);
    // Мусор в таблице отбрасывается, а не превращается в переход к id 0.
    assert.deepEqual(P.getPhotoDonors({ payload: [0, [7, 1, 0, [], [{ id: 0, offset: 1 }]]] }), []);
    assert.deepEqual(P.getPhotoDonors({ payload: [0, [7, 1, 0, [], [{ id: -1 }]]] }), []);
});
