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

        case 'EXPORT_ABORT':
            // Ошибка до старта сбора: jobId ещё нет, и проверять его не с чем.
            // Ставим ошибку прямо — иначе попап висит в «Подготовка…», пока
            // его не снимет сторож.
            await disarmGuard();
            await setState({ phase: 'error', error: String(message.error || 'Не удалось начать сбор.') });
            return { status: 'ok' };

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

        case 'SET_OWNER_INPUT':
            // Поле id в попапе: отдельный ключ, чтобы запись из попапа не
            // затирала снимок состояния экспорта.
            await chrome.storage.session.set({ [OWNER_INPUT_KEY]: String(message.value ?? '').slice(0, 40) });
            return { status: 'ok' };

        case 'GET_OWNER_INPUT': {
            const stored = await chrome.storage.session.get(OWNER_INPUT_KEY);
            return { status: 'ok', value: stored[OWNER_INPUT_KEY] || '' };
        }

        case 'GET_STATE':
            // Попап при открытии мог застать состояние брошенного запуска:
            // воркер умер посреди подготовки, и фаза осталась в хранилище.
            // Чистим по времени, а не по вере в память — её нет.
            await reapStaleState();
            return { state: await getState(), log: await getLog() };

        case 'CANCEL':
            return cancelExport();

        default:
            return { status: 'ignored' };
    }
}

// Отмена операции: останавливаем сбор и упаковку, чистим за собой.
// Прервать чужой обработчик извне нельзя — контент-скрипт проверяет
// cancelJobId перед каждым запросом к VK, а offscreen — между фото.
async function cancelExport() {
    const state = await getState();
    if (!state || !['starting', 'collecting', 'packing'].includes(state.phase)) {
        // Нечего отменять: попап мог нажать кнопку в момент завершения.
        return { status: 'ok', cancelled: false };
    }

    // Метка отмены: по ней работающий сбор поймёт, что пора остановиться.
    const cancelJobId = state.jobId || state.logJobId || 'starting';
    await chrome.alarms.clear(GUARD_ALARM);
    await setState({
        phase: 'error',
        error: 'Операция отменена.',
        cancelled: true,
        cancelJobId,
        // Хвосты запуска гасим: иначе часть проверок считала бы сбор живым.
        probeUntil: null,
        finishedAt: Date.now()
    });

    // Вкладке говорим отдельно: она сбрасывает `running` и прекращает
    // запросы в цикле. Ошибку доставки не показываем — состояние уже
    // переведено, а закрытая вкладка ничего не сломает.
    const tabId = state.exportTabId ?? state.tabId;
    if (tabId != null && await tabExists(tabId)) {
        chrome.tabs.sendMessage(tabId, { type: 'CANCEL_EXPORT', cancelJobId }).catch(() => {});
    }
    // Offscreen ждёт фото партиями: без этого он провисит до таймаута.
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'CANCEL', cancelJobId }).catch(() => {});
    await closeOffscreen();
    await onLog({ jobId: state.jobId, level: 'info', text: 'Операция отменена пользователем.' });
    return { status: 'ok', cancelled: true };
}

// --- Управление состоянием ---
// storage.session переживает перезапуск SW в пределах сессии браузера.
// Значение id из поля ввода живёт там же, но отдельным ключом: снимок
// состояния попап пишет сам ради одного этого поля (см. POPUP_STATE), и
// записывать в него настоящее состояние нельзя.
const POPUP_STATE = 'popupState';
// Значение поля «ID» в попапе: отдельный ключ, чтобы не смешиваться с
// состоянием экспорта.
const OWNER_INPUT_KEY = 'ownerInputValue';

async function getState() {
    const stored = await chrome.storage.session.get([SESSION_KEY, POPUP_STATE]);
    // Снимок попапа — запасной вариант для состояний, записанных до того,
    // как попап перестал трогать этот ключ. Данные запуска он не подменяет.
    return stored[SESSION_KEY] || stored[POPUP_STATE] || null;
}

