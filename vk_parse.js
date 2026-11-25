// vk_parse.js — чистые функции разбора ответов VK.
// Вынесены из content_script.js, чтобы их можно было тестировать в Node
// (в браузере подключаются до content_script.js через manifest).

(function (root) {
    // Ответ VK на al_*.php — строка вида "for (;;);{...}" или мусорный
    // префикс + JSON. Ищем первую "{" и разбираем хвост.
    function stripJsonPrefix(text) {
        if (typeof text !== 'string') return null;
        const start = text.indexOf('{');
        if (start === -1) return null;
        try {
            return JSON.parse(text.slice(start));
        } catch (e) {
            return null;
        }
    }

    // Реальный формат al_photos.php (сверено с gallery-dl/extractor/vk.py):
    //   data.payload[1] = [<owner id>, <total>, <нечто>, [<photo>, ...], ...]
    // Вложенный массив, а не число. Число в корне payload — не total.
    function getInner(data) {
        const payload = data && data.payload;
        if (!Array.isArray(payload)) return null;
        const inner = payload[1];
        return Array.isArray(inner) ? inner : null;
    }

    function getTotal(data) {
        const inner = getInner(data);
        const total = inner && inner[1];
        return typeof total === 'number' && total >= 0 ? total : null;
    }

    // Сколько строк реально пришло в пакете и что теперь с total.
    // VK добивает каждый пакет до 10, так что raw может быть больше остатка.
    function getPhotoPageInfo(data) {
        const inner = getInner(data);
        const list = inner && Array.isArray(inner[3]) ? inner[3] : [];
        let raw = list.length;
        let total = typeof inner?.[1] === 'number' ? inner[1] : null;
        // Если пришло больше строк, чем оставалось до total, — total был занижен.
        if (total != null && raw > total) total = raw;
        return { raw, total };
    }

    // Массив объектов фото. В нём нет готового url: размеры лежат под ключами
    // w_src / z_src / y_src ... , поэтому нормализуем к { id, url, width, height, description }.
    const SIZE_ORDER = ['w', 'z', 'y', 'x', 'r', 'q', 'p', 'o'];

    function pickPhotoUrl(photo) {
        for (const size of SIZE_ORDER) {
            const url = photo[size + '_src'];
            if (typeof url !== 'string' || !url) continue;
            // VK иногда прогоняет картинки через imgproxy: /impf/ и /impg/
            // в пути надо вырезать, иначе отдаётся превью.
            const clean = url.replace(/\/imp[fg]\//g, '/');
            const dims = photo[size];
            let width = 0;
            let height = 0;
            if (Array.isArray(dims) && dims.length >= 3) {
                width = Number(dims[1]) || 0;
                height = Number(dims[2]) || 0;
            }
            return { url: clean, width, height };
        }
        return null;
    }

    function normalizePhotos(data) {
        const inner = getInner(data);
        const list = inner && Array.isArray(inner[3]) ? inner[3] : [];
        const photos = [];
        for (const raw of list) {
            if (!raw || typeof raw !== 'object') continue;
            const picked = pickPhotoUrl(raw);
            if (!picked || !raw.id) continue;
            // id приходит как "-123_456" или "123_456"; для имени файла нужен хвост.
            const id = String(raw.id);
            const desc = typeof raw.desc === 'string'
                ? raw.desc.replace(/<[^>]*>/g, '').trim()
                : '';
            photos.push({
                id,
                url: picked.url,
                width: picked.width,
                height: picked.height,
                description: desc,
                date: raw['data-date'] || null,
                // Резервные размеры: если выбранный на CDN даёт 404, пробуем соседний.
                urls: pickAllPhotoUrls(raw)
            });
        }
        return photos;
    }

    // Все размеры одной строки: [w_src, z_src, …] от маленького к большому.
    // Нужны, когда выбранный размер на CDN уже удалён (HTTP_404), а соседний жив.
    function pickAllPhotoUrls(raw) {
        if (!raw || typeof raw !== 'object') return [];
        const urls = [];
        const seen = new Set();
        for (const size of SIZE_ORDER) {
            const value = raw[size + '_src'];
            if (typeof value !== 'string' || !value) continue;
            const clean = value.replace(/\/imp[fg]\//g, '/');
            if (seen.has(clean)) continue;
            seen.add(clean);
            urls.push(clean);
        }
        const fallback = raw.src_small || raw.src;
        if (typeof fallback === 'string' && fallback && !seen.has(fallback)) urls.push(fallback);
        return urls.reverse(); // сначала самые крупные
    }

    // Путь, по которому VK открывает внутренние разделы. Совпадает и с
    // обычным pathname, и с `z=`-параметром в URL вида /feed?z=albums123.
    function parseVkPath(path) {
        // В z=/w= путь приходит без ведущего слэша ("albums123").
        const pathname = '/' + path.replace(/^\/+/, '');
        const gid = pathname.match(/^\/(?:gid|club|public|event)(\d+)/);
        if (gid) return { ownerId: -Number(gid[1]), kind: 'group' };

        // /album<owner>_<id> (в т.ч. с /pending) — открытый альбом.
        const album = pathname.match(/^\/album(-?\d+)_(\d+)(?:\/|$)/);
        if (album) {
            return { ownerId: Number(album[1]), kind: 'albums', albumId: Number(album[2]) };
        }

        // /photo<owner>_<id> — отдельное фото; «Сохранённые» открываются так
        // с z=albums<owner>_000.
        const photo = pathname.match(/^\/photo(-?\d+)_(\d+)(?:\/|$)/);
        if (photo) return { ownerId: Number(photo[1]), kind: 'photo' };

        // /photos123 или /photos-456; знак обязателен для сообществ.
        const photos = pathname.match(/^\/photos(-?\d+)(?:\/|$)/);
        if (photos) return { ownerId: Number(photos[1]), kind: 'photos' };

        const albums = pathname.match(/^\/albums(-?\d+)(?:\/|$)/);
        if (albums) return { ownerId: Number(albums[1]), kind: 'albums' };

        const profile = pathname.match(/^\/(?:id)?(\d+)(?:\/|$)/);
        if (profile) return { ownerId: Number(profile[1]), kind: 'user' };

        return null;
    }

    // Определение владельца по URL. Возвращает { ownerId, kind, albumId? }.
    //
    // VK почти никогда не даёт «чистый» URL профиля: альбомы и разделы
    // открываются поверх /feed, /friends, /photos через параметры z= или w=.
    // Поэтому сначала разбирается z/w, затем сам pathname.
    function detectOwner(href) {
        let url;
        try {
            url = new URL(href);
        } catch (e) {
            return null;
        }
        if (!/^(?:[a-z0-9-]+\.)*(?:vk\.(?:com|ru)|vk\.me)$/i.test(url.hostname)) return null;

        const gid = url.searchParams.get('gid');
        if (gid) return { ownerId: -Number(gid), kind: 'group' };

        const id = url.searchParams.get('id');
        if (id) return { ownerId: Number(id), kind: 'user' };

        for (const key of ['z', 'w']) {
            const inner = url.searchParams.get(key);
            if (!inner) continue;
            const fromInner = parseVkPath(inner.replace(/^\/+/, ''));
            if (fromInner) return withQueryHint(fromInner, url);
        }

        const fromPath = parseVkPath(url.pathname);
        if (fromPath) return withQueryHint(fromPath, url);

        return null;
    }

    // /photos123?act=albums — та же страница, но пользователь смотрит список
    // альбомов. Значит, экспортировать надо все альбомы, а не поток фото.
    function withQueryHint(owner, url) {
        if (owner.kind === 'photos' && url.searchParams.get('act') === 'albums') {
            return { ownerId: owner.ownerId, kind: 'albums' };
        }
        // /photo123_456?z=albums123_000 — точка входа в «Сохранённые»: сам
        // адрес — одно фото, а z= называет альбом. Вид страницы (photo-)
        // сохраняем: по нему контент-скрипт отличает её от профиля.
        const inner = (url.searchParams.get('z') || url.searchParams.get('w') || '').replace(/^\/+/, '');
        const fromZ = albumFromPagePath(inner);
        // Сверяем по модулю: в z= минус тоже теряется.
        if ((owner.kind === 'photo' || owner.kind === 'user') && fromZ && Math.abs(fromZ.ownerId) === Math.abs(owner.ownerId)) {
            return { ownerId: owner.ownerId, kind: owner.kind, albumId: fromZ.albumId };
        }
        return owner;
    }

    // Классификация ошибки запроса по ответу.
    function classifyResponse(status, body, finalUrl) {
        if (status === 429) return 'RATE_LIMITED';
        if (status >= 500) return 'SERVER_ERROR';
        if (status >= 400) return 'HTTP_' + status;
        if (typeof body === 'string' && /challenge\.html|\/captcha/.test(body)) return 'CAPTCHA';
        if (typeof body === 'string' && /login\.vk\.com|"act":"login"/.test(body)) return 'AUTH_REQUIRED';
        if (typeof finalUrl === 'string' && /login\.vk\.com/.test(finalUrl)) return 'AUTH_REQUIRED';
        return null;
    }

    // Следующий offset из ответа. VK отдаёт его отдельным числом в
    // payload[1][2] (когда фото кончились — -1 или 0), поэтому опираться на
    // «сколько пришло» нельзя: на последнем пакете VK может вернуть больше строк,
    // чем оставалось фото, и счётчик проскочит за total.
    function getNextOffset(data, offset) {
        const inner = getInner(data);
        if (inner) {
            const next = inner[2];
            // 0 — «начинай сначала»: конец списка. Частота 9/10 в выдаче — не
            // признак «больше нет», поэтому такие значения никогда не null.
            if (next === 0) return null;
            if (typeof next === 'number' && Number.isFinite(next)) {
                if (next > offset) return next;
                // Живой VK присылает rawNext=9 на пакете при offset=9: он
                // называет следующий блок, а не отстаёт. Равенство — работающий
                // offset, меньше — откат (его всё равно поймает offsets).
                if (next === offset && next > 0) return next;
                return null;
            }
            // Резерв: без серверного offset двигаемся на длину страницы.
            // Клипать здесь по total нельзя: VK добивает последний пакет уже
            // показанными фото, и такой клип молча обрывал список на ~55%.
            const info = getPhotoPageInfo(data);
            if (info.raw === 0) return null;
            const candidate = offset + info.raw;
            // Никакой обрезки по total: живой прогон собрал 11450 из 20459, хотя
            // VK отдавал пакеты за пакетом. Стоп определяет вызывающий по
            // пустому пакету и повторам.
            return candidate;
        }
        // Структура неизвестна — пусть вызывающий решает по длине страницы.
        return undefined;
    }

    // Что VK положил в payload[1][2] без толкования: в журнале нужно отличать
    // «VK сказал null» от «поля нет», иначе повтор одного offset не объяснить.
    function rawNext(data) {
        const inner = getInner(data);
        if (!inner) return undefined;
        if (!(2 in inner)) return 'нет поля';
        return inner[2];
    }

    // Кончился ли список. null/0/отрицательный next у VK означают «больше
    // нет» только когда пакет неполный; при полной странице VK иногда пишет
    // null просто «считай сам». Поэтому решаем по размеру пакета, а не по next.
    // ВАЖНО: односторонний признак — «конец», но не «продолжение». Ленты с
    // рекомендациями («Сохранённые») отдают 9 фото при total в тысячи и
    // next=null, поэтому решение о продолжении принимает вызывающий, сверяя
    // собранное с total (см. fetchPhotoList).
    function isLastPage(data, pageSize) {
        const next = getNextOffset(data, 0);
        if (next === null) return true;
        return pageSize > 0 && pageSize < 10;
    }

    // Список альбомов из JSON-ответа VK. Контракт не задокументирован, но
    // у всех известных вариантов (api.photos.getAlbums, hydration-блок)
    // элемент альбома имеет id, title и либо size, либо count — по ним и
    // отличаем альбомы от любых других объектов в глубине ответа.
    // ownerId фильтрует чужие альбомы, если ответ пришёл одной свалкой.
    function albumsFromJson(data, ownerId) {
        const found = new Map();
        const wanted = ownerId == null ? null : String(ownerId);
        const walk = (node, depth) => {
            if (!node || typeof node !== 'object' || depth > 8) return;
            if (Array.isArray(node)) {
                for (const item of node) walk(item, depth + 1);
                return;
            }
            const id = node.id ?? node.album_id;
            const title = node.title ?? node.name;
            const hasSize = 'size' in node || 'count' in node || 'photos' in node;
            const ownerOk = wanted === null || node.owner_id == null || String(node.owner_id) === wanted;
            if (id != null && title && hasSize && ownerOk) {
                found.set(String(id), String(title));
            }
            // Ответ api.vk.* заворачивает список в response.items.
            for (const key of Object.keys(node)) walk(node[key], depth + 1);
        };
        walk(data, 0);
        return [...found].map(([id, title]) => ({ id, title }));
    }

    // Список альбомов со страницы /albums<owner>. Единого JSON-контракта у
    // этой страницы нет, поэтому ищем ссылки album<owner>_<id> и подписи к ним.
    // Возвращает [{ id, title }] — пустой массив означает «не нашли», и это
    // не ошибка: у владельца может не быть ни одного альбома.
    function extractAlbums(html, ownerId) {
        if (typeof html !== 'string' || !html) return [];
        const escaped = String(ownerId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Ссылка вида /album123_456 или album123_456 внутри JSON-строки.
        const re = new RegExp('album' + escaped + '_(\\d+)', 'g');
        const ids = [];
        const seen = new Set();
        let match;
        while ((match = re.exec(html))) {
            if (seen.has(match[1])) continue;
            seen.add(match[1]);
            ids.push(match[1]);
        }
        const albums = ids.map((id) => ({ id, title: 'Альбом ' + id }));
        // Владелец без именованных альбомов: ссылок нет, но хэш справа —
        // единственное, что VK отдаёт для нулевых альбомов. Его отсутствие
        // тоже значимо (id null), поэтому это не «не нашли».
        if (!albums.length) albums.push({ id: null, title: 'Фото профиля' });
        return albums;
    }

    // Идентификатор списка для al_photos.php. Отдельного list=albums нет:
    // конкретный альбом запрашивается как album<owner>_<albumId>,
    // все фото владельца — как photos<owner>.
    function buildListParam(ownerId, albumId) {
        return albumId == null ? 'photos' + ownerId : 'album' + ownerId + '_' + albumId;
    }

    // --- Аудио (al_audio.php, act=load_section) ---
    // Карта кортежа трека сверена с живым бандлом VK
    // (dist/web/chunks/common.*.js, модуль AUDIO_PLAYER_ENUMS → EAudioTupleIndex),
    // а не выведена из примеров: у VK это массив фиксированной длины, где
    // поля 7 нет вовсе, а 23/25–32 заполняются только в части случаев.
    const AUDIO_FIELD = {
        ID: 0,
        OWNER_ID: 1,
        URL: 2,
        TITLE: 3,
        PERFORMER: 4,
        DURATION: 5,
        ALBUM_ID: 6,
        AUTHOR_LINK: 8,
        HAS_LYRICS: 9,
        FLAGS: 10,
        CONTEXT: 11,
        EXTRA: 12,
        HASHES: 13,
        COVER_URL: 14,
        ADS: 15,
        SUBTITLE: 16,
        MAIN_ARTISTS: 17,
        FEAT_ARTISTS: 18,
        ALBUM: 19,
        TRACK_CODE: 20,
        RESTRICTION: 21,
        ALBUM_PART: 22,
        ACCESS_KEY: 24
    };

    // Тело ответа al_audio.php: payload[0] — номер страницы (число), payload[1] —
    // массив строк-кортежей. Проверено анонимно 25.11.2026: `{"payload":[0,[]]}`
    // на act=load_section (пустой список без сессии), тогда как неизвестные акты
    // отвечают payload[0] === "3".
    function getAudioList(data) {
        const payload = data && data.payload;
        if (!Array.isArray(payload)) return null;
        const list = payload[1];
        if (Array.isArray(list)) return list;
        // Некоторые ответы кладут треки сразу в payload[0].
        return Array.isArray(payload[0]) ? payload[0] : null;
    }

    // Сколько всего треков объявил сервер. Второй элемент payload[0] иногда
    // несёт счётчик, но контракта нет: возвращаем число только если оно
    // действительно похоже на количество, иначе null — пусть решает вызывающий.
    function getAudioTotal(data) {
        const payload = data && data.payload;
        if (!Array.isArray(payload) || !Array.isArray(payload[2])) return null;
        const total = payload[2][0];
        return typeof total === 'number' && total >= 0 ? total : null;
    }

    // Строки-«заглушки» VK: пустой массив, null или строка вместо кортежа.
    function isAudioTuple(raw) {
        if (!Array.isArray(raw)) return false;
        // Длина меньше 7 — обрезанная строка (у VK их не бывает) либо не трек.
        if (raw.length < 7) return false;
        const id = raw[AUDIO_FIELD.ID];
        const owner = raw[AUDIO_FIELD.OWNER_ID];
        const title = raw[AUDIO_FIELD.TITLE];
        return (typeof id === 'number' || typeof id === 'string')
            && typeof owner === 'number'
            && typeof title === 'string';
    }

    // html-сущности VK экранирует в названиях; в CSV нужен обычный текст.
    function unescapeAudioText(text) {
        if (typeof text !== 'string') return '';
        return text
            .replace(/&#(\d+);?/g, (_, code) => String.fromCharCode(Number(code)))
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            // VK подсвечивает поисковые совпадения тегами прямо в performer/title.
            .replace(/<\/?em>/g, '')
            .trim();
    }

    // Нормализация кортежа в объект. Ссылку на mp3 сохраняем строкой, но
    // никуда не запрашиваем: цель — список, а не файлы.
    function normalizeAudios(data) {
        const list = getAudioList(data);
        if (!list) return [];
        const audios = [];
        const seen = new Set();
        for (const raw of list) {
            if (!isAudioTuple(raw)) continue;
            const ownerId = raw[AUDIO_FIELD.OWNER_ID];
            const id = String(raw[AUDIO_FIELD.ID]);
            const key = ownerId + '_' + id;
            if (seen.has(key)) continue;
            seen.add(key);
            const duration = Number(raw[AUDIO_FIELD.DURATION]);
            audios.push({
                // Полный id в том виде, в каком его ждёт act=reload_audios:
                // owner_id_id_access_hash.
                id: key,
                ownerId,
                audioId: id,
                accessKey: typeof raw[AUDIO_FIELD.ACCESS_KEY] === 'string' ? raw[AUDIO_FIELD.ACCESS_KEY] : '',
                performer: unescapeAudioText(raw[AUDIO_FIELD.PERFORMER]),
                title: unescapeAudioText(raw[AUDIO_FIELD.TITLE]),
                duration: Number.isFinite(duration) ? duration : 0,
                album: unescapeAudioText(raw[AUDIO_FIELD.ALBUM]),
                albumId: raw[AUDIO_FIELD.ALBUM_ID] ?? null,
                subtitle: unescapeAudioText(raw[AUDIO_FIELD.SUBTITLE]),
                // Ссылка на файл нужна только чтобы записать её в CSV.
                url: typeof raw[AUDIO_FIELD.URL] === 'string' ? raw[AUDIO_FIELD.URL] : '',
                coverUrl: typeof raw[AUDIO_FIELD.COVER_URL] === 'string' ? raw[AUDIO_FIELD.COVER_URL] : ''
            });
        }
        return audios;
    }

    // Строка CSV по RFC 4180: разделитель «;» — файл открывают в Excel
    // с русской локалью, а запятая встречается в названиях постоянно.
    function csvCell(value) {
        const text = value == null ? '' : String(value);
        return /[";\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }

    function audiosToCsv(audios) {
        const header = ['Исполнитель', 'Название', 'Длительность', 'мм:сс', 'Альбом', 'Подпись', 'ID', 'Владелец', 'Ссылка'];
        const rows = [header.join(';')];
        for (const audio of audios) {
            const seconds = audio.duration || 0;
            const mmss = seconds
                ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
                : '';
            rows.push([
                audio.performer,
                audio.title,
                seconds,
                mmss,
                audio.album,
                audio.subtitle,
                audio.id,
                audio.ownerId,
                audio.url
            ].map(csvCell).join(';'));
        }
        return '\uFEFF' + rows.join('\r\n') + '\r\n'; // BOM: Excel иначе ломает кириллицу
    }

    // /album<owner>_<id> и /photo<owner>_<id> в ссылках VK часто теряют минус:
    // у сообщества id отрицательный, а в таких объединённых путях он пишется
    // без знака (album639313668_0 → -639313668). Признак сообщества на такой
    // странице — public-ссылки вида /club<id> или /public<id>. Если их нет,
    // значение остаётся как есть: у человека id положительный.
    function negateCommunityOwner(ownerId, html) {
        if (ownerId == null || ownerId < 0) return ownerId;
        const re = new RegExp('\\/(?:club|public)' + ownerId + '(?!\\d)');
        return re.test(String(html || '')) ? -Number(ownerId) : Number(ownerId);
    }

    // Из ссылок z=/w= или базы текущей страницы: какой список открыт.
    function albumFromPagePath(path) {
        // \/? — путь в z= приходит без слэша; сам «album» ищем отдельно,
        // иначе /album<owner>_0012 совпадёт с концом предшествующего слова.
        const match = String(path || '').match(/(?:^|\/)album(-?\d+)_(\d+)/);
        // Сохраняем строковый ID: 000 — отдельный виртуальный альбом «Сохранённые»,
        // а Number('000') превращает его в 0 (фото профиля).
        return match ? { ownerId: Number(match[1]), albumId: match[2] } : null;
    }

    const api = {
        stripJsonPrefix,
        getTotal,
        getPhotoPageInfo,
        getInner,
        getNextOffset,
        rawNext,
        isLastPage,
        extractAlbums,
        albumsFromJson,
        normalizePhotos,
        pickAllPhotoUrls,
        buildListParam,
        getAudioList,
        getAudioTotal,
        normalizeAudios,
        audiosToCsv,
        detectOwner,
        classifyResponse,
        negateCommunityOwner,
        albumFromPagePath
    };

    root.ByeByeVKParse = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
