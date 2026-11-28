// popup.js — только отображение. Источник истины — chrome.storage.session,
// а не глобалы попапа: попап закрывается при клике мимо и теряет состояние.
// При открытии читаем текущий статус экспорта и подписываемся на обновления.

const sourcesEl = document.getElementById('sources');
const statusEl = document.getElementById('status');
const progressEl = document.getElementById('progress');
const detailsEl = document.getElementById('details');
const errorEl = document.getElementById('error');
const logEl = document.getElementById('log');
const debugBtn = document.getElementById('debugBtn');
const cancelBtn = document.getElementById('cancelBtn');
const ownerInput = document.getElementById('ownerId');

// Три источника — ровно то, что просил пользователь: фото профиля,
// сохранённые фото, альбомы. Формат у всех один: ZIP-архив.
// label — подпись на кнопке в тесном ряду, name — полное название для title.
const SOURCES = [
    { key: 'profile', label: 'Профиль', name: 'Фото профиля', hint: 'альбом внутри профиля («На моей странице»)' },
    { key: 'saved', label: 'Сохранённые', name: 'Сохранённые фото', hint: 'альбом с нулевым id' },
    { key: 'albums', label: 'Альбомы', name: 'Альбомы', hint: 'все именованные альбомы' }
];

const FORMAT = 'zip';

// Сколько попап показывает «Подготовка…». Держим синхронно с START_TIMEOUT_MS
// в background.js: разойтись они не сломают ничего, но текст «скоро покажу
// причину» начнёт врать.
const START_SECONDS = 10;

// Четыре формата списка музыки. Файлы треков не скачиваются ни в одном из
// них — различается только вид файла со списком.
const MUSIC_FORMATS = [
    { key: 'csv', label: 'CSV', hint: 'Таблица для Excel: исполнитель, название, альбом' },
    { key: 'txt', label: 'TXT', hint: 'Одна строка на трек — для поиска и заметок' },
    { key: 'json', label: 'JSON', hint: 'Все поля трека для скриптов и импорта' },
    { key: 'm3u8', label: 'M3U8', hint: 'Плейлист со ссылками на файлы: откроется в плеере' }
];

const PHASE_TEXT = {
    idle: 'Ожидание запуска…',
    starting: 'Подготовка…',
    collecting: 'Сбор списка фотографий…',
    packing: 'Загрузка файлов…',
    done: 'Готово. Смотрите загрузки Chrome.',
    error: 'Ошибка'
};

// Кнопки рисуются один раз: их набор не зависит от состояния.
// Три источника — равные кнопки в одном ряду под общей подписью; полное
// название и пояснение остаются в подсказке, чтобы короткий ярлык на кнопке
// читался однозначно.
function buildButtons() {
    // Подпись группы: ясно, что три кнопки — это разные выборки фотографий,
    // а широкая кнопка под ними — не четвёртый вариант, а «все три сразу».
    const caption = document.createElement('div');
    caption.className = 'source-caption';
    caption.id = 'sources-caption';
    caption.textContent = 'Фотографии:';

    const row = document.createElement('div');
    row.className = 'source-row';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-labelledby', 'sources-caption');

    for (const source of SOURCES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'source-btn';
        btn.dataset.source = source.key;
        btn.textContent = source.label;
        btn.title = `Скачать: ${source.name} (ZIP) — ${source.hint}`;
        btn.setAttribute('aria-label', `Скачать: ${source.name}, ZIP-архив`);
        btn.addEventListener('click', () => requestExport([source.key], btn));
        row.append(btn);
    }

    // Общая кнопка: всё сразу одним архивом, папками по источникам.
    const all = document.createElement('button');
    all.type = 'button';
    all.className = 'all-btn';
    all.id = 'startAllBtn';
    all.textContent = 'Скачать всё сразу (ZIP)';
    all.setAttribute('aria-label', 'Скачать все три источника одним ZIP-архивом');
    all.addEventListener('click', () => requestExport(SOURCES.map((source) => source.key), all));

    // Вторая группа под рядом: музыка. Собирается только список треков,
    // файлы не качаются — запрос идёт с той же вкладки VK, где открыт профиль.
    const otherCaption = document.createElement('div');
    otherCaption.className = 'source-caption source-caption-next';
    otherCaption.id = 'music-caption';
    otherCaption.textContent = 'Музыка:';

    // Четыре равноправные кнопки: каждая сразу запускает скачивание в своём
    // формате. Никакого выбора режима — что нажали, то и скачается.
    const formats = document.createElement('div');
    formats.className = 'format-row';
    formats.setAttribute('role', 'group');
    formats.setAttribute('aria-labelledby', 'music-caption');
    for (const format of MUSIC_FORMATS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'music-btn format-btn';
        btn.dataset.format = format.key;
        btn.textContent = format.label;
        btn.title = `Скачать список музыки в формате ${format.label}. ${format.hint}`;
        btn.setAttribute('aria-label', `Скачать список музыки в формате ${format.label}, без аудиофайлов`);
        btn.addEventListener('click', () => requestExport(['music'], btn, format.key));
        formats.append(btn);
    }

    sourcesEl.append(caption, row, all, otherCaption, formats);
}

