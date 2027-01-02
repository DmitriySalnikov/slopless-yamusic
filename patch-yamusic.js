#!/usr/bin/env node
'use strict';
/*
 * patch-yamusic.js — встраивает Slopless в десктоп-клиент Яндекс Музыки.
 *
 * Как это работает (проверено на 5.131.0 и 5.132.0):
 *  1. Читает resources/app.asar, находит в index.js якорь
 *     `const webContents = window.webContents;` и вставляет после него
 *     загрузчик внешнего скрипта <профиль>\slopless-yamusic\slopless-desktop.js.
 *     Сам скрипт и config.json лежат ВНЕ asar — их обновление не требует
 *     повторного патча.
 *  2. Пересобирает app.asar ВРУЧНУЮ (не @electron/asar pack: он дедуплицирует
 *     одинаковые файлы и ломает asar для Electron 38), пересчитывая per-file
 *     integrity-хэши (sha256 содержимого, blockSize 4194304).
 *  3. Считает SHA256 нового header-JSON asar и подменяет им 64-символьное
 *     значение в exe. Внутри exe (подписанные UTF-16 маркеры INTEGRITY /
 *     ELECTRONASARINTEGRITY) лежит JSON-блоб вида
 *     [{"file":"resources\\app.asar","alg":"SHA256","value":"<64hex>"}],
 *     где value = sha256(JSON-заголовка asar). Electron сверяет его при
 *     старте ДО выполнения index.js — без подмены клиент молча отказывается
 *     запускать любой изменённый asar. Заодно это объясняет, почему все
 *     предыдущие попытки с корректным per-file integrity падали.
 *  4. Копирует оригиналы в backup\ (один раз) и ставит новые файлы на место.
 *
 * Запуск:  node patch-yamusic.js
 * (или .\patch-yamusic.ps1 — убьёт запущенный клиент, пропатчит, перезапустит)
 *
 * Переменные окружения:
 *   YM_APP_DIR  — каталог установки (по умолчанию %LOCALAPPDATA%\Programs\YandexMusic)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Каталог установки: из YM_APP_DIR, иначе из окружения (%LOCALAPPDATA%), иначе
// fallback на USERPROFILE\AppData\Local. Абсолютных захардкоженных путей нет.
const APP_DIR = process.env.YM_APP_DIR || path.join(
  process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'),
  'Programs', 'YandexMusic');
// Каталог проекта = каталог этого скрипта (переносимый). Можно переопределить YM_SLOP_DIR.
const SLOP_DIR = process.env.YM_SLOP_DIR || __dirname;
// Заводской шаблон конфига: единственный источник — эта константа (отдельного
// файла-шаблона в папке проекта нет). config.json, удалённый пользователем,
// восстанавливается из неё патчером при запуске или загрузчиком при следующем
// открытии окна. Значения = дефолты, задокументированные в README.
const DEFAULT_CONFIG_OBJ = {
  'ai-music-behavior': 'dislike',
  'ai-action-strict-tracks': false,
  'show-artist-labels': false,
  'show-track-labels': true,
  'use-slopless-labeling': true,
  'use-yandex-labeling': true,
  'locale': 'ru',
  'disable-intro': true,
  'disable-analytics': true,
  // полностью скрыть иконку «выбор устройства» в шапках полноэкранного
  // плеера (моб. и десктопного раскладок); по умолчанию значок показан
  'hide-device-icon': false,
  'window-border-width': 2,
  'window-border-color': '#ff9d00',
  'download-qualities': ['best', 'good'],
  'restore-page': true,
  'download-flac': true,
  'music-download-dir': ''
};
const DEFAULT_CONFIG_JSON = JSON.stringify(DEFAULT_CONFIG_OBJ, null, 2);
// Литерал для вставки в код инъекции (строка JS с экранированными кавычками):
const DEFAULT_CONFIG_LIT = JSON.stringify(DEFAULT_CONFIG_JSON);
const ASAR_PATH = path.join(APP_DIR, 'resources', 'app.asar');
const BACKUP_DIR = path.join(SLOP_DIR, 'backup');
const MARKER = '// --- Slopless for Yandex Music (patched injection) ---';
const BLOB_MARKER = '[{"file":"resources\\\\app.asar","alg":"SHA256","value":"';
const ANCHOR = 'const webContents = window.webContents;';

// Строки, вставляемые в index.js (каждая — отдельная строка кода main-процесса).
const TRACE_LOG = path.join(SLOP_DIR, 'inject.log');
// Интро при запуске — два разных элемента:
//  1) <video autoplay> с /media/splash_screen/*.webm внутри контейнер-дива
//     (React-компонент product-layout);
//  2) MainSuspenseLoader — SVG-логотип Я.Музыки с пульсирующей heartbeat-
//     анимацией (1.5 c), который рендерится как fallback всех React Suspense
//     и мигает несколько раз, пока приложение грузит данные.
// Скрываем оба через :has()/атрибутный селектор (классы CSS-модулей хэшируются,
// но префикс MainSuspenseLoader_ стабилен): DOM остаётся целым, стейт-машинки
// onEnded/onAnimationEnd дорабатывают сами. Отключение — config "disable-intro": false.
const SPLASH_CSS = 'div:has(> video source[src*="splash_screen"]) { display: none !important; }' +
  'div:has(> svg[class*="MainSuspenseLoader"]) { display: none !important; }' +
  'svg[class*="MainSuspenseLoader"] { display: none !important; }';

// Фикс нижней панели (плеер + мобильное меню) в узких окнах (< 800px —
// мобильная раскладка). На «домашней» и «Мое волна» приложение кладёт обёртку
// compositePlayerBar в position:absolute внутри root на 32px выше вьюпорта
// (веб-шапка под кастомной рамкой) — панель срезается экраном (root
// overflow:hidden, прокрутки нет); на остальных страницах обёртка fixed.
// Прибиваем обёртку к низу вьюпорта — плеер и NAVBAR складываются в ней
// нативно (fixed у NAVBAR не ставим: вырывая его из потока, получаем наложение
// меню на плеер). Заодно возвращаем скролл документа: в узкой раскладке
// приложение прячет overflow у body (внутренний скроллер не clipped), поэтому
// колесо не скроллит ничего; html/body снова auto. TitleBar_root фиксируем
// сверху, чтобы не уплывал с контентом. При >= 800px десктопная раскладка —
// CSS инертен (у неё внутренний скроллер свой).
const NAV_FIX_CSS =
  '@media (max-width: 799.98px) {' +
  // в узкой раскладке полноэкранный плеер — мобильная модалка; десктопный
  // root (FullscreenPlayerDesktop_root) при этом всё равно существует и
  // просвечивал в прозрачный TitleBar заголовком трека поверх панели окна —
  // скрываем его целиком (дублирующая с мобильной модалкой раскладка)
  '[class*="FullscreenPlayerDesktop_root"] { display: none !important; }' +
  '[class*="compositePlayerBar"] { position: fixed !important; left: 0 !important; right: 0 !important; bottom: 0 !important; top: auto !important; }' +
  'html, body { overflow-y: auto !important; height: auto !important; }' +
  '[class*="TitleBar_root"] { position: fixed !important; top: 0 !important; left: 0 !important; right: 0 !important; z-index: 2147483640 !important; }' +
  // нативный скроллбар прячем (он резервирует колонку под контентом); вместо
  // него поверх контента рисуется оверлейный (OVERLAY_SCROLLBAR_JS)
  'html, body { scrollbar-width: none !important; }' +
  'html::-webkit-scrollbar, body::-webkit-scrollbar { width: 0 !important; height: 0 !important; }' +
  // закрываем первый media-блок: без этого закрытия все последующие правила
  // (второй media и десктопные) вложены в него и на широких окнах мертвы
  '} ' +
  // в узком окне шапка полноэкранного плеера поднимается в зону кнопок окна
  // (TitleBar_root, 32 px). Модалка центрируется инлайновым transform:
  // translate(-50%, -50%), поэтому top/height ломали центровку: сдвигаем
  // margin-top'ом и ужимаем высоту на те же 32 px. Сдвиг прижимал нативный
  // футер (ряд нижних контролов с safe-area padding 40 px) к нижнему краю окна —
  // в низких окнах контролы обрезались. Лечим скроллом контента: скроллится
  // Content_root (обёртка контента+футера, display:flex), шапка остаётся в
  // потоке сверху (нативно она «плавает» над контентом; static + прозрачный
  // фон = без полос), футер прилипает к низу на фоне, совпадающем с фоном
  // модалки rgb(25,25,77) (без blur-полос — шапка/футер не должны выглядеть
  // приклеенными тёмными полосами), height:auto + padding-bottom:0 убирают
  // зашитые приложением 80px с safe-area padding — ряд контролов у рамки
  // окна, без пустого зазора снизу. Доскролл до низа — только при фактическом
  // перекосе, в SLOP_NP_FIX_JS (иначе основной ряд контролов наезжает на
  // sticky-футер).
  '@media (max-width: 799.98px) {' +
  '[data-test-id="MOBILE_FULLSCREEN_PLAYER_MODAL"] { margin-top: 16px !important; height: calc(100% - 32px) !important; }' +
  '[data-test-id="MOBILE_FULLSCREEN_PLAYER_MODAL"] > div:first-child { display: flex !important; flex-direction: column !important; overflow: visible !important; }' +
  // нативный слайдер перемотки в модалке — input[type=range] высотой всего 8px:
  // кликать можно было только полосу 1-2 px. Расширяем зону клика до 28px:
  // высота + отрицательные margin'ы (занимаемое место в потоке остаётся 8px,
  // соседи не сдвигаются, трек/кружок/визуал не меняются — проверено скриншотами).
  '[data-test-id="MOBILE_FULLSCREEN_PLAYER_MODAL"] input[type="range"] { height: 28px !important; margin-top: -10px !important; margin-bottom: -10px !important; cursor: pointer; }' +
  // flex-grow без !important — им управляет инлайн npStretch() (0/1 в
  // зависимости от того, влезает ли контент); остальное — !important
  '[class*="FullscreenPlayerMobileContent_root"] { flex-grow: 1; flex-shrink: 1; flex-basis: auto; min-height: 0 !important; overflow-y: auto !important; scrollbar-width: none !important; }' +
  '[class*="FullscreenPlayerMobileContent_root"]::-webkit-scrollbar { width: 0 !important; height: 0 !important; }' +
  // padding-top:0 — в низких окнах (<~480px) стилиты приложения сами дают
  // шапке padding-top:20px: под панелью окна появлялся зазор (на 505px его
  // нет, на 440px — есть). На десктопе он не нужен.
  // padding-right:12px — у нативной шапки padding-right:0, и правые иконки
  // (очередь, выбор устройства) упираются в самый край окна (зазор 1 px, в
  // узких окнах значок заезжал за кадр)
  '[class*="FullscreenPlayerMobile_header"] { position: static !important; z-index: 3 !important; padding-top: 0 !important; padding-right: 12px !important; }' +
  // футер: height:auto снимает зашитую приложением высоту 80px (в неё входил
  // safe-area padding 40px — отсюда пустой зазор под рядом контролов),
  // padding-bottom:0 ужимает его до 44px: ряд оказывается у рамки окна, и на
  // обычном скролле футер больше не наезжает на основные контролы.
  '[class*="FullscreenPlayerMobile_footer"] { position: sticky !important; bottom: 0 !important; z-index: 2 !important; background: rgb(25, 25, 77) !important; height: auto !important; min-height: 0 !important; padding-bottom: 0 !important; }' +
  // «короткий» вариант плеера (обложка миниатюрой у названия трека — ширина
  // ≳620 px): контент нативно растянут на всю модалку и оставляет огромную
  // дыру между контролами и рядом низа (в ваниле из-за неё же ряд обрывался
  // краем окна). На модальном корне висит класс .slopless-mini (вешает
  // npStretch): root/inner/wrapper ужимаем до контента (height/flex auto +
  // align-self flex-start — иначе row-flex inner растягивает wrapper по
  // высоте) — карточка компактная, ряд низа идёт сразу под контролами.
  '.slopless-mini [class*="FullscreenPlayerMobileContent_root"] { height: auto !important; flex: 0 0 auto !important; }' +
  '.slopless-mini [class*="FullscreenPlayerMobileContent_content"] { flex: 0 0 auto !important; height: auto !important; align-items: flex-start !important; }' +
  '.slopless-mini [class*="FullscreenPlayerMobileContent_wrapper"] { align-self: flex-start !important; height: auto !important; flex: 0 0 auto !important; }' +
  '}' +
  // Десктопный полноэкранный плеер (широкие окна и доп. окно, без media —
  // раскладка переключается шире 800 px, а обрезается плеер в низких окнах
  // любой ширины): контент центрируется и в низких окнах обрезается сверху
  // и снизу (у обёртки overflow:hidden). Content_root делаем скроллируемым,
  // внутреннему блоку — auto-маргинами (safe centering: пока контента мало,
  // маргиналины делят место и блок отцентрован; когда много — маргиналины 0
  // и скролл работает от верха). Нативный скроллбар снова скрыт.
  '[class*="FullscreenPlayerDesktopContent_root"] { overflow-y: auto !important; scrollbar-width: none !important; }' +
  '[class*="FullscreenPlayerDesktopContent_root"]::-webkit-scrollbar { width: 0 !important; height: 0 !important; }' +
  // внутренний блок плеера нативно absolute + transform-центровка по dvh:
  // при прокрутке корня он бы не двигался, а верх обрезанного контента был
  // бы недостижим. Делааем его обычным flex-элементом с auto-маргинами
  // (safe centering: контента мало — отцентрован; много — маргиналины 0,
  // скролл работает от верха).
  '[class*="FullscreenPlayerDesktopContent_fullscreenConte"] { position: static !important; transform: none !important; margin: auto !important; }';

// Оверлейный скроллбар для узкой раскладки: полупрозрачная серая скруглённая
// полоска поверх контента (position:fixed, pointer-events на thumb только у
// него — страница кликабельна под всей остальностью), не резервирует ширину.
// Живёт на document.documentElement, переживает SPA-навигацию; виден только
// при (max-width: 799.98px) и когда документ реально скроллится; поддерживается
// перетаскивание thumb. Идемпотентен (__sloplessOsb).
const OVERLAY_SCROLLBAR_JS = '(function(){' +
  'if (window.__sloplessOsb) return; window.__sloplessOsb = true;' +
  'var narrowMq = window.matchMedia("(max-width: 799.98px)");' +
  // в главном окне полоска начинается под кнопками рамки окна (низ
  // TitleBar_root + 4px); в доп. окнах — как раньше (6px)
  'var topOff = function(){ if (window.__sloplessIsMain !== true) return 6; var tb = document.querySelector("[class*=TitleBar_root]"); if (tb && getComputedStyle(tb).display !== "none") { var r = tb.getBoundingClientRect(); if (r.bottom > 0) return Math.round(r.bottom) + 4; } return 6; };' +
  'var bar = document.createElement("div");' +
  // z-index 399: ниже модальных слоёв приложения (плеер и его модалки —
  // z=400, fixed на весь вьюпорт), но выше контента страницы. С открытым
  // плеером полоска оказывается за модалкой (невидима и не перехватывает
  // клики), с закрытым — работает поверх страницы; раньше она лежала над
  // всем (2147483647) и накрывала правые иконки шапки плеера
  'bar.style.cssText = "position:fixed;top:6px;bottom:6px;right:3px;width:6px;z-index:399;pointer-events:none;opacity:0;transition:opacity .2s;";' +
  'var thumb = document.createElement("div");' +
  'thumb.style.cssText = "position:absolute;left:0;right:0;top:0;height:40px;background:rgba(158,158,158,.55);border-radius:3px;pointer-events:auto;cursor:pointer;";' +
  'bar.appendChild(thumb);' +
  '(document.documentElement || document.body).appendChild(bar);' +
  'function metrics(){ var de = document.documentElement; var sh = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0); return { sh: sh, ch: window.innerHeight, st: window.scrollY || de.scrollTop || 0 }; }' +
  'function hideBar(){ bar.style.opacity = "0"; thumb.style.pointerEvents = "none"; }' +
  'function update(){' +
  '  if (!narrowMq.matches) { hideBar(); return; }' +
  // пока открыт полноэкранный плеер (моб. модалка или десктопный root),
  // страница не скроллится, а правые иконки его шапки (очередь, выбор
  // устройства) лежат под полоской — прячем её и гасим pointer-events thumb
  '  if (document.querySelector("[data-test-id=MOBILE_FULLSCREEN_PLAYER_MODAL]") || document.querySelector("[class*=_root_size_fullscreen]")) { hideBar(); return; }' +
  '  var m = metrics();' +
  '  if (m.sh <= m.ch + 4) { hideBar(); return; }' +
  '  bar.style.opacity = "1";' +
  '  thumb.style.pointerEvents = "auto";' +
  '  var t = topOff();' +
  '  bar.style.top = t + "px";' +
  '  var track = m.ch - t - 6;' +
  '  var h = Math.max(track * (m.ch / m.sh), 24);' +
  '  var y = (track - h) * (m.st / (m.sh - m.ch));' +
  '  thumb.style.height = h + "px"; thumb.style.top = y + "px";' +
  '}' +
  'window.addEventListener("scroll", update, { passive: true });' +
  'window.addEventListener("resize", update);' +
  'setInterval(update, 500);' +
  'var drag = null;' +
  'thumb.addEventListener("pointerdown", function(e){ drag = { y0: e.clientY, t0: parseFloat(thumb.style.top) || 0 }; try { thumb.setPointerCapture(e.pointerId); } catch (x) {} e.preventDefault(); });' +
  'window.addEventListener("pointermove", function(e){ if (!drag) return; var m = metrics(); var track = m.ch - topOff() - 6; var h = parseFloat(thumb.style.height) || 40; var y = Math.max(0, Math.min(track - h, drag.t0 + (e.clientY - drag.y0))); thumb.style.top = y + "px"; window.scrollTo(0, (y / (track - h)) * (m.sh - m.ch)); });' +
  'window.addEventListener("pointerup", function(){ drag = null; });' +
  'update();' +
'})();';

// Громкость в мобильной раскладке: в ней регулятора нет ни в панели, ни в
// полноэкранном плеере (есть только в десктопной раскладке, CHANGE_VOLUME_*).
// Живой ручкой остаются глобальные шорткаты приложения (ArrowUp/Down, шаг 0.1,
// значение пишется в localStorage ymPlayerVolume). Виджет: кнопка-динамик над
// мобильной панелью + вертикальный слайдер, который «дожимает» нужную
// громкость серией этих шорткатов. Показывается только в узком окне.
const VOLUME_INJECTION_JS = '(function(){' +
  'if (window.__sloplessVol) return; window.__sloplessVol = true;' +
  'var narrowMq = window.matchMedia("(max-width: 799.98px)");' +
  'var cur = function(){ try { return JSON.parse(localStorage.getItem("ymPlayerVolume")).value; } catch (e) { return 0; } };' +
  'var btn = document.createElement("button");' +
  'btn.setAttribute("data-slopless-vol", "1");' +
  'btn.title = "Громкость";' +
  'btn.style.cssText = "position:fixed;right:12px;z-index:2147483646;width:28px;height:28px;border:0;border-radius:50%;background:rgba(30,30,30,.72);color:#ddd;cursor:pointer;display:none;align-items:center;justify-content:center;padding:0;";' +
  // две иконки: громкость (динамик + дуга) и mute (динамик + крест). Состояние
  // mute выводится из громкости (cur()===0) — как в самом приложении (isMuted =
  // muted || volume===0). Mute реализован ровно как нативный в приложении:
  // запомнить текущую громкость и выставить 0; unmute — вернуть запомненную.
  'var VOL_ICON = "<svg width=\\"16\\" height=\\"16\\" viewBox=\\"0 0 16 16\\" fill=\\"currentColor\\"><path d=\\"M8 2.5L4.8 5.5H2.5v5h2.3L8 13.5v-11z\\"/><path d=\\"M10.6 5.6c1 1.3 1 3.5 0 4.8\\" stroke=\\"currentColor\\" stroke-width=\\"1.2\\" fill=\\"none\\"/></svg>";' +
  'var MUTE_ICON = "<svg width=\\"16\\" height=\\"16\\" viewBox=\\"0 0 16 16\\" fill=\\"currentColor\\"><path d=\\"M8 2.5L4.8 5.5H2.5v5h2.3L8 13.5v-11z\\"/><path d=\\"M10.4 6l3.2 3.6M13.6 6l-3.2 3.6\\" stroke=\\"currentColor\\" stroke-width=\\"1.3\\" fill=\\"none\\" stroke-linecap=\\"round\\"/></svg>";' +
  'var muted = false, fadeUntil = 0;' +
  'function setIcon(){ btn.innerHTML = muted ? MUTE_ICON : VOL_ICON; btn.title = muted ? "Включить звук" : "Громкость"; }' +
  'try { var _v0 = JSON.parse(localStorage.getItem("ymPlayerVolume")); if (_v0 && typeof _v0.value === "number") { muted = (_v0.value === 0); } } catch (e) {}' +
  'setIcon();' +
  'var pop = document.createElement("div");' +
  'pop.style.cssText = "position:fixed;right:12px;z-index:2147483646;display:none;padding:6px 0;background:rgba(30,30,30,.85);border-radius:14px;";' +
  'var sl = document.createElement("input");' +
  'sl.type = "range"; sl.min = "0"; sl.max = "100"; sl.step = "2.5";' +
  'sl.style.cssText = "writing-mode:vertical-lr;direction:rtl;height:120px;width:28px;background:transparent;display:block;margin:0 auto;";' +
  'pop.appendChild(sl);' +
  'document.body.appendChild(btn); document.body.appendChild(pop);' +
  'function place(){ var w = document.querySelector("[class*=compositePlayerBar]"); var top = w ? Math.max(40, Math.round(w.getBoundingClientRect().top) - 40) : window.innerHeight - 150; btn.style.top = top + "px"; pop.style.top = Math.max(4, top - 132) + "px"; }' +
  'var target = 0, showTimer = 0, hideTimer = 0, applyGen = 0;' +
  'function showPop(){ clearTimeout(hideTimer); sl.value = String(Math.round(target * 100)); place(); pop.style.display = "block"; }' +
  'function hidePop(){ pop.style.display = "none"; }' +
  // серию шорткатов к целевому значению; sl.value во время тиков НЕ трогаем
  // (иначе слайдер дёргается под пальцем пользователя)
  // квант громкости — 0.1 (шорткаты приложения); дробные дельты (колесо ±0.05,
  // шаг слайдера 2.5%) накапливаются: шорткаты уходят только при дельте >= 0.1
  'function applyTo(t){ t = Math.max(0, Math.min(1, t)); var d = t - cur(); var steps = Math.abs(d) >= 0.1 - 1e-9 ? Math.round(d / 0.1) : 0; target = t; if (!steps) return; var gen = ++applyGen; var i = 0; var tick = function(){ if (gen !== applyGen) return; if (i >= Math.abs(steps)) return; var key = steps > 0 ? "ArrowUp" : "ArrowDown"; var e = new KeyboardEvent("keydown", { key: key, code: key, bubbles: true, cancelable: true }); document.dispatchEvent(e); window.dispatchEvent(e); i++; setTimeout(tick, 60); }; tick(); }' +
  // клик по кнопке = mute/unmute. Используется нативный шорткат mute приложения
  // M (TOGGLE_MUTE -> KeyM в реестре шорткатов): тот самый обработчик, что
  // срабатывает от настоящей клавиатуры. Он запоминает текущую громкость в
  // ymPlayerPrevVolume, ставит 0, а повторным нажатием точно возвращает
  // запомненное (без округления до 0.1, в отличие от стрелок). Синтетический
  // KeyboardEvent тоже запускает этот обработчик (проверено: 10/10) — isTrusted
  // он не проверяет. applyGen++ отменяет идущий фейд слайдера/колеса, чтобы они
  // не мешали mute.
  'function pressM(){ var e = new KeyboardEvent("keydown", { key: "m", code: "KeyM", bubbles: true, cancelable: true }); window.dispatchEvent(e); }' +
  'function toggleMute(){' +
    'applyGen++;' +
    'muted = (cur() !== 0);' +
    'pressM();' +
    'fadeUntil = Date.now() + 1500;' +
    'setIcon();' +
  '}' +
  'sl.addEventListener("input", function(){ applyTo(parseInt(sl.value, 10) / 100); });' +
  'function onWheel(e){ e.preventDefault(); applyTo(target + (e.deltaY < 0 ? 0.05 : -0.05)); sl.value = String(Math.round(target * 100)); }' +
  'btn.addEventListener("wheel", onWheel, { passive: false });' +
  'pop.addEventListener("wheel", onWheel, { passive: false });' +
  // наведение на значок: шкала появляется с небольшой задержкой и гаснет с задержкой
  'btn.addEventListener("mouseenter", function(){ clearTimeout(showTimer); showTimer = setTimeout(function(){ target = cur(); showPop(); }, 300); });' +
  'pop.addEventListener("mouseenter", function(){ clearTimeout(hideTimer); });' +
  'btn.addEventListener("mouseleave", function(){ clearTimeout(showTimer); hideTimer = setTimeout(hidePop, 400); });' +
  'pop.addEventListener("mouseleave", function(){ hideTimer = setTimeout(hidePop, 400); });' +
  'btn.addEventListener("click", function(){ toggleMute(); });' +
  'setInterval(function(){ var narrow = narrowMq.matches; var w = document.querySelector("[class*=compositePlayerBar]"); var show = narrow && !!w; btn.style.display = show ? "flex" : "none"; if (!show) { pop.style.display = "none"; } else { place(); } if (Date.now() >= fadeUntil) { var _v = cur(); var _m = (_v === 0); if (_m !== muted) { muted = _m; setIcon(); } } }, 500);' +
'})();';

// Кнопка рабочих режимов окна (только главное окно): пилюля слева в кастомной
// рамке (напротив кнопок окна), цвет по режиму, подпись «Режим N». Клик —
// fetch /switch на локальный мост main-процесса (см. WINSTATE_INJECTION),
// ответ содержит новый режим — перекрашиваем. При загрузке читаем /state.
const WINMODE_BUTTON_JS = '(function(){' +
  'if (window.__sloplessIsMain !== true) return;' +
  'if (window.__sloplessWinMode) return; window.__sloplessWinMode = true;' +
  'var WM = "http://127.0.0.1:39418/";' +
  'var T = "t=slopless-winmode-1";' +
  'var btn = document.createElement("button");' +
  'btn.setAttribute("data-slopless-winmode", "1");' +
  // no-drag обязателен: Electron-овский drag-регион TitleBar_root перехватывает
  // клики в своей полосе независимо от z-index поверхевших элементов; штатный
  // способ — вложить интерактивный элемент с no-drag ВНУТРЬ drag-региона.
  // До появления TitleBar_root (React рендерит позже dom-ready) кнопка живёт
  // как fixed-оверлей, затем переезжает внутрь рамки; React-ре-рендеры не
  // выкидывают её (страховка — проверка parentElement в том же интервале).
  // кнопка режимов: всегда слева в полоске (top:4) — не движется.
  // Когда страница прокручена и шапка свернулась, круглая стрелка «назад»
  // уезжает под drag-регион TitleBar (y 0..32), и верх стрелки становится
  // некликабельным (drag-регион перехватывает клики независимо от z-index).
  // В этом состоянии опускаем саму стрелку ниже полоски (translateY) и поднимаем её z-index-ом над каруселью в шапке
  // чтобы всей кнопкой можно было нажать; кнопка режимов при этом остаётся
  // на месте. В обычном состоянии стрелка лежит ниже полоски (y 45..77) —
  // сдвиг не нужен.
  'btn.style.cssText = "position:fixed;left:6px;top:4px;z-index:2147483646;height:24px;padding:0 10px;border:1px solid rgba(255,255,255,.3);border-radius:12px;font:11px/24px system-ui,sans-serif;color:#fff;cursor:pointer;-webkit-app-region:no-drag;";' +
  'var attach = function(){ var tb = document.querySelector("[class*=TitleBar_root]"); if (tb && tb !== btn.parentElement) { tb.appendChild(btn); btn.style.position = "absolute"; return true; } return false; };' +
  'function paint(m){ btn.textContent = "Режим " + m; btn.style.background = m === 2 ? "rgba(70,150,100,.8)" : "rgba(70,110,190,.8)"; }' +
  'function refresh(){ fetch(WM + "state?" + T).then(function(r){ return r.json(); }).then(function(j){ paint(j.mode); }).catch(function(){}); }' +
  'btn.addEventListener("click", function(){ fetch(WM + "switch?" + T).then(function(r){ return r.json(); }).then(function(j){ paint(j.mode); }).catch(function(){}); });' +
  'document.documentElement.appendChild(btn);' +
  'setInterval(function(){ attach(); var abs = document.querySelectorAll("button[aria-label=\'Вернуться назад\']"); function gtY(el){ var t = el.style.transform || ""; var a = t.indexOf("("); var b = t.indexOf("px)"); return (a >= 0 && b > a) ? parseFloat(t.substring(a + 1, b)) : 0; } var under = false; var natTop = 0; for (var i = 0; i < abs.length; i++) { var nt = abs[i].getBoundingClientRect().top - gtY(abs[i]); if (i === 0) natTop = nt; if (nt >= 0 && nt < 30) under = true; } if (under && document.querySelector("[data-test-id=MOBILE_FULLSCREEN_PLAYER_MODAL]")) under = false; var tb = document.querySelector("[class*=TitleBar_root]"); btn.style.top = "4px"; if (tb && btn.parentElement === tb) btn.style.position = "absolute"; else if (btn.parentElement !== tb) btn.style.position = "fixed"; var shift = 0; if (under && tb) shift = Math.max(0, Math.round(tb.getBoundingClientRect().bottom + 4 - natTop)); for (var j = 0; j < abs.length; j++) { var want = shift ? "translateY(" + shift + "px)" : ""; if (abs[j].style.transform !== want) abs[j].style.transform = want; var wz = shift ? "2147483647" : ""; if (abs[j].style.zIndex !== wz) abs[j].style.zIndex = wz; } }, 500);' +
  'paint(1);' +
  'refresh();' +
'})();';

// Сохранение экрана «Сейчас играет» при сворачивании (мобильная раскладка).
// Два нативных триггера сворачивают эту раскладку в узком окне:
// (a) mousedown по кнопкам заголовка окна (мин/макс/закрыть и наша кнопка
//     режимов) — обработчик сворачивания лежит ВЫШЕ кнопок, срабатывает через
//     ~1с; capture-stopPropagation на mousedown обрывает его, а собственный клик
//     кнопок (свёрнуть/развернуть/закрыть) продолжает работать (это click, не
//     mousedown);
// (b) само сворачивание окна: приложение закрывает экран примерно через ~1с
//     после minimize, пока окно скрыто. Пока окно скрыто (и ещё 2.5с после
//     возврата), каждые 400мс невидимо переоткрываем экран кликом по обложке в
//     панели плеера — после восстановления плеер остаётся ровно как был.
// Проверено live: без фикса реальный клик по «свернуть» ронял экран (~1с), с
// фиксом (a) синтетический mousedown по кнопке не сворачивает, экран переживает
// minimize/restore.
const SLOP_NP_FIX_JS = '(function(){' +
  'if (window.__sloplessNpFix) return; window.__sloplessNpFix = true;' +
  'var narrowMq = window.matchMedia("(max-width: 799.98px)");' +
  'window.addEventListener("mousedown", function(e){' +
    'if (!narrowMq.matches) return;' +
    'var t = e.target;' +
    'if (t && t.tagName === "BUTTON" && t.closest && t.closest("[class*=TitleBar_root]")) e.stopPropagation();' +
  '}, true);' +
  'var npOpen = function(){ try { return document.body.innerText.indexOf("Сейчас играет") !== -1; } catch (e) { return false; } };' +
  // Футер ужат (height:auto, padding-bottom:0 — см. NAV_FIX_CSS), поэтому на
  // обычном скролле он не наезжает на контролы и доскролл не нужен. Если же
  // перекос всё-таки есть (очень низкие окна), в 2.5-секундном окне после
  // открытия/ресайза/роста контента доскроллим до низа — но только по факту
  // пересечения прямоугольников контролов и футера: доскролл «на всякий
  // случай» лишь срезал бы верх обложки зря (баг «обложка заезжает под
  // верхнюю панель» после ресайза). Намерение пользователя =
  // wheel/pointerdown/touchstart на контейнере (сбросы скролла React-ем при
  // подгрузке обложки их не дают); пока оно не выражено — интервал чинит
  // перекос (2.5с окно после npPush).
  'var npCont = function(){ var m = document.querySelector("[data-test-id=MOBILE_FULLSCREEN_PLAYER_MODAL]"); return m ? m.querySelector("[class*=FullscreenPlayerMobileContent_root]") : null; };' +
  // намерение пользователя = wheel/pointerdown/touchstart на контейнере;
  // сбросы скролла React-ем (подгрузка обложки) их не дают
  'var npUserScrolled = false;' +
  '["wheel", "pointerdown", "touchstart"].forEach(function(ev){ document.addEventListener(ev, function(e){ var cont = npCont(); if (cont && e.target && cont.contains(e.target)) npUserScrolled = true; }, true); });' +
  'var npUntil = 0, npLastH = 0;' +
  'var npPush = function(){ npUntil = Date.now() + 2500; npUserScrolled = false; };' +
  // растягивать Content_root (flex:1) можно только когда контент реально не
  // влезает: в «коротком» варианте (мини-обложка у названия трека) нативный
  // контент компактнее модалки, и растяжение оставляло бы пустую дыру между
  // контролами и прилипшим рядом; при влезании — компакт как в ваниле.
  // Также «выбор устройства» нативно живёт в PlayingNow_root (absolute
  // right:0 от фикс-рута) и перекрывается с очередью в шапке: переносим его
  // в поток шапки последним flex-элементом (после очереди) — верстка сама
  // ставит их рядом, от кромки окна отодвигает padding-right шапки.
  'var npStretch = function(cont){ var m = cont.closest("[data-test-id=MOBILE_FULLSCREEN_PLAYER_MODAL]"); if (!m) return; var img = m.querySelector("img"); var mini = !!img && img.getBoundingClientRect().height <= 60; if (m.classList.contains("slopless-mini") !== mini) m.classList.toggle("slopless-mini", mini); var hdr = m.querySelector("[class*=FullscreenPlayerMobile_header]"); var inn = cont.firstElementChild; var ftr = cont.children[cont.children.length - 1]; var nat = (inn ? inn.offsetHeight : 0) + (ftr ? ftr.offsetHeight : 0); var avail = m.clientHeight - (hdr ? hdr.offsetHeight : 0); var want = nat > avail + 4 ? "1" : "0"; if (cont.style.flexGrow !== want) cont.style.flexGrow = want; var dev = null; var ab = m.querySelectorAll("button"); for (var i = 0; i < ab.length; i++) { var a = ((ab[i].getAttribute("aria-label") || "") + " " + (ab[i].getAttribute("title") || "")).toLowerCase(); if (a.indexOf("устройств") > -1) { dev = ab[i]; break; } } if (dev) { var hdr2 = m.querySelector("[class*=FullscreenPlayerMobile_header]"); if (hdr2 && dev.parentElement !== hdr2) hdr2.appendChild(dev); if (dev.style.position !== "static") { dev.style.position = "static"; dev.style.right = "auto"; dev.style.left = "auto"; dev.style.top = "auto"; dev.style.marginLeft = "6px"; } } };' +
  'setInterval(function(){ var cont = npCont(); if (!cont) return; npStretch(cont); if (cont.scrollHeight !== npLastH) { npLastH = cont.scrollHeight; npUntil = Date.now() + 2500; } if (Date.now() < npUntil && !npUserScrolled && cont.scrollTop < cont.scrollHeight - cont.clientHeight - 2) { var m = cont.closest("[data-test-id=MOBILE_FULLSCREEN_PLAYER_MODAL]") || document; var ctl = m.querySelector("[class*=SonataFullscreenControlsMobile_root]"); var ftr = m.querySelector("[class*=FullscreenPlayerMobile_footer]"); if (ctl && ftr && ctl.getBoundingClientRect().bottom > ftr.getBoundingClientRect().top - 2) cont.scrollTop = cont.scrollHeight; } }, 150);' +
  'try { new MutationObserver(function(){ if (npCont()) npPush(); }).observe(document.body, { childList: true, subtree: true }); } catch (e) {}' +
  'window.addEventListener("resize", function(){ setTimeout(npPush, 150); });' +
  'var zoneEl = function(){ var w = document.querySelector("[class*=compositePlayerBar]"); if (!w) return null; var r = w.getBoundingClientRect(); return document.elementFromPoint(Math.round(r.x + 40), Math.round(r.y + r.height / 2)); };' +
  'var want = false, guard = 0, stopTimer = 0;' +
  'var tick = function(){ if (!want || !narrowMq.matches) return; if (!npOpen()) { var el = zoneEl(); if (el) el.click(); } };' +
  'var start = function(){ clearInterval(guard); guard = setInterval(tick, 400); };' +
  'var stop = function(){ clearInterval(guard); guard = 0; want = false; };' +
  'document.addEventListener("visibilitychange", function(){' +
    'clearTimeout(stopTimer);' +
    'if (document.hidden) {' +
      'if (narrowMq.matches && npOpen()) { want = true; start(); }' +
    '} else {' +
      'if (want) stopTimer = setTimeout(stop, 2500);' +
    '}' +
  '});' +
'})();';

// Удаление аналитики: iframe тегов-счётчиков (tag-sandbox: gtag/ttq/ytm) на
// yastatic-net.ru. Удаляем на двух уровнях: (1) блокировка запросов через
// session.webRequest в main-процессе; (2) удаление самих iframe из DOM +
// MutationObserver, чтобы тег-менеджер не пересоздавал их (иначе снова взведётся
// отдельный renderer-процесс на чужой сайт). Auth-iframe (yandex.ru/user-id)
// НЕ трогаем — он про сессию, а не про аналитику. Отключение — config
// "disable-analytics": false.
// Скрыть иконку «выбор устройства» в шапках полноэкранного плеера (config
// "hide-device-icon": true). Кнопка ищется по aria-label/title (подстрока
// «устройств»); MutationObserver пере-применяет display:none при перемонти-
//ровании модалки плеера (открытие/закрытие экрана).
const HIDE_DEVICE_ICON_JS = '(function(){' +
  'if (window.__sloplessHideDev) return; window.__sloplessHideDev = true;' +
  'function hide(){ var bs = document.querySelectorAll("button"); for (var i = 0; i < bs.length; i++) { var a = ((bs[i].getAttribute("aria-label") || "") + " " + (bs[i].getAttribute("title") || "")).toLowerCase(); if (a.indexOf("устройств") > -1) bs[i].style.display = "none"; } }' +
  'hide();' +
  'try { new MutationObserver(hide).observe(document.body, { childList: true, subtree: true }); } catch (e) {}' +
  '})();';

// Удаление аналитики: iframe тегов-счётчиков (tag-sandbox: gtag/ttq/ytm) на
// yastatic-net.ru. Удаляем на двух уровнях: (1) блокировка запросов через
// session.webRequest в main-процессе; (2) удаление самих iframe из DOM +
// MutationObserver, чтобы тег-менеджер не пересоздавал их (иначе снова взведётся
// отдельный renderer-процесс на чужой сайт). Auth-iframe (yandex.ru/user-id)
// НЕ трогаем — он про сессию, а не про аналитику. Отключение — config
// "disable-analytics": false.
const REMOVE_ANALYTICS_JS = '(function(){function rm(){var f=document.querySelectorAll("iframe");for(var i=0;i<f.length;i++){var s=f[i].getAttribute("src")||f[i].src||"";if(s.indexOf("tag-sandbox")!==-1){try{var p=f[i].parentNode;if(p)p.removeChild(f[i]);}catch(e){}}}}rm();if(!window.__sloplessAnObs){window.__sloplessAnObs=true;try{new MutationObserver(rm).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}}})();';

const INJECTION = [
  '  ' + MARKER,
  // блокировка запросов аналитики (tag-sandbox) на уровне сети — один раз на старте
  '  if (!globalThis.__sloplessAnBlocked) {',
  '    globalThis.__sloplessAnBlocked = true;',
  '    try {',
  '      let acfg = {};',
  '      try { acfg = JSON.parse(require("node:fs").readFileSync("' + SLOP_DIR.replace(/\\/g, '\\\\') + '\\\\config.json", "utf8")); } catch (e) {}',
  '      if (acfg["disable-analytics"] !== false) {',
  '        const anListener = function (details, cb) {',
  '          try { if (details && details.url && details.url.indexOf("tag-sandbox") !== -1) { cb({ cancel: true }); return; } } catch (e) {}',
  '          cb({});',
  '        };',
  '        const ses = require("electron").session.defaultSession;',
  '        try { ses.webRequest.onBeforeRequest({ urls: ["*://*/*tag-sandbox*"] }, anListener); } catch (e) { ses.webRequest.onBeforeRequest(anListener); }',
  '      }',
  '    } catch (e) {}',
  '  }',
  '  globalThis.__sloplessHookWC = function (wc) {',
  '    if (!wc || wc.__sloplessHooked) return;',
  '    wc.__sloplessHooked = true;',
  '    if (!globalThis.__sloplessFirstHook) {',
  '      globalThis.__sloplessFirstHook = true;',
  '      globalThis.__sloplessMainWC = wc;',
  '      try { require("node:fs").writeFileSync("' + TRACE_LOG.replace(/\\/g, '\\\\') + '", "registered " + new Date().toISOString() + "\\n"); } catch (e) {}',
  '    } else {',
  '      try { require("node:fs").appendFileSync("' + TRACE_LOG.replace(/\\/g, '\\\\') + '", new Date().toISOString() + " hooked extra window\\n"); } catch (e) {}',
  '    }',
  '    wc.on("dom-ready", () => {',
  '      try {',
  '        let icfg = {};',
  '        try { icfg = JSON.parse(require("node:fs").readFileSync("' + SLOP_DIR.replace(/\\/g, '\\\\') + '\\\\config.json", "utf8")); } catch (e) {}',
  '        if (icfg["disable-intro"] !== false) wc.insertCSS(' + JSON.stringify(SPLASH_CSS) + ').catch(() => {});',
  '        wc.insertCSS(' + JSON.stringify(NAV_FIX_CSS) + ').catch(() => {});',
  '        try { wc.executeJavaScript("window.__sloplessIsMain=" + (globalThis.__sloplessMainWC === wc) + "; " + ' + JSON.stringify(OVERLAY_SCROLLBAR_JS) + ').catch(() => {}); } catch (e) {}',
  '        wc.executeJavaScript(' + JSON.stringify(VOLUME_INJECTION_JS) + ').catch(() => {});',
  '        wc.executeJavaScript(' + JSON.stringify(WINMODE_BUTTON_JS) + ').catch(() => {});',
   '        wc.executeJavaScript(' + JSON.stringify(SLOP_NP_FIX_JS) + ').catch(() => {});',

  '        if (icfg["disable-analytics"] !== false) wc.executeJavaScript(' + JSON.stringify(REMOVE_ANALYTICS_JS) + ').catch(() => {});',
  '        if (icfg["hide-device-icon"] === true) wc.executeJavaScript(' + JSON.stringify(HIDE_DEVICE_ICON_JS) + ').catch(() => {});',
  '      } catch (e) {}',
  '    });',
  '    wc.on("did-finish-load", () => {',
  '      const tlog = (m) => { try { require("node:fs").appendFileSync("' + TRACE_LOG.replace(/\\/g, '\\\\') + '", new Date().toISOString() + " " + m + "\\n"); } catch (e) {} };',
  '      try {',
  '        const url = wc.getURL();',
  '        tlog("fired url=" + url);',
  '        if (!url.startsWith("music-application://")) { tlog("skip: not app url"); return; }',
  '        const sfs = require("node:fs");',
  '        const slopDir = "' + SLOP_DIR.replace(/\\/g, '\\\\') + '";',
  '        const slopScript = slopDir + "\\\\slopless-desktop.js";',
  '        if (!sfs.existsSync(slopScript)) { tlog("skip: no script"); return; }',
  '        const cfgPath = require("node:path").join(slopDir, "config.json");',
