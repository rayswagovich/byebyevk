// background.js — сервисный воркер ByeByeVK.
//
// Роль: тонкий диспетчер. SW в MV3 убивается через ~30 с простоя и никогда
// не живёт дольше 5 минут на одном обработчике, поэтому состояние живёт в
// chrome.storage.session, фото — в IndexedDB, а тяжёлая сборка ZIP —
// в offscreen-документе.

const OFFSCREEN_PATH = 'offscreen.html';
const DB_NAME = 'byebyevk';
const DB_STORE = 'photos';
const SESSION_KEY = 'exportState';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message, sender)
        .then(sendResponse)
        .catch((error) => {
            console.error('ByeByeVK: ошибка обработки сообщения', message?.type, error);
            sendResponse({ status: 'error', error: String(error.message || error) });
        });
    return true; // канал остаётся открытым до завершения асинхронного ответа
});

async function handleMessage(message, sender) {
    switch (message?.type) {
        case 'REQUEST_START':
            return requestStart(message);

        case 'EXPORT_STARTED':
            return onExportStarted({ ...message, tabId: sender?.tab?.id ?? message.tabId });

        case 'EXPORT_PROGRESS':
            return onProgress(message);

        case 'EXPORT_BATCH':
            return onBatch(message);

        case 'EXPORT_AUDIOS':
            return onAudios(message);

        case 'EXPORT_EXPECTED':
            return onExpected(message);

        case 'EXPORT_COLLECTED':
            return onCollected(message);

        case 'EXPORT_ERROR':
            return onError(message);

        case 'PROBE_INSTALL':
            return onProbeInstall(message);

        case 'PROBE_CALLS':
            return onProbe(message);

        case 'PACK_PROGRESS':
            return onPackProgress(message);

        case 'PACK_COMPLETE':
            return onPackComplete(message);

        case 'PACK_FAILED':
            return onPackFailed(message);

        case 'DOWNLOAD_TRIGGERED':
            return onDownloadTriggered(message);

        case 'NEED_PHOTOS':
            return onNeedPhotos(message);

        case 'LOG':
            return onLog(message);

        case 'GET_STATE':
            return { state: await getState(), log: await getLog() };

        // Исследование музыки: ловим audio-запросы страницы и форму ответа.
        // Ничего не выгружает и не хранит вне сессии браузера.
        case 'AUDIO_PROBE_START':
            return audioProbeStart();

        case 'AUDIO_PROBE_POLL':
            return audioProbePoll();

        default:
            return { status: 'ignored' };
    }
}

// --- Управление состоянием ---
// storage.session переживает перезапуск SW в пределах сессии браузера.
async function getState() {
    const stored = await chrome.storage.session.get(SESSION_KEY);
    return stored[SESSION_KEY] || null;
}

async function setState(patch) {
    const current = (await getState()) || {};
    const next = { ...current, ...patch };
    await chrome.storage.session.set({ [SESSION_KEY]: next });
    broadcast({ type: 'STATE_CHANGED', state: next });
    return next;
}

function broadcast(message) {
    // Попап может быть закрыт — lastError тогда ожидаем и не интересен.
    chrome.runtime.sendMessage(message).catch(() => {});
}

// --- Журнал ---
// Живёт в storage.session рядом с состоянием, чтобы popup, открытый заново
// посреди экспорта, показал уже накопленные сообщения.
const LOG_KEY = 'exportLog';
const LOG_LIMIT = 200;
// Список треков за текущий запуск: в storage.session рядом с журналом.
const AUDIO_KEY = 'audioList';
// Перехват запросов страницы: сколько уникальных адресов держим и сколько
// секунд слушаем. Хватает одного открытия раздела «Фото», чтобы VK выдал
// свой список альбомов; большее только засоряет storage.session.
const PROBE_LIMIT = 60;
const PROBE_MS = 45_000;

async function getLog() {
    const stored = await chrome.storage.session.get(LOG_KEY);
    return stored[LOG_KEY] || [];
}

async function onLog({ jobId, level, text }) {
    const entries = await getLog();
    // Новый запуск начинается с чистого журнала.
    const fresh = entries.length && jobId && entries[0].jobId !== jobId ? [] : entries;
    fresh.push({ jobId, level: level || 'info', text: String(text), at: Date.now() });
    const trimmed = fresh.slice(-LOG_LIMIT);
    await chrome.storage.session.set({ [LOG_KEY]: trimmed });
    broadcast({ type: 'LOG_APPENDED', entry: trimmed[trimmed.length - 1] });
    return { status: 'ok' };
}

// --- Старт ---
// Источники выбирает попап: три кнопки фото (каждая — ZIP своего источника)
// и одна кнопка музыки — там собирается список треков, а не файлы.
const ALL_SOURCES = ['profile', 'saved', 'albums', 'music'];
const SOURCE_NAME = { profile: 'Фото профиля', saved: 'Сохранённые фото', albums: 'Альбомы', music: 'Музыка (список)' };
const FORMATS = ['zip', 'csv'];
// Источники, которые дают файлы: только их результаты попадают в архив.
const PHOTO_SOURCES = ['profile', 'saved', 'albums'];