async function setState(patch) {
    const current = (await getState()) || {};
    const next = { ...current, ...patch };
    await chrome.storage.session.set({ [SESSION_KEY]: next });
    // Снимок попапа удаляем: иначе он перекроет настоящее состояние при первом
    // же сне воркера (см. getState) и экспорт пойдёт по пустому полю.
    await chrome.storage.session.remove(POPUP_STATE);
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
// Форматы файлов: zip — фото, остальные четыре — только список музыки.
const AUDIO_FORMATS = ['csv', 'txt', 'json', 'm3u8'];
const FORMATS = ['zip', ...AUDIO_FORMATS];
// Источники, которые дают файлы: только их результаты попадают в архив.
const PHOTO_SOURCES = ['profile', 'saved', 'albums'];

// Сколько ждём, пока страница начнёт сбор. Раньше здесь была минута, и она же
// была сроком для всех: даже когда владельца заведомо не определить (открыта
// лента или чужой раздел, поле ID пустое), пользователь минуту смотрел на
// «Подготовка…». Теперь десять секунд — этого хватает на инъекцию скрипта и
// ответ вкладки, а дальше лучше сразу сказать, что нужно сделать.
const START_TIMEOUT_MS = 10_000;
const NEED_OWNER_MESSAGE = 'Не удалось определить, чьи данные скачивать. '
    + 'Откройте вкладку с профилем или альбомом VK (vk.ru/photos<id>, vk.ru/album<id>_<id>) '
    + 'либо введите ID владельца в поле под заголовком — например 639313668 для человека '
    + 'или -227717739 для группы.';

// Владелец из поля попапа. Попап — недоверенный ввод, поэтому принимаем
// только целое число (у сообществ со знаком минус) и ничего больше: запрос
// уходит в VK параметром owner_id.
function normalizeOwnerId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0) return value;
    const text = String(value == null ? '' : value).trim();
    if (!/^-?\d{1,20}$/.test(text)) return null;
    const num = Number(text);
    return Number.isSafeInteger(num) && num !== 0 ? num : null;
}

