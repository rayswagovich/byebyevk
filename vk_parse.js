// vk_parse.js — чистые функции разбора ответов VK.
// Вынесены из content_script.js, чтобы их можно было тестировать в Node
// (в браузере подключаются до content_script.js через manifest).

(function (root) {
    // --- Декодирование тела ответа ---
    // Response.text() по спецификации всегда декодирует как UTF-8, игнорируя
    // заголовок Content-Type. VK отдаёт страницы в windows-1251, поэтому все
    // нелатинские байты превращались в U+FFFD уже до записи в CSV, и ни BOM,
    // ни настройки редактора этот мусор не лечили.
    function charsetOf(contentType) {
        const match = /charset\s*=\s*"?([\w-]+)"?/i.exec(String(contentType || ''));
        if (!match) return null;
        const name = match[1].toLowerCase();
        if (name === 'utf8') return 'utf-8';
        if (name === 'cp1251' || name === 'windows1251') return 'windows-1251';
        return name;
    }

    // Декодирование устойчиво к врущему заголовку: VK в разных ответах
    // указывает charset неверно, и доверять ему вслепую нельзя (проверено:
    // заголовок cp1251 на UTF-8-байтах превращал «Кино» в мусор). Поэтому
    // решает не заголовок, а проверка байтов: сначала строгий UTF-8 —
    // если он сработал, тело почти наверняка UTF-8; иначе windows-1251.
    // Объявленный charset используется только как подсказка при чтении
    // в журнал и когда ни одна строгая проверка не прошла.
    function decodeBody(buffer, contentType) {
        if (!buffer) return { text: '', encoding: 'пусто' };
        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const declared = charsetOf(contentType);

        // Пустое тело: кодировки нет, но и ошибки тоже.
        if (!bytes.length) return { text: '', encoding: declared || 'пусто' };

        const strict = (label) => {
            try {
                return new TextDecoder(label, { fatal: true }).decode(bytes);
            } catch (e) {
                return null;
            }
        };

        const utf8 = strict('utf-8');
        if (utf8 != null) {
            return { text: utf8, encoding: declared && declared !== 'utf-8' ? `utf-8 (заголовок: ${declared})` : 'utf-8' };
        }
        const cp = strict('windows-1251');
        if (cp != null) {
            return { text: cp, encoding: declared && declared !== 'windows-1251' ? `windows-1251 (заголовок: ${declared})` : 'windows-1251' };
        }
        // Ни одна однобайтовая кодировка не бывает «невалидной», поэтому
        // сюда практически не попадаем; оставлено на случай экзотики.
        return { text: new TextDecoder(declared || 'utf-8').decode(bytes), encoding: declared || 'utf-8' };
    }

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

    // Продолжение альбома сообщества. VK отдаёт альбом клуба не целиком: он
    // разложен по профилям участников, а связка лежит в payload[1][4]:
    //   { "0": { "id": <id сообщества>, "offset": N }, "1": { … } }
    // (ключи — порядковые, внутри id и offset). У своего профиля на месте
    // этого элемента null, поэтому функция и возвращает пустой массив —
    // «продолжений нет» здесь обычное дело, а не ошибка.
    // Известны и другие имена полей (owner_id/list_id вместо id), поэтому
    // принимаем любой числовой идентификатор и не угадываем дальше.
    function getPhotoDonors(data) {
        const inner = getInner(data);
        if (!inner) return [];
        const raw = inner[4];
        if (!raw || typeof raw !== 'object') return [];

        const items = [];
        const push = (value) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return;
            const ownerId = Number(value.id ?? value.owner_id ?? value.list_id ?? value.owner);
            const offset = Number(value.offset ?? value.start ?? value.from);
            // Только осмысленные пары: id владельца не ноль, offset не меньше нуля.
            if (!Number.isSafeInteger(ownerId) || ownerId === 0) return;
            if (!Number.isSafeInteger(offset) || offset < 0) return;
            items.push({ ownerId, offset });
        };

        if (Array.isArray(raw)) {
            for (const item of raw) push(item);
        } else {
            for (const key of Object.keys(raw)) push(raw[key]);
        }
        return items;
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

    // id владельца из ссылки в том виде, в каком его пишет VK: минус перед
    // числом означает сообщество, и в ссылке он часто теряется
    // (album227717739_00 у клуба -227717739). Знак восстанавливается по
    // разметке страницы — по ссылкам /club<id> или /public<id>.
    // Раньше функция разбирала только links из z=/w=, а обычный адрес
    // /album<owner>_<id> (в том числе у сообщества) оставался без минуса.
    function parseVkPath(path) {
        // В z=/w= путь приходит без ведущего слэша ("albums123").
        const pathname = '/' + String(path || '').replace(/^\/+/, '');

        // /club<id>, /public<id>, /event<id>, gid=<id> — сообщество: id
        // отрицательный, и минус здесь часть значения.
        const gid = pathname.match(/^\/(?:gid|club|public|event)(\d+)/);
        if (gid) return { ownerId: -Number(gid[1]), kind: 'group' };

        // /album<owner>_<id> (в т.ч. с /pending) — открытый альбом. Минус
        // перед владельцем ВСТРЕЧАЕТСЯ, но VK часто его не пишет
        // (album227717739_00 у клуба -227717739), поэтому знак уточняется
        // отдельно — negateCommunityOwner по разметке страницы.
        const album = pathname.match(/^\/album(-?\d+)_(\d+)(?:\/|$)/);
        if (album) {
            // id альбома — строка: у сообществ «00» и «0» это разные альбомы,
            // а Number('00') превратил бы первый в ноль.
            return { ownerId: Number(album[1]), kind: 'albums', albumId: album[2] };
        }

        // /photo<owner>_<id> — отдельное фото; «Сохранённые» открываются так
        // с z=albums<owner>_000.
        const photo = pathname.match(/^\/photo(-?\d+)_(\d+)(?:\/|$)/);
        if (photo) return { ownerId: Number(photo[1]), kind: 'photo' };

        // /photos123 или /photos-456. Минус тоже может отсутствовать —
        // уточняется так же, как у альбома.
        const photos = pathname.match(/^\/photos(-?\d+)(?:\/|$)/);
        if (photos) return { ownerId: Number(photos[1]), kind: 'photos' };

        const albums = pathname.match(/^\/albums(-?\d+)(?:\/|$)/);
        if (albums) return { ownerId: Number(albums[1]), kind: 'albums' };

        // /audios123 или /audios-456 — страница «Музыка» владельца. Раньше её
        // не знали: на ней сбор списка музыки падал с «не удалось определить
        // владельца», хотя это самая естественная страница для него.
        const audios = pathname.match(/^\/audios(-?\d+)(?:\/|$)/);
        if (audios) return { ownerId: Number(audios[1]), kind: 'audios' };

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

    // Тело ответа al_audio.php. Известны две формы:
    //  A) reload_audios (подтверждена живым прогоном 25.11.2026):
    //     payload[0] — число, payload[1] — массив кортежей.
    //  B) load_section: payload[1] = [ { list: [кортежи], hasMore, nextOffset,
    //     totalCount } ] (или сам объект). Это форма по реализациям сторонних
    //     клиентов, на живом VK НЕ подтверждена — поэтому принимаем обе, а
    //     форму первого ответа пишем в журнал (см. describeShape).
    // Пустое `{"payload":[0,[]]}` не отличить от «нет треков» и «нет сессии».
    function isAudioBlock(value) {
        return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.list);
    }

    function getAudioBlock(data) {
        const payload = data && data.payload;
        if (!Array.isArray(payload)) return null;
        const second = payload[1];
        if (isAudioBlock(second)) return second;
        if (Array.isArray(second) && isAudioBlock(second[0])) return second[0];
        return null;
    }

    function getAudioList(data) {
        const block = getAudioBlock(data);
        if (block) return block.list;
        const payload = data && data.payload;
        if (!Array.isArray(payload)) return null;
        const list = payload[1];
        if (Array.isArray(list)) return list;
        // Некоторые ответы кладут треки сразу в payload[0].
        return Array.isArray(payload[0]) ? payload[0] : null;
    }

    // Сколько всего треков объявил сервер. Число возвращается только если
    // оно похоже на количество, иначе null — пусть решает вызывающий.
    function getAudioTotal(data) {
        const block = getAudioBlock(data);
        if (block && typeof block.totalCount === 'number' && block.totalCount >= 0) return block.totalCount;
        const payload = data && data.payload;
        if (!Array.isArray(payload) || !Array.isArray(payload[2])) return null;
        const total = payload[2][0];
        return typeof total === 'number' && total >= 0 ? total : null;
    }

    // Признаки продолжения из блока формы B: hasMore (0/1/true/false) и
    // nextOffset. Для формы A их нет — вернётся { hasMore: null, nextOffset: null }.
    function getAudioPaging(data) {
        const block = getAudioBlock(data);
        if (!block) return { hasMore: null, nextOffset: null };
        const hasMore = block.hasMore === undefined || block.hasMore === null ? null : Boolean(block.hasMore);
        const next = block.nextOffset;
        return {
            hasMore,
            nextOffset: typeof next === 'number' && Number.isFinite(next) ? next : null
        };
    }

    // Форма значения без самих значений: ключи и типы. Нужна для журнала —
    // по ней видно, какой формат прислал VK, и при этом в журнал не попадают
    // ни названия треков, ни токены.
    function describeShape(value, depth = 0) {
        if (value === null) return 'null';
        if (Array.isArray(value)) {
            if (!value.length) return 'array(0)';
            if (depth >= 5) return 'array(' + value.length + ')';
            // Первые три элемента: у payload первый — просто число, а
            // интересное (объект со списком) лежит вторым.
            const parts = value.slice(0, 3).map((item) => describeShape(item, depth + 1));
            return 'array(' + value.length + ')[' + parts.join(', ') + (value.length > 3 ? ', …' : '') + ']';
        }
        if (typeof value === 'object') {
            const keys = Object.keys(value).slice(0, 12);
            if (depth >= 5) return 'object(' + keys.length + ')';
            return '{' + keys.map((key) => key + ':' + describeShape(value[key], depth + 1)).join(',') + '}';
        }
        return typeof value;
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

    // Нормализация кортежа в объект. Ссылку на файл берём, только если её
    // явно попросили (needUrl): списку для переноса она не нужна, а файлу
    // M3U8 без неё нечего воспроизводить.
    function normalizeAudios(data, options = {}) {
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
            const audio = {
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
                subtitle: unescapeAudioText(raw[AUDIO_FIELD.SUBTITLE])
                // Обложку не сохраняем никогда: для списка она не нужна.
            };
            if (options.needUrl) {
                const url = raw[AUDIO_FIELD.URL];
                audio.url = typeof url === 'string' ? url : '';
            }
            audios.push(audio);
        }
        return audios;
    }

    // Форматы выгрузки списка музыки. Все четыре собираются из одного
    // нормализованного объекта, поэтому разбор и выгрузка не разъезжаются.
    const AUDIO_FORMATS = ['csv', 'txt', 'json', 'm3u8'];

    // Полная подпись трека: «Исполнитель — Название». У VK имя исполнителя
    // часто уже в названии, поэтому дубли не склеиваем повторно.
    function audioLabel(audio) {
        const performer = String(audio.performer || '').trim();
        const title = String(audio.title || '').trim();
        if (!performer) return title || 'Без названия';
        if (!title) return performer;
        if (title.toLowerCase().startsWith(performer.toLowerCase())) return title;
        return performer + ' — ' + title;
    }

    // Секунды в M3U8-вид EXTINF: чч:мм:сс, а не проценты.
    function m3u8Duration(seconds) {
        const total = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : -1;
        return String(total);
    }

    // TXT: по строке на трек, без заголовков и разделителей — файл читают
    // глазами и тащат в поиск другого сервиса.
    function audiosToTxt(audios) {
        const lines = audios.map((audio) => {
            const album = audio.album ? ` [${audio.album}]` : '';
            return audioLabel(audio) + album;
        });
        return lines.join('\r\n') + (lines.length ? '\r\n' : '');
    }

    // JSON: объект, а не голый массив — в нём есть место для служебных полей
    // (время выгрузки добавлено вызывающим) без ломки разбора.
    function audiosToJson(audios, options = {}) {
        const payload = {
            format: 'byebyevk-music',
            exportedAt: options.exportedAt || null,
            count: audios.length,
            tracks: audios.map((audio, index) => ({
                position: index + 1,
                id: audio.id,
                performer: audio.performer,
                title: audio.title,
                album: audio.album || null,
                duration: audio.duration || null,
                subtitle: audio.subtitle || null
            }))
        };
        return JSON.stringify(payload, null, 2) + '\n';
    }

    // M3U8: плейлист, который понимают плееры. Файл без ссылок на треки
    // бесполезен: EXTINF с одной подписью плеер пропустит молча, поэтому
    // строки с пустым url не пишутся вовсе, а их число уходит в комментарий.
    function audiosToM3u8(audios, options = {}) {
        const header = ['#EXTM3U', '#PLAYLIST:' + (options.playlistName || 'VK Music')];
        const lines = [...header];
        let written = 0;
        let skipped = 0;
        for (const audio of audios) {
            const url = String(audio.url || '').trim();
            if (!/^https?:\/\//i.test(url)) {
                skipped += 1;
                continue;
            }
            lines.push(`#EXTINF:${m3u8Duration(audio.duration)},` + audioLabel(audio).replace(/\r?\n/g, ' '));
            lines.push(url);
            written += 1;
        }
        if (skipped) lines.push('#' + ' Без ссылки на файл пропущено треков: ' + skipped);
        return lines.join('\n') + '\n';
    }

    // Единая точка выгрузки: формат выбирает вызывающий, а MIME-тип, имя файла
    // и расширение берутся отсюда же, чтобы offscreen их не выдумывал.
    const AUDIO_FORMAT_INFO = {
        csv: { mime: 'text/csv;charset=utf-8', ext: 'csv', name: 'CSV (таблица Excel)' },
        txt: { mime: 'text/plain;charset=utf-8', ext: 'txt', name: 'TXT (по строке на трек)' },
        json: { mime: 'application/json;charset=utf-8', ext: 'json', name: 'JSON (со всеми полями)' },
        m3u8: { mime: 'application/vnd.apple.mpegurl;charset=utf-8', ext: 'm3u8', name: 'M3U8 (плейлист со ссылками)' }
    };

    function audiosToText(audios, format, options = {}) {
        switch (format) {
            case 'txt': return audiosToTxt(audios, options);
            case 'json': return audiosToJson(audios, options);
            case 'm3u8': return audiosToM3u8(audios, options);
            default: return audiosToCsv(audios, options);
        }
    }

    // Строка CSV по RFC 4180. Разделитель — точка с запятой: в русской
    // локали Excel считает запятую десятичным разделителем и сваливает
    // колонки в одну.
    function csvCell(value) {
        const text = value == null ? '' : String(value);
        return /[";\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }

    // Формат для переноса списка: заголовки по-русски, три колонки —
    // исполнитель, название, альбом. BOM обязателен: без него Excel на
    // Windows открывает файл в системной кодировке (cp1251) и превращает
    // кириллицу UTF-8 в нечитаемый набор символов. Импортёры плейлистов
    // BOM игнорируют, поэтому лишним он не будет.
    function audiosToCsv(audios, options = {}) {
        const headers = options.headers || ['Исполнитель', 'Название', 'Альбом'];
        const delimiter = options.delimiter || ';';
        const rows = [headers.map(csvCell).join(delimiter)];
        for (const audio of audios) {
            rows.push([audio.performer, audio.title, audio.album].map(csvCell).join(delimiter));
        }
        return '\uFEFF' + rows.join('\r\n') + '\r\n';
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
        charsetOf,
        decodeBody,
        stripJsonPrefix,
        getTotal,
        getPhotoPageInfo,
        getPhotoDonors,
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
        getAudioPaging,
        describeShape,
        normalizeAudios,
        audiosToCsv,
        audiosToTxt,
        audiosToJson,
        audiosToM3u8,
        audiosToText,
        AUDIO_FORMATS,
        AUDIO_FORMAT_INFO,
        audioLabel,
        detectOwner,
        classifyResponse,
        negateCommunityOwner,
        albumFromPagePath
    };

    root.ByeByeVKParse = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