async function requestStart({ sources, format } = {}) {
    const state = await getState();
    if (state && ['starting', 'collecting', 'packing'].includes(state.phase)) {
        // Застрявший запуск (вкладка закрыта, страница не ответила) не должен
        // блокировать новые попытки: старше 15 минут — считаем брошенным.
        const stale = Date.now() - (state.startedAt || 0) > 15 * 60_000;
        if (!stale) return { status: 'error', error: 'Экспорт уже выполняется.' };
    }

    // Попап — недоверенный ввод: чистим до известных значений, а не пробрасываем как есть.
    const wanted = (Array.isArray(sources) ? sources : []).filter((key) => ALL_SOURCES.includes(key));
    const chosen = wanted.length ? [...new Set(wanted)] : ALL_SOURCES;
    // Формат определяет цель запуска: csv — только список музыки, zip — файлы.
    const onlyMusic = chosen.every((key) => key === 'music');
    const fmt = FORMATS.includes(format) && (format === 'csv' || !onlyMusic) ? format : (onlyMusic ? 'csv' : 'zip');
    const packFormat = fmt;

    // Открытая страница сама говорит, какой список нужен: /album<owner>_<id>
    // перекрывает кнопку, а страницу «Сохранённые» (альбом 000) по URL не
    // отличить от фото профиля — её берём, только если нажата кнопка saved.
    const tab = await getActiveVkTab(chosen.includes('saved'));
    if (!tab) {
        return { status: 'error', error: chosen.includes('saved')
            ? 'Откройте вкладку vk.ru или vk.com.'
            : 'Откройте страницу профиля vk.ru, а не отдельное фото или альбом «Сохранённые».' };
    }

    await chrome.storage.session.remove(LOG_KEY);
    await setState({
        logJobId: `start-${Date.now()}`,
        jobId: null,
        phase: 'starting',
        collected: 0,
        total: null,
        album: null,
        error: null,
        sources: chosen,
        format: fmt,
        packFormat,
        // У музыкального запуска нет фото: без этого сброса архив прошлого
        // прогона попал бы в новый CSV.
        musicOnly: onlyMusic,
        exportTabId: tab.id,
        // Снимок запросов страницы с прошлого запуска. Список альбомов VK
        // отдаёт клиентским запросом, поэтому его адрес нужен в журнале:
        // угадывать act= бесполезно (урок al_albums.php).
        probeCalls: [],
        probeUntil: null,
        probeUsed: false,
        probeHits: [],
        failedCount: null,
        photoCount: null,
        startedAt: Date.now(),
        finishedAt: null,
        filename: null
    });

    try {
        // content_scripts объявлен в manifest, но после установки/перезагрузки
        // расширения уже открытая вкладка его не получит — досылаем вручную.
        const { reloaded } = await ensureContentScript(tab.id);
        // После перезагрузки скрипт приезжает только к document_idle, и до
        // этого ответить некому. Разово инжектировать нельзя: манифестный
        // тогда будет остановлен гардом и не запустит сбор после навигации.
        if (reloaded) await waitForContentScript(tab.id);
        // Ответ может не прийти вовсе (скрипт вкладки не ответил) — тогда
        // сообщение повисло бы навсегда, а пользователь ждал бы молчаливо.
        const response = await withTimeout(chrome.tabs.sendMessage(tab.id, {
            type: 'START_EXPORT',
            sources: chosen,
            format: fmt
        }), 15_000, 'страница не ответила на запуск');
        // Страница отвечает сразу и собирает следом: терминальные ошибки
        // (нет доступа, капча) приходят отдельным EXPORT_ERROR.
        if (response?.status !== 'started') {
            const error = response?.error || 'страница не ответила на запуск';
            await setState({ phase: 'error', error });
            return { status: 'error', error };
        }
        return { status: 'started', tabId: tab.id };
    } catch (error) {
        // Реальная причина иначе теряется: «перезагрузите вкладку» не отличает
        // выключенный скрипт от молчащего ответа.
        await setState({ phase: 'error', error: String(error.message || error) });
        return { status: 'error', error: 'Не удалось связаться со страницей: ' + String(error.message || error) + '. Перезагрузите вкладку VK и повторите.' };
    }
}

async function tabExists(tabId) {
    try {
        await chrome.tabs.get(tabId);
        return true;
    } catch (error) {
        return false; // вкладку закрыли — это не ошибка, просто повод поискать другую
    }
}

function withTimeout(promise, ms, message) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
    ]);
}

async function getActiveVkTab(directAlbum) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return null;
    if (!/^https:\/\/vk\.(ru|com)\//.test(tab.url)) return null;
    if (!directAlbum && /^https:\/\/vk\.(ru|com)\/(?:photo\d+|album-?\d+_0+)(?:[/?]|$)/.test(tab.url)) {
        return null;
    }
    return tab;
}

// Отпечаток content_script.js. Должен совпадать с BUILD в нём: вкладка,
// открытая до перезагрузки расширения, отвечает на PING старой копией, и без
// сверки работают старые правила сбора — молча.
const EXPECTED_BUILD = 10;

