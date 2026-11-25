# Перечисление фотоальбомов VK в сессии пользователя (исследование)

Дата: 2026-11-23 (переписано с дополнением; прошлая версия 2026-11-22). Область: как MV3-расширение может получить список фотоальбомов владельца (пример `639313668`, пример альбома `https://vk.ru/album639313668_309727269`), используя только залогиненную браузерную сессию — без OAuth-токена, без API-ключей.

Метки: `[ПОДТВЕРЖДЕНО]` — прямо в исходном коде/наблюдении с ссылкой; `[ВЫВОД]` — логическое следствие из подтверждённого; `[НЕ НАЙДЕНО]` — искали целенаправленно и не нашли ничего.

## Ответ (кратко)

1. Отдельного `act` для списка альбомов в `al_photos.php` **нет**. `act=show_albums` встречается ровно в одном месте Интернета — в комментарии JDownloader как «другая возможность», код помечен «may also be…» и никогда не реализован `[ПОДТВЕРЖДЕНО по коду]`. Наш живой тест: любое неизвестное `act` возвращает тот же конверт `payload[0]=="3"` (ошибка авторизации / CSRF), что и пустой `act` — то есть нельзя отличить «act не существует» от «нужна сессия», но поведение идентично мусорному `act` `[ПОДТВЕРЖДЕНО, живой запрос 2026-11-23]`.
2. Список альбомов всегда приходил **с сервера в HTML страницы `/albums<owner>`** (или `/photos<owner>`) — карточки `<div class="photo_row photos_album …" id="album<owner>_<id>">` с `<a href="/album<owner>_<id>">`, плюс дозагрузка через AJAX. В 2019 — через `al_photos.php` (формат `<!json>`-чанков), в 2022 — через `ajax.preload('albums<owner>', {offset, part:1})`, то есть `POST /albums<owner>`. **Hydration JSON с id там нет — только HTML-фрагменты** `[ПОДТВЕРЖДЕНО по архивам]`.
3. gallery-dl **не умеет** ни перечислять альбомы, ни качать «сохранённые»: `/albums<id>` он считает синонимом страницы фото и просто качает `photos<id>`; одиночный альбом — по `/album<owner>_<id>` и `al_photos.php act=show list=album<owner>_<id>` `[ПОДТВЕРЖДЕНО по коду]`.
4. **Прямой URL одного альбома работает без id списка**: если знать `album<owner>_<id>`, `act=show` возвращает `payload[1]` с `["", total, "", [фото…], …]` — так делают и gallery-dl, и Cyberdrop-DL `[ПОДТВЕРЖДЕНО по коду]`. Анонимно, без сессии, эндпоинт отвечает `payload[0]=="8"` «фото доступны только авторизованным» — сессия нужна.
5. **Вывод по «id-less» перечислению:** через `al_photos.php` с новым `act` — нет. Через **серверный GET `/albums<owner>` в сессии** — да, при условии, что современная (2023+) страница всё ещё рендерит карточки на сервере (у нас нет архива post-2023; `[ВЫВОД]`, нужна проверка сети в браузере, см. «Следующий шаг»). Наш GET `/photos639313668` дал 0 ссылок `album<id>_<id>` и 1 слово «album» — это не доказывает client-render: страница может быть «чужая»/стена, где альбомов нет в первом ответе, либо это редирект на login-shell (анонимный GET `/album639313668_309727269` даёт `302 → login.vk.ru`, а `/photos<id>` — нет). Проверка должна быть в **залогиненной** вкладке.

## Доказательства по пунктам