async function requestStart({ sources, format, ownerId } = {}) {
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
    // Формат определяет цель запуска: любой из списка музыки — только текст,
    // zip — файлы. Фото в TXT/JSON/M3U8 не выгружаются, поэтому там формат
    // откатывается к zip, а не превращает запуск в пустой файл.
    const onlyMusic = chosen.every((key) => key === 'music');
    const fmt = FORMATS.includes(format)
        ? (AUDIO_FORMATS.includes(format) ? (onlyMusic ? format : 'zip') : format)
        : (onlyMusic ? 'csv' : 'zip');
    const packFormat = fmt;

    // Ручной id перекрывает страницу: пользователь просил не переключать
    // вкладки. Пустое поле — работаем по той странице, что открыта.
    const manualOwner = normalizeOwnerId(ownerId);
    if (ownerId != null && String(ownerId).trim() && manualOwner == null) {
        return { status: 'error', error: 'id должен быть числом, например 639313668 или -227717739.' };
    }

    // Открытая страница сама говорит, какой список нужен: /album<owner>_<id>
    // перекрывает кнопку, а страницу «Сохранённые» (альбом 000) по URL не
    // отличить от фото профиля — её берём, только если нажата кнопка saved.
    // При ручном id прямые ссылки на альбом игнорируются: страница может быть
    // любого владельца.
    const tab = await getActiveVkTab(chosen.includes('saved'), manualOwner != null);
    if (!tab) {
        return { status: 'error', error: chosen.includes('saved') || manualOwner != null
            ? 'Откройте вкладку vk.ru или vk.com.'
            : 'Откройте страницу профиля vk.ru, а не отдельное фото или альбом «Сохранённые».' };
    }

    await chrome.storage.session.remove(LOG_KEY);
    await setState({
        logJobId: `start-${Date.now()}`,
        jobId: null,
        phase: 'starting',
        // Отдельная метка подготовки: startedAt относится ко всему запуску и
        // при показе «Подготовка… N с» давал ложные минуты из прошлых прогонов.
        startingAt: Date.now(),
        collected: 0,
        total: null,
        album: null,
        error: null,
        sources: chosen,
        format: fmt,
        packFormat,
        // Ручной id: контент-скрипт берёт его вместо владельца страницы.
        // Значение запоминается здесь, а не запросом попапа: снимок состояния
        // попап пишет сам, и два писателя в один ключ затирали друг друга.
        ownerOverride: manualOwner,
        // У музыкального запуска нет фото: без этого сброса архив прошлого
        // прогона попал бы в новый список.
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

    // Сторож на будильнике, а не на setTimeout: воркер убивает MV3 через
    // ~30 с простоя, и таймер в памяти умирает вместе с ним — фаза «starting»
    // оставалась навсегда. chrome.alarms живёт вне воркера и поднимает его.
    await armGuard(START_TIMEOUT_MS);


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
        // Срок тот же, что у сторожа: раз ждать секунды, то везде одинаково.
        const response = await withTimeout(chrome.tabs.sendMessage(tab.id, {
            type: 'START_EXPORT',
            sources: chosen,
            format: fmt,
            ownerId: manualOwner
        }), START_TIMEOUT_MS, NEED_OWNER_MESSAGE);
        await disarmGuard();
        // Страница отвечает сразу и собирает следом: терминальные ошибки
        // (нет доступа, капча) приходят отдельным EXPORT_ERROR.
        if (response?.status !== 'started') {
            const error = response?.error || 'страница не ответила на запуск';
            await setState({ phase: 'error', error });
            return { status: 'error', error };
        }
        return { status: 'started', tabId: tab.id };
    } catch (error) {
        await disarmGuard();
        const reason = String(error.message || error);
        // Владельца не определить (страница не профиль и не альбом, поле ID
        // пустое) — это не зависание, а понятная ошибка. Говорим об этом
        // ровно через START_TIMEOUT_MS, а не тянем минуту: ждать нечего,
        // исправлять нужно пользователю.
        const isOwnerProblem = reason === NEED_OWNER_MESSAGE;
        await setState({ phase: 'error', error: isOwnerProblem ? NEED_OWNER_MESSAGE : reason });
        return {
            status: 'error',
            error: isOwnerProblem
                ? NEED_OWNER_MESSAGE
                : 'Не удалось связаться со страницей: ' + reason + '. Перезагрузите вкладку VK и повторите.'
        };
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

async function getActiveVkTab(directAlbum, ignoreUrl = false) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return null;
    if (!/^https:\/\/vk\.(ru|com)\//.test(tab.url)) return null;
    // Ручной id: сбор идёт по введённому владельцу, поэтому вид страницы
    // (профиль, фото, альбом) больше не ограничивает запуск.
    if (ignoreUrl) return tab;
    if (!directAlbum && /^https:\/\/vk\.(ru|com)\/(?:photo\d+|album-?\d+_0+)(?:[/?]|$)/.test(tab.url)) {
        return null;
    }
    return tab;
}

// Отпечаток content_script.js. Должен совпадать с BUILD в нём: вкладка,
// открытая до перезагрузки расширения, отвечает на PING старой копией, и без
// сверки работают старые правила сбора — молча.
const EXPECTED_BUILD = 22;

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

// Сторож состояния живёт на chrome.alarms (см. GUARD_ALARM ниже): таймеры в
// памяти service worker не переживают его сон.

// --- Сторож по chrome.alarms ---
// Таймеры в памяти service worker не переживают его сон: MV3 убивает воркер
// примерно через 30 секунд простоя, и `setTimeout` вместе с ним. Тогда фаза
// «starting» навсегда остаётся в storage.session, а попап показывает
// «Подготовка… 130 с». Будильник живёт вне воркера и поднимает его снова.
const GUARD_ALARM = 'byebyevk-guard';

async function armGuard(delayMs) {
    await chrome.alarms.create(GUARD_ALARM, { when: Date.now() + delayMs });
}

async function disarmGuard() {
    await chrome.alarms.clear(GUARD_ALARM);
}

// Проверка состояния при любом пробуждении будильника: если работа висит
// слишком долго без движения, это ошибка с причиной, а не тишина.
async function runGuard() {
    const state = await getState();
    if (!state) return;
    const phase = state.phase;
    if (phase === 'starting') {
        const since = state.startingAt || state.startedAt || Date.now();
        // Тот же срок, что у запуска: подготовка либо уже закончилась, либо
        // владельца не определить — держать фазу дольше незачем.
        if (Date.now() - since > START_TIMEOUT_MS) {
            await setState({
                phase: 'error',
                // Поле ID пустое — значит подсказка про него по делу.
                error: state.ownerOverride == null
                    ? NEED_OWNER_MESSAGE
                    : 'Подготовка не завершилась: страница VK не ответила на запуск. '
                        + 'Перезагрузите вкладку VK и нажмите кнопку ещё раз.'
            });
        } else {
            await armGuard(START_TIMEOUT_MS);
        }
        return;
    }
    if (phase === 'collecting') {
        const quiet = Date.now() - (state.progressAt || state.startedAt || Date.now());
        if (quiet > 180_000) {
            await setState({
                phase: 'error',
                error: 'Сбор остановился: 3 минуты без единого ответа от страницы. '
                    + 'Проверьте журнал (строки load_section) и перезагрузите вкладку VK.'
            });
        } else {
            await armGuard(Math.max(60_000, 180_000 - quiet));
        }
        return;
    }
    if (phase === 'packing') {
        const quiet = Date.now() - (state.packedAt || state.finishedAt || Date.now());
        if (quiet > 90_000) {
            await setState({ phase: 'error', error: 'Упаковка не отвечает: загрузка фото не началась.' });
        } else {
            await armGuard(90_000);
        }
    }
    // done/error — сторож больше не нужен.
}

chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === GUARD_ALARM) runGuard().catch(() => {});
});