// Ждёт, пока обновлённая вкладка отдаст PING нужной сборки.
async function waitForContentScript(tabId) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
            const pong = await withTimeout(
                chrome.tabs.sendMessage(tabId, { type: 'PING' }, { frameId: 0 }),
                3_000,
                'ping timeout'
            );
            if (pong?.build === EXPECTED_BUILD) return;
        } catch { /* вкладка ещё грузится */ }
    }
    throw new Error('вкладка не загрузила новый скрипт за 30 с');
}

// Возвращает { reloaded } — при true вызывающий обязан подождать вкладку.
async function ensureContentScript(tabId) {
    try {
        // PING уходит и в уже живую копию; без ответа инжектируем заново —
        // гард __byeByeVKLoaded не даст странице получить вторую копию.
        const pong = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'PING' }, { frameId: 0 }), 5_000, 'ping timeout');
        if (pong && pong.build === EXPECTED_BUILD) return { reloaded: false };
        if (pong) {
            // Переинъекция бесполезна: гард остановит копию до первого await,
            // а очистить гард снаружи нельзя — мир ISOLATED чужой. Обновляем
            // страницу: при document_idle скрипт приедет из manifest, уже новый.
            const state = await getState().catch(() => null);
            await onLog({
                jobId: state?.logJobId,
                level: 'info',
                text: `Скрипт на вкладке устарел (сборка ${pong.build ?? '?'}, нужна ${EXPECTED_BUILD}) — обновляю страницу.`
            }).catch(() => {});
            await chrome.tabs.reload(tabId);
            return { reloaded: true };
        }
    } catch (error) {
        // Никто не слушает — инжектируем. Ошибку не глотаем: без неё не видно,
        // что скрипт просто не загрузился (например, устаревшее расширение).
        const state = await getState().catch(() => null);
        await onLog({
            jobId: state?.logJobId,
            level: 'info',
            text: `Скрипт на вкладке не ответил (${error.message || error}) — внедряю заново.`
        }).catch(() => {});
    }
    // Инжектируем в обычный ISOLATED-мир: там работает и синхронный XHR
    // (скачивание фото), и IndexedDB расширения, и никакой CORS — за счёт
    // host_permissions. MAIN-мир не нужен и для связности опасен: гарды
    // `__byeByeVKLoaded` у миров разные, и две копии слушали бы одни сообщения.
    await chrome.scripting.executeScript({
        target: { tabId },
        files: ['vk_parse.js', 'content_script.js']
    });
    return { reloaded: false };
}

// offscreen качает фото не сам (CORS), а просит их у страницы. Роль SW здесь
// минимальна: найти живую вкладку VK и переслать просьбу. Ответ ждать нельзя —
// страница отвечает только после того, как скачает партию, а обработчик SW
// должен вернуться сразу, иначе offscreen не получит подтверждение.
async function onNeedPhotos({ jobId, photoIds, photos }) {
    if (!Array.isArray(photoIds) || !photoIds.length) return { status: 'accepted' };

    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'error', error: 'stale' };

    // Качает только та вкладка, где шёл сбор: у пользователя может быть
    // открыто несколько VK, и «активная» ничего не знает про этот jobId —
    // её NEED_PHOTOS никто не услышит, а offscreen будет ждать впустую.
    let tabId = state.exportTabId;
    if (tabId == null || !(await tabExists(tabId))) {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = active && /^https:\/\/vk\.(ru|com)\//.test(active.url || '') ? active.id : null;
    }
    if (tabId == null) return { status: 'error', error: 'Вкладка VK закрыта — скачивание фото остановлено.' };

    chrome.tabs.sendMessage(tabId, { type: 'NEED_PHOTOS', jobId, photoIds, photos }).catch(async (error) => {
        await onLog({ jobId, level: 'error', text: `NEED_PHOTOS не дошёл до страницы: ${error.message || error}` }).catch(() => {});
    });
    return { status: 'accepted' };
}

// --- Исследование музыки (список треков, без аудиофайлов) ---
// Задача: узнать, каким запросом текущий web-клиент VK получает свой список
// аудио и в каком порядке лежат поля в кортеже трека. В открытых источниках
// это не проверяется: галереи для скачивания аудио VK не поддерживают, а
// коды, которые читают чужой токен, запрещены принципом проекта. Поэтому
// перехват идёт в MAIN-мире страницы (CSP VK режет инлайн-скрипты, а
// executeScript проверки CSP не проходит), а наружу отдаётся только
// описание формы: имена ключей и типы, без значений и без id.
const AUDIO_PROBE_MS = 90_000;
const AUDIO_PROBE_KEY = 'audioProbe';
const AUDIO_PROBE_LIMIT = 40;

