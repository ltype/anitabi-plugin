// ==UserScript==
// @name         Anitabi 巡礼地图作品反选 & 全量单排折叠栏
// @namespace    https://github.com/local/anitabi-inverse-filter
// @version      4.0.0
// @description  基于 anitabi.cn/map 实际 Mapbox GL 图层与 IndexedDB (anitabi/data/geo2025)：反选模式下单排展示当前屏幕内所有作品图标（固定最大宽度、可左右滑动）、折叠按钮及正/反选模式开关。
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
        excludedIds: 'anitabi_tm_excluded_ids',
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
        excluded: new Set(readJson(STORAGE_KEYS.excludedIds, [])),
        // idStr -> { id, title, color, icon }
        bangumiDB: new Map(),
        // 从原站 DOM 捕获的真实图标 src（保留 blob: / ?plan=h160 等自定义图标）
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
            localStorage.setItem(STORAGE_KEYS.excludedIds, JSON.stringify([...state.excluded]));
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
        // GeoJSON Feature 兼容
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

        // 解包常见容器结构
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
                for (let i = 0; i < container.length; i++) {
                    indexBangumiRecord(container[i]);
                }
            } else if (container && typeof container === 'object') {
                const entries = Object.entries(container);
                for (let i = 0; i < entries.length; i++) {
                    const [k, v] = entries[i];
                    if (v && typeof v === 'object' && !Array.isArray(v)) {
                        indexBangumiRecord(v, k);
                    }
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
                        const store = tx.objectStore('data');
                        const getReq = store.get('geo2025');
                        getReq.onerror = () => {
                            db.close();
                            resolve(false);
                        };
                        getReq.onsuccess = () => {
                            const result = getReq.result;
                            if (result) {
                                ingestGeo2025Data(result);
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

    // 同步补充 Mapbox bangumis 数据源里的元数据（id / cn / name / color）
    function syncMetaFromBangumisSource(map) {
        if (!map) return;
        try {
            const src = map.getSource('bangumis');
            const features = src?._data?.features || src?._options?.data?.features;
            if (Array.isArray(features)) {
                for (let i = 0; i < features.length; i++) {
                    indexBangumiRecord(features[i]);
                }
            }
        } catch {
            // ignore
        }
    }

    // 从原站 DOM 列表学习真实的自定义图标 URL（例如 blob: 头像）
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

            .anitabi-tm-collapse-btn {
                min-width: 30px !important;
                padding: 4px 8px !important;
            }

            /* 原站列表与脚本全量列表共用同一套单排固定最大宽度 + 左右滑动样式 */
            .window-bangumis-box[data-tm-enhanced="1"] .window-bangumi-list,
            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list {
                display: flex !important;
                flex-wrap: nowrap !important;
                align-items: center !important;
                gap: 4px !important;
                overflow-x: auto !important;
                overflow-y: hidden !important;
                max-width: ${LIST_MAX_WIDTH} !important;
                flex: 0 1 auto !important;
                pointer-events: auto !important;
                padding: 4px 2px 5px !important;
                box-sizing: border-box !important;
                scrollbar-width: thin;
                scrollbar-color: rgba(0, 0, 0, 0.28) transparent;
                -webkit-overflow-scrolling: touch;
            }

            .window-bangumis-box[data-tm-enhanced="1"] .window-bangumi-list::-webkit-scrollbar,
            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list::-webkit-scrollbar {
                height: 4px;
            }
            .window-bangumis-box[data-tm-enhanced="1"] .window-bangumi-list::-webkit-scrollbar-track,
            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list::-webkit-scrollbar-track {
                background: transparent;
            }
            .window-bangumis-box[data-tm-enhanced="1"] .window-bangumi-list::-webkit-scrollbar-thumb,
            .window-bangumis-box[data-tm-enhanced="1"] .anitabi-tm-all-list::-webkit-scrollbar-thumb {
                background: rgba(0, 0, 0, 0.26);
                border-radius: 999px;
            }

            /* 模式显隐切换：不破坏 Vue 2 对原站 .window-bangumi-list 的 DOM 管理 */
            .window-bangumis-box[data-tm-inverse="true"] .window-bangumi-list {
                display: none !important;
            }
            .window-bangumis-box[data-tm-inverse="false"] .anitabi-tm-all-list {
                display: none !important;
            }

            /* 折叠态 */
            .window-bangumis-box[data-tm-collapsed="true"] .window-bangumi-list,
            .window-bangumis-box[data-tm-collapsed="true"] .anitabi-tm-all-list,
            .window-bangumis-box[data-tm-collapsed="true"] .filter-clear-btn,
            .window-bangumis-box[data-tm-collapsed="true"] .anitabi-tm-count-tag {
                display: none !important;
            }

            /* 全量列表单项样式（与原站 .window-bangumi-item 保持一致） */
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

            /* 数量角标 */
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

            /* 被排除项样式 */
            .anitabi-tm-all-list .anitabi-tm-item[data-tm-excluded="true"] {
                opacity: 0.45 !important;
                filter: grayscale(85%) !important;
                box-shadow: 0 0 0 2px #ff4d4f !important;
            }

            .anitabi-tm-all-list .anitabi-tm-item[data-tm-excluded="true"]::before {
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

            .window-bangumis-box[data-tm-inverse="true"][data-tm-has-excluded="true"] .filter-clear-btn {
                visibility: visible !important;
                opacity: 1 !important;
                pointer-events: auto !important;
            }

            .window-bangumis-box[data-tm-enhanced="1"] .filter-clear-btn {
                flex: 0 0 auto !important;
                white-space: nowrap !important;
                cursor: pointer !important;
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
        const onViewportChange = () => {
            if (state.inverseMode && activeBox && !state.collapsed) {
                scheduleRenderAllList(140);
            }
        };
        map.on('moveend', onViewportChange);
        map.on('zoomend', onViewportChange);
        map.on('idle', onViewportChange);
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

    // ---------- 构造排除表达式并 Hook setFilter ----------
    function buildExcludeExpr(idField) {
        const idNums = [];
        const fallbackColors = [];

        for (const key of state.excluded) {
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

        const clauses = [];
        if (idNums.length > 0) {
            clauses.push(['!', ['in', ['get', idField], ['literal', idNums]]]);
        }
        if (fallbackColors.length > 0) {
            clauses.push(['!', ['in', ['get', 'color'], ['literal', fallbackColors]]]);
        }

        if (clauses.length === 0) return null;
        return clauses.length === 1 ? clauses[0] : ['all', ...clauses];
    }

    function combineFilter(baseFilter, excludeExpr) {
        if (!excludeExpr) return baseFilter ?? null;
        if (baseFilter === null || baseFilter === undefined) return excludeExpr;
        return ['all', baseFilter, excludeExpr];
    }

    function hookMapSetFilter(map) {
        if (mapHooked || !map || typeof map.setFilter !== 'function') return;
        mapHooked = true;
        originalSetFilter = map.setFilter.bind(map);

        map.setFilter = function (layerId, filter, options) {
            if (!isApplyingFilter && Object.prototype.hasOwnProperty.call(TARGET_LAYERS, layerId)) {
                baseFilters.set(layerId, filter ?? null);
                if (state.inverseMode && state.excluded.size > 0) {
                    const excludeExpr = buildExcludeExpr(TARGET_LAYERS[layerId]);
                    if (excludeExpr) {
                        return originalSetFilter(layerId, combineFilter(filter ?? null, excludeExpr), options);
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
                if (state.inverseMode && state.excluded.size > 0) {
                    originalSetFilter(layerId, combineFilter(baseFilter, buildExcludeExpr(idField)));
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
    function queryViewportBangumis() {
        const map = findMapboxInstance();
        if (!map) return [];

        syncMetaFromBangumisSource(map);
        if (activeBox) harvestDomIcons(activeBox);

        const activeLayers = Object.keys(TARGET_LAYERS).filter((id) => {
            try {
                return Boolean(map.getLayer(id));
            } catch {
                return false;
            }
        });
        if (activeLayers.length === 0) return [];

        // 按 pid 去重计数（避免同一地标在多个图层重复统计）
        const counts = new Map(); // idStr -> { id, count, color }
        const seenPids = new Set();

        let features = [];
        try {
            features = map.queryRenderedFeatures({ layers: activeLayers }) || [];
        } catch {
            features = [];
        }

        for (let i = 0; i < features.length; i++) {
            const f = features[i];
            const props = f?.properties;
            if (!props) continue;

            const layerId = f.layer?.id;
            const rawId = layerId === 'bangumis' ? props.id : (props.aid ?? props.id);
            if (rawId === null || rawId === undefined) continue;
            const id = String(rawId);
            if (!/^\d+$/.test(id)) continue;

            const pid = props.pid ? String(props.pid) : null;
            const entry = counts.get(id) || { id, count: 0, color: '' };

            if (layerId !== 'bangumis') {
                if (pid) {
                    if (!seenPids.has(pid)) {
                        seenPids.add(pid);
                        entry.count += 1;
                    }
                } else {
                    entry.count += 1;
                }
            }
            if (!entry.color && props.color) {
                entry.color = rgbToHex(props.color);
            }
            counts.set(id, entry);
        }

        // 把已经排除（隐藏）的作品也保留在列表里（num=0），方便随时点击取消隐藏！
        for (const key of state.excluded) {
            if (/^\d+$/.test(key) && !counts.has(key)) {
                const db = state.bangumiDB.get(key);
                counts.set(key, { id: key, count: 0, color: db?.color || '#444' });
            }
        }

        // 排序：当前屏幕内点位数量从多到少，数量相同按 ID 升序；已排除但为 0 的放最后
        return [...counts.values()].sort((a, b) => {
            if (b.count !== a.count) return b.count - a.count;
            return Number(a.id) - Number(b.id);
        });
    }

    // ---------- 渲染全量单排列表 ----------
    function renderAllList() {
        if (!activeBox || !customListEl || !state.inverseMode || state.collapsed) return;

        const list = queryViewportBangumis();
        const prevScrollLeft = customListEl.scrollLeft;

        // 构造签名：列表未变化时不重建 DOM，避免闪烁和卡顿
        const sig = list.map((x) => `${x.id}:${x.count}:${state.excluded.has(x.id) ? 1 : 0}`).join(',');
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

            if (state.excluded.has(id)) {
                el.setAttribute('data-tm-excluded', 'true');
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
        customListEl.scrollLeft = prevScrollLeft;
    }

    function scheduleRenderAllList(delay = 140) {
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
            setAttrIfChanged(box, 'data-tm-has-excluded', String(state.inverseMode && state.excluded.size > 0));

            const modeBtn = box.querySelector('.anitabi-tm-mode-btn');
            if (modeBtn) {
                const nextText = state.inverseMode ? '反选' : '正选';
                const nextTitle = state.inverseMode
                    ? '当前：反选模式（显示当前视野所有作品，点击隐藏）。点击切换回原站正选模式。'
                    : '当前：正选模式（原站默认）。点击切换为全量反选模式。';
                setAttrIfChanged(modeBtn, 'data-inverse', String(state.inverseMode));
                if (modeBtn.textContent !== nextText) modeBtn.textContent = nextText;
                if (modeBtn.title !== nextTitle) modeBtn.title = nextTitle;
            }

            const collapseBtn = box.querySelector('.anitabi-tm-collapse-btn');
            if (collapseBtn) {
                const count = state.inverseMode ? state.excluded.size : 0;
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
            const nativeList = box.querySelector('.window-bangumi-list');
            if (nativeList) bindWheelHorizontal(nativeList);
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

            const nextMode = !state.inverseMode;
            if (nextMode) {
                harvestDomIcons(box);
                const selectedNow = box.querySelectorAll('.window-bangumi-list .window-bangumi-item[data-selected="true"]');
                selectedNow.forEach((el) => {
                    const img = el.querySelector('img');
                    const id = extractBangumiIdFromUrl(img?.currentSrc || img?.getAttribute('src') || '');
                    if (id) state.excluded.add(id);
                });
                const clearBtn = box.querySelector('.filter-clear-btn');
                if (clearBtn && selectedNow.length > 0) {
                    clearBtn.dataset.tmBypass = '1';
                    clearBtn.click();
                    delete clearBtn.dataset.tmBypass;
                }
            } else {
                state.excluded.clear();
            }

            state.inverseMode = nextMode;
            saveState();
            syncBoxUI(box);
            applyMapFilter();
            if (state.inverseMode) {
                if (customListEl) customListEl.dataset.tmSig = '';
                renderAllList();
            }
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
            if (!state.collapsed && state.inverseMode) {
                renderAllList();
            }
        });

        controls.appendChild(modeBtn);
        controls.appendChild(collapseBtn);
        box.insertBefore(controls, box.firstChild);

        // 2. 创建脚本专用全量单排列表（放在原生列表旁边，不破坏 Vue 2 DOM）
        customListEl = document.createElement('div');
        customListEl.className = 'anitabi-tm-all-list';
        bindWheelHorizontal(customListEl);

        customListEl.addEventListener('click', (e) => {
            const item = e.target.closest('.anitabi-tm-item');
            if (!item) return;
            e.preventDefault();
            e.stopPropagation();

            const id = item.dataset.id;
            if (!id) return;

            if (state.excluded.has(id)) {
                state.excluded.delete(id);
                item.removeAttribute('data-tm-excluded');
            } else {
                state.excluded.add(id);
                item.setAttribute('data-tm-excluded', 'true');
            }
            saveState();
            syncBoxUI(box);
            applyMapFilter();
        });

        const nativeList = box.querySelector('.window-bangumi-list');
        if (nativeList) {
            bindWheelHorizontal(nativeList);
            nativeList.insertAdjacentElement('afterend', customListEl);
        } else {
            box.appendChild(customListEl);
        }

        // 3. 反选模式下接管“清除筛选”按钮
        box.addEventListener(
            'click',
            (e) => {
                if (!state.inverseMode) return;
                const clearBtn = e.target.closest('.filter-clear-btn');
                if (!clearBtn || clearBtn.dataset.tmBypass === '1') return;

                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();

                state.excluded.clear();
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
        if (state.inverseMode) {
            renderAllList();
        }
    }

    // ---------- 启动 ----------
    loadGeo2025FromIndexedDB().then(() => {
        if (activeBox && state.inverseMode && customListEl) {
            customListEl.dataset.tmSig = '';
            renderAllList();
        }
    });

    function tick() {
        const box = document.querySelector('.window-bangumis-box');
        if (box) enhanceBox(box);
        if (!mapHooked) {
            const map = findMapboxInstance();
            if (map && state.inverseMode) {
                applyMapFilter();
                renderAllList();
            }
        }
    }

    setTimeout(tick, 400);
    setInterval(tick, 1000);

    // 调试助手
    window.__anitabiTM = {
        state,
        findMapboxInstance,
        applyMapFilter,
        renderAllList,
        inspect() {
            const map = findMapboxInstance();
            console.log('[Anitabi TM v4]', {
                mapHooked,
                geo2025Loaded: state.geo2025Loaded,
                bangumiDBSize: state.bangumiDB.size,
                viewportBangumiCount: queryViewportBangumis().length,
                excluded: [...state.excluded],
                layerFilters: Object.fromEntries(
                    Object.keys(TARGET_LAYERS).map((id) => [id, map?.getLayer(id) ? map.getFilter(id) : 'missing'])
                ),
            });
        },
    };
})();