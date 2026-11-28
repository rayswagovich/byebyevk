// offscreen.js — сборка ZIP в offscreen-документе.
// Offscreen не умирает вместе с service worker и не ограничен 5-минутным
// лимитом обработчика события, поэтому здесь живёт долгая работа.
// Blob URL, созданный тут, принадлежит этому документу: SW закрывает его
// только после завершения скачивания.

const DB_NAME = 'byebyevk';
const DB_STORE = 'photos';
// Журнал упаковки. Попап не может слушать offscreen напрямую, поэтому
// пересылаем туда же, куда content script: через SW в storage.session.
let logJobId = null;
// Отмена упаковки. Прервать уже начатый fetch или запись в архив нельзя,
// поэтому проверяем метку между фото и после каждой загрузки: так отмена
// срабатывает за доли секунды, а не после всего архива.
let cancelRequested = false;
class Cancelled extends Error {
    constructor() {
        super('CANCELLED');
        this.cancelled = true;
    }
}
function cancelCheckpoint() {
    if (cancelRequested) throw new Cancelled();
}
function log(level, text) {
    console.log(`ByeByeVK(offscreen) [${level}]: ${text}`);
    chrome.runtime.sendMessage({ type: 'LOG', jobId: logJobId, level, text }, () => void chrome.runtime.lastError);
}
const DOWNLOAD_CONCURRENCY = 4;
// Подпапка для источника: видно, из какой кнопки пришёл файл.
const SOURCE_FOLDER = { profile: 'Фото профиля', saved: 'Сохранённые фото', albums: 'Альбомы' };
// Фото приходят от страницы партиями: сколько держать впереди, сколько за раз
// просить и сколько молча ждать одну партию.
const PHOTO_AHEAD = 8;
const PHOTO_PART = 4;
const PHOTO_WAIT_MS = 120_000;

// Один владелец у каждого фото: deliver() кладёт результат в inbox ИЛИ будит
// ждущего. Раньше pack() ставил заглушки-ждуны на все id, и первая же пришедшая
// ошибка/партия съедала их, а настоящий ответ потом попадал «в никуда».
const photoWaiters = new Map();
const photoInbox = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deliver(photoId, payload) {
    const waiter = photoWaiters.get(photoId);
    if (waiter) {
        photoWaiters.delete(photoId);
        waiter(payload);
        return true;
    }
    photoInbox.set(photoId, payload);
    return false;
}

function waitForPhoto(photoId) {
    // Отменённая операция не должна ждать партии: обработчик CANCEL уже
    // разбудил ожидающих, а новые ожидания сразу получают отказ.
    if (cancelRequested) return Promise.resolve({ error: 'CANCELLED: операция отменена' });
    if (photoInbox.has(photoId)) {
        const payload = photoInbox.get(photoId);
        photoInbox.delete(photoId);
        return Promise.resolve(payload);
    }
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            photoWaiters.delete(photoId);
            resolve({ error: 'TIMEOUT: страница не отдала фото за 2 минуты' });
        }, PHOTO_WAIT_MS);
        photoWaiters.set(photoId, (payload) => {
            clearTimeout(timer);
            resolve(payload);
        });
    });
}

// chrome.runtime.sendMessage сериализует JSON'ом: ArrayBuffer превращается в {}.
// Страница шлёт байты как base64 — здесь обратно.
function fromBase64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
}

// zip.js подключается UMD-бандлом (vendor/zip.min.js) и кладёт API в globalThis.zip.
const { ZipWriter, BlobWriter, Uint8ArrayReader, TextReader } = globalThis.zip;

// Вся запись идёт level:0 (STORE) — воркер zip.js не нужен, а его путь
// (./core/web-worker.js) в vendor/ отсутствует. Оставляем только основной поток:
// иначе zip.js ждёт воркер/wasm и первая запись висит без единой ошибки.
if (globalThis.zip.configure) {
    globalThis.zip.configure({ useWebWorkers: false });
}