async function audioProbeStart() {
    const tab = await getActiveVkTab(true);
    if (!tab) return { status: 'error', error: 'Откройте вкладку vk.ru (страницу с музыкой или профиль) и повторите.' };

    const until = Date.now() + AUDIO_PROBE_MS;
    await chrome.storage.session.set({ [AUDIO_PROBE_KEY]: { tabId: tab.id, until, seen: [], notes: [] } });
    await onLog({ jobId: 'audio', level: 'info', text: `Проверка музыки: слушаю аудио-запросы вкладки ${AUDIO_PROBE_MS / 1000} с.` }).catch(() => {});

    const installed = await audioProbeInstall(tab.id);
    await onLog({
        jobId: 'audio',
        level: installed.ok ? 'info' : 'error',
        text: installed.ok
            ? 'Перехват установлен. Откройте раздел «Музыка» (или страницу с треками) и полистайте список — журнал покажет, что VK спросил.'
            : `Перехват не установился: ${installed.error}`
    }).catch(() => {});
    return { status: 'ok', installed: installed.ok };
}

// Ставит в MAIN-мире обёртки на fetch/XHR. У этой сессии своя задача: адреса
// audio-запросов и форма ответа (её печатает попап). Перехват альбомов выше
// остаётся нетронутым — там важен только адрес и своя веха в состоянии.
async function audioProbeInstall(tabId) {
    try {
        await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
                const store = (window.__byeByeVKAudio || (window.__byeByeVKAudio = { calls: [], notes: [] }));
                const NATIVE = window.__byeByeNativeFetch || window.fetch;
                window.__byeByeNativeFetch = NATIVE;
                if (window.__byeByeAudioInstalled) return true;
                window.__byeByeAudioInstalled = true;

                const isAudio = (url) => /al_audio\.php|audio|playlist/i.test(String(url));
                // Запросы vk.com уходят форме ответа как есть, но tokens здесь
                // не место: клиентский access_token страница получает сама, и
                // класть его в журнал расширения нельзя ни под каким видом.
                // Маскируем здесь, в MAIN-мире, — наружу уходит уже чистое.
                // Захват-группа вместо строки замены: короткая форма '$1***'
                // в сериализованной функции обрезает имя параметра.
                const mask = (text) => String(text == null ? '' : text)
                    .replace(/vk1\.[A-Za-z0-9._-]+/g, 'vk1.***')
                    .replace(/(access_token=)[^&\s]+/gi, (_, name) => name + '***')
                    .replace(/(section_id=)[^&\s]+/gi, (_, name) => name + '***')
                    .replace(/(audio_ids=)[^&\s]+/gi, (_, name) => name + '***');
                const keep = (entry) => {
                    if (store.calls.length > 60) return;
                    const clean = { method: entry.method, url: mask(entry.url).slice(0, 200), body: entry.body ? mask(entry.body).slice(0, 200) : null };
                    const key = `${clean.method} ${clean.url} ${clean.body || ''}`;
                    if (store.calls.some((c) => c.key === key)) return;
                    store.calls.push({ ...clean, key });
                };
                const note = (text) => {
                    if (store.notes.length > 20) return;
                    if (store.notes.includes(text)) return;
                    store.notes.push(text);
                };

                // Форма, а не содержимое: имена ключей и типы. Значения треков
                // не нужны, чтобы понять структуру, зато их потерю потом не
                // восстановить — поэтому здесь всё режется до описания.
                // Обёртка fetch копирует тело ответа через clone(), поэтому
                // страница вмешательства не замечает.
                const shape = (value, depth = 0) => {
                    if (value === null) return 'null';
                    if (Array.isArray(value)) {
                        const head = depth > 3 ? '…' : value.slice(0, 3).map((item) => shape(item, depth + 1));
                        return `[${value.length}: ${head.join(', ')}${value.length > 3 ? ', …' : ''}]`;
                    }
                    const type = typeof value;
                    if (type !== 'object') return type === 'string' ? 'str' : type;
                    const keys = Object.keys(value);
                    if (!keys.length) return '{}';
                    // Массивоподобные объекты VK (например request_params) отдают
                    // ключи «0», «1», … — печатаем их как массив: раньше форма
                    // падала здесь с «inner.join is not a function».
                    const indexed = keys.length > 2 && keys.every((key, index) => key === String(index));
                    const parts = keys.slice(0, 24).map((key) => indexed ? shape(value[key], depth + 1) : `${key}: ${shape(value[key], depth + 1)}`);
                    const body = parts.join(', ') + (keys.length > 24 ? ', …' : '');
                    return indexed ? `{${keys.length}: ${body}}` : `{${body}}`;
                };

                // Ответ al_audio.php — JSON, иногда с префиксом for(;;);.
                // Не-JSON (HTML капчи, редирект) отдаём первыми символами:
                // по ним видно, что вместо данных пришла страница.
                const describe = (text) => {
                    const start = text.indexOf('{');
                    if (start === -1) return `не JSON, ${text.length} симв.: ${mask(text).slice(0, 60).replace(/\s+/g, ' ')}`;
                    try {
                        const data = JSON.parse(text.slice(start));
                        const payload = data && data.payload;
                        if (!Array.isArray(payload)) {
                            // web.api.vk.ru отвечает {response:…} или {error:…}:
                            // по этим именам видно, был ли вызов удачным.
                            const root = Object.keys(data || {}).join(', ') || 'без ключей';
                            const shapeText = shape(data);
                            if (data && data.error) return `API error ${data.error.error_code}: ${String(data.error.error_msg || '').slice(0, 80)}`;
                            return `корень {${root}}: ${shapeText}`;
                        }
                        // У al_audio.php payload[0] — номер страницы (число), а не
                        // код ошибки, как у al_photos.php: это разные эндпоинты.
                        const head = payload[0];
                        const tail = payload[1];
                        return `payload[0]=${shape(head, 1)}; payload[1]=${shape(tail, 1)}`;
                    } catch (error) {
                        return `JSON не разобрался: ${error.message}`;
                    }
                };

                window.fetch = function (input, init) {
                    const url = typeof input === 'string' ? input : String((input && input.url) || '');
                    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                    const body = (init && typeof init.body === 'string') ? init.body.slice(0, 400) : null;
                    const promise = NATIVE.apply(this, arguments);
                    if (!isAudio(url)) return promise;
                    keep({ method, url, body });
                    return promise.then((response) => {
                        try {
                            response.clone().text().then((text) => note(`${method} ${mask(url).slice(0, 120)} → ${describe(text)}`)).catch(() => note(`${method} ${mask(url).slice(0, 120)} → тело не прочиталось`));
                        } catch (e) { /* страница не должна ломаться из-за нас */ }
                        return response;
                    });
                };

                const nativeXhr = window.XMLHttpRequest;
                if (typeof nativeXhr === 'function') {
                    const open = nativeXhr.prototype.open;
                    const send = nativeXhr.prototype.send;
                    nativeXhr.prototype.open = function (method, url) {
                        try { this.__byeByeAudioUrl = String(url); } catch (e) { /* см. выше */ }
                        return open.apply(this, arguments);
                    };
                    nativeXhr.prototype.send = function (body) {
                        try {
                            const url = this.__byeByeAudioUrl || '';
                            if (isAudio(url)) {
                                keep({ method: 'XHR', url, body: typeof body === 'string' ? body : null });
                                this.addEventListener('load', () => {
                                    try {
                                        const text = this.responseType === '' || this.responseType === 'text' ? String(this.responseText || '') : '';
                                        note(`XHR ${mask(url).slice(0, 120)} → ${text ? describe(text) : 'не текстовый ответ: ' + this.responseType}`);
                                    } catch (e) { /* см. выше */ }
                                });
                            }
                        } catch (e) { /* см. выше */ }
                        return send.apply(this, arguments);
                    };
                }
                return true;
            }
        });
        return { ok: true };
    } catch (error) {
        return { ok: false, error: String(error.message || error) };
    }
}