// Брошенное состояние: фаза висит в хранилище, но владельца процесса уже нет
// (service worker уснул). Сроки те же, что у сторожа, но проверяются при
// открытии попапа — это работает даже если будильник не успел сработать.
const STALE_MS = { starting: START_TIMEOUT_MS, collecting: 180_000, packing: 90_000 };

async function reapStaleState() {
    const state = await getState();
    if (!state) return;
    const limit = STALE_MS[state.phase];
    if (!limit) return;
    const since = state.phase === 'starting'
        ? (state.startingAt || state.startedAt)
        : (state.progressAt || state.packedAt || state.startedAt);
    if (!since || Date.now() - since <= limit) return;
    await chrome.alarms.clear(GUARD_ALARM);
    await setState({
        phase: 'error',
        error: state.phase === 'starting'
            ? (state.ownerOverride == null
                ? NEED_OWNER_MESSAGE
                : 'Подготовка оборвалась: страница VK не ответила. Перезагрузите вкладку VK и повторите.')
            : state.phase === 'collecting'
                ? 'Сбор оборвался: вкладка VK перестала отвечать. Проверьте журнал и повторите.'
                : 'Упаковка оборвалась: проверьте журнал.'
    });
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
        sources: state.sources || ALL_SOURCES,
        // С какого момента ждём первый пакет: по этой метке watchdog решает,
        // что сбор завис, а не работает (попап показывает «Подготовка…»).
        progressAt: Date.now(),
        startedAt: state.startedAt || Date.now()
    });

    // Сторож сбора живёт на chrome.alarms: setTimeout в воркере умирает вместе
    // с ним, и тогда сбор может молчать сколько угодно.
    await armGuard(60_000);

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
        warning: warning || null,
        // Метка «последний раз что-то пришло»: по ней попап отличает
        // долгую работу от зависания, не открывая DevTools.
        progressAt: Date.now()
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