document.addEventListener('DOMContentLoaded', async () => {
    buildButtons();

    // Свёрнутый журнал по умолчанию: при обычной работе он не нужен, а место
    // занимает. Раскрытие — один клик, состояние не сохраняется между
    // открытиями попапа: журнал нужен в момент разбора ошибки.
    debugBtn.addEventListener('click', () => {
        const expand = logEl.hidden;
        logEl.hidden = !expand;
        debugBtn.setAttribute('aria-expanded', String(expand));
        debugBtn.textContent = expand ? 'Debug ▾' : 'Debug';
        if (expand) logEl.scrollTop = logEl.scrollHeight;
    });

    // Введённый id переживает закрытие попапа: пользователь не должен вбивать
    // его заново при каждом запуске. Хранится он ОТДЕЛЬНЫМ ключом session
    // (SET_OWNER_INPUT), а не в снимке состояния: снимок пишется под тем же
    // ключом, что и состояние экспорта, и одна такая запись из попапа
    // затирала настоящий снимок — состояние слетало к пустому.
    const restoreOwner = async () => {
        const answer = await send({ type: 'GET_OWNER_INPUT' });
        if (answer?.value) {
            ownerInput.value = answer.value;
            lastState = { ...(lastState || {}), ownerInput: answer.value };
        }
    };
    await restoreOwner();

    // Отмена: кнопка живёт всё время, но нажать её можно только во время
    // операции (это же решает setBusy). После нажатия сразу гасим её сами —
    // ждать ответа фона незачем, а повторные клики только слали бы лишние
    // сообщения. Окончательное состояние всё равно придёт снимком.
    cancelBtn.addEventListener('click', async () => {
        cancelBtn.disabled = true;
        const answer = await send({ type: 'CANCEL' });
        if (answer?.status === 'error') {
            showError('Отменить не удалось: ' + answer.error);
            // Вернём кнопку: операция, скорее всего, всё ещё идёт.
            cancelBtn.disabled = false;
            return;
        }
        statusEl.textContent = 'Отмена…';
    });

    ownerInput.addEventListener('input', () => {
        lastState = { ...(lastState || {}), ownerInput: ownerInput.value };
        send({ type: 'SET_OWNER_INPUT', value: ownerInput.value });
    });

    const { state, log } = await send({ type: 'GET_STATE' });
    lastState = state;
    render(state);
    renderLog(log || []);

    chrome.runtime.onMessage.addListener((message) => {
        if (message?.type === 'STATE_CHANGED') {
            lastState = message.state;
            render(message.state);
        }
        if (message?.type === 'LOG_APPENDED') appendLog(message.entry);
    });

    // Тик раз в секунду: перерисовывает снимок, чтобы счётчики шли, даже
    // когда фоновые сообщения молчат. Раз в 3 секунды состояние
    // перезапрашивается у фона: service worker в MV3 умирает через ~30 с
    // простоя, и без перезапроса попап вечно тикает по мёртвому снимку
    // («Подготовка… 130 с» при лимите в минуту).
    let tick = 0;
    setInterval(async () => {
        tick += 1;
        if (tick % 3 === 0) {
            const fresh = await send({ type: 'GET_STATE' });
            if (fresh?.state) {
                lastState = fresh.state;
                render(fresh.state);
            }
            // Фон не ответил вовсе — значит он не поднялся, и снимок
            // устарел. Лучше сказать это прямо, чем показывать счётчик.
            if (!fresh || fresh.status === 'error') {
                statusEl.textContent = 'Фон расширения не отвечает — перезагрузите расширение и вкладку VK';
            }
        }
        if (lastState && ['starting', 'collecting', 'packing'].includes(lastState.phase)) render(lastState);
    }, 1000);
});