// Собирает перехваченное: новые запросы по адресу, описания формы ответа —
// целиком (их всегда единицы). Токены и section_id вырезаются ещё в MAIN-мире
// (см. mask в audioProbeInstall), сюда они не доходят.
async function audioProbePoll() {
    const stored = await chrome.storage.session.get(AUDIO_PROBE_KEY);
    const session = stored[AUDIO_PROBE_KEY];
    if (!session) return { status: 'error', error: 'Проверка не запущена.' };
    if (Date.now() > session.until) {
        return { status: 'expired', calls: session.seen, notes: session.notes };
    }
    try {
        const [result] = await chrome.scripting.executeScript({
            target: { tabId: session.tabId },
            world: 'MAIN',
            func: () => (window.__byeByeVKAudio
                ? { calls: window.__byeByeVKAudio.calls.map(({ method, url, body }) => ({ method, url, body })), notes: window.__byeByeVKAudio.notes.slice() }
                : { calls: [], notes: [] })
        });
        const seen = new Set(session.seen);
        const fresh = (result?.result?.calls || []).filter((call) => !seen.has(`${call.method} ${call.url} ${call.body || ''}`));
        const notes = (result?.result?.notes || []).slice(0, 20);
        await chrome.storage.session.set({
            [AUDIO_PROBE_KEY]: { ...session, seen: [...seen, ...fresh.map((c) => `${c.method} ${c.url} ${c.body || ''}`)].slice(0, AUDIO_PROBE_LIMIT * 3) }
        });
        return { status: 'ok', calls: fresh, notes, remaining: session.until - Date.now() };
    } catch (error) {
        return { status: 'error', error: String(error.message || error) };
    }
}

// --- Сбор ---
async function onExportStarted({ jobId, owner, ownerName, tabId }) {
    // musicOnly/format задал requestStart: их нельзя терять при слиянии
    // состояния, иначе следующий запуск фото пойдёт как музыка.
    const state = (await getState()) || {};
    await setState({
        jobId,
        tabId: tabId ?? null,
        phase: 'collecting',
        ownerId: owner?.ownerId ?? null,
        ownerName: ownerName || null,
        collected: 0,
        total: null,
        error: null,
        // Сессия перехвата: без вехи на PROBE_CALLS отвечает «closed» и
        // перехват не проработает ни секунды.
        probeUntil: Date.now() + PROBE_MS,
        probeUsed: false,
        probeCalls: [],
        // Формат и признак «только музыка» переносятся из requestStart.
        format: state.format || 'zip',
        musicOnly: Boolean(state.musicOnly),
        sources: state.sources || ALL_SOURCES
    });

    // Фото прошлого запуска не должны попасть в новый архив.
    await clearPhotoStore();
    // Список треков сбрасывается так же: иначе CSV смешал бы два запуска.
    await chrome.storage.session.remove(AUDIO_KEY);

    return { status: 'ok' };
}

