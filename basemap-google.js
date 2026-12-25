// ==UserScript==
// @name         JunreiMap：Google 矢量地图底图
// @description  为 JunreiMap 加入单实例 Google WebGL 矢量底图
// @author       sumi_tsuta
// @namespace    https://w.junreimap.com/google-basemap
// @version      4.2.17
// @license      MIT
// @match        https://www.anitabi.cn/map*
// @match        https://anitabi.cn/map*
// @match        https://w.junreimap.com/map*
// @match        https://w.junreimap.com/fix-point-gps*
// @match        https://w.junreimap.com/bangumi-points-edit*
// @run-at       document-start
// @noframes
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      maps.googleapis.com
// @connect      maps.gstatic.com
// ==/UserScript==

(() => {
    'use strict';

    // 填入谷歌cloud密钥，密钥需要选中Maps JavaScript API服务，每月10000次免费用量，正常单人多设备使用不会超出免费额度
    const GOOGLE_MAPS_JAVASCRIPT_API_KEY = '-';
    // 改为 true 可禁用原站地图旋转；默认 false，保留旋转功能。
    const DISABLE_ROTATION = true;

    const ACTIVE_STORAGE = 'junreimap_google_basemap_active_v3';
    const LEGACY_MODE_STORAGE = 'junreimap_custom_basemap_mode_v1';
    const BASEMAP_EVENT = 'junreimap:userscript-basemap-select';
    const SLOT_LAYER_ID = 'slot';
    const GOOGLE_HOST_ID = 'userscript-google-vector-map';
    const GOOGLE_MAPLIBRE_ZOOM_OFFSET = 1;
    const GOOGLE_MAX_ZOOM = 23;
    const SHARED_MAP_MAX_ZOOM = 21;
    const GOOGLE_MAX_TILT = 67.5;
    const originalLayerVisibility = new Map();
    const EDITOR_PRESERVED_LAYER_IDS = new Set(['line-layer']);
    let googleBasemapEnabled = false;
    let googleMapsLoaderPromise = null;
    let googleMapsAuthError = null;


    function isUserscriptBasemapLayer(layer) {
        return layer?.metadata?.['userscript:basemap'] === true;
    }

    function isSupportedMap(value) {
        return Boolean(
            value &&
            typeof value.addSource === 'function' &&
            typeof value.getContainer === 'function' &&
            typeof value.getCanvas === 'function' &&
            typeof value.getStyle === 'function' &&
            typeof value.on === 'function'
        );
    }

    function isEditorRoute() {
        return /^\/(?:fix-point-gps|bangumi-points-edit)(?:\/|$)/.test(location.pathname);
    }

    function isBangumiPointsEditRoute() {
        return /^\/bangumi-points-edit(?:\/|$)/.test(location.pathname);
    }

    function isFixPointRoute() {
        return /^\/fix-point-gps(?:\/|$)/.test(location.pathname);
    }

    function getStyleLayers(map) {
        try {
            return map.getStyle()?.layers || [];
        } catch {
            return [];
        }
    }

    function getBasemapLayers(mapContext) {
        const { map, layerMode, preservedLayerIds } = mapContext;
        const layers = getStyleLayers(map);
        if (layerMode === 'slot') {
            const slotIndex = layers.findIndex((layer) => layer.id === SLOT_LAYER_ID);
            return slotIndex < 0 ? [] : layers.slice(0, slotIndex);
        }
        return layers.filter((layer) => !preservedLayerIds.has(layer.id));
    }

    function hideOriginalBasemap(mapContext) {
        for (const layer of getBasemapLayers(mapContext)) {
            if (isUserscriptBasemapLayer(layer)) continue;
            try {
                const { map } = mapContext;
                const visibility = map.getLayoutProperty(layer.id, 'visibility');
                if (!originalLayerVisibility.has(layer.id)) {
                    originalLayerVisibility.set(layer.id, visibility === 'none' ? 'none' : 'visible');
                }
                if (visibility !== 'none') map.setLayoutProperty(layer.id, 'visibility', 'none');
            } catch {}
        }
    }

    function restoreOriginalBasemap(mapContext) {
        const { map } = mapContext;
        for (const [layerId, visibility] of originalLayerVisibility) {
            try {
                if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', visibility);
            } catch {}
        }
        originalLayerVisibility.clear();
    }

    function findMapInVueComponent(element) {
        const roots = [];
        for (let current = element, depth = 0; current && depth < 6; current = current.parentElement, depth += 1) {
            if (current.__vue__) roots.push(current.__vue__);
        }

        const queue = [...roots];
        const visited = new Set();
        while (queue.length) {
            const vm = queue.shift();
            if (!vm || visited.has(vm)) continue;
            visited.add(vm);
            if (isSupportedMap(vm.map)) return vm.map;
            if (isSupportedMap(vm.$data?.map)) return vm.$data.map;
            if (vm.$parent) queue.push(vm.$parent);
            if (Array.isArray(vm.$children)) queue.push(...vm.$children);
        }
        return null;
    }

    function findRouteMap() {
        const directCandidates = isFixPointRoute()
            ? []
            : isEditorRoute()
                ? [unsafeWindow.map2]
                : [unsafeWindow.map];
        for (const map of directCandidates) {
            if (!isSupportedMap(map)) continue;
            let hasSlot = false;
            try { hasSlot = Boolean(map.getLayer?.(SLOT_LAYER_ID)); } catch {}
            if (hasSlot) {
                return { map, layerMode: 'slot', preservedLayerIds: new Set() };
            }
            if (isEditorRoute()) {
                return {
                    map,
                    layerMode: 'editor',
                    preservedLayerIds: isFixPointRoute() ? EDITOR_PRESERVED_LAYER_IDS : new Set(),
                };
            }
        }

        if (isEditorRoute()) {
            const selectors = isFixPointRoute()
                ? ['.view-fix-point-gps-box .map-inset', '.view-fix-point-gps-box']
                : ['.view-points-edit-mapbox-box .mapbox-single', '.view-points-edit-mapbox-box'];
            for (const selector of selectors) {
                const element = document.querySelector(selector);
                const map = element && findMapInVueComponent(element);
                if (isSupportedMap(map)) {
                    return {
                        map,
                        layerMode: 'editor',
                        preservedLayerIds: isFixPointRoute() ? EDITOR_PRESERVED_LAYER_IDS : new Set(),
                    };
                }
            }
        }
        return null;
    }

    function waitForMap() {
        return new Promise((resolve) => {
            const timer = setInterval(() => {
                const mapContext = findRouteMap();
                if (!mapContext || !getStyleLayers(mapContext.map).length) return;
                clearInterval(timer);
                resolve(mapContext);
            }, 200);
        });
    }

    function enableRestrictedAPIReferrer() {
        const compatiblePolicy = 'strict-origin-when-cross-origin';
        const incompatiblePolicies = new Set(['never', 'no-referrer', 'same-origin']);

        const updateMeta = (meta) => {
            if (meta?.nodeType !== Node.ELEMENT_NODE || meta.tagName !== 'META') return;
            if (meta.name.toLowerCase() !== 'referrer') return;
            const policy = meta.content.trim().toLowerCase();
            if (incompatiblePolicies.has(policy)) meta.content = compatiblePolicy;
        };

        const updateTree = (node) => {
            if (node?.nodeType !== Node.ELEMENT_NODE) return;
            updateMeta(node);
            node.querySelectorAll?.('meta[name="referrer" i]').forEach(updateMeta);
        };

        document.querySelectorAll('meta[name="referrer" i]').forEach(updateMeta);
        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type === 'attributes') updateMeta(mutation.target);
                mutation.addedNodes?.forEach(updateTree);
            }
        });
        observer.observe(document, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['name', 'content'],
        });
    }

    function configureMapRotation(map) {
        if (!DISABLE_ROTATION) return;
        try { map.dragRotate?.disable?.(); } catch {}
        try { map.touchZoomRotate?.disableRotation?.(); } catch {}
        try { map.keyboard?.disableRotation?.(); } catch {}
    }

    function normalizeLongitude(value) {
        return ((value + 180) % 360 + 360) % 360 - 180;
    }

    function normalizeBearing(value) {
        const bearing = Number(value);
        if (!Number.isFinite(bearing)) return 0;
        return ((bearing % 360) + 360) % 360;
    }

    function getGoogleTilt(mapContext) {
        if (mapContext.layerMode === 'editor' && isBangumiPointsEditRoute()) return 0;
        const pitch = Number(mapContext.map.getPitch?.());
        if (!Number.isFinite(pitch)) return 0;
        return Math.max(0, Math.min(GOOGLE_MAX_TILT, pitch));
    }

    function getSharedMaxZoom(mapContext) {
        const hostMaxZoom = Number(mapContext.map.getMaxZoom?.());
        if (!Number.isFinite(hostMaxZoom)) return SHARED_MAP_MAX_ZOOM;
        return Math.min(hostMaxZoom, SHARED_MAP_MAX_ZOOM);
    }

    function limitHostMaxZoom(mapContext) {
        const { map } = mapContext;
        const maxZoom = getSharedMaxZoom(mapContext);
        try { map.setMaxZoom?.(maxZoom); } catch {}
        const currentZoom = Number(map.getZoom?.());
        if (Number.isFinite(currentZoom) && currentZoom > maxZoom) {
            try { map.jumpTo?.({ zoom: maxZoom }); } catch {
                try { map.setZoom?.(maxZoom); } catch {}
            }
        }
        return maxZoom;
    }

    function getGoogleZoom(mapContext) {
        const { map } = mapContext;
        const offset = GOOGLE_MAPLIBRE_ZOOM_OFFSET;
        const maxZoom = getSharedMaxZoom(mapContext) + offset;
        return Math.max(0, Math.min(GOOGLE_MAX_ZOOM, maxZoom, map.getZoom() + offset));
    }

    function disableBangumiEditPerspective(mapContext) {
        if (mapContext.layerMode !== 'editor' || !isBangumiPointsEditRoute()) return;
        const { map } = mapContext;
        const clamp = () => {
            const pitch = Number(map.getPitch?.());
            if (!Number.isFinite(pitch) || pitch <= 1e-6) return;
            try { map.jumpTo?.({ pitch: 0 }); } catch {}
        };
        try { map.setMaxPitch?.(0); } catch {}
        clamp();
        if (mapContext.editorNoPerspectiveHandler) return;
        mapContext.editorNoPerspectiveHandler = clamp;
        try { map.on('pitch', clamp); } catch {}
    }

    function loadGoogleMapsJavaScriptAPI(apiKey) {
        const pageWindow = unsafeWindow;
        if (pageWindow.google?.maps?.Map) return Promise.resolve(pageWindow.google.maps);
        if (googleMapsLoaderPromise) return googleMapsLoaderPromise;

        googleMapsLoaderPromise = new Promise((resolve, reject) => {
            const callbackName = `__junreiGoogleMapsReady_${Date.now().toString(36)}`;
            const previousAuthFailure = pageWindow.gm_authFailure;
            let settled = false;

            const finish = (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                clearInterval(pollTimer);
                try { delete pageWindow[callbackName]; } catch {}
                if (error && pageWindow.gm_authFailure === authFailure) {
                    if (previousAuthFailure) pageWindow.gm_authFailure = previousAuthFailure;
                    else try { delete pageWindow.gm_authFailure; } catch {}
                }
                if (error) reject(error);
                else resolve(pageWindow.google.maps);
            };

            const authFailure = () => {
                googleMapsAuthError = new Error(
                    'Google Maps JavaScript API 鉴权失败，请确认已启用该 API，并检查网站和 API 限制'
                );
                try { previousAuthFailure?.(); } catch {}
                finish(googleMapsAuthError);
            };
            pageWindow.gm_authFailure = authFailure;
            pageWindow[callbackName] = () => {
                if (pageWindow.google?.maps?.Map) finish();
                else finish(new Error('Google Maps JavaScript API 已响应，但地图组件不可用'));
            };

            const timeout = setTimeout(() => {
                finish(new Error('Google Maps JavaScript API 加载超时'));
            }, 30000);
            const pollTimer = setInterval(() => {
                if (pageWindow.google?.maps?.Map) finish();
            }, 100);

            const existing = document.querySelector('script[src*="maps.googleapis.com/maps/api/js"]');
            if (existing) return;

            const script = document.createElement('script');
            const params = new URLSearchParams({
                key: apiKey,
                v: 'weekly',
                loading: 'async',
                language: 'zh-CN',
                region: 'CN',
                callback: callbackName,
            });
            script.src = `https://maps.googleapis.com/maps/api/js?${params}`;
            script.async = true;
            script.defer = true;
            script.referrerPolicy = 'strict-origin-when-cross-origin';
            script.onerror = () => finish(new Error('无法加载 Google Maps JavaScript API'));
            (document.head || document.documentElement).appendChild(script);
        }).catch((error) => {
            googleMapsLoaderPromise = null;
            throw error;
        });

        return googleMapsLoaderPromise;
    }

    function createGoogleMapHost(map) {
        let host = document.getElementById(GOOGLE_HOST_ID);
        if (host) return host;

        const mapContainer = map.getContainer();
        if (getComputedStyle(mapContainer).position === 'static') {
            mapContainer.style.position = 'relative';
        }

        host = document.createElement('div');
        host.id = GOOGLE_HOST_ID;
        host.setAttribute('aria-hidden', 'true');
        Object.assign(host.style, {
            position: 'absolute',
            inset: '0',
            zIndex: '0',
            width: 'auto',
            height: 'auto',
            overflow: 'hidden',
            opacity: '0',
            pointerEvents: 'none',
            background: '#e5e3df',
        });
        mapContainer.prepend(host);

        const canvasContainer = map.getCanvasContainer();
        Object.assign(canvasContainer.style, {
            zIndex: '1',
            background: 'transparent',
        });
        map.getCanvas().style.background = 'transparent';

        return host;
    }

    function waitForGoogleFirstFrame(googleMap, maps) {
        return new Promise((resolve) => {
            let finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                clearTimeout(timeout);
                resolve();
            };
            const listener = maps.event.addListenerOnce(googleMap, 'idle', finish);
            const timeout = setTimeout(() => {
                maps.event.removeListener(listener);
                finish();
            }, 12000);
        });
    }

    function installGoogleCameraSync(mapContext, googleMap, maps, host) {
        const { map } = mapContext;
        let animationFrame = 0;
        let lastCameraKey = '';

        const syncNow = () => {
            animationFrame = 0;
            const canvas = map.getCanvas();
            // JunreiMap 会给侧栏预留 camera padding，因此 getCenter() 并不一定
            // 位于画布几何中心。Google 没有对应的持久 padding 选项，改用
            // JunreiMap 画布中心所对应的经纬度，才能让两套投影逐像素重合。
            const center = map.unproject([
                canvas.clientWidth / 2,
                canvas.clientHeight / 2,
            ]);
            const zoom = getGoogleZoom(mapContext);
            const bearing = normalizeBearing(map.getBearing?.());
            const tilt = getGoogleTilt(mapContext);
            // 两套 SDK 都把该值定义为“地图顶部朝向的方位”：90 表示东向上，
            // 因此这里保持数值一致，不对 MapLibre bearing 取反。
            const cameraKey = `${center.lng.toFixed(7)},${center.lat.toFixed(7)},${zoom.toFixed(4)},${bearing.toFixed(3)},${tilt.toFixed(3)}`;
            if (cameraKey === lastCameraKey) {
                return;
            }
            lastCameraKey = cameraKey;
            googleMap.moveCamera({
                center: { lat: center.lat, lng: normalizeLongitude(center.lng) },
                zoom,
                heading: bearing,
                tilt,
            });
        };

        const scheduleSync = () => {
            if (animationFrame) return;
            animationFrame = requestAnimationFrame(syncNow);
        };

        map.on('move', scheduleSync);
        map.on('rotate', scheduleSync);
        map.on('pitch', scheduleSync);
        map.on('resize', () => {
            maps.event.trigger(googleMap, 'resize');
            lastCameraKey = '';
            scheduleSync();
        });
        const resizeObserver = new ResizeObserver(() => {
            maps.event.trigger(googleMap, 'resize');
            lastCameraKey = '';
            scheduleSync();
        });
        resizeObserver.observe(host);
        syncNow();
        return () => {
            lastCameraKey = '';
            scheduleSync();
        };
    }

    function installGoogleLoadErrorMonitor(mapContext, runtime) {
        const detectError = () => {
            if (runtime.loadError || !runtime.host.querySelector('.gm-err-container')) return;
            const errorTitle = runtime.host.querySelector('.gm-err-title')?.textContent?.trim();
            runtime.loadError = googleMapsAuthError || new Error(
                errorTitle ||
                'Google 矢量地图加载失败，请确认已启用 Maps JavaScript API，并检查 API Key 限制'
            );
            observer.disconnect();
            setGoogleBasemapVisibility(mapContext, runtime, false);
            showError(runtime.loadError);
        };
        const observer = new MutationObserver(detectError);
        observer.observe(runtime.host, { childList: true, subtree: true });
        detectError();
        return detectError;
    }

    async function createGoogleVectorBasemap(mapContext, apiKey) {
        const { map } = mapContext;
        const maps = await loadGoogleMapsJavaScriptAPI(apiKey);
        const host = createGoogleMapHost(map);
        const center = map.getCenter();
        const options = {
            center: { lat: center.lat, lng: normalizeLongitude(center.lng) },
            zoom: getGoogleZoom(mapContext),
            maxZoom: getSharedMaxZoom(mapContext) + GOOGLE_MAPLIBRE_ZOOM_OFFSET,
            mapTypeId: 'roadmap',
            renderingType: maps.RenderingType?.VECTOR,
            isFractionalZoomEnabled: true,
            disableDefaultUI: true,
            clickableIcons: false,
            gestureHandling: 'none',
            keyboardShortcuts: false,
            heading: 0,
            tilt: getGoogleTilt(mapContext),
            backgroundColor: '#e5e3df',
        };
        if (!options.renderingType) delete options.renderingType;

        const googleMap = new maps.Map(host, options);
        const syncCamera = installGoogleCameraSync(
            mapContext,
            googleMap,
            maps,
            host
        );
        const runtime = {
            maps,
            googleMap,
            host,
            syncCamera,
            loadError: null,
        };
        const detectLoadError = installGoogleLoadErrorMonitor(mapContext, runtime);
        await waitForGoogleFirstFrame(googleMap, maps);

        detectLoadError();
        const errorTitle = host.querySelector('.gm-err-title')?.textContent?.trim();
        const errorMessage = host.querySelector('.gm-err-message')?.textContent?.trim();
        if (googleMapsAuthError) {
            runtime.loadError = googleMapsAuthError;
        } else if (host.querySelector('.gm-err-container')) {
            runtime.loadError = new Error(
                errorTitle || errorMessage ||
                'Google 地图加载失败，请确认已启用 Maps JavaScript API，并检查 API Key 限制'
            );
        }

        const renderingType = googleMap.getRenderingType?.();
        if (maps.RenderingType?.VECTOR && renderingType && renderingType !== maps.RenderingType.VECTOR) {
            console.warn('[JunreiMap Google 底图] 当前浏览器回退到了栅格渲染，请检查硬件加速。');
        }

        return runtime;
    }

    function setEditorCanvasVisibility(mapContext, visible) {
        if (mapContext.layerMode !== 'editor') return;
        const canvas = mapContext.map.getCanvas();
        if (!mapContext.editorCanvasOriginalOpacityCaptured) {
            mapContext.editorCanvasOriginalOpacity = canvas.style.opacity;
            mapContext.editorCanvasOriginalOpacityCaptured = true;
        }
        canvas.style.opacity = visible ? '0' : mapContext.editorCanvasOriginalOpacity;
    }

    function setGoogleBasemapVisibility(mapContext, runtime, visible) {
        const { map } = mapContext;
        googleBasemapEnabled = visible;
        runtime.host.style.opacity = visible ? '1' : '0';
        runtime.host.style.visibility = visible ? 'visible' : 'hidden';
        runtime.host.setAttribute('aria-hidden', String(!visible));
        setEditorCanvasVisibility(mapContext, visible);
        if (visible) {
            runtime.syncCamera();
            hideOriginalBasemap(mapContext);
        } else {
            restoreOriginalBasemap(mapContext);
        }
        map.triggerRepaint();
    }

    function showError(error) {
        console.error('[JunreiMap 自定义底图]', error);
        document.getElementById('userscript-basemap-error')?.remove();
        const message = document.createElement('div');
        message.id = 'userscript-basemap-error';
        message.textContent = `地图方案加载失败：${error.message}`;
        Object.assign(message.style, {
            position: 'fixed',
            top: '12px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: '10001',
            maxWidth: '80vw',
            padding: '9px 14px',
            borderRadius: '5px',
            background: '#b3261e',
            color: '#fff',
            font: '13px/18px sans-serif',
            boxShadow: '0 2px 8px rgba(0,0,0,.25)',
            opacity: '1',
            transition: 'opacity .25s ease',
        });
        document.body.appendChild(message);
        setTimeout(() => {
            message.style.opacity = '0';
            setTimeout(() => message.remove(), 250);
        }, 5000);
    }

    async function addGoogleSchemeButton(mapContext, prepareGoogle, isInitiallyActive) {
        if (mapContext.layerMode !== 'slot') return;
        const { list, current } = await new Promise((resolve) => {
            const find = () => {
                const foundList = document.querySelector('.scheme-btn-list');
                const foundCurrent = document.querySelector('.current-scheme-btn');
                if (foundList && foundCurrent) resolve({ list: foundList, current: foundCurrent });
                else setTimeout(find, 200);
            };
            find();
        });
        let button = list.querySelector('.scheme-btn[data-scheme="google"]');
        if (!button) {
            button = document.createElement('a');
            button.className = 'scheme-btn';
            button.dataset.scheme = 'google';
            list.appendChild(button);
        }
        const captureCurrentState = () => ({
            innerHTML: current.innerHTML,
            textContent: current.textContent,
            title: current.title,
            style: current.getAttribute('style'),
            scheme: current.getAttribute('data-scheme'),
        });
        let nativeCurrentState = null;
        const googleSchemeBackground = 'linear-gradient(145deg,#d9ead3 0 28%,#f7f3df 28% 45%,#a8c7fa 45% 58%,#fff 58% 65%,#f6c7c2 65% 100%)';
        button.dataset.userscriptBasemap = 'true';
        button.dataset.current = 'false';
        button.textContent = '谷歌';
        button.title = 'Google 中文 WebGL 矢量地图';
        button.style.background = googleSchemeBackground;
        const displayAsCurrent = () => {
            if (current.dataset.scheme !== 'google') nativeCurrentState = captureCurrentState();
            list.querySelectorAll('.scheme-btn').forEach((item) => {
                item.dataset.current = String(item === button);
            });
            current.dataset.scheme = 'google';
            current.textContent = '';
            current.title = 'Google 地图';
            current.style.background = googleSchemeBackground;
        };
        const displayAsNative = () => {
            button.dataset.current = 'false';
            if (!nativeCurrentState) return;
            current.innerHTML = nativeCurrentState.innerHTML;
            current.title = nativeCurrentState.title;
            if (nativeCurrentState.style === null) current.removeAttribute('style');
            else current.setAttribute('style', nativeCurrentState.style);
            if (nativeCurrentState.scheme === null) current.removeAttribute('data-scheme');
            else current.setAttribute('data-scheme', nativeCurrentState.scheme);
        };
        button.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            try {
                await prepareGoogle();
                window.dispatchEvent(new CustomEvent(BASEMAP_EVENT, { detail: { mode: 'google' } }));
                displayAsCurrent();
                const shadow = button.closest('.scheme-select-shadow');
                if (shadow) shadow.dataset.hide = 'true';
            } catch (error) {
                showError(error);
            }
        });
        list.addEventListener('click', (event) => {
            const target = event.target.closest('.scheme-btn');
            if (!target || target.dataset.userscriptBasemap === 'true') return;
            displayAsNative();
            window.dispatchEvent(new CustomEvent(BASEMAP_EVENT, { detail: { mode: 'native' } }));
        }, true);
        if (isInitiallyActive) displayAsCurrent();
    }

    async function main() {
        const mapContext = await waitForMap();
        const { map } = mapContext;
        limitHostMaxZoom(mapContext);
        disableBangumiEditPerspective(mapContext);
        configureMapRotation(map);
        const apiKey = GOOGLE_MAPS_JAVASCRIPT_API_KEY.trim();
        const legacyMode = GM_getValue(LEGACY_MODE_STORAGE, 'native');
        let isActive = GM_getValue(ACTIVE_STORAGE, legacyMode === 'google') === true;
        const runtime = { vector: null };
        let preparation = null;
        const prepareGoogle = async () => {
            if (runtime.vector) {
                if (runtime.vector.loadError) throw runtime.vector.loadError;
                return runtime.vector;
            }
            if (!apiKey || apiKey === '在这里填入你的_API_KEY') {
                throw new Error('请先填写 GOOGLE_MAPS_JAVASCRIPT_API_KEY');
            }
            if (!preparation) {
                preparation = (async () => {
                    runtime.vector = await createGoogleVectorBasemap(mapContext, apiKey);
                    if (runtime.vector.loadError) throw runtime.vector.loadError;
                    return runtime.vector;
                })().catch((error) => {
                    if (!runtime.vector) preparation = null;
                    throw error;
                });
            }
            return preparation;
        };
        let styleUpdateQueued = false;
        map.on('styledata', () => {
            if (!googleBasemapEnabled || styleUpdateQueued) return;
            styleUpdateQueued = true;
            setTimeout(() => {
                styleUpdateQueued = false;
                if (googleBasemapEnabled) hideOriginalBasemap(mapContext);
            }, 0);
        });
        window.addEventListener(BASEMAP_EVENT, (event) => {
            const mode = event.detail?.mode;
            if (mode === 'google') {
                isActive = true;
                GM_setValue(ACTIVE_STORAGE, true);
                setTimeout(async () => {
                    try {
                        const googleRuntime = await prepareGoogle();
                        setGoogleBasemapVisibility(mapContext, googleRuntime, true);
                    } catch (error) { showError(error); }
                }, 0);
            } else {
                isActive = false;
                GM_setValue(ACTIVE_STORAGE, false);
                googleBasemapEnabled = false;
                if (runtime.vector) setGoogleBasemapVisibility(mapContext, runtime.vector, false);
                else {
                    restoreOriginalBasemap(mapContext);
                    map.triggerRepaint();
                }
            }
        });
        await addGoogleSchemeButton(mapContext, prepareGoogle, isActive);
        if (isActive) {
            try {
                await prepareGoogle();
                window.dispatchEvent(new CustomEvent(BASEMAP_EVENT, { detail: { mode: 'google' } }));
            } catch (error) {
                isActive = false;
                GM_setValue(ACTIVE_STORAGE, false);
                showError(error);
            }
        }
    }

    enableRestrictedAPIReferrer();
    main();
})();
