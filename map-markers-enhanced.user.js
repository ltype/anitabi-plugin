// ==UserScript==
// @name         Anitabi 巡礼地图作品反选 & 全量单排折叠栏
// @namespace    https://github.com/local/anitabi-inverse-filter
// @version      5.4.0
// @description  基于 anitabi.cn/map 实际 Mapbox GL 图层与 IndexedDB (anitabi/data/geo2025)：正选与反选模式均实时单排展示当前屏幕内所有作品图标（固定最大宽度、可左右滑动）、折叠按钮及正/反选模式开关。
// @author       ltype
// @match        https://www.anitabi.cn/map*
// @match        https://anitabi.cn/map*
// @match        https://w.junreimap.com/map*
// @match        https://w.junreimap.com/fix-point-gps*
// @match        https://w.junreimap.com/bangumi-points-edit*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const STORAGE_KEYS = {
        inverseMode: 'anitabi_tm_inverse_mode',
        collapsed: 'anitabi_tm_bar_collapsed',
        selectedIds: 'anitabi_tm_excluded_ids',
    };

    // 单排图标列表固定最大宽度（达到后左右滑动）
    const LIST_MAX_WIDTH = 'min(640px, calc(100vw - 260px))';

    // 精准匹配的 4 个巡礼点位 Mapbox 图层及各自对应的作品 ID 字段
    const TARGET_LAYERS = {
        'bangumi-point': 'aid',
        'bangumi-points-theme': 'aid',
        'points-image': 'aid',
        'bangumis': 'id',
    };

    const state = {
        inverseMode: readBool(STORAGE_KEYS.inverseMode, true),
        collapsed: readBool(STORAGE_KEYS.collapsed, false),
        selected: new Set(readJson(STORAGE_KEYS.selectedIds, [])),
        // idStr -> { id, title, color, icon }
        bangumiDB: new Map(),
        // 从原站 DOM 捕获的真实图标 src
        domIconCache: new Map(),
        // key -> { key, id, color, imgSrc }
        itemMeta: new Map(),
        geo2025Loaded: false,
    };

    let cachedMapInstance = null;
    let mapHooked = false;
    let mapEventsBound = false;
    let originalSetFilter = null;
    const baseFilters = new Map();
    let isApplyingFilter = false;
    let isSyncing = false;
    let renderTimer = null;
    let settleTimer = null;
    let lastViewKey = '';
    let activeBox = null;
    let customListEl = null;

    // ---------- 基础工具 ----------
    function readBool(key, fallback) {
        try {
            const v = localStorage.getItem(key);
            return v === null ? fallback : v === 'true';
        } catch {
            return fallback;
        }
    }

    function readJson(key, fallback) {
        try {
            const v = localStorage.getItem(key);
            return v ? JSON.parse(v) : fallback;
        } catch {
            return fallback;
        }
    }

    function saveState() {
        try {
            localStorage.setItem(STORAGE_KEYS.inverseMode, String(state.inverseMode));
            localStorage.setItem(STORAGE_KEYS.collapsed, String(state.collapsed));
            localStorage.setItem(STORAGE_KEYS.selectedIds, JSON.stringify([...state.selected]));
        } catch {
            // ignore
        }
    }

    function setAttrIfChanged(el, name, value) {
        if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    }

    function normalizeColor(c) {
        return (c || '').trim().toLowerCase().replace(/\s+/g, '');
    }

    function rgbToHex(rgb) {
        const m = (rgb || '').match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
        if (!m) return normalizeColor(rgb);
        return (
            '#' +
            [m[1], m[2], m[3]]
                .map((n) => Number(n).toString(16).padStart(2, '0'))
                .join('')
        );
    }

    function extractBangumiIdFromUrl(src) {
        if (!src) return null;
        const m = src.match(/\/(?:icon|bangumi|points)\/(\d+)/);
        return m ? m[1] : null;
    }

    function normalizeIconUrl(icon, id) {
        if (typeof icon === 'string' && icon.trim()) {
            const trimmed = icon.trim();
            if (/^(https?:|blob:|data:)/i.test(trimmed)) return trimmed;
            if (trimmed.startsWith('//')) return `https:${trimmed}`;
            return `https://img-tc.anitabi.cn/${trimmed.replace(/^\/+/, '')}`;
        }
        return id ? `https://img-tc.anitabi.cn/icon/${id}.jpg` : '';
    }

    // ---------- IndexedDB 读取 (anitabi -> data -> geo2025) ----------
    function indexBangumiRecord(rec, fallbackKey) {
        if (!rec || typeof rec !== 'object') return;
        const obj = rec.properties && typeof rec.properties === 'object' ? rec.properties : rec;
        const rawId = obj.id ?? obj.aid ?? obj.bangumiId ?? obj.subjectId ?? fallbackKey;
        if (rawId === null || rawId === undefined) return;
        const id = String(rawId).trim();
        if (!/^\d+$/.test(id)) return;

        const prev = state.bangumiDB.get(id) || {};
        const title = obj.cn || obj.title || obj.name || obj.abbr || prev.title || `作品 ${id}`;
        const color = rgbToHex(obj.color || obj.themeColor || prev.color || '#444');
        const icon = obj.icon || obj.avatar || obj.cover || prev.icon || '';

        state.bangumiDB.set(id, { id, title, color, icon });
    }

    function ingestGeo2025Data(raw) {
        if (!raw) return;
        let data = raw;
        if (typeof raw === 'string') {
            try {
                data = JSON.parse(raw);
            } catch {
                return;
            }
        }
        if (!data || typeof data !== 'object') return;

        const candidates = [data];
        if (Array.isArray(data.bangumis)) candidates.push(data.bangumis);
        if (Array.isArray(data.features)) candidates.push(data.features);
        if (Array.isArray(data.list)) candidates.push(data.list);
        if (Array.isArray(data.items)) candidates.push(data.items);
        if (data.data && typeof data.data === 'object') candidates.push(data.data);
        if (data.value && typeof data.value === 'object') candidates.push(data.value);
        if (data.bangumis && typeof data.bangumis === 'object' && !Array.isArray(data.bangumis)) {
            candidates.push(data.bangumis);
        }

        for (const container of candidates) {
            if (Array.isArray(container)) {
                for (let i = 0; i < container.length; i++) indexBangumiRecord(container[i]);
            } else if (container && typeof container === 'object') {
                const entries = Object.entries(container);
                for (let i = 0; i < entries.length; i++) {
                    const [k, v] = entries[i];
                    if (v && typeof v === 'object' && !Array.isArray(v)) indexBangumiRecord(v, k);
                }
            }
        }
    }

    function loadGeo2025FromIndexedDB() {
        return new Promise((resolve) => {
            if (!window.indexedDB) {
                resolve(false);
                return;
            }
            try {
                const req = indexedDB.open('anitabi');
                req.onerror = () => resolve(false);
                req.onsuccess = (e) => {
                    const db = e.target.result;
                    try {
                        if (!db.objectStoreNames.contains('data')) {
                            db.close();
                            resolve(false);
                            return;
                        }
                        const tx = db.transaction('data', 'readonly');
                        const getReq = tx.objectStore('data').get('geo2025');
                        getReq.onerror = () => {
                            db.close();
                            resolve(false);
                        };
                        getReq.onsuccess = () => {
                            if (getReq.result) {
                                ingestGeo2025Data(getReq.result);
                                state.geo2025Loaded = true;
                            }
                            db.close();
                            resolve(state.geo2025Loaded);
                        };
                    } catch {
                        db.close();
                        resolve(false);
                    }
                };
            } catch {
                resolve(false);
            }
        });
    }

    function syncMetaFromBangumisSource(map) {
        if (!map) return;
        try {
            const src = map.getSource('bangumis');
            const features = src?._data?.features || src?._options?.data?.features;
            if (Array.isArray(features)) {
                for (let i = 0; i < features.length; i++) indexBangumiRecord(features[i]);
            }
        } catch {
            // ignore
        }
    }

    function harvestDomIcons(box) {
        if (!box) return;
        box.querySelectorAll('.window-bangumi-list .window-bangumi-item').forEach((item) => {
            const img = item.querySelector('img');
            const src = img ? (img.currentSrc || img.getAttribute('src') || '') : '';
            const color = rgbToHex(item.style.getPropertyValue('--bangumi-color') || '');
            const id = extractBangumiIdFromUrl(src);
            if (id && src) {
                state.domIconCache.set(id, { src, color });
                const prev = state.bangumiDB.get(id);
                if (!prev) {
                    state.bangumiDB.set(id, { id, title: `作品 ${id}`, color: color || '#444', icon: src });
                } else if (color && (!prev.color || prev.color === '#444')) {
                    prev.color = color;
                }
            }
        });
    }

    // ---------- 样式注入 ----------
    function injectStyles() {
        if (document.getElementById('anitabi-tm-style')) return;
        const style = document.createElement('style');
        style.id = 'anitabi-tm-style';
        style.textContent = `
            .window-bangumis-box[data-tm-enhanced="1"] {
                display: flex !important;
                flex-wrap: nowrap !important;
                align-items: center !important;
                gap: 6px !important;
                max-width: calc(100vw - 16px) !important;
                box-sizing: border-box !important;
                padding-left: 8px !important;
                pointer-events: none !important;
                z-index: 20 !important;
            }

            .anitabi-tm-controls {
                display: inline-flex !important;
                align-items: center !important;
                gap: 4px !important;
                flex: 0 0 auto !important;
                pointer-events: auto !important;
            }

            .anitabi-tm-btn {
                appearance: none !important;
                border: 1px solid rgba(0, 0, 0, 0.14) !important;
                background: rgba(255, 255, 255, 0.94) !important;
                color: #222 !important;
                border-radius: 999px !important;
                padding: 4px 10px !important;
                height: 30px !important;
                font-size: 12px !important;
                font-weight: 600 !important;
                line-height: 1 !important;
                cursor: pointer !important;
                white-space: nowrap !important;
                box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12) !important;
                backdrop-filter: blur(6px) !important;
                transition: background 0.15s ease, color 0.15s ease, transform 0.1s ease !important;
                user-select: none !important;
                pointer-events: auto !important;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
            }

            .anitabi-tm-btn:hover {
                background: #fff !important;
            }

            .anitabi-tm-btn:active {
                transform: scale(0.96) !important;
            }

            .anitabi-tm-mode-btn[data-inverse="true"] {
                background: #ff4d4f !important;
                border-color: #ff4d4f !important;
                color: #fff !important;
            }
            .anitabi-tm-mode-btn[data-inverse="true"]:hover {
                background: #e04345 !important;
            }

            .anitabi-tm-mode-btn[data-inverse="false"] {
                background: #0077ff !important;
                border-color: #0077ff !important;
                color: #fff !important;
            }
            .anitabi-tm-mode-btn[data-inverse="false"]:hover {
                background: #0066db !important;
            }

            .anitabi-tm-collapse-btn {
                min-width: 30px !important;
                padding: 4px 8px !important;
            }

            /* 正反选模式统一隐藏原站 6 图标限制列表，使用全量单排列表 */
            .window-bangumis-box[data-tm-enhanced="1"] .window-bangumi-list {
                display: none !important;
            }

            /* 外层包裹用于承载叠在列表上的悬浮滚动条（仿 iOS Safari） */
            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-list-wrap {
                position: relative !important;
                display: flex !important;
                flex: 0 1 auto !important;
                min-width: 0 !important;
                max-width: ${LIST_MAX_WIDTH} !important;
                pointer-events: auto !important;
            }

            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list {
                display: flex !important;
                flex-wrap: nowrap !important;
                align-items: center !important;
                gap: 4px !important;
                overflow-x: auto !important;
                overflow-y: hidden !important;
                width: 100% !important;
                max-width: 100% !important;
                flex: 1 1 auto !important;
                pointer-events: auto !important;
                padding: 4px 2px !important;
                box-sizing: border-box !important;
                scrollbar-width: none !important;
                -ms-overflow-style: none !important;
                -webkit-overflow-scrolling: touch;
            }

            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list::-webkit-scrollbar {
                display: none !important;
                width: 0 !important;
                height: 0 !important;
            }

            /* 悬浮叠加滚动条（不占高度，可点击轨道/拖动滑块） */
            .anitabi-tm-overlay-bar {
                position: absolute;
                left: 2px;
                right: 2px;
                bottom: 0;
                height: 12px;
                display: flex;
                align-items: flex-end;
                pointer-events: none;
                z-index: 5;
                opacity: 0;
                transition: opacity 0.2s ease;
                cursor: pointer;
                touch-action: none;
            }
            .anitabi-tm-overlay-bar[data-scrollable="true"] {
                pointer-events: auto;
            }
            .anitabi-tm-list-wrap:hover .anitabi-tm-overlay-bar[data-scrollable="true"],
            .anitabi-tm-overlay-bar[data-scrolling="true"][data-scrollable="true"],
            .anitabi-tm-overlay-bar[data-dragging="true"] {
                opacity: 1;
            }
            .anitabi-tm-overlay-thumb {
                position: absolute;
                bottom: 1px;
                left: 0;
                height: 4px;
                border-radius: 999px;
                background: rgba(0, 0, 0, 0.4);
                transition: height 0.12s ease, background 0.12s ease;
                will-change: transform, width;
                cursor: grab;
            }
            .anitabi-tm-overlay-bar:hover .anitabi-tm-overlay-thumb,
            .anitabi-tm-overlay-bar[data-dragging="true"] .anitabi-tm-overlay-thumb {
                height: 6px;
                background: rgba(0, 0, 0, 0.62);
            }
            .anitabi-tm-overlay-bar[data-dragging="true"] .anitabi-tm-overlay-thumb {
                cursor: grabbing;
            }

            /* 折叠态 */
            .window-bangumis-box[data-tm-collapsed="true"] .anitabi-tm-list-wrap,
            .window-bangumis-box[data-tm-collapsed="true"] .anitabi-tm-all-list,
            .window-bangumis-box[data-tm-collapsed="true"] .filter-clear-btn {
                display: none !important;
            }

            /* 单项圆形图标 */
            .anitabi-tm-all-list .anitabi-tm-item {
                flex: 0 0 auto !important;
                cursor: pointer !important;
                border-radius: 50% !important;
                pointer-events: auto !important;
                --size: 40px;
                width: var(--size) !important;
                height: var(--size) !important;
                padding: 2px !important;
                background: var(--bangumi-color, #444) !important;
                position: relative !important;
                box-sizing: content-box !important;
                transition: opacity 0.15s, box-shadow 0.15s, filter 0.15s !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
            }

            .anitabi-tm-all-list .anitabi-tm-item img {
                width: 100% !important;
                height: 100% !important;
                border-radius: 50% !important;
                object-fit: cover !important;
                display: block !important;
                background: #fff !important;
            }

            .anitabi-tm-all-list .anitabi-tm-item .anitabi-tm-fallback {
                width: 100%;
                height: 100%;
                border-radius: 50%;
                background: var(--bangumi-color, #555);
                color: #fff;
                font-size: 11px;
                font-weight: 700;
                display: flex;
                align-items: center;
                justify-content: center;
                text-align: center;
                line-height: 1;
                user-select: none;
            }

            .anitabi-tm-all-list .anitabi-tm-item::after {
                content: attr(data-num);
                position: absolute;
                right: -2px;
                bottom: -2px;
                min-width: 14px;
                height: 14px;
                padding: 0 3px;
                border-radius: 999px;
                background: rgba(0, 0, 0, 0.72);
                color: #fff;
                font-size: 10px;
                font-weight: 600;
                line-height: 14px;
                text-align: center;
                pointer-events: none;
                box-sizing: border-box;
            }
            .anitabi-tm-all-list .anitabi-tm-item[data-num="0"]::after {
                display: none;
            }

            /* 反选模式：选中 = 排除（变灰 + 红框 + 红叉） */
            .window-bangumis-box[data-tm-inverse="true"] .anitabi-tm-item[data-tm-selected="true"] {
                opacity: 0.45 !important;
                filter: grayscale(85%) !important;
                box-shadow: 0 0 0 2px #ff4d4f !important;
            }
            .window-bangumis-box[data-tm-inverse="true"] .anitabi-tm-item[data-tm-selected="true"]::before {
                content: "×";
                position: absolute;
                top: -2px;
                left: -2px;
                width: 15px;
                height: 15px;
                border-radius: 50%;
                background: #ff4d4f;
                color: #fff;
                font-size: 11px;
                font-weight: 700;
                line-height: 15px;
                text-align: center;
                pointer-events: none;
                z-index: 3;
                box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
            }

            /* 正选模式：有选中时未选中变半透明+微灰，选中项蓝框高亮（与反选模式一致的视觉反馈） */
            .window-bangumis-box[data-tm-inverse="false"][data-tm-has-selected="true"] .anitabi-tm-item:not([data-tm-selected="true"]) {
                opacity: 0.42 !important;
                filter: grayscale(65%) !important;
            }
            .window-bangumis-box[data-tm-inverse="false"] .anitabi-tm-item[data-tm-selected="true"] {
                opacity: 1 !important;
                box-shadow: 0 0 0 2.5px #0077ff !important;
            }

            /* 有选中项时显示“清除筛选”按钮 */
            .window-bangumis-box[data-tm-enhanced="1"][data-tm-has-selected="true"] .filter-clear-btn {
                visibility: visible !important;
                opacity: 1 !important;
                pointer-events: auto !important;
            }

            .window-bangumis-box[data-tm-enhanced="1"] .filter-clear-btn {
                flex: 0 0 auto !important;
                white-space: nowrap !important;
                cursor: pointer !important;
            }

            /* 手机端自适应：图标列表占满剩余全部宽度，不挤压正反选、折叠、清除筛选按钮 */
            @media (max-width: 640px) {
                .window-bangumis-box[data-tm-enhanced="1"] {
                    width: calc(100vw - 12px) !important;
                    max-width: calc(100vw - 12px) !important;
                    padding-left: 6px !important;
                    padding-right: 6px !important;
                    gap: 4px !important;
                }

                .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-controls {
                    flex: 0 0 auto !important;
                    gap: 3px !important;
                }

                .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-btn {
                    height: 28px !important;
                    padding: 3px 8px !important;
                    font-size: 11px !important;
                }

                .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-collapse-btn {
                    min-width: 26px !important;
                    padding: 3px 6px !important;
                }

                .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-list-wrap {
                    flex: 1 1 0% !important;
                    min-width: 0 !important;
                    max-width: 100% !important;
                }

                .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list .anitabi-tm-item {
                    --size: 36px;
                }

                .window-bangumis-box[data-tm-enhanced="1"] .filter-clear-btn {
                    flex: 0 0 auto !important;
                    flex-shrink: 0 !important;
                }
            }
        `;
        document.head.appendChild(style);
    }

    // ---------- 查找并 Hook Mapbox 实例 ----------
    function isMapboxInstance(obj) {
        return (
            obj &&
            typeof obj === 'object' &&
            typeof obj.getStyle === 'function' &&
            typeof obj.setFilter === 'function' &&
            typeof obj.getLayer === 'function'
        );
    }

    function pickMapFromObject(obj) {
        if (!obj || typeof obj !== 'object' || obj instanceof Node || obj instanceof Window) return null;
        if (isMapboxInstance(obj)) return obj;
        for (const k of ['map', 'mapbox', 'mapInstance', '_map', '__map']) {
            try {
                if (isMapboxInstance(obj[k])) return obj[k];
            } catch {
                // ignore
            }
        }
        return null;
    }

    function bindMapEvents(map) {
        if (mapEventsBound || !map || typeof map.on !== 'function') return;
        mapEventsBound = true;
        let lastMoveRender = 0;
        const onViewportMove = () => {
            if (!activeBox || state.collapsed) return;
            const now = Date.now();
            if (now - lastMoveRender < 120) return;
            lastMoveRender = now;
            renderAllList();
        };
        const onViewportChange = () => {
            if (activeBox && !state.collapsed) {
                scheduleRenderAllList(60);
            }
        };
        const onDataChange = (e) => {
            if (e && e.sourceId && !Object.prototype.hasOwnProperty.call(TARGET_LAYERS, e.sourceId) && e.sourceId !== 'points') return;
            if (e && e.isSourceLoaded === false) return;
            onViewportChange();
        };
        map.on('move', onViewportMove);
        map.on('zoom', onViewportMove);
        map.on('moveend', onViewportChange);
        map.on('zoomend', onViewportChange);
        map.on('idle', onViewportChange);
        map.on('sourcedata', onDataChange);
    }

    function findMapboxInstance() {
        if (isMapboxInstance(cachedMapInstance)) return cachedMapInstance;

        for (const k of ['map', '__map', '_map', 'mapboxMap', 'anitabiMap']) {
            try {
                if (isMapboxInstance(window[k])) {
                    cachedMapInstance = window[k];
                    hookMapSetFilter(cachedMapInstance);
                    bindMapEvents(cachedMapInstance);
                    syncMetaFromBangumisSource(cachedMapInstance);
                    return cachedMapInstance;
                }
            } catch {
                // ignore
            }
        }

        const mapEl = document.querySelector('.mapboxgl-map');
        const roots = [mapEl, document.querySelector('.window-bangumis-box'), document.querySelector('#app')].filter(Boolean);

        const visited = new Set();
        const queue = [];
        for (const el of roots) {
            const direct = pickMapFromObject(el);
            if (direct) {
                cachedMapInstance = direct;
                hookMapSetFilter(cachedMapInstance);
                bindMapEvents(cachedMapInstance);
                syncMetaFromBangumisSource(cachedMapInstance);
                return cachedMapInstance;
            }
            if (el.__vue__) queue.push(el.__vue__);
        }

        let steps = 0;
        while (queue.length > 0 && steps < 40) {
            const vm = queue.shift();
            if (!vm || visited.has(vm)) continue;
            visited.add(vm);
            steps++;

            const hit = pickMapFromObject(vm) || pickMapFromObject(vm.$data);
            if (hit) {
                cachedMapInstance = hit;
                hookMapSetFilter(cachedMapInstance);
                bindMapEvents(cachedMapInstance);
                syncMetaFromBangumisSource(cachedMapInstance);
                return cachedMapInstance;
            }
            if (vm.$parent && !visited.has(vm.$parent)) queue.push(vm.$parent);
            if (Array.isArray(vm.$children)) {
                for (let i = 0; i < vm.$children.length && i < 15; i++) {
                    if (!visited.has(vm.$children[i])) queue.push(vm.$children[i]);
                }
            }
        }

        return null;
    }

    // ---------- 构造正/反选过滤表达式并 Hook setFilter ----------
    function buildFilterExpr(idField) {
        const idNums = [];
        const fallbackColors = [];

        for (const key of state.selected) {
            const meta = state.itemMeta.get(key);
            const rawId = meta?.id || (/^\d+$/.test(key) ? key : null);
            if (rawId) {
                const n = Number(rawId);
                if (!Number.isNaN(n)) idNums.push(n);
            } else {
                const c = meta?.color || (key.startsWith('color:') ? key.slice(6) : null);
                if (c) fallbackColors.push(c);
            }
        }

        if (idNums.length === 0 && fallbackColors.length === 0) return null;

        if (state.inverseMode) {
            // 反选模式：排除选中项
            const clauses = [];
            if (idNums.length > 0) {
                clauses.push(['!', ['in', ['get', idField], ['literal', idNums]]]);
            }
            if (fallbackColors.length > 0) {
                clauses.push(['!', ['in', ['get', 'color'], ['literal', fallbackColors]]]);
            }
            return clauses.length === 1 ? clauses[0] : ['all', ...clauses];
        } else {
            // 正选模式：仅显示选中项
            const clauses = [];
            if (idNums.length > 0) {
                clauses.push(['in', ['get', idField], ['literal', idNums]]);
            }
            if (fallbackColors.length > 0) {
                clauses.push(['in', ['get', 'color'], ['literal', fallbackColors]]);
            }
            return clauses.length === 1 ? clauses[0] : ['any', ...clauses];
        }
    }

    function combineFilter(baseFilter, customExpr) {
        if (!customExpr) return baseFilter ?? null;
        if (baseFilter === null || baseFilter === undefined) return customExpr;
        return ['all', baseFilter, customExpr];
    }

    function hookMapSetFilter(map) {
        if (mapHooked || !map || typeof map.setFilter !== 'function') return;
        mapHooked = true;
        originalSetFilter = map.setFilter.bind(map);

        map.setFilter = function (layerId, filter, options) {
            if (!isApplyingFilter && Object.prototype.hasOwnProperty.call(TARGET_LAYERS, layerId)) {
                baseFilters.set(layerId, filter ?? null);
                if (state.selected.size > 0) {
                    const expr = buildFilterExpr(TARGET_LAYERS[layerId]);
                    if (expr) {
                        return originalSetFilter(layerId, combineFilter(filter ?? null, expr), options);
                    }
                }
            }
            return originalSetFilter(layerId, filter, options);
        };
    }

    function applyMapFilter() {
        const map = findMapboxInstance();
        if (!map || !originalSetFilter) return;

        isApplyingFilter = true;
        try {
            for (const [layerId, idField] of Object.entries(TARGET_LAYERS)) {
                if (!map.getLayer(layerId)) continue;
                if (!baseFilters.has(layerId)) {
                    baseFilters.set(layerId, map.getFilter(layerId) ?? null);
                }
                const baseFilter = baseFilters.get(layerId);
                if (state.selected.size > 0) {
                    originalSetFilter(layerId, combineFilter(baseFilter, buildFilterExpr(idField)));
                } else {
                    originalSetFilter(layerId, baseFilter);
                }
            }
        } catch (err) {
            console.warn('[Anitabi TM] applyMapFilter error:', err);
        } finally {
            isApplyingFilter = false;
        }
    }

    // ---------- 查询当前屏幕内的所有作品 ----------
    let lastQueryDebug = null;

    function isCoordInBounds(bounds, geometry) {
        if (!bounds || !geometry) return true;
        const coords = geometry.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) return true;
        if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
            return bounds.contains([coords[0], coords[1]]);
        }
        return true;
    }

    function queryViewportBangumis() {
        const map = findMapboxInstance();
        if (!map) return [];

        syncMetaFromBangumisSource(map);
        if (activeBox) harvestDomIcons(activeBox);

        const pointLayers = ['bangumi-point', 'bangumi-points-theme', 'points-image'].filter((id) => {
            try {
                return Boolean(map.getLayer(id));
            } catch {
                return false;
            }
        });
        const hasBangumisLayer = (() => {
            try {
                return Boolean(map.getLayer('bangumis'));
            } catch {
                return false;
            }
        })();

        const bounds = (() => {
            try {
                return map.getBounds();
            } catch {
                return null;
            }
        })();

        const counts = new Map();
        const seenPids = new Set();
        let rawPointCount = 0;
        let inBoundsCount = 0;

        // 正选且有选中项时，Mapbox 图层过滤会把其他作品从 queryRenderedFeatures 里剔除；
        // 改用 querySourceFeatures 读取已加载瓦片里的全部点位（不受图层 filter 影响），让未选中作品保持半透明显示
        const needUnfilteredSource = !state.inverseMode && state.selected.size > 0;
        let features = [];
        if (needUnfilteredSource) {
            const pointSources = ['points', 'bangumi-points-theme', 'points-image'].filter((s) => {
                try {
                    return Boolean(map.getSource(s));
                } catch {
                    return false;
                }
            });
            for (let s = 0; s < pointSources.length; s++) {
                try {
                    const sf = map.querySourceFeatures(pointSources[s]) || [];
                    for (let k = 0; k < sf.length; k++) features.push(sf[k]);
                } catch {
                    // ignore
                }
            }
        } else if (pointLayers.length > 0) {
            try {
                features = map.queryRenderedFeatures({ layers: pointLayers }) || [];
            } catch {
                features = [];
            }
        }

        rawPointCount = features.length;

        for (let i = 0; i < features.length; i++) {
            const f = features[i];
            const props = f?.properties;
            if (!props) continue;
            if (!isCoordInBounds(bounds, f.geometry)) continue;
            inBoundsCount += 1;

            const rawId = props.aid ?? props.id;
            if (rawId === null || rawId === undefined) continue;
            const id = String(rawId);
            if (!/^\d+$/.test(id)) continue;

            const pid = props.pid ? String(props.pid) : null;
            if (pid) {
                if (seenPids.has(pid)) continue;
                seenPids.add(pid);
            }

            const entry = counts.get(id) || { id, count: 0, color: '' };
            entry.count += 1;
            if (!entry.color && props.color) entry.color = rgbToHex(props.color);
            counts.set(id, entry);
        }

        // 低缩放级别下兜底读取 bangumis 图层
        if (counts.size === 0 && hasBangumisLayer) {
            let bFeatures = [];
            try {
                bFeatures = map.queryRenderedFeatures({ layers: ['bangumis'] }) || [];
            } catch {
                bFeatures = [];
            }
            for (let i = 0; i < bFeatures.length; i++) {
                const f = bFeatures[i];
                const props = f?.properties;
                if (!props) continue;
                if (!isCoordInBounds(bounds, f.geometry)) continue;

                const rawId = props.id ?? props.aid;
                if (rawId === null || rawId === undefined) continue;
                const id = String(rawId);
                if (!/^\d+$/.test(id)) continue;

                const entry = counts.get(id) || { id, count: 0, color: '' };
                entry.count = Math.max(entry.count, 1);
                if (!entry.color && props.color) entry.color = rgbToHex(props.color);
                counts.set(id, entry);
            }
        }

        // 保留已选中的作品（即使当前视野为 0），方便随时取消选择
        for (const key of state.selected) {
            if (/^\d+$/.test(key) && !counts.has(key)) {
                const db = state.bangumiDB.get(key);
                counts.set(key, { id: key, count: 0, color: db?.color || '#444' });
            }
        }

        const result = [...counts.values()]
            .filter((x) => x.count > 0 || state.selected.has(x.id))
            .sort((a, b) => {
                if (b.count !== a.count) return b.count - a.count;
                return Number(a.id) - Number(b.id);
            });

        lastQueryDebug = {
            pointLayers,
            rawPointCount,
            inBoundsCount,
            resultCount: result.length,
            zoom: map.getZoom?.(),
        };

        return result;
    }

    // ---------- 渲染全量单排列表（正反选通用） ----------
    function renderAllList() {
        if (!activeBox || !customListEl || state.collapsed) return;

        const list = queryViewportBangumis();
        const prevScrollLeft = customListEl.scrollLeft;

        const sig = list.map((x) => `${x.id}:${x.count}:${state.selected.has(x.id) ? 1 : 0}`).join(',');
        if (customListEl.dataset.tmSig === sig) return;
        customListEl.dataset.tmSig = sig;

        const frag = document.createDocumentFragment();
        for (let i = 0; i < list.length; i++) {
            const { id, count, color: featColor } = list[i];
            const dbMeta = state.bangumiDB.get(id);
            const domMeta = state.domIconCache.get(id);

            const color = domMeta?.color || dbMeta?.color || featColor || '#444';
            const title = dbMeta?.title || `作品 ${id}`;
            const imgSrc = domMeta?.src || normalizeIconUrl(dbMeta?.icon, id);

            state.itemMeta.set(id, { key: id, id, color, imgSrc });

            const el = document.createElement('div');
            el.className = 'anitabi-tm-item';
            el.dataset.id = id;
            el.dataset.num = String(count);
            el.style.setProperty('--bangumi-color', color);
            el.title = `${title}（ID: ${id}，当前视野 ${count} 个点）`;

            if (state.selected.has(id)) {
                el.setAttribute('data-tm-selected', 'true');
            }

            const img = document.createElement('img');
            img.loading = 'lazy';
            img.decoding = 'async';
            img.alt = title;
            img.src = imgSrc;
            img.dataset.fallbackStage = '0';
            img.onerror = function () {
                const stage = this.dataset.fallbackStage;
                if (stage === '0') {
                    this.dataset.fallbackStage = '1';
                    this.src = `https://img-tc.anitabi.cn/bangumi/${id}.jpg?plan=h160`;
                } else {
                    const fb = document.createElement('div');
                    fb.className = 'anitabi-tm-fallback';
                    fb.textContent = (title || id).slice(0, 2);
                    this.replaceWith(fb);
                }
            };

            el.appendChild(img);
            frag.appendChild(el);
        }

        customListEl.innerHTML = '';
        customListEl.appendChild(frag);
        customListEl.scrollLeft = Math.min(prevScrollLeft, Math.max(0, customListEl.scrollWidth - customListEl.clientWidth));
        customListEl.__tmUpdateOverlay?.(false);
    }

    function scheduleRenderAllList(delay = 100) {
        if (renderTimer) clearTimeout(renderTimer);
        renderTimer = setTimeout(() => {
            renderTimer = null;
            renderAllList();
        }, delay);
    }

    // ---------- 同步控制按钮与容器属性 ----------
    function syncBoxUI(box) {
        if (!box || isSyncing) return;
        isSyncing = true;
        try {
            setAttrIfChanged(box, 'data-tm-inverse', String(state.inverseMode));
            setAttrIfChanged(box, 'data-tm-collapsed', String(state.collapsed));
            setAttrIfChanged(box, 'data-tm-has-selected', String(state.selected.size > 0));

            const modeBtn = box.querySelector('.anitabi-tm-mode-btn');
            if (modeBtn) {
                const nextText = state.inverseMode ? '反选' : '正选';
                const nextTitle = state.inverseMode
                    ? '当前：反选模式（点击作品图标隐藏该作品）。点击切换为正选模式。'
                    : '当前：正选模式（点击作品图标仅显示该作品）。点击切换为反选模式。';
                setAttrIfChanged(modeBtn, 'data-inverse', String(state.inverseMode));
                if (modeBtn.textContent !== nextText) modeBtn.textContent = nextText;
                if (modeBtn.title !== nextTitle) modeBtn.title = nextTitle;
            }

            const collapseBtn = box.querySelector('.anitabi-tm-collapse-btn');
            if (collapseBtn) {
                const count = state.selected.size;
                const nextText = state.collapsed
                    ? (count > 0 ? `▸ ${count}` : '▸')
                    : '◂';
                const nextTitle = state.collapsed ? '展开作品筛选栏' : '折叠作品筛选栏';
                if (collapseBtn.textContent !== nextText) collapseBtn.textContent = nextText;
                if (collapseBtn.title !== nextTitle) collapseBtn.title = nextTitle;
            }
        } finally {
            isSyncing = false;
        }
    }

    function bindWheelHorizontal(el) {
        if (!el || el.dataset.tmWheel === '1') return;
        el.dataset.tmWheel = '1';
        el.addEventListener(
            'wheel',
            (e) => {
                if (el.scrollWidth <= el.clientWidth) return;
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    e.preventDefault();
                    el.scrollLeft += e.deltaY;
                }
            },
            { passive: false }
        );
    }

    // ---------- 增强 .window-bangumis-box ----------
    function enhanceBox(box) {
        if (!box) return;
        activeBox = box;

        if (box.dataset.tmEnhanced === '1') {
            customListEl = box.querySelector('.anitabi-tm-all-list');
            return;
        }
        box.dataset.tmEnhanced = '1';

        injectStyles();

        // 1. 左侧控制区：[模式开关] [折叠按钮]
        const controls = document.createElement('div');
        controls.className = 'anitabi-tm-controls';

        const modeBtn = document.createElement('button');
        modeBtn.type = 'button';
        modeBtn.className = 'anitabi-tm-btn anitabi-tm-mode-btn';
        modeBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();

            state.inverseMode = !state.inverseMode;
            saveState();
            syncBoxUI(box);
            applyMapFilter();
            if (customListEl) customListEl.dataset.tmSig = '';
            renderAllList();
        });

        const collapseBtn = document.createElement('button');
        collapseBtn.type = 'button';
        collapseBtn.className = 'anitabi-tm-btn anitabi-tm-collapse-btn';
        collapseBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            state.collapsed = !state.collapsed;
            saveState();
            syncBoxUI(box);
            if (!state.collapsed) renderAllList();
        });

        controls.appendChild(modeBtn);
        controls.appendChild(collapseBtn);
        box.insertBefore(controls, box.firstChild);

        // 2. 创建全量单排列表（外包一层以实现叠在列表上的悬浮滚动条）
        const listWrap = document.createElement('div');
        listWrap.className = 'anitabi-tm-list-wrap';

        customListEl = document.createElement('div');
        customListEl.className = 'anitabi-tm-all-list';
        bindWheelHorizontal(customListEl);

        const overlayBar = document.createElement('div');
        overlayBar.className = 'anitabi-tm-overlay-bar';
        const overlayThumb = document.createElement('div');
        overlayThumb.className = 'anitabi-tm-overlay-thumb';
        overlayBar.appendChild(overlayThumb);

        let hideScrollTimer = null;
        const updateOverlayThumb = (show = false) => {
            const { scrollLeft, scrollWidth, clientWidth } = customListEl;
            const scrollable = scrollWidth > clientWidth + 1;
            overlayBar.setAttribute('data-scrollable', String(scrollable));
            if (!scrollable) return;

            const trackW = Math.max(1, overlayBar.clientWidth || clientWidth - 4);
            const thumbW = Math.max(24, (clientWidth / scrollWidth) * trackW);
            const maxScroll = Math.max(1, scrollWidth - clientWidth);
            const x = (scrollLeft / maxScroll) * (trackW - thumbW);
            overlayThumb.style.width = `${thumbW}px`;
            overlayThumb.style.transform = `translateX(${x}px)`;

            if (show) {
                overlayBar.setAttribute('data-scrolling', 'true');
                if (hideScrollTimer) clearTimeout(hideScrollTimer);
                hideScrollTimer = setTimeout(() => {
                    overlayBar.removeAttribute('data-scrolling');
                }, 650);
            }
        };

        // 支持拖动滑块 & 点击轨道跳转
        let dragState = null;
        overlayBar.addEventListener('pointerdown', (e) => {
            const { scrollWidth, clientWidth } = customListEl;
            if (scrollWidth <= clientWidth + 1) return;
            e.preventDefault();
            e.stopPropagation();

            const barRect = overlayBar.getBoundingClientRect();
            const trackW = Math.max(1, barRect.width);
            const thumbW = Math.max(24, (clientWidth / scrollWidth) * trackW);
            const maxScroll = Math.max(1, scrollWidth - clientWidth);
            const maxX = Math.max(1, trackW - thumbW);

            if (e.target !== overlayThumb) {
                // 点击轨道：将滑块中心跳转到点击位置
                const clickX = e.clientX - barRect.left - thumbW / 2;
                const clampedX = Math.max(0, Math.min(maxX, clickX));
                customListEl.scrollLeft = (clampedX / maxX) * maxScroll;
            }

            dragState = {
                startX: e.clientX,
                startScrollLeft: customListEl.scrollLeft,
                ratio: maxScroll / maxX,
                pointerId: e.pointerId,
            };
            overlayBar.setAttribute('data-dragging', 'true');
            overlayBar.setPointerCapture?.(e.pointerId);
        });

        overlayBar.addEventListener('pointermove', (e) => {
            if (!dragState || e.pointerId !== dragState.pointerId) return;
            e.preventDefault();
            const dx = e.clientX - dragState.startX;
            customListEl.scrollLeft = dragState.startScrollLeft + dx * dragState.ratio;
        });

        const endDrag = (e) => {
            if (!dragState || (e && e.pointerId !== dragState.pointerId)) return;
            overlayBar.removeAttribute('data-dragging');
            try {
                overlayBar.releasePointerCapture?.(dragState.pointerId);
            } catch {
                // ignore
            }
            dragState = null;
            updateOverlayThumb(true);
        };
        overlayBar.addEventListener('pointerup', endDrag);
        overlayBar.addEventListener('pointercancel', endDrag);

        customListEl.addEventListener('scroll', () => updateOverlayThumb(true), { passive: true });
        listWrap.addEventListener('mouseenter', () => updateOverlayThumb(false));
        customListEl.__tmUpdateOverlay = updateOverlayThumb;

        listWrap.appendChild(customListEl);
        listWrap.appendChild(overlayBar);

        customListEl.addEventListener('click', (e) => {
            const item = e.target.closest('.anitabi-tm-item');
            if (!item) return;
            e.preventDefault();
            e.stopPropagation();

            const id = item.dataset.id;
            if (!id) return;

            if (state.selected.has(id)) {
                state.selected.delete(id);
                item.removeAttribute('data-tm-selected');
            } else {
                state.selected.add(id);
                item.setAttribute('data-tm-selected', 'true');
            }
            saveState();
            syncBoxUI(box);
            applyMapFilter();
        });

        const nativeList = box.querySelector('.window-bangumi-list');
        if (nativeList) {
            nativeList.insertAdjacentElement('afterend', listWrap);
            const nativeListObserver = new MutationObserver(() => {
                if (!state.collapsed) scheduleRenderAllList(40);
            });
            nativeListObserver.observe(nativeList, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['data-num', 'data-selected', 'src'],
            });
        } else {
            box.appendChild(listWrap);
        }

        // 3. 接管“清除筛选”按钮
        box.addEventListener(
            'click',
            (e) => {
                const clearBtn = e.target.closest('.filter-clear-btn');
                if (!clearBtn) return;

                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();

                state.selected.clear();
                saveState();
                syncBoxUI(box);
                applyMapFilter();
                if (customListEl) customListEl.dataset.tmSig = '';
                renderAllList();
            },
            true
        );

        syncBoxUI(box);
        applyMapFilter();
        renderAllList();
    }

    // ---------- 启动与轻量视野检测 ----------
    loadGeo2025FromIndexedDB().then(() => {
        if (activeBox && customListEl) {
            customListEl.dataset.tmSig = '';
            renderAllList();
        }
    });

    function getMapViewKey(map) {
        if (!map || typeof map.getCenter !== 'function') return '';
        try {
            const c = map.getCenter();
            const z = map.getZoom?.() ?? 0;
            return `${c.lng.toFixed(4)},${c.lat.toFixed(4)},${z.toFixed(2)}`;
        } catch {
            return '';
        }
    }

    function tick() {
        const box = document.querySelector('.window-bangumis-box');
        if (box) enhanceBox(box);

        const map = findMapboxInstance();
        if (!map) return;

        if (!mapEventsBound) bindMapEvents(map);
        if (state.collapsed || !customListEl) return;

        const viewKey = getMapViewKey(map);
        if (viewKey && viewKey !== lastViewKey) {
            lastViewKey = viewKey;
            scheduleRenderAllList(80);
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
                settleTimer = null;
                if (!state.collapsed) renderAllList();
            }, 450);
        } else if (customListEl.childElementCount === 0) {
            renderAllList();
        }
    }

    setTimeout(tick, 300);
    setInterval(tick, 350);

    // 调试助手
    window.__anitabiTM = {
        state,
        findMapboxInstance,
        applyMapFilter,
        renderAllList,
        inspect() {
            const map = findMapboxInstance();
            console.log('[Anitabi TM v5]', {
                mapHooked,
                inverseMode: state.inverseMode,
                geo2025Loaded: state.geo2025Loaded,
                bangumiDBSize: state.bangumiDB.size,
                viewportBangumiCount: queryViewportBangumis().length,
                lastQueryDebug,
                selected: [...state.selected],
                layerFilters: Object.fromEntries(
                    Object.keys(TARGET_LAYERS).map((id) => [id, map?.getLayer(id) ? map.getFilter(id) : 'missing'])
                ),
            });
        },
    };
})();