async function jobTabId(jobId) {
    const state = await getState();
    if (!state || state.jobId !== jobId || !state.tabId) return null;
    return state.tabId;
}

// Ставит перехват fetch/XHR в MAIN-мире страницы. Выполняется здесь:
// контент-скрипт в ISOLATED-мире не видит chrome.scripting.
async function onProbeInstall({ jobId }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { installed: false, calls: [], error: 'старый запуск' };
    if (state.probeUntil == null) {
        await setState({ probeUntil: Date.now() + PROBE_MS, probeUsed: false });
    }
    const tabId = state.tabId || await jobTabId(jobId);
    if (tabId == null) return { installed: false, calls: [], error: 'неизвестна вкладка' };
    try {
        const [result] = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => {
                const keep = (window.__byeByeVKProbe || (window.__byeByeVKProbe = []));
                const isVk = (url) => /\.php|\/method\/|\/api\//.test(String(url));
                const push = (method, url) => {
                    if (keep.length >= 120) return;
                    const call = { method: String(method || 'GET').toUpperCase(), url: String(url).slice(0, 300) };
                    if (keep.some((c) => c.method === call.method && c.url === call.url)) return;
                    keep.push(call);
                };
                if (window.__byeByeProbeInstalled) return keep.slice();
                window.__byeByeProbeInstalled = true;
                if (!window.__byeByeNativeFetch) window.__byeByeNativeFetch = window.fetch;
                const nativeXhr = window.XMLHttpRequest;
                if (typeof nativeXhr === 'function') {
                    const open = nativeXhr.prototype.open;
                    nativeXhr.prototype.open = function (method, url) {
                        try { if (isVk(String(url))) push(method, url); } catch (e) { /* страница не должна ломаться */ }
                        return open.apply(this, arguments);
                    };
                }
                window.fetch = function (input, init) {
                    try {
                        const url = typeof input === 'string' ? input : String(input && input.url || '');
                        if (isVk(url)) push(init && init.method || input && input.method, url);
                    } catch (e) { /* см. выше */ }
                    return (window.__byeByeNativeFetch || window.fetch).apply(this, arguments);
                };
                return keep.slice();
            }
        });
        const calls = result?.result;
        return { installed: Array.isArray(calls), calls: Array.isArray(calls) ? calls : [] };
    } catch (error) {
        return { installed: false, calls: [], error: String(error.message || error) };
    }
}

// Вычитывает то, что MAIN-мир накопил, и отдаёт новое вместе с ответом:
// контент-скрипт хранит их локально до момента разбора альбомов.
async function probePoll({ jobId }) {
    const tabId = await jobTabId(jobId);
    if (tabId == null) return { installed: false, calls: [], error: 'неизвестна вкладка' };
    try {
        const [result] = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            func: () => Array.isArray(window.__byeByeVKProbe) ? window.__byeByeVKProbe.slice() : []
        });
        const calls = result?.result;
        return { installed: Array.isArray(calls), calls: Array.isArray(calls) ? calls : [] };
    } catch (error) {
        return { installed: false, calls: [], error: String(error.message || error) };
    }
}

async function onProgress({ jobId, album, offset, total, collected, warning }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };
    await setState({
        album: album || state.album,
        offset,
        total: total ?? state.total,
        collected: collected ?? state.collected,
        warning: warning || null
    });
    return { status: 'ok' };
}

async function onExpected({ jobId, total }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };
    // Прогресс-бар показывает оценку, пока сбор идёт; итог всё равно по факту.
    await setState({ total });
    return { status: 'ok' };
}

async function onBatch({ jobId, photos, album, source }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };

    await savePhotos(photos, album, { ...state, source });
    const next = await setState({ collected: state.collected + photos.length });
    return { status: 'ok', collected: next.collected };
}

// Список треков. Хранится в storage.session, а не в IndexedDB: строк у
// владельца тысячи, а не десятки тысяч, и файлы не качаются — только текст.
async function onAudios({ jobId, audios }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };
    if (!Array.isArray(audios) || !audios.length) return { status: 'ok' };

    const stored = await chrome.storage.session.get(AUDIO_KEY);
    const merged = dedupeAudios([...(stored[AUDIO_KEY] || []), ...audios]);
    await chrome.storage.session.set({ [AUDIO_KEY]: merged });
    const next = await setState({ collected: merged.length });
    return { status: 'ok', collected: next.collected };
}