// Фото здесь уже готовыми ArrayBuffer'ами: скачивает content script на
// странице vk.ru, потому что из offscreen запрос к sun9-*.vkuserphoto.ru
// умирает на CORS (Failed to fetch) — у CDN нет Access-Control-Allow-Origin,
// и credentials:'include' только усугублял. ArrayBuffer копируемый,
// поэтому передаётся в сообщении без structured clone проблем.
let pathLogged = { page: false, direct: false };
async function downloadPhoto(photo, payload) {
    if (payload?.arrayBuffer?.byteLength) {
        if (!pathLogged.page) { pathLogged.page = true; log('info', `Первое фото получено через страницу: ${payload.arrayBuffer.byteLength} байт`); }
        return payload.arrayBuffer;
    }
    // Страница не отдала байты — причину не прячем и пробуем сами: у offscreen
    // есть host_permissions на CDN, а они снимают CORS для страниц расширения.
    const pageError = payload?.error || 'страница не передала данные фото';
    try {
        const response = await fetch(photo.url, { credentials: 'omit' });
        if (!response.ok) throw new Error(`HTTP_${response.status}`);
        const buffer = await response.arrayBuffer();
        if (!buffer.byteLength) throw new Error('EMPTY_BODY: CDN вернул пустой ответ');
        if (!pathLogged.direct) { pathLogged.direct = true; log('info', `Первое фото получено напрямую из offscreen: ${buffer.byteLength} байт`); }
        return buffer;
    } catch (error) {
        throw new Error(`${pageError} | прямой запрос: ${error.message || error}`);
    }
}

// Воркер zip.js указывает на относительный путь ./core/web-worker.js; в нашем
// vendor/ он лежит рядом под другим именем. Если загрузка воркера провалится,
// zip.js откатится на сжатие в основном потоке — это медленнее, но корректно.
// Сжатие нам и не нужно: JPEG/PNG уже сжаты, ставим level 0 (STORE).

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // В offscreen нет chrome.downloads: работаем с blob URL напрямую.
    if (message?.target === 'offscreen' && message?.type === 'DOWNLOAD') {
        const ok = download(message);
        sendResponse({ status: ok ? 'ok' : 'error' });
        return;
    }

    // Фото от страницы (base64) — отдать ожидающему пулу.
    if (message?.target === 'offscreen' && message?.type === 'PHOTO_PART') {
        let payload;
        try {
            payload = message.photo?.bytesB64
                ? { arrayBuffer: fromBase64(message.photo.bytesB64), fileName: message.photo.fileName }
                : { error: 'EMPTY_BODY: пустая партия' };
        } catch (error) {
            payload = { error: `DECODE: ${error.message}` };
        }
        deliver(message.photoId, payload);
        sendResponse({ status: 'ok' });
        return;
    }

    // Страница сообщает, что часть фото скачать не удалось.
    if (message?.target === 'offscreen' && message?.type === 'PHOTO_FAILED') {
        for (const photoId of message.photoIds || []) {
            deliver(photoId, { error: message.error || 'NETWORK: страница не смогла скачать фото' });
        }
        sendResponse({ status: 'ok' });
        return;
    }

    // Отмена от фона: снимаем ожидание фото и останавливаем циклы.
    // Ответ уходит сразу — ждать фактической остановки незачем: состояние
    // в фоне уже переведено в «отменено».
    if (message?.target === 'offscreen' && message?.type === 'CANCEL') {
        cancelRequested = true;
        // Ожидающие партии фото должны проснуться: иначе pack() провисит
        // две минуты на waitForPhoto, хотя отменять уже нечего.
        for (const photoId of [...photoWaiters.keys()]) deliver(photoId, { error: 'CANCELLED: операция отменена' });
        sendResponse({ status: 'ok' });
        return;
    }

    if (message?.target !== 'offscreen' || message?.type !== 'PACK') return;
    logJobId = message.jobId;
    // Новый запуск снимает прошлую отмену: метка относится к одному прогону.
    cancelRequested = false;
    pack(message.jobId, message)
        .then(sendResponse)
        .catch((error) => {
            // Отмена — не сбой: разбирать её как «упаковка провалена» значит
            // перебить в попапе сообщение «Операция отменена».
            if (error?.cancelled) {
                log('info', 'Упаковка остановлена по отмене.');
                sendResponse({ status: 'cancelled' });
                return;
            }
            console.error('ByeByeVK(offscreen): упаковка провалена', error);
            const text = String(error.message || error);
            log('error', `Упаковка провалена: ${text}`);
            // Без этого сообщения SW навсегда остаётся в фазе «упаковка».
            chrome.runtime.sendMessage({ target: 'background', type: 'PACK_FAILED', jobId: message.jobId, error: text }).catch(() => {});
            sendResponse({ status: 'error', error: text });
        });
    return true;
});