'        if (!sfs.existsSync(cfgPath)) { try { sfs.writeFileSync(cfgPath, ' + DEFAULT_CONFIG_LIT + '); tlog("config.json recreated"); } catch (e) { tlog("cfg recreate err " + e.message); } }',
'        let slopCfg = {};',
  '        try { slopCfg = JSON.parse(sfs.readFileSync(slopDir + "\\\\config.json", "utf8")); } catch (e) { tlog("cfg err " + e.message); }',
  '        const slopSrc = sfs.readFileSync(slopScript, "utf8");',
  '        tlog("exec len=" + slopSrc.length);',
  '        wc.executeJavaScript("window.__SLOPLESS_CONFIG__=" + JSON.stringify(slopCfg) + ";\\n" + slopSrc)',
  '          .then((v) => tlog("exec ok " + String(v).slice(0, 120)))',
  '          .catch((e) => tlog("exec err " + (e && e.message)));',
  '      } catch (e) { tlog("outer err " + (e && e.message)); }',
  '    });',
  '  };',
  '  globalThis.__sloplessHookWC(webContents);'
].join('\n');

// Пути в прямых слэшах — Windows их принимает, и не нужно экранировать в шаблоне.
const SLOP_DIR_FWD = SLOP_DIR.replace(/\\/g, '/');
const TRACE_LOG_FWD = TRACE_LOG.replace(/\\/g, '/');