// Слияние уже собранных адресов с новыми: без дедупликации один и тот же
// запрос попадал в журнал десятки раз за сбор. Верхняя граница держится в
// onProbe, а не здесь: переполнение должно сказать странице «хватит», иначе
// она шлёт оставшийся шум в никуда.
function mergeProbeCalls(state, calls) {
    const seen = new Set();
    const merged = [];
    for (const call of [...(state.probeCalls || []), ...(calls || [])]) {
        if (!call || !call.url) continue;
        const key = `${call.method || 'GET'} ${call.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(call);
    }
    return merged.slice(0, PROBE_LIMIT * 2);
}

// Копит адреса запросов, которые страница сделала сама. Нужен, когда
// альбомов не нашлось: по журналу видно, что VK реально вызывал, и
// следующий шаг — не догадка.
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
    // Сбор закончился: сторож больше не нужен (при упаковке его поставит
    // onCollected заново под фазу packing).
    await disarmGuard();

    // Запуск только за музыкой: файлы не качаются вовсе, поэтому вместо сбора
    // ZIP отдаём список треков в выбранном формате (CSV, TXT, JSON или M3U8).
    if (AUDIO_FORMATS.includes(state.format) || state.musicOnly) {
        const stored = await chrome.storage.session.get(AUDIO_KEY);
        const audios = stored[AUDIO_KEY] || [];
        if (!audios.length) {
            // Текст по факту: пустой ответ al_audio.php не отличить от неверных
            // параметров запроса, отсутствия сессии и пустой музыки. Не
            // обещаем одну причину — отправляем смотреть журнал.
            const error = 'Треки не найдены. Пустой ответ al_audio.php возможен при неверных параметрах запроса, '
                + 'без сессии и когда у владельца нет музыки — по ответу их не различить. '
                + 'В журнале строка «load_section: поля запроса … форма ответа …» показывает, что прислал VK: '
                + 'сравните её с запросом в DevTools → Network (фильтр al_audio.php) на странице «Музыка».';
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
                format: AUDIO_FORMATS.includes(state.format) ? state.format : 'csv',
                audios
            }).catch(() => {});
            return { status: 'packing' };
        } catch (error) {
            await setState({ phase: 'error', error: 'Не удалось собрать файл списка: ' + String(error.message || error) });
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
        // У сообщества именованных альбомов может не быть вовсе — это норма,
        // а не сбой: пустая выгрузка не должна выглядеть красной ошибкой.
        const albumsOnly = sources.length === 1 && sources[0] === 'albums';
        if (albumsOnly) {
            const note = `Альбомов с фотографиями у владельца ${state.ownerOverride ?? state.ownerId ?? ''}`.trim()
                + ' не нашлось. Это не ошибка: у сообщества может не быть именованных альбомов. '
                + 'Фото профиля и «Сохранённые» качаются отдельными кнопками; что именно запрашивал VK, видно в Debug.';
            await finishWithoutPhotos(note, count);
            return { status: 'done', count: 0 };
        }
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

    // Упаковку тоже стережёт будильник: setInterval в воркере умирает вместе
    // с ним, и прогресс тогда висит навсегда.
    await setState({ phase: 'packing', total: count, packed: 0, packedTotal: count, packedAt: Date.now() });
    await armGuard(90_000);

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
        await disarmGuard();
        await setState({ phase: 'error', error: 'Не удалось запустить упаковку: ' + String(error.message || error) });
        return { status: 'error' };
    }
}

// Пустая выгрузка, которая не является сбоем: собирать нечего, но и чинить
// нечего. Фаза «done» с пометкой empty — попап покажет спокойное объяснение
// вместо красной ошибки.
async function finishWithoutPhotos(note, count) {
    await disarmGuard();
    await setState({
        phase: 'done',
        empty: true,
        photoCount: count,
        failedCount: 0,
        filename: null,
        finishedAt: Date.now()
    });
    await onLog({ jobId: (await getState())?.jobId, level: 'info', text: note });
}

async function onError({ jobId, error }) {
    const state = await getState();
    if (!state || state.jobId !== jobId) return { status: 'stale' };

    const human = {
        AUTH_REQUIRED: 'Сессия VK истекла. Откройте vk.com и войдите заново.',
        CAPTCHA: 'VK запросил подтверждение. Откройте vk.com, пройдите проверку и повторите.'
    }[error] || error;

    await disarmGuard();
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