// Blob URL живёт только в этом документе, поэтому скачивание инициируется
// отсюда через <a download>; SW лишь даёт старт и ждёт сигнала завершения.
function download({ blobUrl, filename }) {
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
        chrome.runtime.sendMessage({
            target: 'background',
            type: 'DOWNLOAD_TRIGGERED',
            filename
        }).catch(() => {});
    }, 60_000); // запас времени на старт загрузки в Chrome
    return true;
}

// Формат один — ZIP-архив с фото выбранного источника.
async function pack(jobId, { sources = [], format = 'zip', audios = null } = {}) {
    // Список музыки: файлы не качаются, архив не нужен — отдаём один текстовый
    // файл в выбранном формате. Скачивание идёт тем же путём (<a download> +
    // blob URL), что и архив: chrome.downloads в offscreen недоступен.
    if (format !== 'zip') return packAudioList(jobId, audios || [], format);
    // Всё в try/finally: при исключении на любом шаге SW должен узнать об этом,
    // иначе прогресс-бар остаётся навсегда в фазе «упаковка».
    let heartbeat = null;
    try {
    const photos = await loadPhotos();
    if (!photos.length) throw new Error('Нет фотографий для упаковки.');

    // Версия — из манифеста, а не константой: иначе лог врёт после каждого бампа.
    // Есть она не во всех версиях браузера, поэтому падать из-за строки лога нельзя.
    let version = '?';
    try {
        version = chrome.runtime.getManifest?.().version || version;
    } catch { /* лог, а не логика: без версии продолжаем */ }
    log('info', `[offscreen v${version}] Упаковка: фото ${photos.length}, источники ${sources.join(', ') || '—'}, потоков ${DOWNLOAD_CONCURRENCY}`);
    const startedAt = Date.now();

    chrome.runtime.sendMessage({
        target: 'background',
        type: 'PACK_PROGRESS',
        jobId,
        packed: 0,
        total: photos.length
    }).catch(() => {});

    const zipWriter = new ZipWriter(new BlobWriter('application/zip'), {
        zip64: true // включаем заранее: размеры заранее неизвестны, а архив легко превысит 4 ГБ
    });

    const usedNames = new Map();
    const failed = [];
    let packed = 0;

    // zip.js пишет поток в единственный BlobWriter: записи в него нельзя
    // чередовать из нескольких промисов. Поэтому загрузки собираются в
    // сеть-пул (параллельно), а запись в архив идёт строго по очереди
    // (сжатие не тратится: level 0 / STORE).
    const sourcesDir = [...new Set(sources)].map((key) => SOURCE_FOLDER[key] || key).join(', ');
    heartbeat = setInterval(() => {
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        log('info', `Загружено ${packed}/${photos.length}, ошибок ${failed.length}, ${seconds} с`);
        if (!packed && !failed.length && seconds === 120) {
            log('error', 'За 2 минуты не скачалось ни одного фото и не было ни одной ошибки — загрузка висит. Смотрите Network/консоль offscreen.');
        }
    }, 60_000);

    // Файлы уже лежат ArrayBuffer'ами, поэтому архив пишется сразу в одном
    // проходе: раньше zipWriter.add звался из нескольких промисов разом, и
    // его внутренний поток читался undefined.pipeThrough.
    // Конвейер: страница качает партиями и шлёт PHOTO_PART сюда; offscreen
    // отвечает NEED_PHOTOS, когда буфер опустел. Пока offscreen пишет архив,
    // следующая партия уже грузится — простаивать некому.
    // Скачивание — прямо из offscreen: у него есть host_permissions на CDN
    // (проверено: 77 КБ получено напрямую). Страница не нужна: синхронный XHR
    // с responseType там запрещён, а CORS для content script всё равно действует.
    const entries = new Array(photos.length);
    let done = 0;
    await runPool(photos, DOWNLOAD_CONCURRENCY, async (photo, index) => {
        // Отмена между фото: текущий fetch доигрывается, следующий не стартует.
        cancelCheckpoint();
        const entry = { arrayBuffer: null, id: photo.id, url: photo.url, error: null };
        let lastError = null;
        for (let attempt = 0; attempt < 3 && !entry.arrayBuffer; attempt += 1) {
            try {
                const response = await fetch(photo.url, { credentials: 'omit' });
                if (!response.ok) throw new Error(`HTTP_${response.status}`);
                const buffer = await response.arrayBuffer();
                if (!buffer.byteLength) throw new Error('EMPTY_BODY: CDN вернул пустой ответ');
                entry.arrayBuffer = buffer;
            } catch (error) {
                lastError = String(error.message || error);
                await sleep(500 * (attempt + 1));
            }
        }
        if (!entry.arrayBuffer) {
            entry.error = lastError;
            failed.push({ id: photo.id, url: photo.url, error: lastError });
            if (failed.length <= 5) log('error', `Фото ${photo.id}: ${lastError}`);
        }
        entries[index] = entry;
        done += 1;
        if (done % 25 === 0 || done === photos.length) log('info', `Скачано ${done}/${photos.length}, ошибок ${failed.length}`);
    });

    // Ни одно фото не пришло: закрывать пустой BlobWriter бессмысленно, и в
    // прогоне 23.11.2026 это роняло его на pipeThrough. Пользователю нужна
    // причина, а не «пустой архив».
    if (entries.every((entry) => !entry.arrayBuffer)) {
        const reasons = [...new Set(entries.map((entry) => String(entry.error).split(':')[0]))];
        throw new Error(`ни одно фото не скачалось (${reasons.join(', ')}). `
            + 'Откройте вкладку VK и повторите: файлы качает она, а не расширение.');
    }

    for (const [index, entry] of entries.entries()) {
        // Запись в архив неделима, а между файлами отмену ловим: иначе после
        // нажатия «Отмена» пришлось бы ждать всего архива.
        cancelCheckpoint();
        if (entry.arrayBuffer) {
            // Имя зависит от реального типа файла — он уже известен.
            const name = uniqueName(photos[index], entry.arrayBuffer, usedNames, sourcesDir);
            await zipWriter.add(name, new Uint8ArrayReader(new Uint8Array(entry.arrayBuffer)), { level: 0 });
        } else {
        }
        packed += 1;
        reportProgress(packed, photos.length, jobId);
    }
    if (packed !== photos.length) {
        throw new Error(`Упаковано ${packed} из ${photos.length}: поток записей нарушен.`);
    }

    // Манифест с неудачами: пользователь увидит, что не догрузилось.
    if (failed.length) {
        await zipWriter.add('_failures.json', new TextReader(JSON.stringify({ failed, total: photos.length }, null, 2)), { level: 0 });
    }

    const blob = await zipWriter.close();
    const gb = (blob.size / 1024 / 1024 / 1024).toFixed(2);
    log('info', `Архив собран: ${gb} ГБ, фото ${packed - failed.length}, ошибок ${failed.length}, ${Math.round((Date.now() - startedAt) / 1000)} с`);
    const blobUrl = URL.createObjectURL(blob);
    const filename = `byebyevk-${new Date().toISOString().slice(0, 10)}.zip`;

    const result = {
        type: 'PACK_COMPLETE',
        jobId,
        blobUrl,
        filename,
        photoCount: photos.length - failed.length,
        failedCount: failed.length
    };

    // sendResponse уже занят возвратом статуса; результат передаём отдельным сообщением.
    chrome.runtime.sendMessage({ target: 'background', ...result }).catch(() => {});
    return { status: 'ok', photoCount: result.photoCount, failedCount: result.failedCount };
    } finally {
        clearInterval(heartbeat);
    }
}