// Запоминание позиции/размера окна (бонусная фича того же патча).
// Восстановление — до show() (окно ещё скрыто), сохранение — moved/resized/close/quit.
const WINSTATE_INJECTION = `  // --- window state persistence (Slopless patch) ---
  if (!window.__sloplessWinState) {
    window.__sloplessWinState = true;
    (function () {
      try {
        const wfs = require("node:fs");
        const statePath = "${SLOP_DIR_FWD}/window-state.json";
        const wlog = (m) => { try { wfs.appendFileSync("${TRACE_LOG_FWD}", new Date().toISOString() + " winstate " + m + "\\n"); } catch (e) {} };
        let saved = null;
        try { saved = JSON.parse(wfs.readFileSync(statePath, "utf8")); } catch (e) {}
        // Миграция старого плоского формата в режимы: { activeMode, modes: {1|2: {...}} }
        if (saved && saved.bounds && !saved.modes) {
          saved = { activeMode: 1, modes: { "1": saved } };
          try { wfs.writeFileSync(statePath, JSON.stringify(saved)); } catch (e) {}
        }
        const activeNo = () => (saved && saved.activeMode === 2 ? 2 : 1);
        const modeOf = () => (saved && saved.modes && saved.modes[String(activeNo())]) || null;
        const apply = () => {
          const st0 = modeOf();
          if (!st0 || !st0.bounds) { wlog("no saved state"); return; }
          const b = st0.bounds;
          if (!(b.width > 0 && b.height > 0)) { wlog("bad bounds"); return; }
          try {
            const wa = require("electron").screen.getDisplayMatching(b).workArea;
            const ix = Math.max(b.x, wa.x) < Math.min(b.x + b.width, wa.x + wa.width);
            const iy = Math.max(b.y, wa.y) < Math.min(b.y + b.height, wa.y + wa.height);
            if (!ix || !iy) { wlog("off-screen, skip"); return; }
          } catch (e) {}
          try { window.setBounds(b); if (st0.maximized) window.maximize(); wlog("applied " + JSON.stringify(b) + " maximized=" + !!st0.maximized); } catch (e) { wlog("apply err " + (e && e.message)); }
        };
        apply();
        // Восстановление страницы (config: "restore-page", по умолчанию true):
        // после готовности рендерера (desktop:application:ready — фронтенд
        // сам подаёт этот сигнал при старте) отправляем deeplink с сохранённой
        // страницей — тот же канал, которым пользуются доп. окна. На «домашней»
        // (pu === "/") не навигируем — окно и так открывается на ней.
        try {
          let rcfg = {};
          try { rcfg = JSON.parse(wfs.readFileSync("${SLOP_DIR_FWD}/config.json", "utf8")); } catch (e) {}
          const stUrl = modeOf();
          const savedUrl = (stUrl && typeof stUrl.url === "string") ? stUrl.url : "";
          if (rcfg["restore-page"] !== false && savedUrl) {
            let pu = "";
            try { const u = new URL(savedUrl); if (u.protocol === "music-application:") pu = u.pathname + u.search; } catch (e) {}
            if (pu && pu !== "/" && pu !== "") {
              // текущий роут окна (pathname+search); t/d — наполненность,
              // нужны только для трасс в inject.log
              const pageState = () => new Promise((resolve) => {
                try {
                  window.webContents.executeJavaScript("JSON.stringify({ u: location.pathname + location.search, t: document.body ? document.body.innerText.trim().length : 0, d: document.querySelectorAll('[data-test-id]').length })")
                    .then((raw) => {
                      let n = { u: "", t: 0, d: 0 };
                      try { n = JSON.parse(raw); } catch (e) {}
                      resolve(n);
                    })
                    .catch(() => resolve({ u: "", t: 0, d: 0 }));
                } catch (e) { resolve({ u: "", t: 0, d: 0 }); }
              });
              const sendPu = () => { try { if (!window.isDestroyed()) window.webContents.send("desktop:navigation:open-deeplink", pu); } catch (e) {} };
              let fired = false;
              const onReady = (event) => {
                try {
                  if (fired || event.sender !== window.webContents) return;
                  fired = true;
                  const el = require("electron");
                  el.ipcMain.removeListener("desktop:application:ready", onReady);
                  // Восстановление «уходит в тень», как только становится не нужно:
                  // целевая страница загружена ИЛИ пользователь перешёл куда-то
                  // (роут не «/» и не цель). Без этого догонялка мешала навигации
                  // в первые секунды после открытия. «/» не отправляется никогда.
                  let settled = false;
                  let emptyFixes = 0;
                  pageState().then((n) => {
                    if (window.isDestroyed() || settled) return;
                    if (n.u === "/" || n.u === "") {
                      // ровно одна навигация на восстановление
                      sendPu();
                      wlog("page restored -> " + pu);
                    } else if (n.u !== pu) {
                      // уже где-то (фронт/пользователь ушёл) — не вмешиваемся
                      wlog("skip restore (at " + n.u + ")");
                      settled = true;
                    }
                    // если уже на цели — ничего; наполненность проверит догонялка ниже
                  });
                  // Догонялка: повторяет проглоченный deeplink (страница всё ещё на «/»),
                  // а если целевая страница осталась пустой оболочкой (данные не дозагру-
                  // зились — мало data-test-id), повторяет deeplink на цель, чтобы она
                  // перезагрузилась. Символ «/» не отправляется никогда — перехода на
                  // стартовую страницу не будет. Как только пользователь уходит на свою
                  // страницу — встаём и не мешаем.
                  let tries = 0;
                  const retry = () => {
                    tries++;
                    if (window.isDestroyed() || tries > 4 || settled) return;
                    pageState().then((n) => {
                      if (window.isDestroyed() || settled) return;
                      if (n.u === pu) {
                        if (n.d < 60) {
                          if (emptyFixes < 3) {
                            emptyFixes++;
                            wlog("page at " + pu + " empty (d=" + n.d + "), raw reload");
                            // та же страница, но «сырой» навигацией: IPC-deeplink на тот же роут
                            // роутер игнорирует (no-op), а location.href перезагружает страницу,
                            // данные дозагружаются. Символ «/» не используется.
                            try { if (!window.isDestroyed()) window.webContents.executeJavaScript("location.href = 'music-application://desktop" + pu + "';").catch(function () {}); } catch (e) {}
                          } else {
                            settled = true;
                          }
                        } else {
                          settled = true;
                        }
                        return;
                      }
                      if (n.u === "/") { wlog("retry deeplink (still at /)"); sendPu(); return; }
                      wlog("user navigated to " + n.u + ", restore stands down");
                      settled = true;
                    });
                    setTimeout(retry, 2500);
                  };
                  setTimeout(retry, 2500);
                } catch (e) { wlog("restore err " + (e && e.message)); }
              };
              require("electron").ipcMain.on("desktop:application:ready", onReady);
              wlog("page restore armed for " + pu);
            }
          }
        } catch (e) { wlog("restore hook err " + (e && e.message)); }
        let lastKey = "";
        const writeState = () => { wfs.writeFileSync(statePath, JSON.stringify(saved)); };
        const save = () => {
          try {
            if (window.isDestroyed()) return;
            const bounds = (window.isMaximized() && typeof window.getNormalBounds === "function") ? window.getNormalBounds() : window.getBounds();
            // Текущая страница (SPA-навигация видна через getURL) — для
            // восстановления после перезапуска (см. restore-page ниже).
            const url = (typeof window.webContents.getURL === "function" && !window.webContents.isDestroyed()) ? window.webContents.getURL() : "";
            const max = window.isMaximized();
            const key = activeNo() + "|" + JSON.stringify({ bounds: bounds, maximized: max, url: url });
            if (key === lastKey) return;
            lastKey = key;
            if (!saved || !saved.modes) saved = { activeMode: 1, modes: {} };
            saved.modes[String(activeNo())] = { bounds: bounds, maximized: max, url: url, t: Date.now() };
            writeState();
          } catch (e) { wlog("save err " + (e && e.message)); }
        };
        // Два рабочих режима главного окна (кнопка слева в рамке, только в
        // главном окне): локальный HTTP-мост из рендерера (CSP позволяет
        // fetch на 127.0.0.1), токен в пути. /switch: сохранить текущий режим,
        // переключиться на другой, применить его bounds/maximized и страницу
        // (deeplink). Порт/токен фиксированы, сервер только на 127.0.0.1.
        const WM_PORT = 39418;
        const WM_TOKEN = "t=slopless-winmode-1";
        try {
          const http = require("node:http");
          const applyMode = (st) => {
            if (!st || !st.bounds) return;
            try {
              const wa = require("electron").screen.getDisplayMatching(st.bounds).workArea;
              const ix = Math.max(st.bounds.x, wa.x) < Math.min(st.bounds.x + st.bounds.width, wa.x + wa.width);
              const iy = Math.max(st.bounds.y, wa.y) < Math.min(st.bounds.y + st.bounds.height, wa.y + wa.height);
              if (!ix || !iy) return;
              if (window.isMaximized()) window.unmaximize();
              window.setBounds(st.bounds);
              if (st.maximized) window.maximize();
            } catch (e) { wlog("applyMode err " + (e && e.message)); }
          };
          const srv = http.createServer((req, res) => {
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("Content-Type", "application/json");
            const u = req.url || "";
            if (u.indexOf(WM_TOKEN) === -1) { res.statusCode = 403; res.end("{}"); return; }
            if (u.indexOf("/switch") !== -1) {
              try {
                save();
                if (!saved || !saved.modes) saved = { activeMode: 1, modes: {} };
                saved.activeMode = activeNo() === 1 ? 2 : 1;
                lastKey = "";
                const st = saved.modes[String(activeNo())];
                applyMode(st);
                if (st && typeof st.url === "string" && !window.webContents.isDestroyed()) {
                  let pu = "";
                  try { const uu = new URL(st.url); if (uu.protocol === "music-application:") pu = uu.pathname + uu.search; } catch (e) {}
                  let curPu = "";
                  try { const cu = new URL(window.webContents.getURL()); curPu = cu.pathname + cu.search; } catch (e) {}
                  if (pu && pu !== curPu) { window.webContents.send("desktop:navigation:open-deeplink", pu); wlog("winmode page -> " + pu); }
                }
                writeState();
                wlog("winmode switch -> " + activeNo());
                res.end(JSON.stringify({ mode: activeNo() }));
              } catch (e) { wlog("winmode switch err " + (e && e.message)); res.end(JSON.stringify({ mode: activeNo() })); }
            } else {
              res.end(JSON.stringify({ mode: activeNo() }));
            }
          });
          srv.on("error", (e) => wlog("winmode srv err " + (e && e.message)));
          srv.listen(WM_PORT, "127.0.0.1");
          wlog("winmode bridge on 127.0.0.1:" + WM_PORT);
        } catch (e) { wlog("winmode bridge err " + (e && e.message)); }
        // moved/resized могут не срабатывать на программное перемещение —
        // поэтому дополнительно blur + периодическое сохранение (только при изменении).
        window.on("moved", save);
        window.on("resized", save);
        window.on("blur", save);
        window.on("close", save);
        window.on("closed", save);
        try { require("electron").app.on("before-quit", save); } catch (e) {}
        try { setInterval(save, 5000); } catch (e) {}
        wlog("listeners registered");
      } catch (e) {}
    })();
  }`;

