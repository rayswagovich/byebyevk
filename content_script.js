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
    const BUILD = 22;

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
    // Тело читается байтами и декодируется по фактической кодировке: VK
    // отдаёт страницы в windows-1251, а response.text() всегда трактует их
    // как UTF-8 и заменяет всё нелатинское на U+FFFD («�»). Ошибка возникала
    // ещё до записи в CSV, поэтому BOM и настройки редактора её не лечили.
    let loggedEncoding = false;
    async function readBody(response) {
        const buffer = await response.arrayBuffer();
        const { text, encoding } = P.decodeBody(buffer, response.headers.get('content-type'));
        if (!loggedEncoding) {
            loggedEncoding = true;
            log('info', `Кодировка ответа: ${encoding}`);
        }
        return text;
    }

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

        const text = await readBody(response);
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
    // Фото сообщества VK отдаёт не целиком: полный альбом разложен по
    // профилям участников, и связка лежит в payload[1][4] — таблицей
    // { «0»: {id: <id сообщества>, offset: N}, «1»: … }. Отсюда переходы:
    // каждый следующий запрос идёт к al_photos.php уже от лица сообщества,
    // поэтому в поля добавляются его owner_id и actor_id.
    let donorsLogged = false;
    async function fetchPhotoList(ownerId, albumId, listOverride, onProgress) {
        let offset = 0;
        let total = null;
        const all = [];
        const seen = new Set();
        let attempt = 0;
        let list = listOverride || P.buildListParam(ownerId, albumId);
        // Чей сеанс называет запрос. У своего профиля это null: VK берёт
        // владельца из сессии, и лишние поля ему не нужны.
        let asOwner = null;
        // Продолжения по сообществам: очередь переходов [владелец, offset].
        // Без неё обход вставал на первом пакете общинного альбома.
        const donorQueue = [];
        const donorsSeen = new Set();
        // Переходы из последнего пакета. Объявлены здесь, а не внутри цикла:
        // решения «конец списка или переход» читают их после разбора.
        let donors = [];
        // Страховка от рассинхрона с VK: если реальный список короче объявленного
        // total, честно останавливаемся по прыжкам offset'а, а не по total.
        const offsets = [0];

        // Владелец, к которому перейдёт следующий запрос, и куда встать в его
        // списке: id сообщества всегда отрицательный и уже входит в list.
        function nextDonor() {
            while (donorQueue.length) {
                const step = donorQueue.shift();
                if (!step.ownerId || !albumId || !/^\d+$/.test(String(albumId))) {
                    // Переходы приходят только для альбомов: у потока
                    // photos<owner> своей таблицы продолжений не бывает.
                    return null;
                }
                // id сообщества всегда отрицательный, и он уже входит в list.
                return { list: 'album' + step.ownerId + '_' + albumId, offset: step.offset, asOwner: step.ownerId };
            }
            return null;
        }

        // Переходы из последнего пакета. Один и тот же владелец с тем же
        // offset'ом повторно не ставим: иначе цикл на пустом пакете.
        function enqueueDonors() {
            for (const donor of donors) {
                const key = donor.ownerId + '@' + donor.offset;
                if (donorsSeen.has(key)) continue;
                donorsSeen.add(key);
                if (donorQueue.length >= 200) break;
                donorQueue.push(donor);
            }
        }

        while (true) {
            // Отмена проверяется перед каждым пакетом: запрос к VK — самое
            // долгое место цикла, и ждать его после нажатия «Отмена» незачем.
            cancelCheckpoint();
            const fields = {
                act: 'show',
                al: '1',
                direction: '1',
                list,
                offset: String(offset)
            };
            // Сеанс сообщества: те же поля, но запрос говорит от его лица.
            // Проверено на клубе: без actor_id VK возвращает пакеты своего
            // профиля вместо альбома сообщества.
            if (asOwner != null) {
                fields.owner_id = String(asOwner);
                fields.actor_id = String(asOwner);
            }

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

            // Сообщества-«доноры»: VK кладёт в payload[1][4] таблицу вида
            // { "0": {"id": <club id>, "offset": N}, … }. Без неё альбом
            // сообщества не обойти: продолжение лежит уже в чужом al_photos.php.
            // Переменная живёт до конца итерации цикла: решения ниже — про
            // конец списка или переход — читают её уже после разбора пакета.
            donors = P.getPhotoDonors(data);
            if (donors.length && !donorsLogged) {
                donorsLogged = true;
                // id сообщества печатаем: по нему видно, куда перешёл сбор.
                // Токенов и section_id в ответе нет — там только числа.
                log('info', `${list}: VK отдал продолжение по сообществам — ` +
                    donors.map((d) => `id ${d.ownerId} с offset ${d.offset}`).join(', '));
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
                // Новых фото нет, но VK мог перевести сбор к следующему
                // сообществу — тогда это не конец, а переход.
                if (donors.length) {
                    enqueueDonors();
                    ({ list, offset, asOwner } = nextDonor() || {});
                    offsets.length = 0;
                    offsets.push(offset);
                    await sleep(jitter());
                    continue;
                }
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
            // Для сообщества пачка может оказаться последней в своём сеансе —
            // тогда VK называет следующего владельца в payload[1][4].
            if (albumList) {
                if (donors.length) {
                    enqueueDonors();
                    const step = nextDonor();
                    if (step) {
                        ({ list, offset, asOwner } = step);
                        offsets.length = 0;
                        offsets.push(offset);
                        await sleep(jitter());
                        continue;
                    }
                }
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
            // Следующая порция альбома сообщества: сеанс тот же, меняются
            // только offset и владелец. Проверяем это до вывода «конец»:
            // у сообществ next приходит нулевым почти всегда.
            if (donors.length) {
                enqueueDonors();
                const step = nextDonor();
                if (step) {
                    ({ list, offset, asOwner } = step);
                    offsets.length = 0;
                    offsets.push(offset);
                    await sleep(jitter());
                    continue;
                }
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
                const text = await readBody(response);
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
            const html = await readBody(response);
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
        const text = await readBody(response);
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

    // id текущего залогиненного пользователя из глобалов VK. Нужен, чтобы
    // отличить «мою музыку» (type=my) от чужого профиля: для чужого owner_id
    // VK игнорирует type=my и отвечает пустым списком.
    // --- Сбор списка музыки (только текст, без файлов) ---
    // al_audio.php act=load_section. Имя акта взято из живого бандла VK.
    // Остальные параметры (type=playlist, playlist_id=-1, is_loading_all=1,
    // пустой access_hash) — по реализациям сторонних клиентов и на живом VK
    // НЕ подтверждены. Поэтому в журнал уходят набор полей запроса и форма
    // первого ответа (ключи и типы, без значений): по ним видно, что угадано.
    // Раньше здесь стоял type=my/all — значений, которых у VK нет в бандле.
    // needUrl: формат M3U8 немыслим без ссылки на файл, поэтому её берём из
    // того же кортежа (поле 2). Для CSV/TXT/JSON ссылка по-прежнему не нужна.
    async function fetchAudioList(ownerId, onProgress, options = {}) {
        const all = [];
        const seen = new Set();
        let offset = 0;
        let total = null;
        // Пакеты без новых треков подряд: VK может повторять уже собранное.
        let stalled = 0;
        const DEADLINE_MS = 120_000;
        const startedAt = Date.now();
        const normalizeOptions = options.needUrl ? { needUrl: true } : {};
        for (let page = 0; page < 500; page += 1) {
            // Та же проверка, что и в цикле фото: список музыки идёт сотнями
            // пакетов, и без неё «Отмена» ждала бы конца обхода.
            cancelCheckpoint();
            if (!all.length && Date.now() - startedAt > DEADLINE_MS) {
                return { audios: all, total, error: null, ended: 'нет ответа за 2 минуты' };
            }
            if (stalled >= 3) {
                return { audios: all, total, error: null, ended: `${stalled} страниц без новых треков` };
            }
            const fields = {
                act: 'load_section',
                al: '1',
                type: 'playlist',
                owner_id: String(ownerId),
                playlist_id: '-1', // -1 — «все аудиозаписи владельца»
                offset: String(offset),
                access_hash: '',
                is_loading_all: '1'
            };
            let data;
            try {
                data = await postAlPhotos(fields, '/al_audio.php');
            } catch (error) {
                onProgress?.({ offset, total, collected: all.length, warning: error.message });
                return { audios: all, total, error: error.message, ended: null };
            }
            if (page === 0) {
                log('info', `load_section: поля запроса ${Object.keys(fields).join(', ')}; ` +
                    `форма ответа ${P.describeShape(data).slice(0, 700)}`);
            }

            const list = P.getAudioList(data) || [];
            const paging = P.getAudioPaging(data);
            if (total == null) total = P.getAudioTotal(data);
            const pageAudios = P.normalizeAudios(data, normalizeOptions);
            const added = [];
            for (const audio of pageAudios) {
                if (seen.has(audio.id)) continue;
                seen.add(audio.id);
                all.push(audio);
                added.push(audio);
            }
            log('info', `load_section: offset ${offset}, новых ${added.length} из ${list.length}` +
                ` (всего ${all.length}${total != null ? '/' + total : ''})` +
                `${paging.hasMore === null ? '' : ', hasMore=' + paging.hasMore}`);
            onProgress?.({ offset, total, collected: all.length, newCount: added.length });
            if (page % 10 === 0 && page > 0) {
                log('info', `Музыка: страница ${page}, offset ${offset}, собрано ${all.length}`);
            }

            // Пустой пакет — честный конец списка, а на первой странице ещё и
            // главный симптом: VK отвечает так и при неверных параметрах, и
            // без сессии, и когда музыки нет — по ответу их не различить.
            if (!list.length) {
                return {
                    audios: all,
                    total,
                    error: null,
                    ended: all.length ? 'пустой пакет' : 'пустой ответ на первый запрос'
                };
            }
            // Строки пришли, но ни одна не похожа на трек: формат отличается
            // от ожидаемого. Останавливаемся сразу и говорим об этом прямо,
            // а не крутим цикл до «3 страниц без новых».
            if (!pageAudios.length && !all.length) {
                log('error', `load_section: строк ${list.length}, но ни одна не распознана как трек. ` +
                    `Форма: ${P.describeShape(list[0]).slice(0, 300)}`);
                return { audios: all, total, error: 'UNKNOWN_FORMAT', ended: 'формат строк неизвестен' };
            }

            stalled = added.length ? 0 : stalled + 1;
            if (paging.hasMore === false) {
                return { audios: all, total, error: null, ended: 'VK: больше треков нет' };
            }
            if (total != null && all.length >= total) {
                return { audios: all, total, error: null, ended: 'получено заявленное число' };
            }
            // offset двигаем по серверному nextOffset, если он растёт, иначе
            // по длине пакета.
            offset = paging.nextOffset != null && paging.nextOffset > offset
                ? paging.nextOffset
                : offset + list.length;
            await sleep(jitter());
        }
        return { audios: all, total, error: null, ended: 'лимит страниц' };
    }

    let running = false;
    // Отмена снаружи. Прервать работающий цикл извне нельзя, поэтому фон
    // присылает метку, а сбор проверяет её перед каждым запросом к VK.
    let cancelRequested = false;
    let cancelLogged = false;
    // Бросается из места, где сбор обязан остановиться. Отдельный класс, чтобы
    // не смешивать отмену с сетевой ошибкой: пользователь увидит «отменено»,
    // а не «сеть не отвечает».
    class Cancelled extends Error {
        constructor() {
            super('CANCELLED');
            this.cancelled = true;
        }
    }

    function cancelCheckpoint() {
        if (!cancelRequested) return;
        if (!cancelLogged) {
            cancelLogged = true;
            log('info', 'Отмена: прекращаю запросы к VK.');
        }
        throw new Cancelled();
    }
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

    async function startExport({ sources, format, ownerId } = {}) {
        if (running) return { status: 'already_running' };
        const wanted = new Set(SOURCE_KEYS.filter((key) => !Array.isArray(sources) || sources.includes(key)));

        // Ручной id из попапа перекрывает страницу: пользователь просил не
        // переключать вкладки, поэтому владелец берётся из введённого числа.
        const manualId = Number.isSafeInteger(ownerId) && ownerId !== 0 ? ownerId : null;

        // Альбом из адреса страницы важнее ручного числа. Причина не в
        // удобстве: VK пишет минус у сообществ не всегда, а число у человека и
        // группы не пересекается, поэтому по одному числу отличить «моё
        // сообщество» от «человека с тем же номером» нельзя — а в адресе номер
        // и знак видит сам VK. Пользователь открыл ровно этот альбом, значит
        // его и качаем; ручное число ниже используется как обычный владелец.
        const pageAlbum = P.albumFromPagePath(location.pathname);
        // Совпал ли адрес страницы с введённым id: тогда качается именно
        // открытый альбом (albumId нужен ниже).
        const albumMatches = Boolean(pageAlbum) && manualId != null
            && Math.abs(pageAlbum.ownerId) === Math.abs(manualId);
        if (albumMatches) {
            const negated = P.negateCommunityOwner(pageAlbum.ownerId, document.documentElement.outerHTML);
            log('info', `Открыт альбом ${pageAlbum.albumId} владельца ${negated} — качаю его, ` +
                `id ${manualId} из поля ввода для этого не нужен`);
            // Знак не подтвердился — качаем по адресу как есть, но говорим об
            // этом в журнале. Раньше здесь был отказ; он превращал обычную
            // выгрузку в тупик, ничего не защищая: знак сомнителен, а качать
            // всё равно надо.
            if (pageAlbum.ownerId > 0 && negated === pageAlbum.ownerId) {
                log('info', `Страница не подтвердила, сообщество это или профиль, — беру id из адреса: ${pageAlbum.ownerId}`);
            }
        }

        const owner = albumMatches
            ? { ownerId: pageAlbum.ownerId, kind: 'albums' }
            : manualId != null
                ? { ownerId: manualId, kind: manualId < 0 ? 'group' : 'user', manual: true }
                : detectOwner();
        if (!owner) {
            // Ответ на START_EXPORT уже ушёл синхронно («started»), а его
            // результат никто не читает. Поэтому об ошибке нужно сказать
            // отдельным сообщением — иначе попап навсегда остаётся в
            // «Подготовка…», пока его не снимет сторож по таймауту.
            const error = 'Не удалось определить, чьи данные скачивать. '
                + 'Откройте вкладку с профилем или альбомом VK (vk.ru/photos<id>, vk.ru/album<id>_<id>) '
                + 'либо введите ID владельца в поле под заголовком — например 639313668 для человека '
                + 'или -227717739 для группы.';
            log('error', error);
            await sendToBackground({ type: 'EXPORT_ABORT', error });
            return { status: 'error', error };
        }

        running = true;
        // Метка отмены живёт один запуск: новый старт её снимает, иначе первый
        // же checkpoint бросил бы Cancelled сразу после нажатия кнопки.
        cancelRequested = false;
        cancelLogged = false;
        const jobId = crypto.randomUUID();
        logJobId = jobId;
        probeCalls.length = 0;
        probeSeen.clear();
        // Перехват — до запросов, и установка стартует сессию сбора в фоне
        // (probeUntil ставится там же). Если она не успела — повтор ставит.
        await installRequestProbe();
        startProbeReporter(jobId);
        // Имя владельца из заголовка чужой страницы — враньё: заголовок
        // описывает того, кто открыт во вкладке, а не того, чей id введён.
        const ownerName = owner.manual ? null : detectOwnerName();

        // Список с нулевым id («Сохранённые») есть и у человека, и у
        // сообщества. Текущее значение правильное только если это сообщество:
        // VK подтверждает его id через window.vk.gid / public-ссылку.
        // Иначе владельцу нулевого списка текущим профилем не пользуемся.
        const pageOwnerId = P.negateCommunityOwner(owner.ownerId, document.documentElement.outerHTML);
        // /album<owner>_<id> в самом URL показывает ровно один альбом — это
        // и есть намерение пользователя. /photo…?z=… — отдельное фото, его
        // перекрытие не считается; смотрим только путь без z=/w=.
        // Ручное число адресу не мешает: при совпадении номера (albumMatches)
        // качается открытый альбом, а при несовпадении — владелец из поля.
        const directAlbum = (albumMatches || manualId == null)
            ? P.albumFromPagePath(location.pathname)
            : null;
        // Номер альбома в ссылке хранится строкой: у сообщества «00» и «0» —
        // разные альбомы, а Number('00') свёл бы первый к нулю.
        if (directAlbum) directAlbum.albumId = String(directAlbum.albumId);

        // Знак владельца восстанавливаем сами. В ссылке минус перед id есть не
        // всегда: у сообщества -227717739 встречается и album227717739_00, и
        // album-227717739_00 — причём такие адреса попадаются и со страниц
        // обычных профилей. Две подсказки, в этом порядке:
        //  1) страница сама — профиль сообщества (её владелец уже отрицательный,
        //     и номер в ссылке совпадает с ним по модулю);
        //  2) разметка — есть ли на странице ссылка /club<id> или /public<id>
        //     (это же правило уже работает для «Сохранённых»).
        if (directAlbum && directAlbum.ownerId > 0) {
            const pageIsThisCommunity = pageOwnerId < 0 && Math.abs(pageOwnerId) === directAlbum.ownerId;
            const signed = pageIsThisCommunity
                ? pageOwnerId
                : P.negateCommunityOwner(directAlbum.ownerId, document.documentElement.outerHTML);
            if (signed < 0) {
                log('info', `Альбом ${directAlbum.albumId} в ссылке без минуса — это сообщество ${signed}`);
                directAlbum.ownerId = signed;
            }
        }
        if (directAlbum && directAlbum.ownerId < 0) {
            log('info', `Альбом сообщества: владелец ${directAlbum.ownerId}, альбом ${directAlbum.albumId}`);
        }

        log('info', owner.manual
            ? `Владелец из поля ввода: ${owner.ownerId} (${owner.kind}); страница ${location.host}${location.pathname} — только как источник сессии`
            : `Страница: ${location.host}${location.pathname}; владелец ${owner.ownerId} (${owner.kind}${owner.albumId != null ? ', альбом ' + owner.albumId : ''})`);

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
                // Владелец альбома берётся из ссылки: у сообщества id там
                // отрицательный, и именно он нужен в list=album<owner>_<id>.
                // Раньше брался владелец страницы, и у ссылки на чужой клуб
                // запрос уходил не туда.
                const albumOwner = directAlbum.ownerId || pageOwnerId;
                lists = [{
                    // id альбома остаётся строкой: «00» и «0» — разные альбомы
                    // сообщества, и Number('00') превратил бы первый в ноль.
                    albumId: isSavedAlbum ? null : directAlbum.albumId,
                    ownerId: albumOwner,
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

                    // Список альбомов не нашёлся — кнопка не должна остаться
                    // пустой: раньше она в этом случае не качала НИЧЕГО, то есть
                    // выглядела сломанной при вполне живых фото. Запасной путь —
                    // открытый альбом из адреса, а без него — все фото владельца.
                    if (!lists.length) {
                        const fromAddress = P.albumFromPagePath(location.pathname);
                        if (fromAddress && fromAddress.albumId !== '000' && String(fromAddress.albumId) !== '0') {
                            lists.push({
                                albumId: String(fromAddress.albumId),
                                ownerId: fromAddress.ownerId || pageOwnerId,
                                title: 'Альбом ' + fromAddress.albumId,
                                source: 'albums'
                            });
                            log('info', `Альбомы не нашлись — беру открытый из адреса: ${fromAddress.albumId}`);
                        } else {
                            lists.push({
                                albumId: null,
                                title: 'Все фото владельца',
                                source: 'albums'
                            });
                            log('info', 'Альбомы не нашлись — качаю все фото владельца подряд');
                        }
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
                // Между списками (фото профиля, сохранённые, альбомы) отмена
                // тоже должна срабатывать сразу, а не после последнего.
                cancelCheckpoint();
                // Владелец конкретного списка: у альбома из ссылки это его
                // собственный id (у сообщества отрицательный), у остальных —
                // владелец страницы.
                const listOwner = target.ownerId || pageOwnerId;
                const listName = target.listOverride || P.buildListParam(listOwner, target.albumId);
                log('info', `Запрос «${target.title}» (list=${listName})…`);
                const result = await fetchPhotoList(
                    listOwner,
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
                const wantUrls = format === 'm3u8';
                log('info', `Запрос списка музыки владельца ${pageOwnerId} (al_audio.php act=load_section)` +
                    `${wantUrls ? ', со ссылками на файлы: формат M3U8 без них пуст' : ''}…`);
                const result = await fetchAudioList(pageOwnerId, (progress) => sendToBackground({
                    type: 'EXPORT_PROGRESS',
                    jobId,
                    album: 'Музыка (список)',
                    ...progress
                }), { needUrl: wantUrls });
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
            // Отмену не показываем как сбой: состояние уже переведено фоном,
            // и отдельная ошибка только перебила бы «Операция отменена».
            if (error?.cancelled) {
                log('info', 'Сбор остановлен по отмене.');
                return { status: 'cancelled' };
            }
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
        if (message?.type === 'CANCEL_EXPORT') {
            // Фон уже перевёл состояние в «отменено»; здесь останавливаем
            // собственные циклы. Ответ нужен, чтобы журнал показал факт.
            cancelRequested = true;
            // Пометку снимаем при следующем запуске: она относится к одному
            // прогону, а не к скрипту на вкладке.
            sendResponse({ status: 'cancelled' });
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
            const html = await readBody(response);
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
