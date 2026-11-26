// content_script.js
// ByeByeVK Content Script — сбор фото через внутренний AJAX-эндпоинт VK.
// Работает в контексте страницы vk.ru/vk.com, поэтому cookies авторизованной
// сессии браузер подставляет сам. Повторная инъекция защищена guard'ом ниже.

(() => {
    if (window.__byeByeVKLoaded) return;
    window.__byeByeVKLoaded = true;

    // Отпечаток сборки. Вкладка, открытая до обновления расширения, держит
    // старую копию скрипта, а PING у неё по-прежнему отвечает — по журналу этого
    // не видно. Меняйте число при каждой правке файла: background сверяет ответ
    // с ожидаемым и сам перезапускает вкладку.
    const BUILD = 10;

    // --- Константы, сверенные с gallery-dl/extractor/vk.py ---
    // Хост берём текущий, чтобы сохранить домен сессии (vk.ru или vk.com).
    const VK_HOST = location.origin;
    // `list` определяет, какой набор фото запрашивать:
    // photos — фото на странице профиля, album — конкретный альбом.
    const MAX_RETRIES = 4;
    // Пауза между страницами списка. gallery-dl берёт 0.5–1.5 с, но это
    // рассчитано на единичные прогоны; на 20k фото такие паузы дают час
    // ожидания. 250–600 мс всё ещё вежливо к VK, но вчетверо быстрее.
    const SLEEP_MIN = 250;
    const SLEEP_MAX = 600;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const jitter = () => SLEEP_MIN + Math.random() * (SLEEP_MAX - SLEEP_MIN);

    // --- 1. Определение владельца ---
    const P = globalThis.ByeByeVKParse;
    if (!P) {
        console.error('ByeByeVK: vk_parse.js не загружен.');
        return;
    }
    function detectOwner() {
        // location.href в контент-скрипте — это то, что видит пользователь,
        // включая короткие имена профилей (vk.com/ivan), которые по URL
        // разобрать нельзя: числового id там нет.
        const fromUrl = P.detectOwner(location.href);
        if (fromUrl) return fromUrl;

        // Запасной путь: VK держит id текущего владельца в глобалах страницы.
        // Читаем только уже загруженные значения, никаких запросов.
        const vk = window.vk || {};
        const candidate = vk.id || vk.curUser || (document.body && document.body.getAttribute('data-owner-id'));
        const num = Number(candidate);
        if (Number.isFinite(num) && num !== 0) {
            return { ownerId: num, kind: 'user' };
        }
        return null;
    }

    // Имя владельца для красивых имён файлов. Не критично: если не нашлось,
    // используем числовой id.
    function detectOwnerName() {
        const title = document.title || '';
        const name = title.replace(/^@\s*/, '').split('|')[0].trim();
        return name || null;
    }

    // --- 2. Запрос к внутреннему AJAX-эндпоинту ---
    // Формат ответа al_photos.php: "for (;;);" + JSON, payload[1] = [owner, total, ?, [photo...]].
    // У al_audio.php формат другой: payload[0] — номер страницы, payload[1] — треки.
    // Если JSON не разобрался, в журнал popup уходит статус и начало тела —
    // по нему видно, вернул ли VK HTML (капча, редирект) вместо JSON.
    async function postAlPhotos(fields, path = '/al_photos.php') {
        const body = new URLSearchParams(fields).toString();
        let response;
        try {
            response = await fetch(VK_HOST + path, {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'X-Requested-With': 'XMLHttpRequest',
                    'Accept': '*/*'
                },
                body
            });
        } catch (error) {
            // Сетевое исключение: fetch кидает TypeError без HTTP-статуса.
            log('error', `Сеть: запрос к ${path} не прошёл — ${error.message}`);
            throw new Error('NETWORK');
        }

        const text = await response.text();
        // Логин/капча — терминальное состояние: повтор не поможет.
        const fatal = P.classifyResponse(response.status, text, response.url);
        if (fatal) {
            log('error', `${path} → ${fatal} (HTTP ${response.status}, ${text.length} симв.)`);
            throw new Error(fatal);
        }

        const data = P.stripJsonPrefix(text);
        if (!data) {
            const head = text.slice(0, 200).replace(/\s+/g, ' ');
            log('error', `${path} вернул не JSON: HTTP ${response.status}, ${text.length} симв. Начало: ${head || '(пусто)'}`);
            throw new Error('BAD_RESPONSE');
        }
        return data;
    }

    // --- 3. Пагинация одного списка ---
    async function fetchPhotoList(ownerId, albumId, listOverride, onProgress) {
        let offset = 0;
        let total = null;
        const all = [];
        const seen = new Set();
        let attempt = 0;
        const list = listOverride || P.buildListParam(ownerId, albumId);
        // Страховка от рассинхрона с VK: если реальный список короче объявленного
        // total, честно останавливаемся по прыжкам offset'а, а не по total.
        const offsets = [0];

        while (true) {
            const fields = {
                act: 'show',
                al: '1',
                direction: '1',
                list,
                offset: String(offset)
            };

            let data;
            try {
                data = await postAlPhotos(fields);
                attempt = 0;
            } catch (error) {
                attempt += 1;
                const fatal = ['AUTH_REQUIRED', 'CAPTCHA'].includes(error.message);
                if (fatal || attempt > MAX_RETRIES) {
                    // Возвращаем то, что уже собрали — частичный результат полезнее, чем ничего.
                    onProgress?.({
                        offset,
                        total,
                        collected: all.length,
                        warning: error.message
                    });
                    return { photos: all, total, error: error.message, ended: null };
                }
                // Экспоненциальный бэкофф с потолком.
                const wait = Math.min(60000, jitter() * Math.pow(2, attempt));
                console.warn(`ByeByeVK: повтор ${attempt}/${MAX_RETRIES} через ${Math.round(wait)} мс`, error.message);
                await sleep(wait);
                continue;
            }

            if (total == null) total = P.getTotal(data);

            const pagePhotos = P.normalizePhotos(data);
            // pagePhotos — только строки с распознанным url; строки, которые
            // normalizePhotos отбросила, всё равно занимают место в списке VK,
            // поэтому шаг считаем по сырой длине пакета.
            const info = P.getPhotoPageInfo(data);
            if (info.total != null && total != null && info.total > total) {
                log('info', `${list}: VK пересмотрел total ${total} → ${info.total}`);
                total = info.total;
            }

            // VK добивает последний пакет уже показанными фото. Их нельзя
            // отбросить «навсегда»: если сортировка ниже изменится, дубли
            // окажутся настоящими фото. Поэтому просто не добавляем их сейчас.
            const added = [];
            for (const photo of pagePhotos) {
                if (seen.has(photo.id)) continue;
                seen.add(photo.id);
                all.push(photo);
                added.push(photo);
            }
            const padded = pagePhotos.length - added.length;

            onProgress?.({
                offset,
                total,
                collected: all.length,
                pageSize: pagePhotos.length,
                newCount: added.length
            });
            // heartbeat каждого запроса — чтобы по журналу было видно, идёт ли сбор
            // Именованные альбомы: серверный next у VK заканчивается на 9 при
            // rawNext=0 и total в тысячи, поэтому шаг — START + длина пакета.
            // «Сохранённые» (_000) — лента с рекомендациями, у неё правила другие.
            const albumList = /^album(-?\d+)_\d+$/.test(list) && !list.endsWith('_000');
            if (albumList) {
                const head = P.getInner(data);
                log('info', `${list}: offset ${offset}, +${added.length} новых из ${info.raw}` +
                    ` (всего ${all.length}${total != null ? '/' + total : ''})` +
                    `, payload[1]=${JSON.stringify(head && head[1])}, rawNext=${JSON.stringify(P.rawNext(data))}`);
            } else {
                log('info', `${list}: offset ${offset}, +${added.length} новых из ${info.raw}` +
                    ` (всего ${all.length}${total != null ? '/' + total : ''})` +
                    `, next=${JSON.stringify(P.getNextOffset(data, offset))}` +
                    `, rawNext=${JSON.stringify(P.rawNext(data))}` +
                    (padded ? `, повторов в пакете ${padded}` : ''));
            }

            // Конец списка — только два честных признака: пустой пакет или
            // серверный offset, который не двигает сбор вперёд.
            if (pagePhotos.length === 0) return { photos: all, total, error: null, ended: 'пустой пакет' };
            // VK объявил больший total, но отдаёт по 10 фото уже собранного
            // начала — дальше двигаться бессмысленно, иначе это бесконечный цикл.
            if (added.length === 0) {
                return { photos: all, total, error: null, ended: 'в пакете нет новых фото' };
            }

            // VK пишет next=null и на неполном пакете, и на полном — разница
            // только в размере: раньше второй запрос за теми же фото (пустой
            // для владельца) считался повтором и сулил лишний round-trip.
            // «Сохранённые» отдают 9 фото на total=1410 с rawNext=0: лента
            // там перемешана с рекомендациями, и неполный пакет ≠ конец.
            // Поэтому неполный пакет обрывает сбор только когда total закрыт.
            // Альбом с тысячами фото: rawNext=0 в живом VK значит «дальше нет»
            // только у лент с рекомендациями. Здесь идём по алфавиту до пустого
            // пакета — счётчики VK (total, rawNext) для этого списка врут.
            const exhausted = !albumList && (total == null || all.length >= total);
            const shortPage = info.raw > 0 && info.raw < 10;
            const next = P.getNextOffset(data, offset);
            // Альбом: пачки по 10 идут до пустой. rawNext=0 на каждой — не конец.
            if (albumList) {
                offsets.push(offset + info.raw);
                offset += info.raw;
                await sleep(jitter());
                continue;
            }
            // Неполный пакет при незакрытом total — VK говорит «считай сам»,
            // а не «конец»: так ведёт себя лента «Сохранённых».
            if (next === null && exhausted && !shortPage) {
                return { photos: all, total, error: null, ended: 'последняя страница' };
            }
            if (next === null && !exhausted && !shortPage) {
                // Полный пакет и «дальше нет», хотя total не закрыт: список
                // короче объявленного. Другого шага у нас нет.
                return { photos: all, total, error: null, ended: 'VK закрыл список раньше total' };
            }
            if (next === null) {
                log('info', `${list}: VK не назвал следующий offset при total ${total}, шагаю по длине пакета`);
            }
            // Живой VK нумерует пакеты своим счётчиком (10 строк при offset 9,
            // 10 при 19) и часто возвращает номер прошлой позиции. Шаг не берём
            // у VK — он равен размеру пакета; повтор нового offset'а ловит
            // offsets ниже. Строку про повтор не печатаем: она выходила на
            // каждой странице (140 раз за прогон) и закрывала настоящие ошибки.
            const nextOffset = offset + info.raw;
            if (nextOffset <= offset) return { photos: all, total, error: null, ended: 'offset не растёт' };
            // Два одинаковых offset'а: offsetNext дошёл до offsetPrev, значит
            // предыдущий пакет уже отдал хвост списка.
            if (offsets.includes(nextOffset)) {
                return { photos: all, total, error: null, ended: `offset ${nextOffset} повторяется` };
            }
            offsets.push(nextOffset);
            offset = nextOffset;

            await sleep(jitter());
        }
    }

    // --- 3.5 Диагностика реальных запросов страницы ---
    // Перехват ставится в MAIN-мир страницы через chrome.scripting: инлайн
    // SCRIPT-тег VK режет своей CSP, а инъекция по разрешению расширения
    // CSP не проверяет вовсе. Ответы не читаются и не хранятся — только
    // метод и адрес. Ради списка альбомов: VK грузит его AJAX-ом, и без
    // этих адресов остаётся угадывать act= (неудачный опыт al_albums.php).
    const VK_WEB_HOSTS = ['https://vk.ru', 'https://vk.com'];
    let probeInstalledLogged = false;

    // probeInstallPage теперь живёт в background.js: функции, переданные в
    // executeScript, сериализуются, но лаконичнее держать её рядом с вызовом.

    // Список альбомов через накопленные адреса: если VK сам запросил
    // альбомы, повторяем ровно этот запрос и разбираем ответ. Это и есть
    // «самостоятельно определять альбомы» без ручного ввода ссылок.
    async function albumsFromProbe(ownerId) {
        const candidates = probeCalls.filter((call) => /album|photos/i.test(call.url || ''));
        for (const call of candidates) {
            try {
                // Тело POST не перехватывалось: отправляем без него. VK сам
                // дописывает недостающие параметры из сессии.
                const response = await fetch(call.url, {
                    method: call.method === 'GET' ? 'GET' : 'POST',
                    credentials: 'include',
                    headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: '*/*' }
                });
                const text = await response.text();
                if (!response.ok) continue;
                // stripJsonPrefix понимает и чистый JSON, и ответ с префиксом
                // for(;;); — второй парсер не нужен.
                const data = P.stripJsonPrefix(text);
                // show_albums отдаёт HTML-карточки в payload[0][0].
                const html = data && data.payload && data.payload[0] && data.payload[0][0];
                const albums = typeof html === 'string'
                    ? P.extractAlbums(html, ownerId)
                    : P.albumsFromJson(data, ownerId);
                if (albums.length) {
                    log('info', `Альбомы найдены по адресу ${call.method} ${call.url}: ${albums.map((a) => a.title).join(', ')}`);
                    return albums;
                }
            } catch { /* адрес не тот — пробуем следующий */ }
        }
        return [];
    }

    // В ISOLATED-мире у контент-скрипта есть только chrome.runtime: при
    // "world":"ISOLATED" в manifest API расширения туда не выдаётся (живой
    // прогон 2.7.9: chrome.scripting === undefined). Поэтому executeScript
    // выполняет фоновый скрипт, а кнопка ждёт его ответа.
    async function installRequestProbe() {
        if (!VK_WEB_HOSTS.includes(location.origin)) return { calls: [], installed: false };
        const answer = await sendToBackground({ type: 'PROBE_INSTALL' });
        if (!answer) return { calls: [], installed: false };
        // Сам факт установки — в журнал один раз: иначе каждая кнопка
        // повторяет строку и прячет настоящую причину сбоя.
        if (answer.installed && !probeInstalledLogged) {
            probeInstalledLogged = true;
            log('info', 'Перехват запросов страницы включён: адреса AJAX-вызовов VK попадут в журнал.');
        } else if (!answer.installed && answer.error) {
            log('info', `Перехват запросов не включился: ${answer.error}`);
        }
        return { calls: answer.calls || [], installed: Boolean(answer.installed) };
    }

    // Каждые 2.5 с фоновый скрипт вычитывает MAIN-мир и отвечает, что нового:
    // вкладку он знает сам, а контент-скрипту executeScript недоступен.
    let probeTimer = null;
    function startProbeReporter(jobId) {
        if (probeTimer) return;
        probeTimer = setInterval(async () => {
            if (!VK_WEB_HOSTS.includes(location.origin)) {
                clearInterval(probeTimer);
                probeTimer = null;
                return;
            }
            const answer = await sendToBackground({ type: 'PROBE_CALLS', jobId });
            if (!answer || answer.status === 'stale') {
                clearInterval(probeTimer);
                probeTimer = null;
                return;
            }
            if (answer.calls?.length) rememberProbeCalls(answer.calls);
            if (answer.status === 'closed') {
                clearInterval(probeTimer);
                probeTimer = null;
            }
        }, 2500);
    }

    // --- 4. Список альбомов владельца ---
    // Отдельного AJAX-эндпоинта со списком альбомов нет (ни в gallery-dl, ни в
    // найденной документации). Поэтому берём его со страницы слайдбокса
    // /albums<id>, которую VK открывает в том же окне: это обычный HTML-документ,
    // cookie подставляются сами. Если VK изменит адрес, в журнал уйдёт статус.
    // Карточки альбомов отдаёт серверная разметка страницы ФОТО (/photos<id>),
    // а не /albums<id>: там id бывают только в ленивом пакете (см. docs/vk-albums-research.md).
    async function fetchAlbumsPage(ownerId) {
        const candidates = [
            VK_HOST + '/photos' + ownerId + '?rev=1',
            VK_HOST + '/photos' + ownerId,
            VK_HOST + '/photos' + ownerId + '?act=albums',
            VK_HOST + '/albums' + ownerId
        ];
        for (const url of candidates) {
            const response = await fetch(url, { credentials: 'include' });
            const html = await response.text();
            const fatal = P.classifyResponse(response.status, html, response.url);
            if (fatal) throw new Error(fatal);
            const albums = P.extractAlbums(html, ownerId);
            // Подсказки на случай, если страница не про альбомы: другой формат id
            // или ссылка на отдельную страницу albums.php.
            const hits = (re) => (html.match(re) || []).length;
            log('info', `${url.replace(VK_HOST, '')}: HTTP ${response.status}, ${html.length} симв., альбомов ${albums.length}, ` +
                `album-ссылок ${hits(/album-?\d+_/g)}, photos-ссылок ${hits(/photos-?\d+_/g)}, albums\\.php ${hits(/albums\\.php/g)}`);
            if (albums.length) return albums;
        }
        return [];
    }

    // Боковая панель раздела «Фото» открытой страницы: единственное место,
    // где VK пишет названия альбомов. Читаем без запросов — только разметку.
    function pageAlbumMenu(ownerId) {
        const clean = (text) => (text || '').replace(/\s+/g, ' ').trim();
        const items = [];
        const pattern = new RegExp('/album' + String(ownerId).replace('-', '-?') + '_(\\d+)(?!\\d)');
        for (const link of document.querySelectorAll('a[href*="/album"]')) {
            const href = link.getAttribute('href') || '';
            const match = href.match(pattern);
            if (!match) continue;
            const title = clean(link.textContent) || clean(link.getAttribute('aria-label'));
            if (title) items.push({ id: match[1], title });
        }
        // Панель может ещё не отрисоваться — тогда отдаём пусто, а не ждём.
        return items;
    }

    async function fetchAlbumMenu(ownerId, knownIds) {
        const items = pageAlbumMenu(ownerId);
        // Панели на странице нет — берём страницу «Фото» владельца и ищем
        // названия там; id из knownIds заменяют безымянные «Альбом N».
        const albums = items.length ? items : await fetchAlbumsPage(ownerId);
        const titles = new Map(albums.map((album) => [String(album.id), album.title]));
        return knownIds.map((id) => ({ id, title: titles.get(String(id)) || 'Альбом ' + id }));
    }

    // Список альбомов: тот же al_photos.php, но act=show_albums (найдено в
    // живом бандле VK, см. docs/vk-albums-research.md). Ответ — HTML-карточки
    // в <!--{json}-->, поэтому named-ответ идёт в extractAlbums.
    async function fetchAlbumsAjax(ownerId, offset, part) {
        const body = new URLSearchParams({ act: 'show_albums', owner: String(ownerId), al: '1' });
        if (offset != null) body.set('offset', String(offset));
        if (part) body.set('part', '1');
        const response = await fetch(`${location.origin}/al_photos.php`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
            body: body.toString()
        });
        if (!response.ok) return null;
        const text = await response.text();
        // VK оборачивает JSON в for(;;); или <!-- --> — снимаем обе обёртки.
        const json = P.stripJsonPrefix(text.replace(/^<!--/, '').replace(/-->$/, ''));
        const card = json && json.payload && json.payload[0];
        if (!Array.isArray(card) || typeof card[0] !== 'string') return null;
        return { html: card[0], next: card[1] || null };
    }

    async function fetchAlbumsByAct(ownerId) {
        const found = new Map();
        let offset = null;
        let part = false;
        for (let page = 0; page < 20; page++) {
            const step = await fetchAlbumsAjax(ownerId, offset, part);
            if (!step) return found.size ? [...found].map(([id, title]) => ({ id, title })) : [];
            for (const album of P.extractAlbums(step.html, ownerId)) {
                if (!found.has(String(album.id))) found.set(String(album.id), album.title);
            }
            // Сервер отдаёт {offset,count,…}; идём дальше, пока offset растёт.
            const next = Number(step.next && step.next.offset);
            if (!Number.isFinite(next) || next <= 0 || (offset != null && next <= offset)) break;
            offset = next;
            part = true;
        }
        return [...found].map(([id, title]) => ({ id, title }));
    }

    async function fetchAlbums(ownerId) {
        // 1. Панель на открытой странице: названия, добытые VK-ом самим.
        const items = pageAlbumMenu(ownerId);
        if (items.length) return items;
        // 2. Прямой ajax-акт: работает без открытия раздела «Фото».
        const byAct = await fetchAlbumsByAct(ownerId).catch(() => []);
        if (byAct.length) return byAct;
        // 3. Адреса, которые VK запросил на этой вкладке: повторяем запрос
        //    и разбираем ответ. Это и есть «определять альбомы самому».
        const fromProbe = await albumsFromProbe(ownerId);
        if (fromProbe.length) return fromProbe;
        // 3. Серверный HTML — для тех страниц, где VK всё ещё его отдаёт.
        try {
            return await fetchAlbumsPage(ownerId);
        } catch (error) {
            // Альбомы не критичны: фото профиля соберутся и без этого.
            log('error', `Список альбомов не получен: ${error.message}`);
            return [];
        }
    }

    // --- 5. Оценка объёма ---
    // Одно фото из фото профиля стоит в VK первой строкой при любом offset —
    // total из этого ответа и есть общее число фото владельца. Это оценка:
    // она не влияет на сбор, только на прогресс-бар.
    async function estimateTotal(ownerId, listOverride) {
        try {
            const first = await postAlPhotos({
                act: 'show',
                al: '1',
                direction: '1',
                list: listOverride || P.buildListParam(ownerId, null),
                offset: '0'
            });
            return P.getTotal(first);
        } catch (error) {
            log('info', `Оценку объёма получить не удалось: ${error.message}`);
            return null;
        }
    }

    // --- 6. Основной поток ---
    function sendToBackground(message) {
        return new Promise((resolve) => {
            chrome.runtime.sendMessage(message, (response) => {
                if (chrome.runtime.lastError) {
                    resolve(null);
                } else {
                    resolve(response);
                }
            });
        });
    }

    // Журнал для popup: пользователь видит шаги без DevTools.
    let logJobId = null;
    function log(level, text) {
        console.log(`ByeByeVK [${level}]: ${text}`);
        // Попап может быть закрыт — тогда ответа не будет, это нормально.
        chrome.runtime.sendMessage({ type: 'LOG', jobId: logJobId, level, text }, () => void chrome.runtime.lastError);
    }

    // sources: какие из кнопок нажаты ('profile' | 'saved' | 'albums' | 'music').
    // Пустой/неизвестный набор — все источники, как раньше.
    const SOURCE_KEYS = ['profile', 'saved', 'albums', 'music'];
    const SOURCE_TITLES = { profile: 'профиль', saved: 'сохранённые', albums: 'альбомы', music: 'музыка' };

    // --- Сбор списка музыки ---
    // Тот же al_audio.php, но act=load_section: имя акта взято из живого
    // бандла VK (см. docs), а не придумано. Ответ анонимно — {"payload":[0,[]]},
    // поэтому пустой пакет здесь значит «нет треков», а не «ошибка».
    // access_hash нужен только для чужих плейлистов; свой список отдаётся
    // без него, поэтому поле пустое.
    async function fetchAudioList(ownerId, onProgress) {
        const all = [];
        const seen = new Set();
        let offset = 0;
        let total = null;
        let emptyPages = 0;
        // Пакет без новых треков — признак того, что VK отдаёт уже собранное.
        // Раньше этот случай ловился только при известном total, и без него
        // цикл крутился 2000 итераций по 250–600 мс — это и выглядело как
        // «бесконечный сбор».
        let stalled = 0;
        const DEADLINE_MS = 120_000;
        const startedAt = Date.now();
        for (let page = 0; page < 500; page += 1) {
            if (Date.now() - startedAt > DEADLINE_MS && !all.length) {
                return { audios: all, total, error: null, ended: 'нет ответа за 2 минуты' };
            }
            if (stalled >= 3) {
                return { audios: all, total, error: null, ended: `${stalled} страниц без новых треков` };
            }
            const fields = {
                act: 'load_section',
                al: '1',
                owner_id: String(ownerId),
                offset: String(offset),
                type: 'my'
            };
            let data;
            try {
                data = await postAlPhotos(fields, '/al_audio.php');
            } catch (error) {
                onProgress?.({ offset, total, collected: all.length, warning: error.message });
                return { audios: all, total, error: error.message, ended: null };
            }
            if (total == null) total = P.getAudioTotal(data);
            const pageAudios = P.normalizeAudios(data);
            // Сырую длину пакета считаем до дедупликации: VK может прислать
            // уже собранные треки, но offset при этом всё равно двигается.
            const raw = P.getAudioList(data) || [];
            const added = [];
            for (const audio of pageAudios) {
                if (seen.has(audio.id)) continue;
                seen.add(audio.id);
                all.push(audio);
                added.push(audio);
            }
            log('info', `load_section: offset ${offset}, новых ${added.length} из ${raw.length}` +
                ` (всего ${all.length}${total != null ? '/' + total : ''})` +
                `${raw.length && !added.length ? ', повторов подряд ' + (stalled + 1) : ''}`);
            onProgress?.({ offset, total, collected: all.length, newCount: added.length });
            // Пустой пакет — единственный честный признак конца: total у этого
            // акта не документирован. Второй пустой подряд на случай, если VK
            // отдаёт пустую страницу между блоками.
            if (!raw.length) {
                emptyPages += 1;
                if (emptyPages >= 2) return { audios: all, total, error: null, ended: 'пустой пакет' };
            } else {
                emptyPages = 0;
            }
            // Непустой пакет без новых треков: VK повторяет уже собранное
            // (та же беда, что у альбомов). Считаем подряд и останавливаем.
            if (raw.length && !added.length) {
                stalled += 1;
            } else if (added.length) {
                stalled = 0;
            }
            // Пакет без новых треков и без роста total — дальше только дубли.
            if (raw.length && !added.length && total != null && all.length >= total) {
                return { audios: all, total, error: null, ended: 'список закрыт' };
            }
            // Смещение двигаем по длине сырого пакета, но не меньше единицы:
            // VK может вернуть пустую строку, и offset тогда не сдвинется.
            offset += raw.length || 10;
            await sleep(jitter());
        }
        return { audios: all, total, error: null, ended: 'лимит страниц' };
    }

    let running = false;
    // Перехваченные адреса за время сбора: без них повторять запрос нечего.
    const probeCalls = [];
    const probeSeen = new Set();
    function rememberProbeCalls(calls) {
        for (const call of calls || []) {
            if (!call?.url) continue;
            const key = call.method + ' ' + call.url;
            if (probeSeen.has(key)) continue;
            probeSeen.add(key);
            probeCalls.push(call);
        }
    }

    async function startExport({ sources } = {}) {
        if (running) return { status: 'already_running' };
        const wanted = new Set(SOURCE_KEYS.filter((key) => !Array.isArray(sources) || sources.includes(key)));

        const owner = detectOwner();
        if (!owner) {
            return { status: 'error', error: 'Не удалось определить владельца страницы. Откройте профиль или альбом VK.' };
        }

        running = true;
        const jobId = crypto.randomUUID();
        logJobId = jobId;
        probeCalls.length = 0;
        probeSeen.clear();
        // Перехват — до запросов, и установка стартует сессию сбора в фоне
        // (probeUntil ставится там же). Если она не успела — повтор ставит.
        await installRequestProbe();
        startProbeReporter(jobId);
        const ownerName = detectOwnerName();

        // Список с нулевым id («Сохранённые») есть и у человека, и у
        // сообщества. Текущее значение правильное только если это сообщество:
        // VK подтверждает его id через window.vk.gid / public-ссылку.
        // Иначе владельцу нулевого списка текущим профилем не пользуемся.
        const pageOwnerId = P.negateCommunityOwner(owner.ownerId, document.documentElement.outerHTML);
        // /album<owner>_<id> в самом URL показывает ровно один альбом — это
        // и есть намерение пользователя. /photo…?z=… — отдельное фото, его
        // перекрытие не считается; смотрим только путь без z=/w=.
        const directAlbum = P.albumFromPagePath(location.pathname);

        log('info', `Страница: ${location.host}${location.pathname}; владелец ${owner.ownerId} (${owner.kind}${owner.albumId != null ? ', альбом ' + owner.albumId : ''})`);

        await sendToBackground({
            type: 'EXPORT_STARTED',
            jobId,
            owner: { ...owner, ownerId: pageOwnerId },
            ownerName
            // tabId фон берёт из sender.tab самого сообщения.
        });

        try {
            // Набор списков собирается из выбранных источников:
            //  profile → альбом фото профиля (id 0) или photos<owner>,
            //  saved   → album<owner>_000 (виртуальный альбом сохранённых фото),
            //  albums  → каждое название со страницы /photos<owner>.
            // Прямой URL одного альбома перекрывает кнопку: там видно, что
            // пользователь хочет именно этот альбом.
            let lists;
            if (directAlbum) {
                // В URL VK сохранённые фотографии обозначены именно суффиксом _000.
                // Не преобразуем его в число: Number('000') === 0, а это фото профиля.
                const isSavedAlbum = directAlbum.albumId === '000';
                lists = [{
                    albumId: isSavedAlbum ? null : directAlbum.albumId,
                    listOverride: isSavedAlbum ? P.buildListParam(pageOwnerId, '000') : null,
                    title: isSavedAlbum ? 'Сохранённые фото' : 'Альбом ' + directAlbum.albumId,
                    source: isSavedAlbum ? 'saved' : 'albums'
                }];
            } else {
                lists = [];

                if (wanted.has('albums')) {
                    log('info', `Ищу альбомы владельца ${pageOwnerId}: боковая панель и страница /photos${pageOwnerId}…`);
                    const fromPage = (await fetchAlbums(pageOwnerId)).filter((album) => album.id !== null);
                    const albums = await fetchAlbumMenu(pageOwnerId, fromPage.map((album) => album.id));
                    log(albums.length ? 'info' : 'error', albums.length
                        ? `Альбомов найдено: ${albums.length} (${albums.map((a) => a.title).join(', ')})`
                        : `Именованных альбомов не найдено (id ${pageOwnerId}). Проверьте, что открыт нужный профиль.`);
                    const seenAlbums = new Set();
                    const candidates = [
                        ...albums.map((album) => ({ albumId: Number(album.id), title: album.title })),
                        // Названия из панели не нашлись — берём id со страницы.
                        ...fromPage.map((album) => ({ albumId: Number(album.id), title: album.title, fromPage: true }))
                    ];
                    for (const candidate of candidates) {
                        // Фото профиля и «Сохранённые» уже идут отдельными
                        // кнопками: в «Альбомы» их не дублируем.
                        if (candidate.albumId === 0 || seenAlbums.has(candidate.albumId)) continue;
                        seenAlbums.add(candidate.albumId);
                        lists.push({ ...candidate, source: 'albums' });
                    }
                }

                // Фото профиля иконкой уходят в альбом 0, а не в поток photos<owner>,
                // где к 3 своим фото примешиваются тысячи чужих из сообществ.
                if (wanted.has('profile')) {
                    lists.push({
                        albumId: 0,
                        listOverride: pageOwnerId > 0 ? null : P.buildListParam(pageOwnerId, 0),
                        title: 'Фото профиля',
                        source: 'profile'
                    });
                }
                if (wanted.has('saved')) {
                    lists.push({
                        listOverride: P.buildListParam(pageOwnerId, '000'),
                        title: 'Сохранённые фото',
                        source: 'saved'
                    });
                }

                // Оценка объёма, чтобы прогресс-бар в попапе не был пустым до
                // конца сбора: один запрос к тому же списку, что идёт первым.
                if (lists.length) {
                    const expected = await estimateTotal(pageOwnerId, lists[0].listOverride || null);
                    if (expected) await sendToBackground({ type: 'EXPORT_EXPECTED', jobId, total: expected });
                }
            }

            for (const target of lists) {
                const listName = target.listOverride || P.buildListParam(owner.ownerId, target.albumId);
                log('info', `Запрос «${target.title}» (list=${listName})…`);
                const result = await fetchPhotoList(
                    pageOwnerId,
                    target.albumId,
                    target.listOverride,
                    (progress) => sendToBackground({
                        type: 'EXPORT_PROGRESS',
                        jobId,
                        album: `${target.title}${target.source ? ' (' + SOURCE_TITLES[target.source] + ')' : ''}`,
                        ...progress
                    })
                );
                // «из N» без причины остановки бесполезно: прошлый прогон так и
                // скрыл обрыв на 11450 из 20459.
                const short = result.total != null && result.photos.length < result.total;
                log(short ? 'error' : 'info',
                    `«${target.title}»: фото ${result.photos.length}${result.total != null ? ' из ' + result.total : ''}` +
                    `${result.error ? ', ошибка: ' + result.error : ''}` +
                    `${short ? ', остановлено: ' + (result.ended || result.error || 'причина неизвестна') : ''}`);
                if (result.photos.length) {
                    await sendToBackground({
                        type: 'EXPORT_BATCH',
                        jobId,
                        owner: { ...owner, ownerId: pageOwnerId },
                        ownerName,
                        album: target.title,
                        source: target.source || null,
                        photos: result.photos
                    });
                }
                if (result.error && ['AUTH_REQUIRED', 'CAPTCHA'].includes(result.error)) {
                    await sendToBackground({ type: 'EXPORT_ERROR', jobId, error: result.error });
                    return { status: 'error', error: result.error };
                }
            }

            // Музыка — отдельный эндпоинт и отдельный формат выдачи: здесь
            // собирается только список треков. Файлы не запрашиваются.
            if (wanted.has('music')) {
                log('info', `Запрос списка музыки владельца ${pageOwnerId} (al_audio.php act=load_section)…`);
                const result = await fetchAudioList(pageOwnerId, (progress) => sendToBackground({
                    type: 'EXPORT_PROGRESS',
                    jobId,
                    album: 'Музыка (список)',
                    ...progress
                }));
                log(result.audios.length ? 'info' : 'error',
                    `Музыка: треков ${result.audios.length}${result.total != null ? ' из ' + result.total : ''}` +
                    `${result.error ? ', ошибка: ' + result.error : ''}` +
                    `${result.ended ? ', стоп: ' + result.ended : ''}`);
                if (result.audios.length) {
                    await sendToBackground({
                        type: 'EXPORT_AUDIOS',
                        jobId,
                        owner: { ...owner, ownerId: pageOwnerId },
                        ownerName,
                        audios: result.audios
                    });
                }
                if (result.error && ['AUTH_REQUIRED', 'CAPTCHA'].includes(result.error)) {
                    await sendToBackground({ type: 'EXPORT_ERROR', jobId, error: result.error });
                    return { status: 'error', error: result.error };
                }
            }

            await sendToBackground({ type: 'EXPORT_COLLECTED', jobId });
            return { status: 'collected' };
        } catch (error) {
            console.error('ByeByeVK: сбор прерван', error);
            await sendToBackground({ type: 'EXPORT_ERROR', jobId, error: String(error.message || error) });
            return { status: 'error', error: String(error.message || error) };
        } finally {
            running = false;
        }
    }

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        // PING нужен SW, чтобы понять, что скрипт уже живёт на вкладке.
        // Ответ обязан уйти синхронно: тот же канал, что и у START_EXPORT,
        // закрывается при первом await.
        if (message?.type === 'PING') {
            // Версию отдаём в ответе: страница без обновления держит старую
            // копию скрипта, а по журналу это не видно — молчаливо работают
            // старые правила сбора и старый формат строк.
            sendResponse({ status: 'pong', build: BUILD });
            return;
        }
        // Offscreen просит данные фото: качает их здесь, на странице vk.ru.
        // Из offscreen запрос к CDN умирает на CORS (Failed to fetch), а у
        // страницы есть и origin VK, и сессионные cookies.
        if (message?.type === 'NEED_PHOTOS') {
            sendPhotos(message.jobId, message.photoIds || [], message.photos || []).then(sendResponse).catch((error) => {
                sendResponse({ status: 'error', error: String(error.message || error) });
            });
            return true; // качаем асинхронно
        }
        if (message?.type !== 'START_EXPORT') return;
        // sendResponse живёт только пока обработчик не вернул управление:
        // любой await до ответа закрывает канал, и тогда в попапе появляется
        // «не удалось связаться со страницей» при полностью живом скрипте.
        // Поэтому отвечаем сразу, а сбор идёт следом.
        sendResponse({ status: 'started' });
        startExport(message).catch((error) => {
            log('error', `Сбор прерван: ${error.message || error}`);
        });
        return;
    });

    // --- 7. Отдача фото в offscreen ---
    // offscreen держит архив, но сам файлы не качает: он собирает только
    // ArrayBuffer'ы, которые присылает эта страница. Строки берём из IndexedDB,
    // а не из памяти: длинный экспорт может пережить перезагрузку вкладки, и
    // держать 20k url в массиве незачем.
    const PHOTO_FETCH_TIMEOUT = 60_000;
    const PHOTO_RETRIES = 2;
    // Прогон «Сохранённых» (23.11.2026, 10 из 1409): часть ссылок отдаёт 404
    // сама по себе (протухшая подпись в `?cs=Wx0`). У VK тот же кадр лежит в
    // соседних размерах — их список приходит в каждой строке, поэтому резерв
    // не требует ни одного лишнего запроса.
    function hasFallbacks(photo) {
        return Array.isArray(photo.urls) && photo.urls.length > 1;
    }

    function fallbackUrls(photo) {
        const list = Array.isArray(photo.urls) && photo.urls.length ? photo.urls : [photo.url];
        return list.filter((url) => url !== photo.url);
    }

    // Размеры есть не в старых строках: strategy переносится из memory в
    // IndexedDB, поэтому записи, сохранённые до 2.7.2, приходят без `urls`.
    // Такую строку добираем одним запросом к /photo<owner>_<pid>.
    // Страница фото отдаёт разметку, где рядом лежат все размеры кадра.
    // Берём ссылки из скрипта `like`/`pv_photo`, а не из DOM: DOM уже
    // подменён на «фото не найдено», если кадр удалён.
    async function loadPhotoRow(photo) {
        const [owner, pid] = String(photo.id).split('_');
        if (!owner || !pid) return null;
        try {
            const response = await fetch(`/photo${owner}_${pid}`, { credentials: 'include' });
            if (!response.ok) return null;
            const html = await response.text();
            const found = [];
            const seen = new Set();
            for (const size of ['w', 'z', 'y', 'x', 'r', 'q', 'p', 'o']) {
                const re = new RegExp(`"${size}_src"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"`, 'g');
                let m;
                while ((m = re.exec(html))) {
                    let url;
                    try {
                        url = JSON.parse('"' + m[1] + '"');
                    } catch {
                        continue;
                    }
                    url = url.replace(/\/imp[fg]\//g, '/');
                    if (seen.has(url)) continue;
                    seen.add(url);
                    found.push(url);
                }
            }
            const extra = found.filter((url) => url !== photo.url);
            return extra.length ? extra : null;
        } catch {
            return null;
        }
    }

    function getPhotos(ids) {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('byebyevk', 1);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains('photos')) {
                    db.createObjectStore('photos', { keyPath: 'id' });
                }
            };
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction('photos', 'readonly');
                const store = tx.objectStore('photos');
                const found = new Map();
                for (const id of ids) {
                    const get = store.get(id);
                    get.onsuccess = () => {
                        if (get.result) found.set(id, get.result);
                    };
                }
                tx.oncomplete = () => {
                    db.close();
                    resolve(ids.map((id) => found.get(id)).filter(Boolean));
                };
                tx.onerror = () => {
                    db.close();
                    reject(tx.error);
                };
            };
        });
    }

    function photoFileName(photo, mime) {
        const ext = {
            'image/jpeg': 'jpg',
            'image/png': 'png',
            'image/webp': 'webp',
            'image/gif': 'gif',
            'image/avif': 'avif'
        }[String(mime || '').toLowerCase()] || null;
        if (!ext) return null;
        return `${String(photo.id).split('_').pop()}.${ext}`;
    }

    async function fetchPhotoBody(photo) {
        try {
            return await fetchPhotoUrl(photo, photo.url);
        } catch (error) {
            // 404 на одном размере не значит «фото нет»: те же байты VK
            // хранит под подписью другого размера (cs=…x0, quality=…).
            let retry = fallbackUrls(photo);
            if (!retry.length) {
                // Строка из старого прогона: размеров в ней нет. Добираем со
                // страницы фото. Одна неудачная ссылка стоит один запрос —
                // их в живом прогоне 10 из 1409.
                retry = (await loadPhotoRow(photo)) || [];
                if (retry.length) log('info', `${photo.id}: размеры взяты со страницы фото`);
            }
            for (const url of retry) {
                try {
                    const body = await fetchPhotoUrl(photo, url);
                    log('info', `${photo.id}: основной размер ${error.message}, взят резерв ${shortUrl(url)}`);
                    return body;
                } catch { /* следующий размер */ }
            }
            // Ни основной размер, ни резерв, ни страница фото не дали ссылки —
            // это не сбой сети, а удалённое фото: в failures.json нужна
            // причина, по которой пользователь ничего не сделает.
            throw new Error(`${error.message}: ни один размер и страница фото не дали файл — фото удалено в VK`);
        }
    }

    function shortUrl(url) {
        try {
            const u = new URL(url);
            return `${u.host}${u.pathname.slice(0, 40)}…`;
        } catch {
            return String(url).slice(0, 50);
        }
    }

    async function fetchPhotoUrl(photo, url) {
        // Прямой fetch к sun9-*.vkuserphoto.ru давал в offscreen CORS-провал.
        // Теперь запрос идёт из content script (песочница ISOLATED), где
        // host_permissions на vkuserphoto.ru снимают CORS, а cookies уже
        // сессии браузера — ничего запрашивать у пользователя не приходится.
        // fetch остаётся запасным путём: VK сам грузит CDN обычным fetch,
        // и если браузер кэширует ответ без CORS-заголовков, чтение пройдёт.
        const viaXhr = (() => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', url, false); // sync — самый простой путь, см. ниже fetch
            xhr.responseType = 'arraybuffer';
            try {
                xhr.send();
            } catch (error) {
                return null; // синхронный XHR запрещён в этом контексте — идём через fetch
            }
            return xhr;
        })();
        const viaXhrStatus = viaXhr && viaXhr.status;
        if (viaXhr && viaXhrStatus >= 200 && viaXhrStatus < 300 && viaXhr.response && viaXhr.response.byteLength) {
            return { arrayBuffer: viaXhr.response, fileName: photoFileName(photo, viaXhr.getResponseHeader('content-type')) };
        }
        let lastError = viaXhrStatus ? `HTTP_${viaXhrStatus}` : 'NETWORK: XHR не получил ответа';
        for (let attempt = 0; attempt <= PHOTO_RETRIES; attempt += 1) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), PHOTO_FETCH_TIMEOUT);
            try {
                // credentials:'omit' — CDN отдаёт картинки без авторизации, а с
                // 'include' запрос падал уже в offscreen (CORS + куки чужого домена).
                const response = await fetch(url, {
                    credentials: 'omit',
                    signal: controller.signal
                });
                if (!response.ok) {
                    lastError = `HTTP_${response.status}`;
                } else {
                    const buffer = await response.arrayBuffer();
                    if (buffer.byteLength) {
                        return { arrayBuffer: buffer, fileName: photoFileName(photo, response.headers.get('content-type')) };
                    }
                    lastError = 'EMPTY_BODY: CDN вернул пустой ответ';
                }
            } catch (error) {
                lastError = error.name === 'AbortError'
                    ? 'TIMEOUT: CDN не ответил за минуту'
                    : `NETWORK: ${error.message}`;
            } finally {
                clearTimeout(timer);
            }
            await sleep(jitter() * (attempt + 1));
        }
        throw new Error(lastError);
    }

    // Партиями: 20k фото разом в IndexedDB-запросах — это тысячи живых
    // транзакций и сообщений, а offscreen всё равно ждёт 4–8 фото вперёд.
    const PHOTO_PART = 4;
    // Синхронный XHR (единственный путь, доступный в MAIN-мире) блокирует
    // вкладку на время одного файла — распараллеливать его значит заморозить
    // страницу на столько же.
    let photoQueue = Promise.resolve();

    function sendPhotos(jobId, ids, given) {
        const run = photoQueue.then(() => sendPhotosNow(jobId, ids, given));
        photoQueue = run.catch(() => {});
        return run;
    }

    async function sendPhotosNow(jobId, ids, given) {
        if (!ids.length) return { status: 'ok' };
        log('info', `Страница: запрошено фото ${ids.length}`);
        // Берём url из запроса: IndexedDB здесь принадлежит vk.ru, а не расширению.
        const photos = given && given.length ? given : await getPhotos(ids);
        const missing = ids.filter((id) => !photos.some((photo) => photo.id === id));
        if (missing.length) {
            await postToOffscreen({
                type: 'PHOTO_FAILED',
                photoIds: missing,
                error: 'STALLED: фото нет в собранном списке'
            });
        }
        // Маленькими партиями: offscreen ждёт 4 вперёд, и после каждой пачки
        // он просит следующую — параллелизм остаётся за ним.
        for (let index = 0; index < photos.length; index += PHOTO_PART) {
            const part = photos.slice(index, index + PHOTO_PART);
            for (const photo of part) {
                try {
                    const body = await fetchPhotoBody(photo);
                    log('info', `Страница: фото ${photo.id} скачано, ${body.arrayBuffer.byteLength} байт`);
                    await postToOffscreen({
                        type: 'PHOTO_PART',
                        photoId: photo.id,
                        photo: { id: photo.id, fileName: body.fileName, bytesB64: toBase64(body.arrayBuffer) }
                    });
                } catch (error) {
                    log('error', `Фото ${photo.id}: ${error.message}`);
                    await postToOffscreen({ type: 'PHOTO_FAILED', photoIds: [photo.id], error: error.message });
                }
            }
        }
        return { status: 'ok', count: photos.length };
    }

    // Отправка в offscreen идёт через SW (offscreen не видит страницу напрямую),
    // и в SW она асинхронная: ответа нет, только подтверждение приёма.
    // runtime.sendMessage — JSON: ArrayBuffer не проходит, шлём base64.
    function toBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
    }

    function postToOffscreen(message) {
        return sendToBackground({ target: 'offscreen', jobId: logJobId, ...message });
    }

    console.log('ByeByeVK: content script готов.');
})();