// Последний снимок состояния: нужен тику, чтобы обновлять таймеры.
let lastState = null;

// Запуск, ошибку которого пользователь уже видел. Журнал раскрывается один
// раз на запуск: иначе тик раз в секунду снова и снова вызывал debugBtn.click()
// и свёрнутый вручную журнал открывался бесконечно.
let errorShownFor = null;

function timeOf(entry) {
    return new Date(entry.at).toLocaleTimeString('ru-RU', { hour12: false });
}

function logLine(entry) {
    const line = document.createElement('div');
    if (entry.level === 'error') line.className = 'error';
    line.textContent = `${timeOf(entry)}  ${entry.text}`;
    return line;
}

function renderLog(entries) {
    logEl.replaceChildren(...entries.map(logLine));
    logEl.scrollTop = logEl.scrollHeight;
}

function appendLog(entry) {
    if (!entry) return;
    logEl.append(logLine(entry));
    logEl.scrollTop = logEl.scrollHeight;
}

// ownerId: число из поля ввода или null. Пустое поле — владелец берётся со
// страницы вкладки; мусор в поле — ошибка до запуска, а не молчаливый откат.
function readOwnerId() {
    const text = ownerInput.value.trim();
    if (!text) return { value: null };
    if (!/^-?\d{1,20}$/.test(text)) {
        return { error: 'ID должен быть числом: 639313668 для человека, -227717739 для сообщества.' };
    }
    return { value: Number(text) };
}

async function requestExport(sources, btn, format = FORMAT) {
    const owner = readOwnerId();
    if (owner.error) {
        showError(owner.error);
        return;
    }

    setBusy(true);
    errorEl.hidden = true;
    statusEl.textContent = 'Запуск…';
    logEl.replaceChildren(); // новый запуск — чистый журнал
    errorShownFor = null;    // новая ошибка снова раскроет журнал

    const response = await send({ type: 'REQUEST_START', sources, format, ownerId: owner.value });
    if (response?.status === 'error') {
        showError(response.error);
        setBusy(false);
        return;
    }
    statusEl.textContent = 'Экспорт идёт. Popup можно закрыть — процесс продолжится.';
}

function setBusy(busy) {
    // Поле id блокируется вместе с кнопками: менять владельца посреди
    // запуска бессмысленно — он уже передан в содержимое вкладки.
    for (const btn of document.querySelectorAll('.source-btn, .all-btn, .music-btn, .format-btn')) btn.disabled = busy;
    ownerInput.disabled = busy;
    // «Отмена» — наоборот: активна ровно тогда, когда идёт операция.
    cancelBtn.disabled = !busy;
}

function send(message) {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage(message, (response) => {
            resolve(chrome.runtime.lastError ? { status: 'error', error: chrome.runtime.lastError.message } : response);
        });
    });
}