// CSS для ДОПОЛНИТЕЛЬНЫХ окон строится в рантайме (buildNewWinCss внутри
// MULTIWINDOW_INJECTION) и применяется через webContents.insertCSS только к
// окнам, созданным openInNewWindow (главное окно не затрагивается):
//  1) скрывает веб-TitleBar приложения — остаётся только нативная рамка Windows;
//  2) рисует обводку по периметру + бейдж «доп. окно».
// Ширина и цвет берутся из config.json при каждом открытии доп. окна:
//  - "window-border-width" — толщина в px (по умолчанию 2);
//  - "window-border-color" — любой CSS-цвет (по умолчанию "#ff9d00") или
//    "system" — акцентный цвет системной темы Windows (systemPreferences.getAccentColor).
// Псевдоэлементы html::before/::after переживают SPA-навигацию; при полной
// перезагрузке CSS внедряется заново на dom-ready.

// Многооконность: средний клик / контекстное меню по ссылке → новое окно этого же
// аккаунта. Новое окно грузит базу и уходит на цель через штатный IPC-канал
// приложения (desktop:navigation:open-deeplink), как при обычном deeplink-переходе.
const MULTIWINDOW_INJECTION = `  // --- multi-window: middle-click / context-menu -> new window ---
  (function () {
    try {
      const mwfs = require("node:fs");
      const mwlog = (m) => { try { mwfs.appendFileSync("${TRACE_LOG_FWD}", new Date().toISOString() + " multiwin " + m + "\\n"); } catch (e) {} };
      const ELEW = require("electron");
      const mainWindow = window;
      const isAppUrl = (u) => { try { const p = new URL(u); return p.protocol === "music-application:" && p.hostname === "desktop"; } catch (e) { return false; } };
      const WEBPREFS = {
        webSecurity: true, sandbox: true, nodeIntegrationInWorker: false,
        nodeIntegration: false, contextIsolation: true,
        autoplayPolicy: "no-user-gesture-required",
        preload: require("node:path").join(__dirname, "preload.js")
      };
      // CSS доп. окна из config.json (читается при каждом открытии окна — правки
      // конфига применяются к новым окнам без переустановки патча):
      //   window-border-width  — толщина обводки в px (по умолчанию 2);
      //   window-border-color  — CSS-цвет (по умолчанию "#ff9d00") или "system"
      //                          (акцентный цвет системной темы Windows).
      const SLOP_CFG = "${SLOP_DIR_FWD}/config.json";
      const readSlopCfg = () => { try { return JSON.parse(mwfs.readFileSync(SLOP_CFG, "utf8")); } catch (e) { return {}; } };
      let accentCache;
      const resolveAccent = () => {
        if (accentCache !== undefined) return accentCache;
        accentCache = null;
        // 1) штатный API Electron (RGBA hex, Windows/macOS)
        try {
          const sp = ELEW.systemPreferences;
          if (sp && typeof sp.getAccentColor === "function") {
            const c = String(sp.getAccentColor() || "").trim();
            mwlog("accent api: " + JSON.stringify(c));
            // API возвращает hex без решётки (например "0f7d32ff" = RRGGBBAA)
            const hex = /^#?([0-9a-fA-F]{6}([0-9a-fA-F]{2})?)$/.exec(c);
            if (hex) { accentCache = hex[1].charAt(0) === "#" ? hex[1] : "#" + hex[1]; return accentCache; }
          } else {
            mwlog("accent api: unavailable (typeof=" + typeof (sp && sp.getAccentColor) + ")");
          }
        } catch (e) { mwlog("accent api err " + (e && e.message)); }
        // 2) реестр: AccentColorMenu, DWORD формата 0xAARRGGBB
        try {
          const out = require("node:child_process").execFileSync("reg", ["query", "HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Explorer\\\\Accent", "/v", "AccentColorMenu"], { encoding: "utf8" });
          const m = out.match(/0x([0-9a-fA-F]{8})/);
          if (m) { accentCache = "#" + m[1].slice(2); mwlog("accent registry: " + accentCache); return accentCache; }
        } catch (e) { mwlog("accent registry err"); }
        return accentCache;
      };
      const badgeTextColor = (color) => {
        try {
          let h = String(color).replace(/^#/, "");
          if (/^[0-9a-fA-F]{8}$/.test(h)) h = h.slice(0, 6);
          if (/^[0-9a-fA-F]{3}$/.test(h)) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
          if (!/^[0-9a-fA-F]{6}$/.test(h)) return "#111";
          const lum = 0.2126 * parseInt(h.slice(0, 2), 16) + 0.7152 * parseInt(h.slice(2, 4), 16) + 0.0722 * parseInt(h.slice(4, 6), 16);
          return lum > 140 ? "#111" : "#fff";
        } catch (e) { return "#111"; }
      };
      const buildNewWinCss = () => {
        const cfg = readSlopCfg();
        let width = 2;
        const w = parseInt(cfg["window-border-width"], 10);
        if (w >= 1 && w <= 12) width = w;
        let color = "#ff9d00";
        const cc = cfg["window-border-color"];
        if (cc === "system") {
          const acc = resolveAccent();
          color = acc || "#0078d4"; // крайний случай — дефолтный синий Windows
        } else if (typeof cc === "string" && cc.trim()) {
          color = cc.trim();
        }
        const txt = badgeTextColor(color);
        mwlog("newwin css: width=" + width + " color=" + color + " badgeText=" + txt);
        return '[class*="TitleBar_root"] { display: none !important; }' +
          'html::before { content: ""; position: fixed; inset: 0; border: ' + width + 'px solid ' + color + '; z-index: 2147483647; pointer-events: none; }' +
          'html::after { content: "доп. окно"; position: fixed; top: 6px; right: 8px; background: ' + color + '; color: ' + txt + '; font: 600 11px/1.2 system-ui, sans-serif; padding: 4px 9px; border-radius: 4px; z-index: 2147483647; pointer-events: none; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5); }';
      };
      const openInNewWindow = (targetUrl) => {
        try {
          if (!isAppUrl(targetUrl)) { mwlog("reject non-app " + targetUrl); return; }
          const u = new URL(targetUrl);
          const pathname = u.pathname + u.search;
          const nw = new ELEW.BrowserWindow({ width: 1024, height: 720, minWidth: 400, minHeight: 400, frame: true, show: false, webPreferences: WEBPREFS });
          (globalThis.__sloplessTrustedWC = globalThis.__sloplessTrustedWC || new Set()).add(nw.webContents);
          // Оформление доп. окна: без веб-TitleBar + обводка и бейдж «доп. окно».
          // insertCSS переживает SPA-навигацию; dom-ready повторит внедрение
          // при полной перезагрузке документа (дубли безвредны).
          try { nw.webContents.on("dom-ready", () => { try { nw.webContents.insertCSS(buildNewWinCss()).catch(() => {}); } catch (e) {} }); } catch (e) {}
          // Загрузчик Slopless (метки ИИ + средний клик) — и в доп. окно.
          try { if (typeof globalThis.__sloplessHookWC === "function") globalThis.__sloplessHookWC(nw.webContents); } catch (e) {}
          // Собственный setWindowOpenHandler доп. окна: ссылки приложения -> новое окно,
          // внешние http(s) -> системный браузер, прочее -> запретить.
          try { nw.webContents.setWindowOpenHandler((details) => { try { const u = details && details.url; if (u && isAppUrl(u)) { openInNewWindow(u); return { action: "deny" }; } if (u && /^https?:/i.test(u)) { ELEW.shell.openExternal(u); return { action: "deny" }; } } catch (e) {} return { action: "deny" }; }); } catch (e) {}
          // контекстное меню и в доп. окне
          try { installContextMenu(nw.webContents, nw); } catch (e) {}
          nw.once("ready-to-show", () => { try { nw.show(); } catch (e) {} });
          nw.on("closed", () => { try { globalThis.__sloplessTrustedWC.delete(nw.webContents); } catch (e) {} try { if (typeof cleanupReady === "function") cleanupReady(); if (navTimer) clearTimeout(navTimer); } catch (e) {} mwlog("new window closed"); });
          nw.loadURL("music-application://desktop/");
          // Deeplink отправляем, когда рендерер доп. окна готов (desktop:application:ready —
          // фронтенд сам подаёт этот сигнал при старте; приложение использует его же для
          // deeplink-ов при запуске). На did-finish-load роутер React ещё не подписан на
          // OPEN_DEEPLINK — сообщение терялось. Страховка — безусловная отправка через 15 с.
          const READY_CH = "desktop:application:ready";
          let navFired = false;
          let readyHandler = null;
          let navTimer = null;
          const fireNav = (why) => {
            if (navFired) return;
            navFired = true;
            try {
              if (nw.isDestroyed() || nw.webContents.isDestroyed()) return;
              if (typeof sendOpenDeeplink === "function") sendOpenDeeplink(nw, pathname);
              else nw.webContents.send("desktop:navigation:open-deeplink", pathname);
              mwlog("navigated new window (" + why + ") -> " + pathname);
            } catch (e) { mwlog("nav err " + (e && e.message)); }
          };
          const cleanupReady = () => { try { if (readyHandler) { ELEW.ipcMain.removeListener(READY_CH, readyHandler); readyHandler = null; } } catch (e) {} };
          try {
            readyHandler = (event) => {
              try {
                if (event.sender !== nw.webContents) return;
                cleanupReady();
                if (navTimer) { clearTimeout(navTimer); navTimer = null; }
                fireNav("app-ready");
              } catch (e) {}
            };
            ELEW.ipcMain.on(READY_CH, readyHandler);
            navTimer = setTimeout(() => { cleanupReady(); fireNav("timeout"); }, 15000);
          } catch (e) { mwlog("ready hook err " + (e && e.message)); }
          mwlog("opened new window for " + targetUrl);
        } catch (e) { mwlog("open err " + (e && e.message)); }
      };
      // Внутренние ссылки music-application:// конвертируем в публичные
      // music.yandex.ru — их можно открыть в браузере / поделиться.
      const toWebUrl = (u) => {
        try {
          const p = new URL(u, "music-application://desktop/");
          if (p.protocol !== "music-application:") return u;
          const q = p.searchParams;
          const seg = p.pathname.split("/").filter(Boolean);
          const artistId = q.get("artistId") || (seg[0] === "artist" ? seg[1] : null);
          if (artistId) return "https://music.yandex.ru/artist/" + artistId;
          const albumId = q.get("albumId");
          const trackId = q.get("trackId");
          if (trackId && albumId) return "https://music.yandex.ru/album/" + albumId + "/track/" + trackId;
          if (albumId || seg[0] === "album") {
            const id = albumId || seg[1];
            if (id && id !== "track") return "https://music.yandex.ru/album/" + id;
          }
          return u;
        } catch (e) { return u; }
      };
      // --- скачивание треков и альбомов через контекстное меню ---
      // Механизм — тот же, что у расширения «для анализа» (yamusic-downloader-pro):
      //   /tracks/{id}               — метаданные трека (имя для файла);
      //   /tracks/{id}/download-info — MP3-варианты (bitrateInKbps) + downloadInfoUrl (XML);
      //   /albums/{id}/with-tracks   — треки альбома (volumes — массив массивов по дискам).
      // Из XML (host/path/ts/s) собираем подписанную ссылку: MD5 от (соль + path + s).
      // Куки подставляются net-запросом автоматически из defaultSession (клиент залогинен);
      // при 401/403 — повтор с явным Cookie-заголовком из cookie-jar сессии.
      // Качество — из config.json: download-qualities = ["best"|"good"|"low", ...]
      // (число кнопок = длина массива), music-download-dir — папка автосохранения.
      const dlpath = require("node:path");
      const dlcrypto = require("node:crypto");
      const DL_API = "https://api.music.yandex.ru";
      const DL_SALT = "XGRlBW9FXlekgbPrRHuSiA";
      const DL_TIER_LABEL = { best: "наивысшее качество", good: "хорошее качество", low: "низкое качество" };
      const dlLog = (m) => mwlog("dl " + m);
      const dlCfg = () => { try { return JSON.parse(mwfs.readFileSync(SLOP_CFG, "utf8")); } catch (e) { return {}; } };
      const dlTiers = () => {
        const cfg = dlCfg();
        let arr = cfg["download-qualities"];
        if (!Array.isArray(arr)) arr = ["best", "good"];
        const allowed = ["best", "good", "low"];
        const out = [];
        for (const t of arr) { if (allowed.indexOf(t) !== -1 && out.indexOf(t) === -1) out.push(t); }
        return out.length ? out.slice(0, 3) : ["best", "good"];
      };
      const dlToast = (title, body) => {
        try { const n = new ELEW.Notification({ title: "Яндекс Музыка — " + title, body: String(body) }); n.show(); } catch (e) { dlLog("toast err " + (e && e.message)); }
        dlLog("toast: " + title + " | " + body);
      };
      // недопустимые в имени файла символы: / \\ : * ? " < > | (через fromCharCode — без экранирования)
      const DL_BAD = String.fromCharCode(47, 92, 58, 42, 63, 34, 60, 62, 124);
      const dlSanitize = (s) => {
        const src = String(s || "");
        let out = "";
        for (let i = 0; i < src.length; i++) {
          const ch = src.charAt(i);
          out += (DL_BAD.indexOf(ch) !== -1 || src.charCodeAt(i) < 32) ? "_" : ch;
        }
        out = out.replace(/ +/g, " ").trim();
        return out.slice(0, 180) || "track";
      };
      const dlXmlField = (xml, tag) => {
        const open = "<" + tag + ">";
        const close = "</" + tag + ">";
        const i = xml.indexOf(open);
        if (i === -1) return "";
        const j = xml.indexOf(close, i + open.length);
        return j === -1 ? "" : xml.slice(i + open.length, j);
      };
      const dlCookieHeader = async (url) => {
        try {
          const cookies = await ELEW.session.defaultSession.cookies.get({ url: url });
          return cookies.map(c => c.name + "=" + c.value).join("; ");
        } catch (e) { return ""; }
      };
      const dlReqText = (url, extraCookie, extraHeaders) => new Promise((resolve, reject) => {
        try {
          const opts = { url: url, method: "GET" };
          const h = Object.assign({}, extraHeaders || {});
          if (extraCookie) h.Cookie = extraCookie;
          if (Object.keys(h).length) opts.headers = h;
          const req = ELEW.net.request(opts);
          let buf = "";
          req.on("response", (res) => {
            res.on("data", (c) => { buf += c; });
            res.on("end", () => resolve({ status: res.statusCode, text: buf }));
          });
          req.on("error", (e) => reject(new Error("net: " + (e && e.message))));
          req.end();
        } catch (e) { reject(e); }
      });
      const dlJson = async (url) => {
        // net.request НЕ подставляет куки сам — явный Cookie-заголовок из
        // cookie-jar сессии (клиент залогинен через defaultSession).
        const ck = await dlCookieHeader(url);
        let r = await dlReqText(url, ck);
        dlLog("json ..." + url.slice(-42) + " status=" + r.status + " body=" + r.text.slice(0, 90).replace(/[\\r\\n]+/g, " "));
        if ((r.status === 401 || r.status === 403) && ck) {
          dlLog("json unauthorized despite cookies");
        }
        if (r.status !== 200) throw new Error("API " + r.status);
        try { return JSON.parse(r.text); } catch (e) { throw new Error("API parse: " + r.text.slice(0, 80)); }
      };
      const dlText = async (url) => {
        const r = await dlReqText(url, "");
        if (r.status !== 200) throw new Error("info " + r.status);
        return r.text;
      };
      // выбор варианта под уровень: best — максимум, good — второй (или 320+), low — минимум
      const dlPickVariant = (infoResult, tier) => {
        const pool = (Array.isArray(infoResult) ? infoResult : []).filter(v => v && v.codec === "mp3" && !v.preview);
        pool.sort((a, b) => (b.bitrateInKbps || 0) - (a.bitrateInKbps || 0));
        if (!pool.length) return null;
        if (tier === "low") return pool[pool.length - 1];
        if (tier === "good") {
          if (pool.length > 1) return pool[1];
          const g = pool.find(v => (v.bitrateInKbps || 0) >= 320);
          return g || pool[0];
        }
        return pool[0];
      };
      // lossless через get-file-info: подпись hmac-sha256 ключом десктоп-клиента,
      // заголовок X-Yandex-Music-Client. «Lossless» у Яндекса сейчас — это FLAC
      // в MP4-контейнере (codec flac-mp4); отдаётся только при активной подписке
      // и только если трек есть в каталоге lossless (иначе сервер вернёт mp3).
      const DL_SIGN_KEY = "kzqU4XhfCaY6B6JTHODeq5";
      const DL_CLIENT = "YandexMusicDesktopAppWindows/5.95.0";
      const DL_LOSSLESS_CODECS = "flac,flac-mp4,aac-mp4,he-aac-mp4,aac,he-aac,mp3";
      const dlFileInfo = async (trackId) => {
        const ts = Math.floor(Date.now() / 1000);
        const codecsJoined = DL_LOSSLESS_CODECS.split(",").join("");
        const message = ts + trackId + "lossless" + codecsJoined + "raw";
        const sign = dlcrypto.createHmac("sha256", DL_SIGN_KEY).update(message).digest("base64");
        const url = DL_API + "/get-file-info?ts=" + ts + "&trackId=" + trackId +
          "&quality=lossless&codecs=" + encodeURIComponent(DL_LOSSLESS_CODECS) +
          "&transports=raw&sign=" + encodeURIComponent(sign.slice(0, -1));
        const ck = await dlCookieHeader(url);
        const r = await dlReqText(url, ck, { "X-Yandex-Music-Client": DL_CLIENT });
        dlLog("file-info ..." + trackId + " status=" + r.status);
        if (r.status !== 200) throw new Error("file-info " + r.status);
        try {
          const j = JSON.parse(r.text);
          return (j.result && j.result.downloadInfo) || null;
        } catch (e) { throw new Error("file-info parse"); }
      };
      // выбор файла под уровень: для «best» сначала пробуем lossless (FLAC),
      // иначе старый путь mp3 через download-info + XML + md5-подпись.
      const dlResolveFile = async (trackId, tier) => {
        const cfg = dlCfg();
        let flacTried = false;
        if (tier === "best" && cfg["download-flac"] !== false) {
          flacTried = true;
          try {
            const d = await dlFileInfo(trackId);
            if (d && Array.isArray(d.urls) && d.urls.length && typeof d.codec === "string" && d.codec.indexOf("flac") === 0) {
              dlLog("lossless variant for " + trackId + " (" + d.codec + ")");
              return { url: d.urls[0], ext: "flac", kind: "flac", bitrate: d.bitrate || 0, fallback: false };
            }
          } catch (e) { dlLog("file-info err " + (e && e.message)); }
        }
        const info = await dlJson(DL_API + "/tracks/" + trackId + "/download-info");
        const variant = dlPickVariant(info && info.result, tier);
        if (!variant || !variant.downloadInfoUrl) throw new Error("нет MP3-варианта");
        const xml = await dlText(variant.downloadInfoUrl);
        const host = dlXmlField(xml, "host");
        const p = dlXmlField(xml, "path");
        const ts = dlXmlField(xml, "ts");
        const s = dlXmlField(xml, "s");
        if (!host || !p || !ts || !s) throw new Error("плохой XML");
        const sign = dlcrypto.createHash("md5").update(DL_SALT + p.substring(1) + s).digest("hex");
        return {
          url: "https://" + host + "/get-mp3/" + sign + "/" + ts + p,
          ext: "mp3", kind: "mp3", bitrate: variant.bitrateInKbps || 0,
          fallback: flacTried
        };
      };
      // Описания качества для уведомлений: формат + битрейт; признак фолбэка
      // показываем только когда он реально случился (lossless пробовали и
      // пришёл MP3) — «нет фолбэка» в тост не пишем.
      const dlQualityLabel = (f) => {
        if (!f) return "";
        if (f.kind === "flac") return "FLAC (lossless" + (f.bitrate ? ", " + f.bitrate + " кбит/с" : "") + ")";
        return "MP3 " + (f.bitrate || "?") + " кбит/с";
      };
      const dlFallbackLabel = (f) => (f && f.fallback ? ", фолбэк на MP3: да" : "");
      const dlPluralTracks = (n) => {
        const m10 = n % 10, m100 = n % 100;
        if (m10 === 1 && m100 !== 11) return "трек";
        if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "трека";
        return "треков";
      };
      const dlDownloadFile = (url, destPath) => new Promise((resolve, reject) => {
        try {
          const req = ELEW.net.request({ url: url, method: "GET" });
          req.on("response", (res) => {
            if (res.statusCode !== 200) { res.resume(); reject(new Error("файл " + res.statusCode)); return; }
            const out = mwfs.createWriteStream(destPath);
            res.on("error", (e) => { try { out.destroy(); } catch (e2) {} reject(e); });
            out.on("error", reject);
            out.on("finish", () => { try { out.close(); } catch (e) {} resolve(destPath); });
            res.pipe(out);
          });
          req.on("error", reject);
          req.end();
        } catch (e) { reject(e); }
      });
      const dlSaveTrack = async (trackId, tier, win) => {
        try {
          const meta = await dlJson(DL_API + "/tracks/" + trackId);
          const t = (meta && meta.result && meta.result[0]) || {};
          const artists = (t.artists || []).map(a => a && a.name).filter(Boolean).join(", ") || "Unknown Artist";
          const version = t.version ? " (" + t.version + ")" : "";
          const baseName = dlSanitize(artists + " - " + (t.title || "Unknown Title") + version);
          const file = await dlResolveFile(trackId, tier);
          const cfg = dlCfg();
          const dir = typeof cfg["music-download-dir"] === "string" ? cfg["music-download-dir"].trim() : "";
          let dest;
          if (dir) {
            dest = dlpath.join(dir, baseName + "." + file.ext);
          } else {
            const res = await ELEW.dialog.showSaveDialog(win, {
              title: "Сохранить трек",
              defaultPath: baseName + "." + file.ext,
              filters: [{ name: "Аудио", extensions: [file.ext === "flac" ? "flac" : "mp3"] }]
            });
            if (!res || res.canceled || !res.filePath) { dlLog("cancelled " + trackId); return; }
            dest = res.filePath;
          }
          dlLog("saving " + dest + " tier=" + tier);
          await dlDownloadFile(file.url, dest);
          dlToast("Скачивание завершено", baseName + "." + file.ext + " — " + dlQualityLabel(file) + dlFallbackLabel(file) + (dir ? " — сохранено в " + dir : ""));
        } catch (e) {
          dlLog("saveTrack err " + (e && e.message));
          dlToast("Ошибка скачивания", "трек " + trackId + ": " + ((e && e.message) || e));
        }
      };
      const dlAlbumTracks = async (albumId) => {
        const tracks = [];
        const seen = {};
        let page = 0;
        for (let i = 0; i < 100; i++) {
          const j = await dlJson(DL_API + "/albums/" + albumId + "/with-tracks?limit=100&page=" + page);
          const res = (j && j.result) || {};
          const vols = res.volumes || [];
          let added = 0;
          for (const v of vols) {
            if (!Array.isArray(v)) continue;
            for (const t of v) { if (t && t.id && !seen[t.id]) { seen[t.id] = 1; tracks.push(t); added++; } }
          }
          const total = (res.pager && res.pager.total) || 0;
          if (!added || (total && tracks.length >= total)) break;
          page++;
        }
        return tracks;
      };
      const dlSaveAlbum = async (albumId, tier, win) => {
        try {
          const tracks = await dlAlbumTracks(albumId);
          if (!tracks.length) throw new Error("альбом пуст или недоступен");
          const cfg = dlCfg();
          let dir = typeof cfg["music-download-dir"] === "string" ? cfg["music-download-dir"].trim() : "";
          if (!dir) {
            const res = await ELEW.dialog.showOpenDialog(win, { title: "Выберите папку для альбома", properties: ["openDirectory", "createDirectory"] });
            if (!res || res.canceled || !res.filePaths || !res.filePaths.length) { dlLog("album cancelled " + albumId); return; }
            dir = res.filePaths[0];
          }
          dlLog("album " + albumId + " -> " + dir + " (" + tracks.length + " tracks, tier=" + tier + ")");
          let ok = 0, fail = 0;
          const quals = [];
          for (let i = 0; i < tracks.length; i++) {
            const t = tracks[i];
            const artists = (t.artists || []).map(a => a && a.name).filter(Boolean).join(", ") || "Unknown Artist";
            const version = t.version ? " (" + t.version + ")" : "";
            const num = (i + 1 < 10 ? "0" : "") + (i + 1);
            const baseName = dlSanitize(num + " - " + artists + " - " + (t.title || "Unknown Title") + version);
            try {
              const file = await dlResolveFile(t.id, tier);
              await dlDownloadFile(file.url, dlpath.join(dir, baseName + "." + file.ext));
              ok++;
              quals.push(file);
            } catch (e) {
              fail++;
              dlLog("track " + t.id + " err " + (e && e.message));
            }
            if (i % 5 === 4) dlToast("Скачивание альбома", "готово " + (i + 1) + " из " + tracks.length);
          }
          const tally = {};
          let fbCount = 0;
          for (const f of quals) {
            const k = dlQualityLabel(f);
            tally[k] = (tally[k] || 0) + 1;
            if (f.fallback) fbCount++;
          }
          const parts = [];
          for (const k of Object.keys(tally)) parts.push(k + " ×" + tally[k]);
          dlToast("Альбом скачан", ok + " из " + tracks.length + " " + dlPluralTracks(tracks.length) +
            (parts.length ? ": " + parts.join(", ") : "") +
            (fail ? ", ошибок: " + fail : "") +
            (fbCount ? ", фолбэк на MP3: " + fbCount : "") +
            " — в " + dir);
        } catch (e) {
          dlLog("saveAlbum err " + (e && e.message));
          dlToast("Ошибка скачивания альбома", "альбом " + albumId + ": " + ((e && e.message) || e));
        }
      };
      // контекст «трек/альбом»: ссылка takes priority над текущей страницей
      const dlDetect = (linkUrl, pageUrl) => {
        const ids = (u) => {
          const out = { trackId: null, albumId: null };
          const mt = /trackId=([0-9]+)/.exec(u || "");
          if (mt) out.trackId = mt[1];
          const ma = /albumId=([0-9]+)/.exec(u || "");
          if (ma) out.albumId = ma[1];
          return out;
        };
        const fromLink = linkUrl ? ids(linkUrl) : null;
        if (fromLink && fromLink.trackId) return { trackId: fromLink.trackId };
        const fromPage = ids(pageUrl);
        if (fromPage.trackId) return { trackId: fromPage.trackId };
        if (fromLink && fromLink.albumId) return { albumId: fromLink.albumId };
        if (fromPage.albumId) return { albumId: fromPage.albumId };
        return null;
      };
      // Контекстное меню для ЛЮБОГО окна (главного и доп.) — общая функция.
      const installContextMenu = (wc, win) => {
        wc.on("context-menu", (event, params) => {
          try {
            const linkUrl = params && params.linkURL;
            const pageUrl = (params && params.pageURL) || (wc.getURL ? wc.getURL() : "") || "";
            const template = [];
            mwlog("ctx: link=" + String(linkUrl || "-").slice(0, 70) + " page=" + String(pageUrl).slice(0, 60));
            // Кнопки скачивания — только в контексте трека или альбома:
            // ссылка/страница трека (trackId) -> кнопка(и) трека;
            // ссылка/страница альбома (albumId) -> кнопка(и) альбома.
            const dlCtx = dlDetect(linkUrl, pageUrl);
            mwlog("ctx dl: " + JSON.stringify(dlCtx) + " tiers=" + JSON.stringify(dlTiers()));
            if (dlCtx) {
              const isTrack = !!dlCtx.trackId;
              const dlId = isTrack ? dlCtx.trackId : dlCtx.albumId;
              const tiers = dlTiers();
              for (const tier of tiers) {
                template.push({
                  label: (isTrack ? "Скачать трек" : "Скачать альбом") + " — " + DL_TIER_LABEL[tier],
                  click: () => { try { if (isTrack) dlSaveTrack(dlId, tier, win); else dlSaveAlbum(dlId, tier, win); } catch (e) {} }
                });
              }
              template.push({ type: "separator" });
            }
            // на ссылке приложения — «Открыть в новом окне»
            if (linkUrl && isAppUrl(linkUrl)) {
              template.push({ label: "Открыть в новом окне", click: () => openInNewWindow(linkUrl) });
            }
            // на ссылке копируем саму ссылку; на пустоте — ссылку текущей страницы,
            // в виде, открываемом в браузере
            const rawCopy = linkUrl || pageUrl;
            const copyUrl = toWebUrl(rawCopy);
            if (copyUrl) {
              template.push({
                label: "Копировать ссылку",
                click: () => { try { ELEW.clipboard.writeText(copyUrl); mwlog("copied " + copyUrl.slice(0, 70)); } catch (e) {} }
              });
            }
            if (template.length) {
              const menu = ELEW.Menu.buildFromTemplate(template);
              menu.popup({ window: win });
            }
          } catch (e) { mwlog("ctx err " + (e && e.message)); }
        });
      };
      installContextMenu(webContents, mainWindow);
      // --- защита от убийства приложения при закрытии главного окна ---
      // closeWindow() клиента прячет окно в трей только при state.player.isPlaying,
      // а это поле перезаписывается IPC PLAYER_STATE от ЛЮБОГО доверенного
      // рендерера: доп. окно (свой неиграющий плеер) шлёт isPlaying=false, и
      // закрытие главного окна уходит в app.quit() (убивая всё вместе с музыкой).
      // Зеркаливаем реальное состояние воспроизведения ГЛАВНОГО окна и, пока идёт
      // воспроизведение (или открыты доп. окна), перехватываем quit/close и прячем
      // главное окно в трей вместо уничтожения приложения.
      try {
        ELEW.ipcMain.on("desktop:player:state", (e, payload) => {
          try {
            if (e.sender === mainWindow.webContents && payload && typeof payload.isPlaying === "boolean") {
              const was = globalThis.__sloplessMainPlaying;
              globalThis.__sloplessMainPlaying = payload.isPlaying;
              if (payload.isPlaying && was !== true) mwlog("main playing mirror: true");
            }
          } catch (err) {}
        });
      } catch (e) {}
      const slopExtraCount = () => (globalThis.__sloplessTrustedWC && globalThis.__sloplessTrustedWC.size) || 0;
      const slopHideMain = () => {
        try {
          if (typeof toggleWindowVisibility === "function") toggleWindowVisibility(mainWindow, false);
          else mainWindow.hide();
        } catch (e) {}
      };
      // app.quit НАМЕРЕННО не обёрнут: выход из трея (role "quit") идёт именно
      // через него, а обёртка ломала осознанный выход (state.willQuit ставится
      // лишь внутри before-quit, который обёртка не вызывала — приложение
      // оставалось висеть в трее при игре). Сценарий «крестик не убивает
      // приложение» исправлен в самом closeWindow (патчер правит его текст):
      // главное окно прячется по зеркалу воспроизведения, доп. окна
      // уничтожаются своим close(). Обработчик mainWindow "close" ниже
      // защищён state.willQuit и выходу из трея не мешает.
      // закрытие главного окна (нативный крестик / window.close()): та же логика
      try {
        mainWindow.on("close", (event) => {
          try {
            mwlog("close event: willQuit=" + state.willQuit + " playing=" + globalThis.__sloplessMainPlaying + " extra=" + slopExtraCount());
            if (state.willQuit) return; // осознанный выход — пропускаем
            if (globalThis.__sloplessMainPlaying === true || slopExtraCount() > 0) {
              event.preventDefault();
              mwlog("main close intercepted -> hide to tray (playing=" + globalThis.__sloplessMainPlaying + " extra=" + slopExtraCount() + ")");
              slopHideMain();
            }
          } catch (e) {}
        });
      } catch (e) {}
      try {
        const origSet = webContents.setWindowOpenHandler;
        if (typeof origSet === "function" && !webContents.__mwHooked) {
          webContents.__mwHooked = true;
          webContents.setWindowOpenHandler = function (appHandler) {
            return origSet.call(this, function (details) {
              try {
                const disp = details && details.disposition;
                mwlog("windowOpenRequest url=" + (details && details.url) + " disposition=" + disp);
                if (details && details.url && isAppUrl(details.url) && disp && disp !== "default") {
                  openInNewWindow(details.url);
                  return { action: "deny" };
                }
              } catch (e) { mwlog("wrap err " + (e && e.message)); }
              return appHandler(details);
            });
          };
        }
      } catch (e) { mwlog("hook err " + (e && e.message)); }
      mwlog("multiwindow hooks installed");
    } catch (e) {}
  })();`;

