// popup.js — только отображение. Источник истины — chrome.storage.session,
// а не глобалы попапа: попап закрывается при клике мимо и теряет состояние.
// При открытии читаем текущий статус экспорта и подписываемся на обновления.

const sourcesEl = document.getElementById('sources');
const statusEl = document.getElementById('status');
const progressEl = document.getElementById('progress');
const detailsEl = document.getElementById('details');
const errorEl = document.getElementById('error');
const logEl = document.getElementById('log');

// Три источника — ровно то, что просил пользователь: фото профиля,
// сохранённые фото, альбомы. Формат у всех один: ZIP-архив.
// label — подпись на кнопке в тесном ряду, name — полное название для title.
const SOURCES = [
    { key: 'profile', label: 'Профиль', name: 'Фото профиля', hint: 'альбом внутри профиля («На моей странице»)' },
    { key: 'saved', label: 'Сохранённые', name: 'Сохранённые фото', hint: 'альбом с нулевым id' },
    { key: 'albums', label: 'Альбомы', name: 'Альбомы', hint: 'все именованные альбомы' }
];

const FORMAT = 'zip';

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

    // Вторая группа под рядом: разделы, которые расширение не экспортирует.
    // Подпись без кнопок оставлена намеренно — так видно, куда придёт функция,
    // когда появится (см. «Ограничения» в README).
    const otherCaption = document.createElement('div');
    otherCaption.className = 'source-caption source-caption-next';
    otherCaption.textContent = 'Музыка и Личные Сообщения:';

    // Музыка: собирается только список треков (CSV), файлы не качаются.
    // Запрос идёт с той же вкладки VK, где открыт профиль — раздел «Музыка»
    // открывать не нужно.
    const music = document.createElement('button');
    music.type = 'button';
    music.className = 'probe-btn music-btn';
    music.id = 'musicBtn';
    music.textContent = 'Музыка: список (CSV)';
    music.title = 'Собрать список треков владельца страницы и скачать CSV. Аудиофайлы не скачиваются.';
    music.setAttribute('aria-label', 'Скачать список музыки в CSV, без аудиофайлов');
    music.addEventListener('click', startMusicExport);

    // Проверка: только журнал, ничего не скачивает. Нужна, если CSV пуст.
    const audio = document.createElement('button');
    audio.type = 'button';
    audio.className = 'probe-btn';
    audio.id = 'audioProbeBtn';
    audio.textContent = 'Проверить запросы музыки';
    audio.title = 'Перехватить запросы страницы к музыке и показать форму ответа в журнале. Файлы не скачиваются.';
    audio.setAttribute('aria-label', 'Проверить запросы музыки: показать в журнале запросы VK и форму ответа');
    audio.addEventListener('click', startAudioProbe);

    sourcesEl.append(caption, row, all, otherCaption, music, audio);
}

// Запуск сбора музыки: формат csv, источник music. Остальные источники
// сюда не подмешиваются: файлы и список — разные вещи в одном запуске.
async function startMusicExport() {
    await requestExport(['music'], document.getElementById('musicBtn'), 'csv');
}