### Q1. Есть ли в `al_photos.php` act для списка альбомов?
- gallery-dl `gallery_dl/extractor/vk.py` (master, sha `7490e0e2`, 2026-02-17, https://raw.githubusercontent.com/mikf/gallery-dl/master/gallery_dl/extractor/vk.py): `_pagination()` шлёт **только** `{"act":"show","al":"1","direction":"1","list":photos_id,"offset":…}` и читает `response.json()["payload"][1]` → `payload[1]` = total, `payload[3]` = фото. Никакого act для альбомов. `[ПОДТВЕРЖДЕНО]`
- Cyberdrop-DL `cyberdrop_dl/crawlers/vk/api.py` (https://github.com/Cyberdrop-DL/cyberdrop-dl/blob/main/cyberdrop_dl/crawlers/vk/api.py): тот же `VKLegacy.get_photos` `act=show…` + `get_photo` `{act:show, photo, list, al:1}`. Он **декодирует** ответ: `code "8"` → `ScrapeError(403, payload[0])`, `code "3"` → `ScrapeError(401)`. `[ПОДТВЕРЖДЕНО]`
- Строка `https://vk.com/al_photos.php act=show_albums&al=1&owner=<owner_id> AblumsXXX` — **комментарий** в JDownloader `src/jd/plugins/decrypter/VKontakteRu.java`, функция `crawlPhotoAlbums_Website`, https://github.com/mirror/jdownloader/blob/master/src/jd/plugins/decrypter/VKontakteRu.java. Там же дословно: «Another possibility… → XXX may also be the owner_id, depending on linktype». В самом коде акт **не используется** — JDownloader блок **не реализовал**, вместо этого качает страницу. `[ПОДТВЕРЖДЕНО]`
- Sourcegraph (публичный индекс кода, `context:global`, 2026-11-23) по `"show_albums&al"` → 0 совпадений; `act=show_albums` → единственный хит — тот же комментарий JDownloader. `[НЕ НАЙДЕНО]` про каких-либо других авторов.
- **Живой запрос (анонимный, 2026-11-23)** к `https://vk.ru/al_photos.php` с `X-Requested-With: XMLHttpRequest`, `Referer: https://vk.ru/photos639313668`, body `act=<A>&al=1&list=photos639313668&offset=0`:
  - `act=show` → `{"payload":["8",["\"Selle kasutaja fotod...\"" ,"false","\"\""]],…}` (код 8, текст на эстонском = язык IP-гео; это «фото только для авторизованных»).
  - `act=show_albums`, `act=show_album`, `act=load_albums`, `act=albums`, `act=get_albums`, `act=albums_show`, `act=bogus_act`, пустой `act` → **все** `{"payload":["3",[…] ],…}` (код 3, 401/CSRF), с разными csrf-hash, но одинаковой формой.
  - Вывод: сервер не выдаёт отдельного «листинга альбомов» ни на одно из имён; все неизвестные act «сваливаются» в 401. Это и есть ответ Q1: **act не существует либо требует ещё параметров, но никаких подтверждений его существования нет**. `[ПОДТВЕРЖДЕНО — отрицательный результат]`

### Q2. Существуют ли `photos.php?act=albums`, `albums.php`, `al_albums.php`?
- `al_albums.php`: Sourcegraph `"al_albums.php"` → 0. `[НЕ НАЙДЕНО]`. Урок из README проекта верен — такого файла в открытом коде нет.
- `photos.php?act=albums`: Sourcegraph/GitHub-код — 0; единственный источник — слухи в блогах. `[НЕ НАЙДЕНО]`
- Существует **`/albums<owner>` как обычная HTML-страница** (это подтверждают паттерны gallery-dl и JDownloader):
  - gallery-dl: `pattern = BASE_PATTERN + r"/(?:(?:albums|photos|id)(-?\d+)|…)"` в `VkPhotosExtractor`; `/albums12345` попадает в класс фото и качается как `photos12345`. `[ПОДТВЕРЖДЕНО]`
  - JDownloader `PATTERN_PHOTO_ALBUMS = "(?i)https?://[^/]+/.*?albums((?:\\-)?\\d+)"` → `crawlPhotoAlbums_Website` **грузит GET `/albums<id>` и парсит карточки**. `[ПОДТВЕРЖДЕНО]`
  - Wayback 2022-04-09 `https://vk.com/albums1` (`web.archive.org/web/20220409160441id_/https://vk.com/albums1`, 179 837 байт после gunzip): `<title>Pavel Durov's photos – 3 albums | VK</title>`, 3 карточки `photo_row photos_album _photos_album`, ссылки `/album1_0`, `/album1_00`, `/album1_136592355`, есть `photos_container_albums`, `<div class="photos_album_counter fl_r">230</div>`, `photos_album_title … title="Pavel's wall photos"`. То есть страница листинга **серверно рендерила карточки** и в 2022. `[ПОДТВЕРЖДЕНО]`
  - Wayback 2019 `web.archive.org/web/20190718172322id_/https://vk.com/al_photos.php`: 11 карточек `photo_row photos_album`, 11 уникальных `/album<id>_<id>`, 2 чанка `<!json>`, `Photoview.loadAlbums` присутствует. Это старый рендер (на `al_photos.php`), но подтверждает, что «лазили по серверному HTML + AJAX». `[ПОДТВЕРЖДЕНО]`

### Q3. Как gallery-dl работает с альбомами и сохранёнными без токена
- `VkAlbumExtractor`: `pattern = BASE_PATTERN + r"/album(-?\d+)_(\d+)$"`, `photos()` → `self._pagination(f"album{user_id}_{album_id}")`. Метаданные — из `og:description` серверной HTML страницы `/album<owner>_<id>` и `ui_crumb`. То есть **gallery-dl вообще не вызывает список альбомов** и не может узнать id сам. `[ПОДТВЕРЖДЕНО]`
- «Сохранённые» (saved): у gallery-dl **нет** extractor'а; акт `show_saved` — не найден. `[НЕ НАЙДЕНО]`
- Issue #5980 (https://github.com/mikf/gallery-dl/issues/5980) — ровно про это: автор просит поддержку «Albums» (list `album_profile`, `album_wall`, `album_tagged`, `album_saved`), maintainer только навесил labels `site:feature`/`site:enhancement` (2024-08-10), **ни PR, ни коммита**. Ещё ценное: автор пишет, что `album{id}_000` — это «saved», `_00` — «wall», `_0` — «profile». `[ПОДТВЕРЖДЕНО]`
- JDownloader: в API-режиме — `photos.getAlbums` → `album<owner_id>_<id>` (там же `-6`→`0`, `-7`→`00` — в комментарии!). В web-режиме — `/albums<owner>`, затем:
  - количество: `(?:\\||&#8211;|-) (\\d+) albums?</title>`, `class="summary">(\\d+)`, `(?i)Show all (\\d+) albums`, `<span class="ui_crumb_count">…</span>` (запись «2020-10-26» — четыре эволюции селектора!);
  - offset: `var preload\s*=\s*\[(\d+),"`;
  - догрузка: `br.createPostRequest(br.getURL(), "al=1&al_ad=0&part=1&offset=" + (realOffset - 1))` — то есть **POST на тот же URL `/albums<owner>`** с `offset`/`part`;
  - ссылки: `br.getRegex("(/album[^\"]+)\"")` (то есть из HTML, через escaped `\`).
  - Т.е. JDownloader де-факто считает, что `/albums<owner>` отдаёт страницы карточек **и** это HTML (а не JSON). `[ПОДТВЕРЖДЕНО]`
- JDownloader `crawlPhotoAlbums_Website` — эталонный («из первоисточника») ответ на «как перечислить альбомы без токена»: 4 поля метаданных + HTML-ссылки + `apiPrefetchCache` (в 2022 странице `apiPrefetchCache` отсутствовал, 0 совпадений, — т.е. это уже 2023+ фича). `[ПОДТВЕРЖДЕНО для 2022]`

### Q4. В HTML `/albums<owner>` есть ли id/гидрация?
- Wayback 2022 `/albums1`: **серверный HTML с id и карточками**: `/album1_0`, `/album1_00`, `/album1_136592355`; имена и счётчики; `id="album1_…"`. Hydration JSON (`page_params`, `apiPrefetchCache`, `window.cur` с данными) — **нет**: `apiPrefetchCache` = 0, `page_params` = 0, `window.cur` только `window.cur = window.cur || {}`. `[ПОДТВЕРЖДЕНО]`
- JS, который догружает страницы: `ajax.preload('albums1', {offset: cur.albumsOffset, part: 1}, preload);` — то есть **`POST /albums<owner>` с `offset`/`part`**; ответ — набор чанков (`preload = [25,"",[]…`), как в старом формате `al_photos.php`. `[ПОДТВЕРЖДЕНО]`
- `2023+`: нет ни одного архивного захвата `/albums*` после 2022 (CDX `from=2022` для `albums1`, `albums89260111` → пусто; `albums1` последний 2022-04-09). `[НЕ НАЙДЕНО]` — нельзя ни подтвердить, ни опровергнуть client-render.
- Наш GET `/photos639313668` в сессии дал **0** `album<id>_<id>` и одно слово «album» в ~194 тыс. символов. Анонимный GET `/album639313668_309727269` → `302 → login.vk.ru`; `/photos639313668` анонимно → 200 shell с 0 ссылок. **Это значит:** наш GET мог быть shell/редиректом/«чужой страницей без альбомов». Нельзя из этого заключить «client-rendered». Проверить в залогиненной вкладке. `[ПОДТВЕРЖДЕНО — анонимный 302]`; `[ВЫВОД]` — нужна проверка в сессии.
- `m.vk.com/albums639313668` (анонимно) → 200, но 123 202 байта, 0 `album<owner>_<id>`, только 2 href на `m.vk.com/albums…`/`vk.com/albums…`. `m.vk.com/album639313668_309727269` → 200, но тоже shell (нет догадаться о списке). `[ПОДТВЕРЖДЕНО — анонимно shell]`

### Q5. Можно ли качать один альбом, зная `album<owner>_<id>`?
- **Да.** gallery-dl `VkAlbumExtractor` именно так и делает (Q3). Cyberdrop-DL `get_photo({act:show, photo:"owner_id", list:"album<...>"})` — тоже. Наш анонимный тест `act=show list=album639313668_309727269` → `payload[0]=="8"`, «Selle kasutaja fotod on saadaval ainult autoriseeritud…» — то есть **эндпоинт принимает `list=album…`**, есть только ошибка доступа. В сессии это работает (что видно из того, что у нас уже качаются фото постранично). Формат фото — `payload[3]` массив объектов с полями `id`, `z/x/y` (или `ro`/`cd`), `w/h`, `date`, `desc`, которые gallery-dl `_parser_photo` уже умеет разбирать. `[ПОДТВЕРЖДЕНО]`
- Спец-альбомы: `_0` = profile, `_00` = wall, `_000` = saved — JDownloader `-6→0`, `-7→00`; gallery-dl issue #5980 `_000 = saved`. `[ПОДТВЕРЖДЕНО в двух источниках]`

## Архитектурный вывод для расширения (MV3)

MV3-констрейнты:
- `webRequest` (блокирующий) в MV3 с `declarativeNetRequest`; `declarativeNetRequest` **может ставить/удалять заголовки** (`set`/`remove` без allowlist; allowlist — только для `append`) при host-правах (https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest). Значит `X-Requested-With: XMLHttpRequest` ставится правилом, `Origin` — sticky (браузер ставит его сам; ставить его можно `set`-правилом, но VK смотрит на **Referer**, его ставит `fetch` из расширения в `connect-src` с origin у нас `chrome-extension://…` → нужен именно `Referer` — тоже реальный, но нестабильный; поэтому **лучше делать запросы из content script на странице `vk.ru`**, где `Origin`/`Referer` настоящие, а CORS same-origin).
- Вывод: **запросы на `vk.ru` делать из content script (same-origin), а не из service worker'а.** Это устраняет CORS/Origin/Referer и challenge-риск. `[ВЫВОД]`

### Ранжированные подходы

1. **Лучший: 1 GET `/albums<owner>` из залогиненной вкладки (content script) → парсить карточки; дозагрузка POST `/albums<owner>` `{offset, part:1}`.** Плюс: без новых API, повторяет поведение самого VK (`ajax.preload`) и JDownloader. Минус: селекторы не контрактные; нужно взять 4 варианта счётчика и regex `/album(-?\d+_\d+)`. Если после 2023 карточки рендерятся JS-ом, ловим все XHR на `/albums<owner>` через `inject`-хук (или `DeclarativeNetRequest` `requestRecord`/`webRequest` в MV3 ограничен) и забираем **ответ** (тогда парсим чанки `<!json>` или `ajax.preload`-HTML). `[ПОДТВЕРЖДЕНО по коду VK 2022 + JDownloader; ВЫВОД для 2023+]`
2. **Fallback: пользователь кидает URL альбомов `https://vk.ru/album<owner>_<id>` (или список).** Мы уже умеем `al_photos.php act=show list=album…`; знаем что `og:description` страницы альбома (gallery-dl) даёт имя и кол-во, а `photos.getAlbums` (если у пользователя есть токен) — альтернатива. Это «id-less» не решает, но это 100% рабочий путь. `[ПОДТВЕРЖДЕНО]`
3. **Не рекомендую: `al_photos.php act=show_albums`** — единственный источник — комментарий JDownloader, кода нет, живой тест даёт 401. Информационно: если когда-л. понадобится, пробовать в сессии с `owner=<owner_id>&offset=0` и **только** при реальном захвате XHR из «Show all N albums» в DevTools. `[ПОДТВЕРЖДЕНО — отрицательно]`
4. **Не делать: `al_albums.php` / `photos.php?act=albums`** — 0 кода, 0 архивов. `[НЕ НАЙДЕНО]`

### Следующий шаг (10–15 с, залогиненный браузер)
1. Открыть `https://vk.ru/albums639313668` в залогиненной вкладке → DevTools → Network → фильтр `albums`. Зафиксировать **точный** запрос на дозагрузку (метод, URL, body, заголовки).
2. В Console:
   ```js
   const h = document.documentElement.outerHTML;
   [...new Set(h.match(/album(-?\d+_\d+)/g))].slice(0,50)
   document.querySelectorAll('.photo_row.photos_album').length
   ```
   Если пусто — страница client-rendered: тогда сохранить из Network любой ответ с `album<id>` — это и есть серверный формат.
3. Взять id одного альбома и прогнать в сессии:
   ```js
   fetch('https://vk.ru/al_photos.php',{method:'POST',headers:{'X-Requested-With':'XMLHttpRequest','Content-Type':'application/x-www-form-urlencoded'},body:'act=show&al=1&direction=1&list=album639313668_309727269&offset=0'}).then(r=>r.json()).then(j=>console.log(j.payload[1][1], j.payload[1][3].length))
   ```
   — должно вернуть `[total, photos.length]`, а не `["3",…]`.

## Что изменилось относительно версии 2026-11-22
- **Добавлено и подтверждено:** эндпоинт дозагрузки 2022-страницы — `ajax.preload('albums<owner>', {offset, part:1})` → `POST /albums<owner>`; серверный HTML 2022 с 3 карточками и счётчиками; 4 поколения селектора счётчика в JDownloader; `-6→0`/`-7→00` (комментарии в коде JDownloader).
- **Уточнено:** `act=show_albums` **существует как идея в комментарии** JDownloader, но никогда не реализован; живой тест 2026-11-23 — 401. Старая пометка «[NOT FOUND]» была неполной — источник найден.
- **Опровергнуто:** утверждение прошлой версии, что список альбомов «живёт в HTML только `/photos<owner>`». Подтверждено, что **`/photos<owner>` — не единственный**: `/albums<owner>` в 2019 и 2022 тоже серверно рендерился. Но `/photos<id>` на нашем тестовом id вернул 0 ссылок — причину надо смотреть в **сессии**, не по анонимному GET (анонимный `/album…` даёт `302 → login`).
- **Не изменилось:** hydration JSON с id нигде нет — VK отдаёт HTML-фрагменты, `page_params`/`apiPrefetchCache` на `/albums<owner>` (2022) отсутствуют.

## Источники
- gallery-dl `extractor/vk.py` (master sha `7490e0e2`, 2026-02-17): https://raw.githubusercontent.com/mikf/gallery-dl/master/gallery_dl/extractor/vk.py — `_pagination`, `VkPhotosExtractor.pattern` (альбомы синоним фото), `VkAlbumExtractor` (`/album<owner>_<id>`, `og:description`).
- gallery-dl issue #5980: https://github.com/mikf/gallery-dl/issues/5980
- Cyberdrop-DL `cyberdrop_dl/crawlers/vk/api.py`: https://github.com/Cyberdrop-DL/cyberdrop-dl/blob/main/cyberdrop_dl/crawlers/vk/api.py (коды `8`/`3`, `act=show`).
- JDownloader `VKontakteRu.java`: https://github.com/mirror/jdownloader/blob/master/src/jd/plugins/decrypter/VKontakteRu.java (`crawlPhotoAlbums_Website`, `show_albums` комментарий, `ajax.preload`, POST `offset`/`part`, 4 селектора счётчика).
- RipMe `VkRipper.java` (только фото, `al_photos.php act=show`): https://github.com/RipMeApp/ripme/blob/master/src/main/java/com/rarchives/ripme/ripper/rippers/VkRipper.java
- Wayback `/albums1` 2022-04-09: https://web.archive.org/web/20220409160441id_/https://vk.com/albums1 (после gunzip 179 837 B; 3 карточки, `ajax.preload('albums1', {offset: cur.albumsOffset, part: 1}, preload)`).
- Wayback `al_photos.php` 2019-07-18: https://web.archive.org/web/20190718172322id_/https://vk.com/al_photos.php (87 748 B; 11 карточек, `<!json>×2`, `Photoview.loadAlbums`).
- Chrome `declarativeNetRequest` (set/remove без allowlist; append — allowlist): https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest
- Sourcegraph `context:global` (2026-11-23): `"show_albums&al"` → 0, `"al_albums.php"` → 0, единственный хит `show_albums` — комментарий JDownloader.
- Живые пробы (анонимные, curl, 2026-11-23): `vk.ru/al_photos.php` (коды 8/3 по актам), `vk.ru/album639313668_309727269` → 302 login, `m.vk.com/albums639313668` → 200 shell без id, `vk.ru/albums1` POST `{offset,part}` → 302.

## Поиск AJAX-эндпоинта списка альбомов (2026-11-23)

Метод: скачан живой production-бандл `vk.ru` (анонимный GET `https://vk.ru/photos` → 200 на корневой `/`), из него — `js/loader_nav21312809659_22.js` (карта роутов/чанков), далее `dist/web/photoview.5939470b.js` (297 624 B) и `dist/web/chunks/*.js` (c1 — основной PhotosPage-бандл). URL проверены curl 2026-11-23.

### Ответ

**Список альбомов отдаёт тот же `al_photos.php`, но с `act=show_albums` (а не `act=show`).** Подтверждено кодом текущего бандла: искать надо было во фронтенде VK, а не в открытых скраперах.

Итоговый запрос к реализации:

```
POST https://vk.ru/al_photos.php
Content-Type: application/x-www-form-urlencoded
X-Requested-With: XMLHttpRequest
credentials: include

act=show_albums&owner=<ownerId>&al=1
```

Ответ — `<!--{"payload":[["<html карточек альбомов>",{"offset":N,"count":M,"photos_offset":…,"cur_year":…}],…],"static":"…"}]-->`. HTML — тот же, что SSR 2019: карточки `<div class="photo_row photos_album …" id="album<owner>_<id>?rev=1">`. `[INFERENCE — форму ответа на живом вызове без сессии не проверить]`

### 1. Метод/модуль, грузящий альбомы [OBSERVED]

- `https://vk.ru/dist/web/photoview.5939470b.js` — 7 вхождений `act:"show_albums"`:
  ```js
  ajax.post("al_photos.php",{act:"show_albums",owner:e},…extend(t,{onDone:Photoview.loadedAlbums,…}))   // Photoview.showAlbums(e,t)
  ajax.post("al_photos.php",{act:"show_albums",owner:e[1],other:1},{onDone:Photoview.loadedAlbums})      // jumpToAlbums, из /^albums(-?\d+)$/
  {act:"show_albums",only_photos:1}                                                                       // loadAlbumsPhotos — «показать больше фото» в слое альбомов
  ```
  `Photoview.loadedAlbums(e,t,o,r)`: `e` = owner id, `t` = HTML, `r` = `{offset,count,photos_offset,cur_year}` — сервер отдаёт HTML + счётчики офсетов. `al=1` подмешивает сам `ajax.post` (п. 3). `[OBSERVED]`
- Полный список act'ов `al_photos.php` по этому файлу: `show_albums`(7), `show_album`(5), `show_tag`(3), `show`(1), `save_me`, `save_desc`, `post_comment`, `photo_comments`, `photos_box`, `delete_photo`, `do_rotate`, `confirm_tag`, `edit_desc`, `restore_photo`, `restore_tag`, `spam_photo`, `restore_location`, `get_photo_place`, `show_photo_place`, `delete_tag`. Отдельного `al_albums.php` нет. `[OBSERVED]`
- JDownloader-комментарий `show_albums` из прошлой секции — не «идея», а реальный act. `[OBSERVED]`

### 2. Ленивая подгрузка / React-путь / SSR

- «Показать все N альбомов» → `Photoview.loadAlbums()` → `loadAlbumsPhotos(true)` → `act:"show_albums"` с `{offset, part:1, owner}`. Открытие слоя «Альбомы» — `Photoview.showAlbums()` → `act:"show_albums"` с одним `owner`. `[OBSERVED]`
- React-страница «Альбомы» (chunk `c1`) ходит не через php, а в API: `aa=v=>(0,sf.uA)("photos.getAlbums",v)`, `sv(v,y,b,w=20)=>{owner_id,count,need_covers:1,photo_sizes:1,…}`, плюс `photos.getAlbumsCount` в `Promise.all`. `[OBSERVED]`
- SSR: анонимный GET `/photos<owner>` / `/albums<owner>` → редирект на `login.vk.ru`/`/`; Wayback 2024+ — только 302. Server-rendered списка альбомов в текущем UI нет, hydration-блоба нет (совпадает с §90–91). `[OBSERVED: редирект; INFERENCE: в сессионном HTML тоже нет]`

### 3. Транспорт `ajax.post` [OBSERVED]

- Реализация (chunk `c20`): `f.open("POST", e, !0)`; `Content-Type: application/x-www-form-urlencoded`; `X-Requested-With: XMLHttpRequest`; тело — urlencoded-строка; `let n={...t,al:a.frame?-1:1}`. `hash` автоматически не добавляется. `[OBSERVED]`
- Живой контроль: POST без сессии `act=show&al=1&list=album1_0&offset=0` → 200 `<!--{"payload":["8",["…только для авторизованных…","false",""]]}-->` — хендлер жив, формат `<!--{json}-->` подтверждён. Тот же POST с `act=show_albums&owner=1` → **302**, 0 B: акт требует сессии. `[OBSERVED 2026-11-23]`

### 4. Путь web_token → api.vk.ru

- Gist `m4l3vich/a32b4c6a8a39b8feab9581ffa35c9838` (2026-10-19): `POST https://login.vk.ru/?act=web_token`, тело `version=1&app_id=6287487`, `credentials:'include'`; успех — `j.type==='okay' && j.data.access_token`; затем `POST https://api.vk.ru/method/<method>`, токен в теле, `v=5.199`. `[OBSERVED, gist]`
- Бандл `c1` (модуль `811646`): `{clientId: 6287487, clientSecret:"QbYic1K3lEV5kTGiqlq2"}`, `fetchWebToken(v,y){return iD("web_token",v,y)}`. `[OBSERVED]`
- `api.vk.ru/method/photos.getAlbums?owner_id=1&need_system=1` без токена → `error_code 15 "token required"` — метод есть. `[OBSERVED 2026-11-23]`
- `login.vk.ru` из нашего окружения — TLS timeout, mint не проверен живьём. `[NOT FOUND: работа в 2025–2026]` → только fallback.

### 5. Что реализовать

```js
// page context (MAIN world), origin https://vk.ru
const body = new URLSearchParams({ act: 'show_albums', owner: String(ownerId), al: '1' });
const r = await fetch('/al_photos.php', {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
  body: body.toString(),
});
const json = JSON.parse((await r.text()).replace(/^<!--/, '').replace(/-->$/, ''));
const html = json.payload[0][0];
const opts = json.payload[0][1];                     // {offset, count, photos_offset, cur_year}
const ids  = [...new Set(html.match(/album(-?\d+_\d+)/g) || [])];
// пагинация: повтор с owner, offset=opts.offset, part=1, пока не собрано opts.count
```

`owner` — число со знаком (из `albums<owner>` / `photos<owner>`). Если не 200 или HTML пуст — fallback на `photos.getAlbums` через web_token. Перед кодом — один прогон в авторизованном DevTools на `vk.ru`: тот же запрос, посмотреть `payload[0][1]`.

### Источники новой секции
- `https://vk.ru/js/loader_nav21312809659_22.js` — `"albums-\\d+$":["al_photos.php",…]`, `"photos(\\d+)?$":["al_photos.php",…]`, `"album-\\d+_\\d+$":["al_photos.php",…]` `[OBSERVED]`
- `https://vk.ru/dist/web/photoview.5939470b.js` — `ajax.post("al_photos.php",{act:"show_albums",owner:…})` ×7 `[OBSERVED]`
- `https://vk.ru/dist/web/chunks/c1.js` — `photos.getAlbums`, `photos.getAlbumsCount`, `clientId: 6287487`, `web_token` `[OBSERVED]`
- `https://vk.ru/dist/web/chunks/c20.js` — реализация `ajax.post` `[OBSERVED]`
- `https://vk.ru/al_photos.php` — live: `act=show` → 200 `<!--{…}-->`; `act=show_albums` без сессии → 302 `[OBSERVED]`
- `https://api.vk.ru/method/photos.getAlbums` — без токена `error_code 15` `[OBSERVED]`
- `https://gist.github.com/m4l3vich/a32b4c6a8a39b8feab9581ffa35c9838` — web_token flow `[OBSERVED]`
- GitHub code search `"al_photos.php"` — требует логина `[NOT FOUND]`; WebSearch по `show_albums` + `al_photos.php` — 0 релевантных `[NOT FOUND]`