function reportProgress(packed, total, jobId) {
    if (packed % 25 !== 0 && packed !== total) return;
    chrome.runtime.sendMessage({
        target: 'background',
        type: 'PACK_PROGRESS',
        jobId,
        packed,
        total
    }).catch(() => {});
}

// Только список треков: один файл, ни одного запроса к CDN. Строки собирает
// vk_parse.js — там же лежит карта полей кортежа, чтобы разбор и выгрузка не
// разъезжались. Форматов четыре (CSV, TXT, JSON, M3U8) и различаются они
// ровно именем сериализатора, MIME-типом и расширением.
async function packAudioList(jobId, audios, format) {
    const P = globalThis.ByeByeVKParse;
    const info = P?.AUDIO_FORMAT_INFO?.[format] || P.AUDIO_FORMAT_INFO.csv;
    log('info', `Список музыки: треков ${audios.length}, формат ${format}, файлы не скачиваются`);
    if (!audios.length) throw new Error('Список музыки пуст — собирать нечего.');

    const text = P.audiosToText(audios, format, {
        exportedAt: new Date().toISOString(),
        playlistName: 'VK Music'
    });
    // M3U8 без единой ссылки — пустой файл: плеер его просто не откроет, а
    // пользователь не поймёт, почему. Честнее сказать это прямо, чем отдать
    // плейлист с одними комментариями.
    let written = audios.length;
    if (format === 'm3u8') {
        written = Math.floor(text.split('\n').filter((line) => /^https?:\/\//i.test(line)).length);
        if (!written) throw new Error('В ответе VK не нашлось ни одной ссылки на файл — M3U8 собрать нельзя. Выберите CSV или TXT.');
    }

    const blob = new Blob([text], { type: info.mime });
    const filename = `byebyevk-music-${new Date().toISOString().slice(0, 10)}.${info.ext}`;

    chrome.runtime.sendMessage({
        target: 'background',
        type: 'PACK_COMPLETE',
        jobId,
        blobUrl: URL.createObjectURL(blob),
        filename,
        photoCount: audios.length,
        failedCount: audios.length - written
    }).catch(() => {});
    return { status: 'ok', photoCount: audios.length, failedCount: audios.length - written };
}

// Простой пул с ограничением параллельности — 20k запросов разом положат и
// браузер, и VK.
async function runPool(items, limit, worker) {
    let index = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (index < items.length) {
            const position = index++;
            await worker(items[position], position);
        }
    });
    await Promise.all(runners);
}