const INJECTION_FULL = INJECTION + '\n' + WINSTATE_INJECTION + '\n' + MULTIWINDOW_INJECTION;

function die(msg) { console.error('ОШИБКА: ' + msg); process.exit(1); }
function info(msg) { console.log(msg); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function findExe() {
  const exes = fs.readdirSync(APP_DIR)
    .filter(f => f.toLowerCase().endsWith('.exe'))
    .map(f => ({ f, size: fs.statSync(path.join(APP_DIR, f)).size }))
    .filter(x => !/elevate|uninstall/i.test(x.f))
    .sort((a, b) => b.size - a.size);
  if (!exes.length) die('не найден exe в ' + APP_DIR);
  return path.join(APP_DIR, exes[0].f);
}

function parseAsar(buf) {
  if (buf.readUInt32LE(0) !== 4) die('app.asar: неожиданная сигнатура');
  const headerSize = buf.readUInt32LE(4);
  const J = buf.readUInt32LE(12);
  let header;
  try { header = JSON.parse(buf.toString('utf8', 16, 16 + J)); }
  catch (e) { die('app.asar: не распарсен header JSON: ' + e.message); }
  return { header, dataStart: 8 + headerSize };
}

function fileNodes(header) {
  const nodes = [];
  (function walk(n, p) {
    if (n.files) { for (const k of Object.keys(n.files)) walk(n.files[k], p + k + '/'); }
    else nodes.push({ n, p: p.replace(/\/$/, '') });
  })(header, '');
  return nodes;
}

/*
 * Пересобирает asar: файлы переупакуются плотно в порядке исходных смещений,
 * index.js заменяется на patchedIndexBuf с пересчитанной integrity.
 * Формат заголовка воспроизводится побайтово как в оригинале:
 *   @0=4, @4=H, @8=P=align4(4+J), @12=J, JSON@16, данные@8+H.
 */
function rebuildAsar(origBuf, patchedIndexBuf) {
  const { header, dataStart } = parseAsar(origBuf);
  const nodes = fileNodes(header).map(e => ({ ...e, oldOffset: Number(e.n.offset) }));

  const ij = nodes.find(e => e.p === 'index.js');
  if (!ij) die('index.js не найден в asar');

  const sorted = nodes.slice().sort((a, b) => a.oldOffset - b.oldOffset);
  const parts = [];
  let running = 0;
  for (const e of sorted) {
    e.n.offset = String(running);
    if (e.p === 'index.js') {
      e.n.size = patchedIndexBuf.length;
      const sha = sha256(patchedIndexBuf);
      e.n.integrity = { algorithm: 'SHA256', hash: sha, blockSize: 4194304, blocks: [sha] };
      parts.push(patchedIndexBuf);
    } else {
      parts.push(origBuf.slice(dataStart + e.oldOffset, dataStart + e.oldOffset + e.n.size));
    }
    running += e.n.size;
  }

  const headerStr = JSON.stringify(header);
  const J2 = Buffer.byteLength(headerStr, 'utf8');
  const P2 = Math.ceil((4 + J2) / 4) * 4;
  const H2 = 4 + P2;
  const hdr = Buffer.alloc(8 + H2);
  hdr.writeUInt32LE(4, 0);
  hdr.writeUInt32LE(H2, 4);
  hdr.writeUInt32LE(P2, 8);
  hdr.writeUInt32LE(J2, 12);
  Buffer.from(headerStr, 'utf8').copy(hdr, 16);
  const out = Buffer.concat([hdr, ...parts]);

  // валидация: плотность, суммы, integrity index.js
  const vFiles = fileNodes(header).sort((a, b) => Number(a.n.offset) - Number(b.n.offset));
  let prev = 0;
  for (const f of vFiles) {
    const o = Number(f.n.offset);
    if (o !== prev) die('внутренняя ошибка сборки: неплотное расположение (' + o + ' != ' + prev + ')');
    prev = o + f.n.size;
  }
  if (out.length !== 8 + H2 + running) die('внутренняя ошибка сборки: размер не сходится');
  const ijCheck = fileNodes(header).find(e => e.p === 'index.js');
  const ijStart = 8 + H2 + Number(ijCheck.n.offset);
  if (sha256(out.slice(ijStart, ijStart + ijCheck.n.size)) !== ijCheck.n.integrity.hash)
    die('внутренняя ошибка сборки: integrity index.js не сходится');

  return { out, headerSha: sha256(Buffer.from(headerStr, 'utf8')) };
}

function patchExeBuf(exeBuf, headerSha) {
  const m = exeBuf.indexOf(BLOB_MARKER);
  if (m === -1) die('блоб integrity не найден в exe (структура изменилась в новой версии?)');
  if (exeBuf.indexOf(BLOB_MARKER, m + 1) !== -1) die('блоб integrity найден более одного раза');
  const valStart = m + BLOB_MARKER.length;
  const old = exeBuf.toString('ascii', valStart, valStart + 64);
  if (!/^[0-9a-f]{64}$/.test(old)) die('неожиданный формат значения в блобе: ' + old);
  if (exeBuf[valStart + 64] !== 0x22) die('блоб integrity обрезан');
  exeBuf.write(headerSha, valStart, 64, 'ascii');
  info('exe: integrity-хэш ' + old.slice(0, 16) + '… -> ' + headerSha.slice(0, 16) + '…');
  return exeBuf;
}

/*
 * Точечное расширение isTrustedIpcSender: помимо главного окна доверять только тем
 * webContents, которые явно добавлены в globalThis.__sloplessTrustedWC (их создаёт
 * наш openInNewWindow). Проверка URL-профиля (classifyRendererUrl) сохраняется —
 * т.е. доверенными остаются лишь окна этого же приложения (music-application://).
 * Это нужно, чтобы preload дополнительного окна получил BOOTSTRAP и auth-IPC
 * (иначе — экран повторного логина). Подмена идемпотентна; если строка не найдена —
 * лишь предупреждаем (приложение работает, но доп. окна будут без сессии).
 */
const IPC_TRUST_FIND = '!window.isDestroyed() && !window.webContents.isDestroyed() && event.sender === window.webContents && senderFrame && !senderFrame.isDestroyed() && senderFrame === window.webContents.mainFrame && classifyRendererUrl(senderFrame.url) === expectedProfile';
const IPC_TRUST_REPLACE = '!window.isDestroyed() && !window.webContents.isDestroyed() && (event.sender === window.webContents || (globalThis.__sloplessTrustedWC && globalThis.__sloplessTrustedWC.has(event.sender))) && senderFrame && !senderFrame.isDestroyed() && (senderFrame === window.webContents.mainFrame || (globalThis.__sloplessTrustedWC && globalThis.__sloplessTrustedWC.has(event.sender))) && classifyRendererUrl(senderFrame.url) === expectedProfile';

// Якоря точечных правок index.js (на уровне модуля — нужны и в toVanilla для
// ре-патча поверх уже пропатченного asar):
const CW_OLD = 'const closeWindow = (window) => {\n' +
  '  if ([Platform.WINDOWS, Platform.LINUX].includes(devicePlatform)) {\n' +
  '    if (state.player.isPlaying) {';
const CW_NEW = 'const closeWindow = (window) => {\n' +
  '  if (globalThis.__sloplessTrustedWC && globalThis.__sloplessTrustedWC.has(window.webContents)) {\n' +
  '    window.close();\n' +
  '    return;\n' +
  '  }\n' +
  '  if ([Platform.WINDOWS, Platform.LINUX].includes(devicePlatform)) {\n' +
  '    if (globalThis.__sloplessMainPlaying === undefined ? state.player.isPlaying : globalThis.__sloplessMainPlaying) {';
const WC_OLD = '  registry.registerOn(IpcChannel.WINDOW_CLOSE, RendererTrustProfile.APPLICATION, () => {\n' +
  '    eventsLogger.info("Event received", IpcChannel.WINDOW_CLOSE);\n' +
  '    closeWindow(window);\n' +
  '  });';
const WC_NEW = '  registry.registerOn(IpcChannel.WINDOW_CLOSE, RendererTrustProfile.APPLICATION, (ev) => {\n' +
  '    eventsLogger.info("Event received", IpcChannel.WINDOW_CLOSE);\n' +
  '    const slopCloseWin = (ev && ev.sender) ? electron.BrowserWindow.fromWebContents(ev.sender) : null;\n' +
  '    closeWindow(slopCloseWin || window);\n' +
  '  });';
const MS_OLD = '    minWidth: 768,\n    minHeight: 650,';
const MS_NEW = '    minWidth: 400,\n    minHeight: 400,';

// Откат index.js к ванильному виду: убрать инъекцию и обратные замены точечных
// правок. Нужен для ре-патча поверх уже пропатченного asar (когда backup\
// отсутствует или устарел). Все замены — точные подстроки, идемпотентны.
function toVanilla(src) {
  // удаление инъекции: сначала точным совпадением с текущим INJECTION_FULL
  // (актуальный патч), иначе структурно — от строки MARKER до конца блока
  // MULTIWINDOW_INJECTION (стабильный хвостовой маркер + ближайшая `})();`).
  // Это покрывает asar, пропатченные СТАРОЙ версией скрипта.
  const ii = src.indexOf(INJECTION_FULL + '\n');
  if (ii !== -1) {
    src = src.slice(0, ii) + src.slice(ii + INJECTION_FULL.length + 1);
  } else {
    const mk = src.indexOf(MARKER);
    if (mk !== -1) {
      const mi = src.lastIndexOf('\n', mk) + 1;
      const ti = src.indexOf('mwlog("multiwindow hooks installed");', mk);
      const ei = ti !== -1 ? src.indexOf('})();', ti) : -1;
      if (ei !== -1) {
        let end = ei + 5;
        if (src[end] === '\n') end++;
        src = src.slice(0, mi) + src.slice(end);
      }
    }
  }
  src = src.split(CW_NEW).join(CW_OLD);
  src = src.split(WC_NEW).join(WC_OLD);
  src = src.split(MS_NEW).join(MS_OLD);
  src = src.split(IPC_TRUST_REPLACE).join(IPC_TRUST_FIND);
  return src;
}

function patchIpcTrust(src) {
  if (src.includes(IPC_TRUST_REPLACE)) { info('ipc-trust: уже пропатчен'); return src; }
  let cnt = 0, i = -1;
  while ((i = src.indexOf(IPC_TRUST_FIND, i + 1)) !== -1) cnt++;
  if (cnt !== 1) { info('ПРЕДУПРЕЖДЕНИЕ: шаблон isTrustedIpcSender не найден (' + cnt + ') — доп. окна могут не войти в сессию (многооконность без авторизации)'); return src; }
  info('ipc-trust: isTrustedIpcSender расширен для доп. окон');
  return src.replace(IPC_TRUST_FIND, IPC_TRUST_REPLACE);
}

function main() {
  if (!fs.existsSync(ASAR_PATH)) die('нет ' + ASAR_PATH);
  const EXE_PATH = findExe();
  info('app dir: ' + APP_DIR);
  info('exe:     ' + EXE_PATH);

  // config.json: удалённый пользователем восстанавливается из заводского шаблона,
  // вшитого в этот скрипт (отдельного файла-шаблона в папке проекта нет)
  const LIVE_CFG_PATH = path.join(SLOP_DIR, 'config.json');
  if (!fs.existsSync(LIVE_CFG_PATH)) { fs.writeFileSync(LIVE_CFG_PATH, DEFAULT_CONFIG_JSON, 'utf8'); info('config.json создан из заводского шаблона (вшит в скрипт)'); }
  else {
    // self-heal: докидываем недостающие ключи (новые опции патча), не трогая
    // значения, которые пользователь уже проставил
    try {
      const cur = JSON.parse(fs.readFileSync(LIVE_CFG_PATH, 'utf8'));
      let added = 0;
      for (const k of Object.keys(DEFAULT_CONFIG_OBJ)) { if (!(k in cur)) { cur[k] = DEFAULT_CONFIG_OBJ[k]; added++; } }
      if (added) { fs.writeFileSync(LIVE_CFG_PATH, JSON.stringify(cur, null, 2), 'utf8'); info('config.json: добавлены недостающие ключи (' + added + ')'); }
    } catch (e) { info('config.json: ошибка разбора при self-heal — ' + e.message); }
  }

  const asarBuf = fs.readFileSync(ASAR_PATH);
  const { header } = parseAsar(asarBuf);

  // извлекаем index.js из asar
  const ijNode = fileNodes(header).find(e => e.p === 'index.js');
  if (!ijNode) die('index.js не найден');
  const dataStart = 8 + asarBuf.readUInt32LE(4);
  let indexSrc = asarBuf.slice(dataStart + Number(ijNode.n.offset), dataStart + Number(ijNode.n.offset) + ijNode.n.size).toString('utf8');

  const diskVanilla = !indexSrc.includes(MARKER);
  if (!diskVanilla) {
    // Ре-патч поверх себя: сначала откатываем index.js к ванильному виду
    // (убираем инъекцию, инвертируем точечные правки), затем патчим как
    // обычно — так обновлённый скрипт ложится и на уже пропатченный asar
    // (когда backup\ отсутствует или устарел).
    info('index.js уже пропатчен — откат к ванильному виду и повторная установка патча');
    indexSrc = toVanilla(indexSrc);
    if (indexSrc.includes(MARKER)) die('не удалось убрать инъекцию — версия несовместима, см. README');
    if (indexSrc.indexOf(CW_OLD) === -1) die('не удалось откатить closeWindow — версия несовместима, см. README');
    if (indexSrc.indexOf(WC_OLD) === -1) die('не удалось откатить WINDOW_CLOSE — версия несовместима, см. README');
  }
  {
    // якорь: ищем точное вхождение, вставляем ПОСЛЕ конца строки (отступ не важен)
    const pos = indexSrc.indexOf(ANCHOR);
    if (pos === -1) die('якорь `' + ANCHOR + '` не найден в index.js — версия несовместима, см. README');
    if (indexSrc.indexOf(ANCHOR, pos + 1) !== -1) die('якорь найден более одного раза — версия несовместима, см. README');
    const lineEnd = indexSrc.indexOf('\n', pos);
    if (lineEnd === -1) die('якорь найден, но не найден конец строки');
    indexSrc = indexSrc.slice(0, lineEnd + 1) + INJECTION_FULL + '\n' + indexSrc.slice(lineEnd + 1);
    info('index.js: загрузчик вставлен после якоря (позиция ' + pos + ')');
  }
  // closeWindow — точечная правка исходного текста:
  //  * доп. окно (есть в __sloplessTrustedWC) просто уничтожается своим close(),
  //    вместо прятанья/quit всего приложения;
  //  * главное окно при крестике решает по зеркалу __sloplessMainPlaying
  //    (реальное состояние плеера ГЛАВНОГО окна), а не по общему
  //    state.player.isPlaying, который портится IPC-состоянием доп. окон.
  const cwPos = indexSrc.indexOf(CW_OLD);
  if (cwPos === -1) die('якорь closeWindow не найден — версия несовместима, см. README');
  if (indexSrc.indexOf(CW_OLD, cwPos + 1) !== -1) die('якорь closeWindow найден более одного раза — версия несовместима, см. README');
  indexSrc = indexSrc.replace(CW_OLD, CW_NEW);
  info('index.js: closeWindow пропатчен (зеркало плеера + destroy доп. окон)');
  const wcPos = indexSrc.indexOf(WC_OLD);
  if (wcPos === -1) die('якорь WINDOW_CLOSE не найден — версия несовместима, см. README');
  if (indexSrc.indexOf(WC_OLD, wcPos + 1) !== -1) die('якорь WINDOW_CLOSE найден более одного раза — версия несовместима, см. README');
  indexSrc = indexSrc.replace(WC_OLD, WC_NEW);
  info('index.js: хендлер WINDOW_CLOSE роутится на окно-сентдер');
  // Минимальный размер главного окна 768x650 -> 400x400 (если у вендора уже 400 — пропускаем)
  const msPos = indexSrc.indexOf(MS_OLD);
  if (msPos !== -1) {
    if (indexSrc.indexOf(MS_OLD, msPos + 1) !== -1) die('якорь minWidth/minHeight найден более одного раза — версия несовместима, см. README');
    indexSrc = indexSrc.replace(MS_OLD, MS_NEW);
    info('index.js: минимальный размер главного окна 400x400');
  } else if (indexSrc.includes('minWidth: 400')) {
    info('index.js: у вендора minWidth уже 400 — пропускаем');
  } else {
    die('якорь minWidth/minHeight не найден — версия несовместима, см. README');
  }
  indexSrc = patchIpcTrust(indexSrc);
  const patchedIndexBuf = Buffer.from(indexSrc, 'utf8');

  // Синтаксическая проверка index.js с инъекцией ПЕРЕД пересборкой asar —
  // опечатка в инъекции не должна «уезжать» в неперезапускаемое приложение.
  // vm.Script только компилирует (не исполняет), так что Side-effect'ов нет.
  try {
    new (require('vm').Script)(indexSrc, { filename: 'index.js' });
  } catch (e) {
    die('index.js с инъекцией содержит синтаксическую ошибку (' + (e && e.message) + ') — asar НЕ тронут');
  }

  const { out, headerSha } = rebuildAsar(asarBuf, patchedIndexBuf);
  info('новый asar: ' + out.length + ' байт, header sha256=' + headerSha.slice(0, 16) + '…');

  // подменяем хэш в exe (если уже подогнан и asar не менялся — выходим)
  const exeBuf = fs.readFileSync(EXE_PATH);
  const m = exeBuf.indexOf(BLOB_MARKER);
  const cur = m !== -1 ? exeBuf.toString('ascii', m + BLOB_MARKER.length, m + BLOB_MARKER.length + 64) : null;
  if (cur === headerSha) {
    info('exe-хэш уже соответствует — ничего не делаю');
    return;
  }
  patchExeBuf(exeBuf, headerSha);

  // бэкапы оригиналов: обновляем, только если на диске был ванильный asar
  // (оригиналы ЭТОЙ версии; при ре-патче поверх пропатченного бэкап не трогаем)
  if (diskVanilla) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const asarBak = path.join(BACKUP_DIR, 'app.asar.orig');
    const exeBak = path.join(BACKUP_DIR, path.basename(EXE_PATH) + '.orig');
    fs.copyFileSync(ASAR_PATH, asarBak); info('бэкап asar (оригинал этой версии): ' + asarBak);
    fs.copyFileSync(EXE_PATH, exeBak); info('бэкап exe (оригинал этой версии): ' + exeBak);
  } else {
    info('asar на диске был пропатчен (ре-патч поверх себя) — бэкап не обновляем');
  }

  // установка
  fs.writeFileSync(ASAR_PATH, out);
  fs.writeFileSync(EXE_PATH, exeBuf);
  info('УСТАНОВЛЕНО. Перезапустите Яндекс Музыку.');
  info('ПРЕДУПРЕЖДЕНИЕ: цифровая подпись YANDEX LLC на exe станет недействительной');
  info('(Electron её не проверяет, запуск не затрагивается).');
}

main();