function render(state) {
    if (!state) {
        statusEl.textContent = PHASE_TEXT.idle;
        setBusy(false);
        progressEl.hidden = true;
        detailsEl.hidden = true;
        errorEl.hidden = true;
        return;
    }

    const phase = state.phase || 'idle';
    const busy = phase === 'starting' || phase === 'collecting' || phase === 'packing';
    setBusy(busy);

    // Поле id показывает того, по кому реально идёт сбор. Фоновый снимок
    // важнее набранного текста: во время запуска поле заблокировано, а после
    // переоткрытия попапа в нём иначе оказалось бы пустое значение.
    if (state.ownerOverride != null && String(state.ownerOverride) !== ownerInput.value) {
        ownerInput.value = String(state.ownerOverride);
    }

    if (phase !== 'error' && phase !== 'done') {
        statusEl.textContent = PHASE_TEXT[phase] || phase;
    }

    // Живой прогресс вместо заголовка фазы: «Подготовка…» висело часами,
    // потому что фаза не менялась, хотя сбор шёл. Теперь видно и счётчик,
    // и сколько секунд прошло с последнего обновления — по нему отличают
    // работу от зависания без DevTools.
    if (phase === 'collecting' || phase === 'packing') {
        const done = phase === 'packing' ? (state.packed || 0) : (state.collected || 0);
        const total = phase === 'packing' ? state.packedTotal : state.total;
        const since = state.progressAt || state.startedAt;
        const idleSeconds = since ? Math.round((Date.now() - since) / 1000) : null;
        const what = state.album ? `${state.album}: ` : '';
        statusEl.textContent = `${what}${done}${total ? ' из ' + total : ''}` +
            `${idleSeconds != null ? ` · последнее обновление ${idleSeconds} с назад` : ''}` +
            `${idleSeconds > 60 ? ' — похоже, сбор завис, откройте Debug' : ''}`;
        progressEl.hidden = false;
        progressEl.max = total || 1;
        progressEl.value = done;
        detailsEl.hidden = false;
        detailsEl.textContent = formatDetails(state, done, total);
    } else {
        progressEl.hidden = true;
        detailsEl.hidden = true;
    }

    // Пока идёт подготовка, тоже нужен отсчёт: ожидание ответа вкладки иначе
    // выглядит как тишина. Считаем от startingAt, а не от startedAt: второй
    // относится ко всему запуску и давал ложные минуты.
    if (phase === 'starting') {
        const from = state.startingAt || state.startedAt;
        const seconds = from ? Math.round((Date.now() - from) / 1000) : 0;
        statusEl.textContent = seconds > START_SECONDS - 2
            ? `Подготовка… ${seconds} с — страница не отвечает, скоро покажу причину`
            : `Подготовка… ${seconds} с`;
        detailsEl.hidden = false;
        // Пустое поле ID — частый случай, когда определить владельца не выйдет:
        // не ждём молча, а сразу подсказываем два выхода.
        detailsEl.textContent = ownerInput.value.trim()
            ? 'Проверяю связь со вкладкой VK и запускаю сбор'
            : `Проверяю связь со вкладкой VK и запускаю сбор · ${START_SECONDS} с, `
                + 'если не получится — предложу открыть нужную вкладку или вписать ID';
    }

    if (phase === 'done') {
        // Пустая выгрузка без сбоя (например, у сообщества нет именованных
        // альбомов): это не ошибка и не «готово, смотрите загрузки».
        if (state.empty) {
            statusEl.textContent = 'Готово, но скачивать нечего.';
            detailsEl.hidden = false;
            detailsEl.textContent = 'В выбранном источнике не нашлось фотографий. Попробуйте другую кнопку.';
        } else {
            statusEl.textContent = 'Готово. Проверьте загрузки Chrome.';
            detailsEl.hidden = false;
            detailsEl.textContent = formatDetails(state, state.packed || 0, state.packedTotal);
        }
    }

    // Ошибка раскрывает журнал сама — один раз на запуск: без него причина
    // «сбора нет» не читается, а искать кнопку Debug в этот момент не надо.
    // Повторный вызов здесь запрещён: render() крутится по таймеру, и клик
    // в каждой итерации не давал свернуть журнал никогда.
    // Отмена — не ошибка: красного текста и раскрытия журнала она не заслуживает.
    if (state.cancelled) {
        statusEl.textContent = 'Операция отменена.';
        detailsEl.hidden = false;
        detailsEl.textContent = 'Сбор остановлен, недокачанные файлы не сохранены. Можно запустить заново.';
        errorShownFor = null;
        errorEl.hidden = true;
    } else if (phase === 'error') {
        statusEl.textContent = PHASE_TEXT.error;
        showError(state.error || 'Неизвестная ошибка.');
        const runKey = state.logJobId || state.jobId || 'error';
        if (errorShownFor !== runKey) {
            errorShownFor = runKey;
            if (logEl.hidden) debugBtn.click();
        }
    } else {
        errorShownFor = null;
        errorEl.hidden = true;
    }
}

function formatDetails(state, done, total) {
    const parts = [];
    if (state.album) parts.push(`Сейчас: ${state.album}`);
    parts.push(total ? `Фото: ${done} из ${total}` : `Собрано: ${done}`);
    if (state.filename) parts.push(`Файл: ${state.filename}`);
    if (state.warning) parts.push(`Предупреждение: ${state.warning}`);
    return parts.join(' · ');
}

function showError(text) {
    errorEl.hidden = false;
    errorEl.textContent = '⚠️ ' + text;
}