// Расширение по имени файла: content script называет его по content-type
// ответа, у ArrayBuffer своего типа уже нет.
function photoExt(photo) {
    const fromName = String(photo.fileName || '').match(/\.([a-z0-9]+)$/i);
    if (fromName) return fromName[1].toLowerCase();
    const fromUrl = String(photo.url || '').match(/\.(jpe?g|png|gif|webp|avif|heic)(?:$|\?)/i);
    return fromUrl ? fromUrl[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

function uniqueName(photo, arrayBuffer, used, sourcesDir) {
    const album = sanitize([sourcesDir, photo.album].filter(Boolean).join('/') || 'Фото');
    const owner = sanitize(photo.ownerName || String(photo.ownerId || 'vk'));
    // id вида "-639313668_457239017": в имя файла идёт только номер фото.
    const base = sanitize(String(photo.id).split('_').pop());
    const stem = `${owner}/${album}/${base}`;
    let name = `${stem}.${photoExt(photo)}`;

    const count = used.get(name) || 0;
    used.set(name, count + 1);
    if (count > 0) name = `${stem}-${count}.${photoExt(photo)}`;
    return name;
}

function sanitize(value) {
    return String(value)
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'unknown';
}

function loadPhotos() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(DB_STORE)) {
                db.createObjectStore(DB_STORE, { keyPath: 'id' });
            }
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction(DB_STORE, 'readonly');
            const getAll = tx.objectStore(DB_STORE).getAll();
            getAll.onsuccess = () => {
                db.close();
                resolve(getAll.result || []);
            };
            getAll.onerror = () => {
                db.close();
                reject(getAll.error);
            };
        };
    });
}