// Проверка музыки: слушаем 90 секунд, раз в 3 секунды забираем перехваченное
// и печатаем в журнал. Повторный клик начинает сессию заново — иначе после
// истечения таймера кнопка осталась бы недоступной до переоткрытия попапа.
let audioProbeTimer = null;
async function startAudioProbe() {
    const btn = document.getElementById('audioProbeBtn');
    if (audioProbeTimer) {
        clearInterval(audioProbeTimer);
        audioProbeTimer = null;
    }
    printedNotes.clear();
    const response = await send({ type: 'AUDIO_PROBE_START' });
    if (response?.status === 'error') {
        showError(response.error);
        return;
    }
    btn.disabled = true;
    btn.textContent = 'Слушаю… листайте музыку';
    errorEl.hidden = true;

    const seen = new Set();
    let quiet = 0;
    clearInterval(audioProbeTimer);
    audioProbeTimer = setInterval(async () => {
        const poll = await send({ type: 'AUDIO_PROBE_POLL' });
        if (poll?.status === 'error' && poll.error === 'Проверка не запущена.') {
            clearInterval(audioProbeTimer); // попап переоткрыт — прошлой сессии нет
            audioProbeTimer = null;
            btn.disabled = false;
            return;
        }
        for (const call of poll?.calls || []) {
            const key = `${call.method} ${call.url} ${call.body || ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            appendLog({ level: 'info', text: `Аудио-запрос: ${call.method} ${call.url}${call.body ? ' | ' + call.body : ''}`, at: Date.now() });
        }
        // Описание формы ответа печатаем только новое: значения не выводим.
        renderNotes(poll?.notes || []);
        if (poll?.status === 'expired') {
            clearInterval(audioProbeTimer);
            audioProbeTimer = null;
            btn.disabled = false;
            btn.textContent = 'Проверить список музыки';
            appendLog({
                level: seen.size ? 'info' : 'error',
                text: seen.size
                    ? 'Проверка закончена. Сверху — адреса и форма ответа: по ним собираем CSV.'
                    : 'За 90 секунд страница не сделала аудио-запросов. Откройте раздел «Музыка» и повторите.',
                at: Date.now()
            });
            return;
        }
        if (!poll?.calls?.length && !poll?.notes?.length) quiet += 1;
        if (quiet >= 3) {
            quiet = 0;
            appendLog({ level: 'info', text: 'Пока ничего — проверьте, что раздел «Музыка» открыт на этой вкладке.', at: Date.now() });
        }
    }, 3000);
}

// Между вызовами держим уже напечатанные заметки: тексты от формы ответа
// повторяются от запроса к запросу, и без фильтра журнал превращается в шум.
const printedNotes = new Set();
function renderNotes(notes) {
    for (const note of notes) {
        if (printedNotes.has(note)) continue;
        printedNotes.add(note);
        appendLog({ level: 'info', text: `Форма ответа: ${note}`, at: Date.now() });
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    buildButtons();
    const { state, log } = await send({ type: 'GET_STATE' });
    render(state);
    renderLog(log || []);

    chrome.runtime.onMessage.addListener((message) => {
        if (message?.type === 'STATE_CHANGED') render(message.state);
        if (message?.type === 'LOG_APPENDED') appendLog(message.entry);
    });
});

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

async function requestExport(sources, btn, format = FORMAT) {
    setBusy(true);
    errorEl.hidden = true;
    statusEl.textContent = 'Запуск…';
    logEl.replaceChildren(); // новый запуск — чистый журнал

    const response = await send({ type: 'REQUEST_START', sources, format });
    if (response?.status === 'error') {
        showError(response.error);
        setBusy(false);
        return;
    }
    statusEl.textContent = 'Экспорт идёт. Popup можно закрыть — процесс продолжится.';
}

function setBusy(busy) {
    for (const btn of document.querySelectorAll('.source-btn, .all-btn, .probe-btn')) btn.disabled = busy;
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

    if (phase !== 'error' && phase !== 'done') {
        statusEl.textContent = PHASE_TEXT[phase] || phase;
    }

    if (phase === 'collecting' || phase === 'packing') {
        const done = phase === 'packing' ? (state.packed || 0) : (state.collected || 0);
        const total = phase === 'packing' ? state.packedTotal : state.total;
        progressEl.hidden = false;
        progressEl.max = total || 1;
        progressEl.value = done;
        detailsEl.hidden = false;
        detailsEl.textContent = formatDetails(state, done, total);
    } else {
        progressEl.hidden = true;
        detailsEl.hidden = true;
    }

    if (phase === 'done') {
        statusEl.textContent = 'Готово. Проверьте загрузки Chrome.';
        detailsEl.hidden = false;
        detailsEl.textContent = formatDetails(state, state.packed || 0, state.packedTotal);
    }

    if (phase === 'error') {
        statusEl.textContent = PHASE_TEXT.error;
        showError(state.error || 'Неизвестная ошибка.');
    } else {
        errorEl.hidden = true;
    }
}

function formatDetails(state, done, total) {
    const parts = [];
    if (state.album) parts.push(`Сейчас: ${state.album}`);
    parts.push(total ? `Фото: ${done} из ${total}` : `Собрано: ${done}`);
    if (state.warning) parts.push(`Предупреждение: ${state.warning}`);
    return parts.join(' · ');
}

function showError(text) {
    errorEl.hidden = false;
    errorEl.textContent = '⚠️ ' + text;
}