function dedupeAudios(list) {
    const seen = new Set();
    const out = [];
    for (const audio of list) {
        if (!audio || !audio.id || seen.has(audio.id)) continue;
        seen.add(audio.id);
        out.push(audio);
    }
    return out;
}

// Копит адреса запросов, которые страница сделала сама. Нужен, когда
// альбомов не нашлось: по журналу видно, что VK реально вызывал, и
// следующий шаг — не догадка. Верхняя граница держится здесь, а не в
// mergeProbeCalls: переполнение должно сказать странице «хватит», иначе
// она шлёт оставшийся шум в никуда.
// Каждый тик вычитывает MAIN-мир и отвечает новыми адресами: контент-скрипт
// хранит их у себя — executeScript ему недоступен.
async function onProbe({ jobId }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };
    if (state.probeUntil == null || Date.now() > state.probeUntil) {
        return { status: 'closed', used: state.probeUsed, calls: [] };
    }
    if ((state.probeCalls || []).length >= PROBE_LIMIT) return { status: 'closed', used: true, calls: [] };
    const polled = await probePoll({ jobId });
    if (!polled.installed) return { status: 'closed', used: state.probeUsed, calls: [], error: polled.error };
    const before = (state.probeCalls || []).length;
    const all = mergeProbeCalls(state, polled.calls);
    const fresh = all.slice(before);
    if (fresh.length) await setState({ probeCalls: all });
    // Заголовок журнала — только при первом пакете: иначе 200 строк шума.
    if (fresh.length && !state.probeUsed) {
        await setState({ probeUsed: true });
        await onLog({
            jobId,
            level: 'info',
            text: `Запросы страницы (для списка альбомов): ${PROBE_LIMIT} строк за сбор, дальше молча.`
        });
    }
    return { status: 'ok', calls: fresh };
}

// Вызывается, если альбомы не нашлись. Заменяет обычную ошибку на адреса,
// которые VK реально запрашивал: пользователю нужно сделать один клик по
// ссылке, а не гадать.
async function probeReport(jobId) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return;
    const calls = state.probeCalls || [];
    const interesting = calls.filter((call) => /album|photo/i.test(call.url));
    const lines = (interesting.length ? interesting : calls).slice(0, PROBE_LIMIT)
        .map((call) => `  ${call.method} ${call.url}`);
    await onLog({
        jobId,
        level: 'info',
        text: lines.length
            ? `Перехвачено ${calls.length} запросов, из них про альбомы/фото ${interesting.length}. Без ответов, только адреса:\n${lines.join('\n')}`
            : 'Страница за время сбора не сделала ни одного AJAX-запроса — перехват мог не установиться (вкладка открыта до сборки 6?). Перезагрузите вкладку и повторите.'
    });
}

async function onCollected({ jobId }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };

    // Сессия перехвата закрывается на итоге: дальше шум от упаковки не нужен.
    await setState({ probeUntil: null });

    // Запуск только за музыкой: файлы не качаются вовсе, поэтому вместо сбора
    // ZIP отдаём CSV со списком треков.
    if (state.format === 'csv' || state.musicOnly) {
        const stored = await chrome.storage.session.get(AUDIO_KEY);
        const audios = stored[AUDIO_KEY] || [];
        if (!audios.length) {
            const error = 'Треки не найдены. Откройте vk.ru (любую страницу VK под своей сессией) и повторите: '
                + 'список приходит от al_audio.php act=load_section, а пустой ответ без сессии выглядит так же, как «нет музыки». '
                + 'Подробности — в журнале.';
            await setState({ phase: 'error', error });
            return { status: 'error', error };
        }
        await setState({ phase: 'packing', total: audios.length, packed: 0, packedTotal: audios.length, packedAt: Date.now() });
        try {
            await ensureOffscreen();
            chrome.runtime.sendMessage({
                target: 'offscreen',
                type: 'PACK',
                jobId,
                format: 'csv',
                audios
            }).catch(() => {});
            return { status: 'packing' };
        } catch (error) {
            await setState({ phase: 'error', error: 'Не удалось собрать CSV: ' + String(error.message || error) });
            return { status: 'error' };
        }
    }

    const count = await countPhotos();
    if (count === 0) {
        // Текст зависит от источника: раньше здесь была заготовка про
        // «Сохранённые», и кнопка «Альбомы» врала о себе же — пользователь
        // читал, что источник не поддерживается, хотя дело в разборе страницы.
        const sources = state.sources || [];
        const names = sources.map((key) => SOURCE_NAME[key]).join(', ');
        let hint = 'На открытой странице не нашлось ни одного фото. Проверьте, что открыт нужный профиль и вы авторизованы.';
        if (sources.includes('albums')) {
            hint = state.ownerId
                ? 'Альбомы не найдены: список альбомов VK рисует в браузере и не кладёт в HTML. ' +
                  'Откройте раздел «Фото» (/albums или /photos) и нажмите «Альбомы» ещё раз — ' +
                  'адреса запросов, которые VK сделал, уже в журнале.'
                : 'Альбомы не найдены — страница не профиль и не альбом. Откройте vk.ru/photos<id> или vk.ru/album<id>_<id>.';
        } else if (sources.length === 1 && sources[0] === 'saved') {
            hint = '«Сохранённые фото» пусты. Если в VK они есть, повторите запуск: первый прогон мог собрать их до обновления списка.';
        }
        const error = `Фотографии не найдены (${names}). ${hint}`;
        await setState({ phase: 'error', error });
        // Запросы страницы — только когда альбомы не нашлись: они и есть
        // материал для следующего шага, ради них перехват и включался.
        if (sources.includes('albums')) await probeReport(jobId);
        return { status: 'error', error };
    }

    // Пропавший PACK (offscreen свалился при старте) иначе оставляет прогресс
    // висеть навсегда. Watchdog: нет ни одного PACK_PROGRESS 90 с — ошибка.
    // Сама упаковка может идти сколько угодно: PACK_PROGRESS приходит каждые 25 фото.
    const packWatchdog = setInterval(async () => {
        const latest = await getState();
        if (!latest || latest.jobId !== jobId || latest.phase !== 'packing') {
            clearInterval(packWatchdog);
            return;
        }
        if (Date.now() - (latest.packedAt || latest.finishedAt || Date.now()) > 90_000) {
            clearInterval(packWatchdog);
            await setState({ phase: 'error', error: 'Упаковка не отвечает: загрузка фото не началась. Откройте журнал и повторите запуск.' });
        }
    }, 30_000);

    await setState({ phase: 'packing', total: count, packed: 0, packedTotal: count, packedAt: Date.now() });

    try {
        await ensureOffscreen();
        // Ответ от offscreen придёт отдельным сообщением PACK_*.
        chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'PACK',
            jobId,
            format: state.packFormat || 'zip',
            sources: state.sources || ALL_SOURCES
        }).catch(() => {});
        return { status: 'packing' };
    } catch (error) {
        clearInterval(packWatchdog);
        await setState({ phase: 'error', error: 'Не удалось запустить упаковку: ' + String(error.message || error) });
        return { status: 'error' };
    }
}

