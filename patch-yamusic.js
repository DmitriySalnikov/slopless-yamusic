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
  '      try { require("node:fs").writeFileSync("' + TRACE_LOG.replace(/\\/g, '\\\\') + '", "registered " + new Date().toISOString() + "\\n"); } catch (e) {}',
  '    } else {',
  '      try { require("node:fs").appendFileSync("' + TRACE_LOG.replace(/\\/g, '\\\\') + '", new Date().toISOString() + " hooked extra window\\n"); } catch (e) {}',
  '    }',
  '    wc.on("dom-ready", () => {',
  '      try {',
  '        let icfg = {};',
  '        try { icfg = JSON.parse(require("node:fs").readFileSync("' + SLOP_DIR.replace(/\\/g, '\\\\') + '\\\\config.json", "utf8")); } catch (e) {}',
  '        if (icfg["disable-intro"] !== false) wc.insertCSS(' + JSON.stringify(SPLASH_CSS) + ').catch(() => {});',
  '        if (icfg["disable-analytics"] !== false) wc.executeJavaScript(' + JSON.stringify(REMOVE_ANALYTICS_JS) + ').catch(() => {});',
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
        const apply = () => {
          if (!saved || !saved.bounds) { wlog("no saved state"); return; }
          const b = saved.bounds;
          if (!(b.width > 0 && b.height > 0)) { wlog("bad bounds"); return; }
          try {
            const wa = require("electron").screen.getDisplayMatching(b).workArea;
            const ix = Math.max(b.x, wa.x) < Math.min(b.x + b.width, wa.x + wa.width);
            const iy = Math.max(b.y, wa.y) < Math.min(b.y + b.height, wa.y + wa.height);
            if (!ix || !iy) { wlog("off-screen, skip"); return; }
          } catch (e) {}
          try { window.setBounds(b); if (saved.maximized) window.maximize(); wlog("applied " + JSON.stringify(b) + " maximized=" + !!saved.maximized); } catch (e) { wlog("apply err " + (e && e.message)); }
        };
        apply();
        let lastKey = "";
        const save = () => {
          try {
            const bounds = (window.isMaximized() && typeof window.getNormalBounds === "function") ? window.getNormalBounds() : window.getBounds();
            const key = JSON.stringify({ bounds: bounds, maximized: window.isMaximized() });
            if (key === lastKey) return;
            lastKey = key;
            wfs.writeFileSync(statePath, JSON.stringify({ bounds: bounds, maximized: window.isMaximized(), t: Date.now() }));
          } catch (e) { wlog("save err " + (e && e.message)); }
        };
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
          const nw = new ELEW.BrowserWindow({ width: 1024, height: 720, minWidth: 640, minHeight: 480, frame: true, show: false, webPreferences: WEBPREFS });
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
      // Контекстное меню для ЛЮБОГО окна (главного и доп.) — общая функция.
      const installContextMenu = (wc, win) => {
        wc.on("context-menu", (event, params) => {
          try {
            const linkUrl = params && params.linkURL;
            const template = [];
            // на ссылке приложения — «Открыть в новом окне»
            if (linkUrl && isAppUrl(linkUrl)) {
              template.push({ label: "Открыть в новом окне", click: () => openInNewWindow(linkUrl) });
            }
            // на ссылке копируем саму ссылку; на пустоте — ссылку текущей страницы,
            // в виде, открываемом в браузере
            const rawCopy = linkUrl || (params && params.pageURL) || (wc.getURL ? wc.getURL() : "") || "";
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
      // app.quit(): идёт воспроизведение + открыты доп. окна и это не осознанный
      // выход — прячем главное окно вместо уничтожения приложения
      try {
        const app = ELEW.app;
        if (app && typeof app.quit === "function" && !globalThis.__sloplessQuitWrapped) {
          globalThis.__sloplessQuitWrapped = true;
          const origQuit = app.quit.bind(app);
          app.quit = function () {
            try {
              mwlog("quit called: willQuit=" + state.willQuit + " playing=" + globalThis.__sloplessMainPlaying + " extra=" + slopExtraCount());
              if (!state.willQuit && slopExtraCount() > 0 && globalThis.__sloplessMainPlaying === true) {
                mwlog("quit intercepted (playing + extra window) -> hide main");
                slopHideMain();
                return;
              }
            } catch (e) {}
            return origQuit();
          };
        }
      } catch (e) {}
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

  const asarBuf = fs.readFileSync(ASAR_PATH);
  const { header } = parseAsar(asarBuf);

  // извлекаем index.js из asar
  const ijNode = fileNodes(header).find(e => e.p === 'index.js');
  if (!ijNode) die('index.js не найден');
  const dataStart = 8 + asarBuf.readUInt32LE(4);
  let indexSrc = asarBuf.slice(dataStart + Number(ijNode.n.offset), dataStart + Number(ijNode.n.offset) + ijNode.n.size).toString('utf8');

  const already = indexSrc.includes(MARKER);
  if (already) {
    info('index.js уже пропатчен — вставку пропускаем');
  } else {
    // якорь: ищем точное вхождение, вставляем ПОСЛЕ конца строки (отступ не важен)
    const pos = indexSrc.indexOf(ANCHOR);
    if (pos === -1) die('якорь `' + ANCHOR + '` не найден в index.js — версия несовместима, см. README');
    if (indexSrc.indexOf(ANCHOR, pos + 1) !== -1) die('якорь найден более одного раза — версия несовместима, см. README');
    const lineEnd = indexSrc.indexOf('\n', pos);
    if (lineEnd === -1) die('якорь найден, но не найден конец строки');
    indexSrc = indexSrc.slice(0, lineEnd + 1) + INJECTION_FULL + '\n' + indexSrc.slice(lineEnd + 1);
    info('index.js: загрузчик вставлен после якоря (позиция ' + pos + ')');
  }
  indexSrc = patchIpcTrust(indexSrc);
  const patchedIndexBuf = Buffer.from(indexSrc, 'utf8');

  const { out, headerSha } = rebuildAsar(asarBuf, patchedIndexBuf);
  info('новый asar: ' + out.length + ' байт, header sha256=' + headerSha.slice(0, 16) + '…');

  // подменяем хэш в exe (если уже подогнан и asar не менялся — выходим)
  const exeBuf = fs.readFileSync(EXE_PATH);
  const m = exeBuf.indexOf(BLOB_MARKER);
  const cur = m !== -1 ? exeBuf.toString('ascii', m + BLOB_MARKER.length, m + BLOB_MARKER.length + 64) : null;
  if (cur === headerSha && already) {
    info('всё уже пропатчено — ничего не делаю');
    return;
  }
  patchExeBuf(exeBuf, headerSha);

  // бэкапы оригиналов (один раз)
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const asarBak = path.join(BACKUP_DIR, 'app.asar.orig');
  const exeBak = path.join(BACKUP_DIR, path.basename(EXE_PATH) + '.orig');
  if (!fs.existsSync(asarBak)) { fs.copyFileSync(ASAR_PATH, asarBak); info('бэкап asar: ' + asarBak); }
  if (!fs.existsSync(exeBak)) { fs.copyFileSync(EXE_PATH, exeBak); info('бэкап exe: ' + exeBak); }

  // установка
  fs.writeFileSync(ASAR_PATH, out);
  fs.writeFileSync(EXE_PATH, exeBuf);
  info('УСТАНОВЛЕНО. Перезапустите Яндекс Музыку.');
  info('ПРЕДУПРЕЖДЕНИЕ: цифровая подпись YANDEX LLC на exe станет недействительной');
  info('(Electron её не проверяет, запуск не затрагивается).');
}

main();