async function onError({ jobId, error }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };

    const human = {
        AUTH_REQUIRED: 'Сессия VK истекла. Откройте vk.com и войдите заново.',
        CAPTCHA: 'VK запросил подтверждение. Откройте vk.com, пройдите проверку и повторите.'
    }[error] || error;

    await setState({ phase: 'error', error: human });
    return { status: 'ok' };
}

// --- Оффскрин и скачивание ---
async function ensureOffscreen() {
    const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
    });
    if (contexts.length) return;

    await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS', 'WORKERS'],
        justification: 'Сборка ZIP-архива из тысяч изображений без блокировки service worker.'
    });
}

async function onPackProgress({ jobId, packed, total }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };
    await setState({ packed, packedTotal: total, packedAt: Date.now() });
    return { status: 'ok' };
}

// Blob URL принадлежит origin-партиции offscreen-документа, а chrome.downloads
// в offscreen недоступен. Поэтому скачивание инициирует сам offscreen
// (<a download>), а SW только фиксирует результат.
async function onPackComplete({ jobId, blobUrl, filename, photoCount, failedCount }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };

    await setState({
        phase: 'done',
        filename,
        photoCount,
        failedCount,
        finishedAt: Date.now()
    });

    chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'DOWNLOAD',
        blobUrl,
        filename
    }).catch(() => {});
    return { status: 'ok' };
}

async function onDownloadTriggered() {
    // offscreen закроется сам при следующем запуске через ensureOffscreen;
    // здесь только не даём документу умереть раньше времени.
    broadcast({ type: 'DOWNLOAD_TRIGGERED' });
    return { status: 'ok' };
}

async function onPackFailed({ jobId, error }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };
    await setState({ phase: 'error', error: 'Ошибка упаковки: ' + error });
    await closeOffscreen();
    return { status: 'ok' };
}

async function closeOffscreen() {
    try {
        await chrome.offscreen.closeDocument();
    } catch (error) {
        // Документа уже нет — это нормально.
    }
}

// --- IndexedDB: список фото переживает перезапуск SW ---
function openDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(DB_STORE)) {
                db.createObjectStore(DB_STORE, { keyPath: 'id' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

async function clearPhotoStore() {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).clear();
    await txDone(tx);
    db.close();
}

async function savePhotos(photos, album, state) {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    const store = tx.objectStore(DB_STORE);
    for (const photo of photos) {
        store.put({
            id: photo.id,
            url: photo.url,
            // Все размеры кадра: при 404 на основном ссылки живут под другими
            // подписями, и страница берёт их отсюда (на сборке 3+).
            urls: Array.isArray(photo.urls) ? photo.urls : [],
            width: photo.width || 0,
            height: photo.height || 0,
            date: photo.date || null,
            description: photo.description || '',
            album: album || 'Фото',
            source: state.source || null,
            ownerId: state.ownerId,
            ownerName: state.ownerName
        });
    }
    await txDone(tx);
    db.close();
}

async function countPhotos() {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readonly');
    const request = tx.objectStore(DB_STORE).count();
    const count = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    db.close();
    return count;
}
