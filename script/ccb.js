// ==UserScript==
// @name         Custom CDN of Bilibili (CCB) - 修改哔哩哔哩的网页视频、直播、番剧的播放源
// @description  Custom CDN of Bilibili (CCB). Fork by StillMi: adds per-segment CDN health check, runtime fallback and a status badge.
// @namespace    CCB
// @license      MIT
// @version      2.9.0-storefallback
// @author       鼠鼠今天吃嘉然 (original), StillMi (fork)
// @copyright    2025 鼠鼠今天吃嘉然 — MIT
// @homepageURL  https://github.com/Kanda-Akihito-Kun/ccb
// @supportURL   https://github.com/StillMi/ccb/issues
// @run-at       document-start
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/cheese/play/*
// @match        https://www.bilibili.com/festival/*
// @match        https://www.bilibili.com/list/*
// @match        https://live.bilibili.com/*
// @match        https://www.bilibili.com/blackboard/*
// @match        https://player.bilibili.com/*
// @connect      stillmi.github.io
// @connect      kanda-akihito-kun.github.io
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// ==/UserScript==

// ---------------------------------------------------------------------------
// 来源说明 / Attribution
//
// 本脚本是 Custom CDN of Bilibili (CCB) 的修改版（fork）。
//
//   原作者 : 鼠鼠今天吃嘉然
//   原仓库 : https://github.com/Kanda-Akihito-Kun/ccb
//   许可证 : MIT（见仓库根目录 LICENSE，版权归原作者）
//
// 修改者 : StillMi
// 修改仓库: https://github.com/StillMi/ccb
//
// 相对原版的改动（仅这些，其余逻辑保持原样）：
//   1. CDN 健康判定按「分片」而不是按「主机」记录。原版一遇到 403/404 就把整个
//      CDN 节点拉黑，但 B 站的分片带签名，常见情况是「节点通、但这个视频没存」，
//      按主机记会误杀一个整体健康的节点。
//   2. 新增运行时回退：改写后的分片请求失败（403/404/410/5xx/网络错/超时），
//      就地用原始地址重发一次，XHR 与 fetch 两条路径都覆盖。
//   3. 跳过 baseUrl / base_url 字段的替换——它们不带签名参数，换了必然 403。
//   4. 视频页新增一个状态徽标，显示当前用的是设定 CDN 还是已回退。
//   5. 徽标挂在 document.body 上，不插入 B 站的 Vue 组件树（插进去会导致
//      虚拟 DOM 错位，整块不渲染）。
//
// 原版的 CDN 数据接口、设置面板、多区域配置等均未改动。
// ---------------------------------------------------------------------------

;(() => {
    const api = 'https://stillmi.github.io/ccb/api'
    const defaultCdnNode = '使用默认源'
    const manualRegionName = '手动输入'
    const mainHost = 'www.bilibili.com'
    const liveHost = 'live.bilibili.com'

    const oldCdnNodeStored = 'CCB'
    const oldRegionStored = 'region'
    const mainCdnNodeStored = 'CCB_main'
    const mainRegionStored = 'region_main'
    const diagnosticsCdnNodeStored = 'CCB_diagnostics'
    const diagnosticsRegionStored = 'region_diagnostics'
    const liveCdnNodeStored = 'CCB_live'
    const liveRegionStored = 'region_live'
    const powerModeStored = 'powerMode'
    const liveModeStored = 'liveMode'
    // 两份缓存分开存,避免多标签页同时写同一个键时互相覆盖
    const regionCacheStored = 'CCB_datacache_region'
    const cdnCacheStored = 'CCB_datacache_cdn'
    // 多标签页共用同一份统计,靠 frameId 分键和 60 秒新鲜度窗口限制串扰
    const statsStored = 'CCB_stats'

    const logger = ((...args) => {
        console.warn('[CCB]', ...args)
    })

    const UNSET = '__CCB_UNSET__'
    const normalizeRegion = (v) => {
        if (!v) return manualRegionName
        if (v === '编辑') return manualRegionName
        return v
    }
    const migrateStoredValues = () => {
        const oldNode = GM_getValue(oldCdnNodeStored, UNSET)
        const oldRegion = GM_getValue(oldRegionStored, UNSET)
        if (oldNode !== UNSET) {
            if (GM_getValue(mainCdnNodeStored, UNSET) === UNSET) GM_setValue(mainCdnNodeStored, oldNode)
            if (GM_getValue(diagnosticsCdnNodeStored, UNSET) === UNSET) GM_setValue(diagnosticsCdnNodeStored, oldNode)
            if (GM_getValue(liveCdnNodeStored, UNSET) === UNSET) GM_setValue(liveCdnNodeStored, oldNode)
        }
        if (oldRegion !== UNSET) {
            const normalized = normalizeRegion(oldRegion)
            if (GM_getValue(mainRegionStored, UNSET) === UNSET) GM_setValue(mainRegionStored, normalized)
            if (GM_getValue(diagnosticsRegionStored, UNSET) === UNSET) GM_setValue(diagnosticsRegionStored, normalized)
            if (GM_getValue(liveRegionStored, UNSET) === UNSET) GM_setValue(liveRegionStored, normalized)
        }
    }
    migrateStoredValues()

    const isLiveContext = () => location.host === liveHost
    const isDiagnosticsContext = () => location.host === mainHost && (location.pathname || '').startsWith('/blackboard/video-diagnostics.html')
    const getContextKey = () => {
        if (isLiveContext()) return 'live'
        if (isDiagnosticsContext()) return 'diagnostics'
        return 'main'
    }

    let ccbConfigCache = null
    let workerPreludeCache = null
    let workerPreludeContextKey = null

    const invalidateCcbCaches = () => {
        ccbConfigCache = null
        workerPreludeCache = null
        workerPreludeContextKey = null
    }
    // 别的标签页改设置不会通知本文档,切回本页或前进后退时丢弃缓存,下次取值重新读存储
    try {
        document.addEventListener('visibilitychange', invalidateCcbCaches)
        window.addEventListener('pageshow', invalidateCcbCaches)
    } catch (_) {}

    const getTargetCdnNode = (ctx) => {
        if (ctx === void 0) return getCcbConfig().node
        const stored = ctx === 'live' ? liveCdnNodeStored : (ctx === 'diagnostics' ? diagnosticsCdnNodeStored : mainCdnNodeStored)
        const value = GM_getValue(stored, UNSET)
        return value === UNSET ? GM_getValue(oldCdnNodeStored, defaultCdnNode) : value
    }
    const getRegion = (ctx) => {
        if (ctx === void 0) return getCcbConfig().region
        const stored = ctx === 'live' ? liveRegionStored : (ctx === 'diagnostics' ? diagnosticsRegionStored : mainRegionStored)
        const value = GM_getValue(stored, UNSET)
        return normalizeRegion(value === UNSET ? GM_getValue(oldRegionStored, manualRegionName) : value)
    }
    const setTargetCdnNode = (ctx, value) => {
        const result = GM_setValue(
            ctx === 'live' ? liveCdnNodeStored : (ctx === 'diagnostics' ? diagnosticsCdnNodeStored : mainCdnNodeStored),
            value,
        )
        invalidateCcbCaches()
        return result
    }
    const setRegion = (ctx, value) => {
        const result = GM_setValue(
            ctx === 'live' ? liveRegionStored : (ctx === 'diagnostics' ? diagnosticsRegionStored : mainRegionStored),
            value,
        )
        invalidateCcbCaches()
        return result
    }
    const getPowerMode = () => getCcbConfig().powerMode
    const getLiveMode = () => getCcbConfig().liveMode

    function getCcbConfig() {
        const contextKey = getContextKey()
        if (ccbConfigCache && ccbConfigCache.contextKey === contextKey) return ccbConfigCache

        const storedNode = getTargetCdnNode(contextKey)
        // 存储被写坏时退回默认源，避免后续字符串操作抛错
        const node = typeof storedNode === 'string' ? storedNode : defaultCdnNode
        const region = getRegion(contextKey)
        const powerMode = GM_getValue(powerModeStored, true)
        const liveMode = GM_getValue(liveModeStored, false)
        let replacement = node
        if (replacement.indexOf('://') === -1) replacement = 'https://' + replacement
        if (!replacement.endsWith('/')) replacement = replacement + '/'
        const replacementNoSlash = replacement.endsWith('/') ? replacement.slice(0, -1) : replacement
        let replacementHost
        try {
            replacementHost = new URL(replacement).host
        } catch (_) {
            replacementHost = ''
        }
        ccbConfigCache = { contextKey, node, region, powerMode, liveMode, replacement, replacementNoSlash, replacementHost }
        return ccbConfigCache
    }

    const isCcbEnabled = () => getCcbConfig().node !== defaultCdnNode
    const hasMediaDomain = (s) => typeof s === 'string' && (
        s.indexOf('bilivideo.') !== -1
        || s.indexOf('acgvideo.') !== -1
        || s.indexOf('edge.mountaintoys.cn') !== -1
        || s.indexOf('akamaized.net') !== -1
    )

    const isLiveRoomPage = () => {
        if (location.host !== liveHost) return false
        const p = location.pathname || '/'
        return /^\/\d+\/?$/.test(p) || /^\/blanc\/\d+\/?$/.test(p)
    }

    const shouldApplyReplacement = () => {
        const config = getCcbConfig()
        if (config.node === defaultCdnNode) return false
        if (location.host === liveHost) {
            if (!isLiveRoomPage()) return false
            if (!config.liveMode) return false
        }
        return true
    }

    const shouldInstallWorkerHooks = () => {
        if (!shouldApplyReplacement()) return false
        const host = location.host
        const pathname = location.pathname || '/'
        if (host === mainHost) {
            return pathname.startsWith('/bangumi/play/')
                || pathname.startsWith('/video/')
                || pathname.startsWith('/cheese/play/')
        }
        if (host === liveHost) return isLiveRoomPage()
        return false
    }

    const getReplacement = () => getCcbConfig().replacement

    const getReplacementNoSlash = () => getCcbConfig().replacementNoSlash

    const getReplacementHost = () => getCcbConfig().replacementHost

    const statsFreshMs = 60000
    const statsFlushMs = 2000
    const isTopFrame = window.top === window
    const ccbFrameId = Math.random().toString(36).slice(2)
    // 只统计页面框架内的改写,Worker 运行时内部的改写没有回传通道,不计入
    const ccbRewriteStats = { host: null, count: 0 }
    let statsFlushTimer = null

    // malformed 表示存储里是坏值,调用方负责把重置后的空对象写回
    const readStatsStore = () => {
        let store
        try {
            store = GM_getValue(statsStored, {})
            if (typeof store === 'string') store = JSON.parse(store)
        } catch (_) {
            return { store: {}, malformed: true }
        }
        if (!store || typeof store !== 'object' || Array.isArray(store)) return { store: {}, malformed: true }
        return { store, malformed: false }
    }

    // 删掉坏值、过期以及时间戳来自未来的条目,返回是否改动过 store
    const pruneStatsStore = (store, now) => {
        let pruned = false
        for (const key in store) {
            if (!Object.prototype.hasOwnProperty.call(store, key)) continue
            const entry = store[key]
            const ts = entry && typeof entry === 'object' ? entry.ts : NaN
            if (!Number.isFinite(ts) || now - ts > statsFreshMs || now - ts < 0) {
                delete store[key]
                pruned = true
            }
        }
        return pruned
    }

    const flushRewriteStats = () => {
        statsFlushTimer = null
        try {
            const now = Date.now()
            const { store } = readStatsStore()
            // 每次回写都顺手清理,否则关掉的框架会一直留在存储里
            pruneStatsStore(store, now)
            store[ccbFrameId] = { host: ccbRewriteStats.host, count: ccbRewriteStats.count, ts: now }
            GM_setValue(statsStored, store)
        } catch (_) {}
    }

    // 改写路径上只累加内存计数,写存储由一次性定时器合并
    const countRewrite = (before, after) => {
        if (after === before) return after
        ccbRewriteStats.count++
        ccbRewriteStats.host = getReplacementHost() || ccbRewriteStats.host
        if (!isTopFrame && !statsFlushTimer) statsFlushTimer = setTimeout(flushRewriteStats, statsFlushMs)
        return after
    }

    const readAggregateStats = () => {
        const now = Date.now()
        const { store, malformed } = readStatsStore()
        const pruned = pruneStatsStore(store, now) || malformed
        let count = ccbRewriteStats.count
        let freshestTs = 0
        let freshestHost = ''
        for (const key in store) {
            if (!Object.prototype.hasOwnProperty.call(store, key)) continue
            const entry = store[key]
            if (Number.isFinite(entry.count)) count += entry.count
            if (entry.ts >= freshestTs && typeof entry.host === 'string' && entry.host) {
                freshestTs = entry.ts
                freshestHost = entry.host
            }
        }
        if (pruned) {
            try { GM_setValue(statsStored, store) } catch (_) {}
        }
        return { count, host: ccbRewriteStats.host || freshestHost }
    }

    const IGNORE_HOST_RE = /^(?:bvc|data|pbp|api|api\w+)\./
    const HOST_EXTRACT_RE = /^(?:https?:)?\/\/([\w.-]+)|^([\w.-]+)(?:\/|$)/i
    function isIgnoredHost(s) {
        const m = HOST_EXTRACT_RE.exec(s)
        const host = m && (m[1] || m[2])
        return !!host && IGNORE_HOST_RE.test(host.toLowerCase())
    }

    // ---------- CDN 健康状态（回退策略的存储层）----------
    // 改写 URL 是同步的，探测是异步的，两者不能直接等。所以分两步：
    //   1. 改写时只查内存里的判定表，命中"这条不能用"就直接不换；
    //   2. 后台异步探测，结果写回内存与存储，影响下一次改写。
    //
    // 2026-12-10 修（主人指出）：原来按「host」记，是错的。
    // B 站每个分片 URL 都带 upsig/uparams/deadline 签名，换到自定义 CDN 之后，
    // 经常出现「CDN 本身通、但这个节点没存这个视频的分片」——返回 403/404。
    // 按 host 记就会把一个整体健康的 CDN 判死十分钟，而同期它对别的视频完全正常。
    // 所以改成按「分片的签名特征」记：同一条视频流的同一段分片共享这个特征，
    // 不同视频、不同分段各自独立判定。
    //
    // 判定还得分清三种状态，不能一律当「坏」：
    //   ok       200/206，能播
    //   nofile   403/404/410，CDN 通但这儿没有这个文件 → 只回退这一条，不判 host 死刑
    //   dead     连不上/超时/5xx，节点可能真挂了 → 才可以在 host 层记一笔
    const cdnHealthStored = 'CCB_cdn_health_v2'
    // 分片判定的有效期
    const healthBadTtlMs = 10 * 60 * 1000
    const healthGoodTtlMs = 30 * 60 * 1000
    // 同一条分片两次探测的最小间隔
    const healthProbeGapMs = 60 * 1000
    // 同时进行的探测上限
    const healthProbeConcurrency = 4
    // host 层的「真挂了」判定：连续几次连不上才记，记的时间也短一些
    const hostDeadThreshold = 3
    const hostDeadTtlMs = 3 * 60 * 1000

    const readHealthStore = () => {
        try {
            let store = GM_getValue(cdnHealthStored, {})
            if (typeof store === 'string') store = JSON.parse(store)
            if (!store || typeof store !== 'object' || Array.isArray(store)) return { files: {}, hosts: {} }
            if (!store.files || typeof store.files !== 'object') store.files = {}
            if (!store.hosts || typeof store.hosts !== 'object') store.hosts = {}
            return store
        } catch (_) {
            return { files: {}, hosts: {} }
        }
    }

    let healthStoreCache = null
    let healthStoreDirty = false
    let healthFlushTimer = null

    const healthStore = () => {
        if (!healthStoreCache) healthStoreCache = readHealthStore()
        return healthStoreCache
    }

    const flushHealthStore = () => {
        healthFlushTimer = null
        if (!healthStoreDirty) return
        healthStoreDirty = false
        try { GM_setValue(cdnHealthStored, healthStore()) } catch (_) {}
    }

    const markHealthDirty = () => {
        healthStoreDirty = true
        if (!healthFlushTimer) healthFlushTimer = setTimeout(flushHealthStore, 2000)
    }

    const hostOf = (url) => {
        try { return new URL(url, location.href).host } catch (_) { return '' }
    }

    // 一条分片的判定键：主机 + 路径。查询串里的签名参数每次都不同，
    // 用它们会把同一段分片算成无数条；但路径（/upgcxcode/.../xxx.m4s）是稳定的。
    const fileKeyOf = (url) => {
        try {
            const u = new URL(url, location.href)
            return u.host + u.pathname
        } catch (_) {
            const s = String(url || '')
            const q = s.indexOf('?')
            return q >= 0 ? s.slice(0, q) : s
        }
    }

    // 返回 { state: 'ok'|'nofile'|'dead', age } 或 null（未知/过期）
    const readFileHealth = (url) => {
        const key = fileKeyOf(url)
        if (!key) return null
        const entry = healthStore().files[key]
        if (!entry || typeof entry !== 'object') return null
        const ts = Number(entry.ts)
        if (!Number.isFinite(ts)) return null
        const age = Date.now() - ts
        if (age < 0) return null
        const ttl = entry.state === 'ok' ? healthGoodTtlMs : healthBadTtlMs
        if (age > ttl) return null
        return { state: entry.state || 'dead', age }
    }

    const writeFileHealth = (url, state, detail) => {
        const key = fileKeyOf(url)
        if (!key) return
        const store = healthStore()
        store.files[key] = { state, ts: Date.now(), detail: detail || '' }
        // 顺手清一清过期条目，别让存储无限长
        const now = Date.now()
        let n = 0
        for (const k in store.files) {
            if (++n > 800) break
            const e = store.files[k]
            const t = e && Number.isFinite(Number(e.ts)) ? Number(e.ts) : 0
            if (!t || now - t > healthGoodTtlMs) delete store.files[k]
        }
        markHealthDirty()
    }

    // host 层：只记「真连不上」的节点，且要连续几次才记
    const readHostDead = (host) => {
        if (!host) return false
        const e = healthStore().hosts[host]
        if (!e || typeof e !== 'object') return false
        const ts = Number(e.ts)
        if (!Number.isFinite(ts)) return false
        const age = Date.now() - ts
        if (age < 0 || age > hostDeadTtlMs) return false
        return Number(e.fails) >= hostDeadThreshold
    }

    const bumpHostFail = (host) => {
        if (!host) return
        const store = healthStore()
        const prev = store.hosts[host] && typeof store.hosts[host] === 'object' ? store.hosts[host] : {}
        const ts = Number(prev.ts)
        const fresh = Number.isFinite(ts) && Date.now() - ts < hostDeadTtlMs
        const fails = (fresh ? Number(prev.fails) || 0 : 0) + 1
        store.hosts[host] = { fails, ts: Date.now() }
        markHealthDirty()
    }

    const clearHostFail = (host) => {
        if (!host) return
        const store = healthStore()
        if (store.hosts[host]) { delete store.hosts[host]; markHealthDirty() }
    }

    // 正在探测的分片，避免重复发起
    const probing = new Set()
    let probeInFlight = 0
    const probeQueue = []

    const drainProbeQueue = () => {
        while (probeInFlight < healthProbeConcurrency && probeQueue.length) {
            const job = probeQueue.shift()
            probeInFlight++
            job().finally(() => {
                probeInFlight--
                drainProbeQueue()
            })
        }
    }

    // 只对这些路径的 URL 做健康探测。图片、头像、封面一律不碰——
    // 对图片发 Range 请求会拿回一个残缺响应，浏览器就拿它当坏图，整页变灰。
    const PROBE_URL_RE = /(?:\.m4s|\.mp4|\.flv|\.ts)(?:\?|$)/i

    // 探测一条分片。Range 只取一个字节，别把整段拉下来。
    // 关键：403/404 只算「这条分片在 CDN 上没有」，不算「节点挂了」。
    const probeMedia = (url) => {
        const host = hostOf(url)
        if (!host) return Promise.resolve(null)
        if (!PROBE_URL_RE.test(url)) return Promise.resolve(null)
        const key = fileKeyOf(url)
        if (probing.has(key)) return Promise.resolve(null)

        // 刚探过就别再探
        const known = readFileHealth(url)
        if (known && known.age < healthProbeGapMs) return Promise.resolve(known.state)

        probing.add(key)
        return new Promise((resolve) => {
            const done = (state, detail) => {
                probing.delete(key)
                if (state) writeFileHealth(url, state, detail)
                resolve(state)
            }
            const enqueue = () => {
                probeInFlight++
                let settled = false
                const finish = (state, detail) => {
                    if (settled) return
                    settled = true
                    probeInFlight--
                    drainProbeQueue()
                    done(state, detail)
                }
                // 兜底超时，别让请求永远挂着
                const timer = setTimeout(() => finish('dead', 'timeout'), 8000)
                try {
                    // 用原始的、没被 hook 的 XHR。走 hook 的话请求会被再次改写，
                    // 又会去探一次，直接成环。
                    const X = (typeof unsafeWindow !== 'undefined' && unsafeWindow.__CCB_ORIG_XHR__) || XMLHttpRequest
                    const xhr = new X()
                    xhr.open('GET', url, true)
                    try { xhr.setRequestHeader('Range', 'bytes=0-1') } catch (_) {}
                    xhr.onload = () => {
                        clearTimeout(timer)
                        const s = xhr.status
                        if (s === 200 || s === 206) { clearHostFail(host); finish('ok', 'ok') }
                        // CDN 通、但这个节点没这个文件：只回退这一条
                        else if (s === 403 || s === 404 || s === 410) finish('nofile', 'status ' + s)
                        // 5xx 与其它：当节点可疑，但单次不足以判死
                        else finish('dead', 'status ' + s)
                    }
                    xhr.onerror = () => { clearTimeout(timer); finish('dead', 'neterr') }
                    xhr.onabort = () => { clearTimeout(timer); finish(null, 'abort') }
                    xhr.ontimeout = () => { clearTimeout(timer); finish('dead', 'timeout') }
                    xhr.send()
                } catch (e) {
                    clearTimeout(timer)
                    finish('dead', String(e && e.message || e))
                }
            }
            if (probeInFlight < healthProbeConcurrency) enqueue()
            else probeQueue.push(() => new Promise((r) => { enqueue(); r() }))
        })
    }

    // 改写时用它决定要不要换。
    //   known ok     → 换
    //   known nofile → 不换（只是这个节点没这段分片，别的视频照样能换）
    //   known dead   → 不换
    //   host 真挂了  → 不换
    //   未知         → 先换，并挂一次后台探测
    let probeBudget = 300          // 本次页面生命周期内最多探这么多次
    let probeSinceReset = Date.now()
    const shouldReplaceUrl = (url) => {
        const host = hostOf(url)
        if (!host) return true

        // host 层：只有连续多次连不上才算真挂，绝不因为一个 404 就判死
        if (readHostDead(host)) return false

        const known = readFileHealth(url)
        if (known) {
            if (known.state === 'ok') return true
            return false   // nofile / dead 都回退这一条
        }

        if (PROBE_URL_RE.test(url)) {
            // 只对媒体分片探，且限量；图片和普通资源一律不碰
            const now = Date.now()
            if (now - probeSinceReset > 60000) { probeBudget = 300; probeSinceReset = now }
            if (probeBudget > 0) {
                probeBudget--
                try {
                    probeMedia(url).then((state) => {
                        // 连不上的才累加 host 失败计数；404/403 是「没这个文件」，
                        // 跟节点健康无关，一分都不加。
                        if (state === 'dead') bumpHostFail(host)
                    }).catch(() => {})
                } catch (_) {}
            }
        }
        return true
    }

    // ---------- 运行时回退：改写之后如果播不了，当场换回原地址重试 ----------
    // 前面那套探测是「事前」的：改写前先看这条分片以前行不行。
    // 但它是异步的，第一次遇到某个视频时永远来不及——那时还没探过。
    // 所以必须再加一层「事后」的：请求真的失败了，就地重发一次原地址。
    //
    // 记住原始地址的办法：改写时把「换之前」和「换之后」都在内存里对一下。
    // 换之前 = 当前 URL 换个 host 回来（B 站原域名要留着，但签名参数不能动）。
    // 更稳的是改写时直接登记：orig -> replaced。
    const rewritePairs = new Map()     // replaced -> orig
    const MAX_PAIRS = 2000

    const rememberPair = (orig, replaced) => {
        if (!orig || !replaced || orig === replaced) return
        rewritePairs.set(replaced, orig)
        if (rewritePairs.size > MAX_PAIRS) {
            // 简单淘汰：删最早的
            const first = rewritePairs.keys().next()
            if (!first.done) rewritePairs.delete(first.value)
        }
    }

    // 当前 URL 如果是被改写过的那条，给出原始地址
    const originalOf = (url) => {
        if (typeof url !== 'string') return ''
        const hit = rewritePairs.get(url)
        if (hit) return hit
        // 没登记过（比如页面里直接拼的）：按路径去撞
        const key = fileKeyOf(url)
        for (const [rep, orig] of rewritePairs) {
            if (fileKeyOf(rep) === key) return orig
        }
        return ''
    }

    // 失败判定：哪些算「这条 CDN 播不了，值得换回原地址重试」
    const isFallbackWorthy = (status) => {
        return status === 0 || status === 403 || status === 404 || status === 410
            || status === 502 || status === 503 || status === 504
    }

    // ---------- 下载速度计 ----------
    // 做法参考 realzza/bilibili-accelerator（MIT）的测速思路，但这里是精简版，
    // 只统计「最近这个窗口内真正在传输的时间」里的字节，不是拿总字节除以墙钟时间。
    // 原因：播放器是突发式下载——灌满缓冲就停，歇几秒再灌。按墙钟算会把一条
    // 很快的链路摊成很低的值，看起来像卡了，其实只是没在下载。
    //
    // 数据来自 XHR 的 loadend 事件里的 event.loaded（浏览器免费给的字节数），
    // 不需要额外的网络请求。fetch 那条路拿不到 body 大小，所以不计入。
    const SPEED_TICK_MS = 1000
    const SPEED_WINDOW_MS = 3000     // 活跃吞吐的滑动窗口
    const MIN_TRANSFER_MS = 8        // 短于 8ms 的读取多是缓存命中，别当带宽

    const speedState = {
        transfers: [],     // { start, end, bytes }
        mbps: 0,           // 当前显示值（缓动后）
        avgMbps: 0,        // 慢平均，空闲时回落到这儿
        peakMbps: 0,
        bufferSec: 0,
        sawBytes: false,
        lastTime: 0,
        playing: false,
        timer: null,
    }

    const nowMs = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()

    // 活跃吞吐：窗口内 (末字节数 - 首字节数) / (末时间 - 首时间)
    const activeThroughput = (transfers, now, windowMs) => {
        const recent = transfers.filter((t) => t.end > now - windowMs)
        if (!recent.length) return 0
        let bytes = 0
        let span = 0
        for (const t of recent) {
            bytes += t.bytes
            span += (t.end - t.start)
        }
        if (span <= 0) return 0
        return (bytes * 1000) / span     // bytes/s
    }

    const recordTransfer = (start, end, bytes) => {
        if (!(bytes > 0)) return
        speedState.sawBytes = true
        if (end - start >= MIN_TRANSFER_MS) {
            speedState.transfers.push({ start, end, bytes })
            if (speedState.transfers.length > 400) speedState.transfers.shift()
        }
    }

    const watchedVideo = () => document.querySelector('video')

    const tickSpeed = () => {
        const now = nowMs()
        const sample = activeThroughput(speedState.transfers, now, SPEED_WINDOW_MS)
        speedState.transfers = speedState.transfers.filter((t) => t.end > now - SPEED_WINDOW_MS)

        let playing = false
        try {
            const v = watchedVideo()
            if (v) {
                if (v.buffered && v.buffered.length) {
                    speedState.bufferSec = Math.max(0, v.buffered.end(v.buffered.length - 1) - v.currentTime)
                }
                playing = !v.paused && !v.ended && v.currentTime !== speedState.lastTime
                speedState.lastTime = v.currentTime
            }
        } catch (_) {}

        if (sample > 0) {
            speedState.avgMbps = speedState.avgMbps > 0
                ? speedState.avgMbps + (sample - speedState.avgMbps) * 0.25
                : sample
            speedState.mbps += (sample - speedState.mbps) * 0.45
            if (sample > speedState.peakMbps) speedState.peakMbps = sample
        } else if (playing) {
            // 缓冲灌满了、没有在传输：链路是闲的，不是慢，别掉到 0
            speedState.mbps += (speedState.avgMbps - speedState.mbps) * 0.05
        } else {
            speedState.mbps *= 0.8
            speedState.avgMbps *= 0.8
        }
        if (speedState.mbps < 1) speedState.mbps = 0
        speedState.playing = playing
    }

    const startSpeedMeter = () => {
        if (speedState.timer) return
        try { speedState.timer = setInterval(tickSpeed, SPEED_TICK_MS) } catch (_) {}
    }

    // 给状态条用的格式化：<1 MB/s 用 KB/s，别显示一串小数
    const formatSpeed = () => {
        const bps = speedState.mbps
        if (!(bps > 0)) return ''
        const mb = bps / (1024 * 1024)
        if (mb >= 1) return mb.toFixed(mb >= 100 ? 0 : 1) + ' MB/s'
        return Math.max(1, Math.round(bps / 1024)) + ' KB/s'
    }

    const formatBuffer = () => {
        const s = speedState.bufferSec
        if (!(s > 0)) return ''
        return s >= 10 ? Math.round(s) + 's' : s.toFixed(1) + 's'
    }

    const replaceMediaUrlCore = (s) => {
        let out = s
        if (s.startsWith('http://') || s.startsWith('https://')) out = s.replace(/^https?:\/\/.*?\//, getReplacement())
        else if (s.startsWith('//')) out = s.replace(/^\/\/.*?\//, getReplacement().replace(/^https?:/, ''))
        else if (/^[^/]+\//.test(s)) out = s.replace(/^[^/]+\//, `${getReplacementHost()}/`)
        // 登记 orig -> replaced，运行时回退靠它把地址换回去
        if (out !== s) { try { rememberPair(s, out) } catch (_) {} }
        return countRewrite(s, out)
    }

    const replaceMediaUrlUnchecked = (s) => {
        if (isIgnoredHost(s)) return s
        return replaceMediaUrlCore(s)
    }

    const replaceMediaUrl = (s) => {
        if (typeof s !== 'string') return s
        if (!shouldApplyReplacement()) return s
        if (!hasMediaDomain(s)) return s

        if (isIgnoredHost(s)) return s
        // 已知这条 CDN 主机播不出来，就别换，让原地址留着
        if (!shouldReplaceUrl(s)) return s
        return replaceMediaUrlCore(s)
    }

    const replaceMediaHostValueCore = (s) => {
        let out = s
        if (s.startsWith('http://') || s.startsWith('https://')) out = getReplacementNoSlash()
        else if (s.startsWith('//')) out = getReplacementNoSlash().replace(/^https?:/, '')
        else if (/^[^/]+$/.test(s)) out = getReplacementHost()
        return countRewrite(s, out)
    }

    const replaceMediaHostValueUnchecked = (s) => {
        if (isIgnoredHost(s)) return s
        return replaceMediaHostValueCore(s)
    }

    const replaceMediaHostValue = (s) => {
        if (typeof s !== 'string') return s
        if (!shouldApplyReplacement()) return s
        if (!hasMediaDomain(s)) return s

        if (isIgnoredHost(s)) return s
        return replaceMediaHostValueCore(s)
    }


    // ---------- 改写 playInfo：主 URL + backup_url 双轨 ----------
    // 原来 backup_url 只在强力模式下才改写，等于把播放器的备用路给掐了。
    // 现在改成：把原始地址保留在数组里，把换过的地址补进去（去重）。
    // 这样 B 站自己的容错还能走回原 CDN。
    const mergeBackupUrl = (arr) => {
        if (!Array.isArray(arr)) return
        for (let i = 0; i < arr.length; i++) {
            const s = arr[i]
            if (typeof s !== 'string') continue
            if (!hasMediaDomain(s)) continue
            if (!shouldReplaceUrl(s)) continue
            const replaced = replaceMediaUrlUnchecked(s)
            if (replaced === s) continue
            // 换过的放前面（优先走自定义 CDN），原来的留在后面当退路
            arr.splice(i, 1, replaced)
            // 原始地址若已不在列表里，补到末尾
            if (arr.indexOf(s) === -1) arr.push(s)
            i++
        }
    }

    const deepReplacePlayInfo = (obj) => {
        if (!obj || typeof obj !== 'object') return
        if (Array.isArray(obj)) {
            for (let i = 0; i < obj.length; i++) {
                const item = obj[i]
                if (typeof item === 'string') {
                    if (!hasMediaDomain(item)) continue
                    if (!shouldReplaceUrl(item)) continue
                    const out = replaceMediaUrlUnchecked(item)
                    if (out !== item) obj[i] = out
                } else {
                    deepReplacePlayInfo(item)
                }
            }
            return
        }
        for (const k in obj) {
            if (!Object.prototype.hasOwnProperty.call(obj, k)) continue
            const v = obj[k]
            if (typeof v === 'string') {
                if (!hasMediaDomain(v)) continue
                // baseUrl / base_url 不带签名参数，改了之后拼出来的地址一定 403。
                // 这两个字段多半还带着转义（http:\/\/），替换会破坏 JSON 结构。
                if (k === 'baseUrl' || k === 'base_url') continue
                if (!shouldReplaceUrl(v)) continue
                if (k === 'host') obj[k] = replaceMediaHostValueUnchecked(v)
                else obj[k] = replaceMediaUrlUnchecked(v)
            } else if (Array.isArray(v) && k === 'backup_url') {
                // 不再受强力模式限制，永远保留原地址并补一条换过的
                mergeBackupUrl(v)
            } else if (typeof v === 'object') {
                deepReplacePlayInfo(v)
            }
        }
    }

    const transformPlayUrlResponse = (playInfo) => {
        if (!shouldApplyReplacement()) return
        if (!playInfo || typeof playInfo !== 'object') return
        if (playInfo.code !== (void 0) && playInfo.code !== 0) return
        deepReplacePlayInfo(playInfo)
    }

    const transformLiveNeptune = (obj) => {
        if (!obj || typeof obj !== 'object') return
        if (!getReplacementHost()) return

        const playurl =
            (obj && obj.roomInitRes && obj.roomInitRes.data && obj.roomInitRes.data.playurl_info && obj.roomInitRes.data.playurl_info.playurl) ||
            (obj && obj.data && obj.data.playurl_info && obj.data.playurl_info.playurl) ||
            (obj && obj.result && obj.result.playurl_info && obj.result.playurl_info.playurl) ||
            (obj && obj.playurl_info && obj.playurl_info.playurl)
        if (!playurl || typeof playurl !== 'object') return

        const streams = playurl.stream
        if (!Array.isArray(streams)) return
        for (let si = 0; si < streams.length; si++) {
            const s = streams[si]
            const formats = s && s.format
            if (!Array.isArray(formats)) continue
            for (let fi = 0; fi < formats.length; fi++) {
                const f = formats[fi]
                const codecs = f && f.codec
                if (!Array.isArray(codecs)) continue
                for (let ci = 0; ci < codecs.length; ci++) {
                    const c = codecs[ci]
                    const infos = c && c.url_info
                    if (!Array.isArray(infos)) continue
                    for (let ii = 0; ii < infos.length; ii++) {
                        const info = infos[ii]
                        if (info && typeof info.host === 'string') info.host = replaceMediaHostValue(info.host)
                    }
                }
            }
        }
    }

    const replaceBilivideoInText = (text) => {
        if (!shouldApplyReplacement()) return text
        if (typeof text !== 'string') return text
        if (text.indexOf('bilivideo.') === -1
            && text.indexOf('acgvideo.') === -1
            && text.indexOf('edge.mountaintoys.cn') === -1
            && text.indexOf('akamaized.net') === -1
        ) return text
        const out = text.replace(/https?:\/\/[^"'\s]*?\.(?:(?:bilivideo|acgvideo)\.(?:com|cn)|edge\.mountaintoys\.cn|akamaized\.net)\//g, getReplacement())
        const host = getReplacementHost()
        if (!host) return out
        return out.replace(/\b[\w.-]+\.(?:(?:bilivideo|acgvideo)\.(?:com|cn)|edge\.mountaintoys\.cn|akamaized\.net)\b/g, host)
    }

    const installCcbWorkerRuntime = (cfg) => {
        const forceReplace = !!(cfg && cfg.forceReplace)
        const shouldApply = () => forceReplace
        const Replacement = (cfg && typeof cfg.replacement === 'string') ? cfg.replacement : ''
        const replacementHost = (cfg && typeof cfg.replacementHost === 'string') ? cfg.replacementHost : ''
        const getHost = () => replacementHost
        const IGNORE_HOST_RE = /^(?:bvc|data|pbp|api|api\w+)\./
        const HOST_EXTRACT_RE = /^(?:https?:)?\/\/([\w.-]+)|^([\w.-]+)(?:\/|$)/i
        function isIgnoredHost(s) {
            const m = HOST_EXTRACT_RE.exec(s)
            const host = m && (m[1] || m[2])
            return !!host && IGNORE_HOST_RE.test(host.toLowerCase())
        }
        const hasMedia = (s) => typeof s === 'string' && (
            s.indexOf('bilivideo.') !== -1
            || s.indexOf('acgvideo.') !== -1
            || s.indexOf('edge.mountaintoys.cn') !== -1
            || s.indexOf('akamaized.net') !== -1
        )

        const replaceUrl = (s) => {
            if (typeof s !== 'string') return s
            if (!shouldApply()) return s
            if (!hasMedia(s)) return s
            if (isIgnoredHost(s)) return s
            if (s.startsWith('http://') || s.startsWith('https://')) return s.replace(/^https?:\/\/.*?\//, Replacement)
            if (s.startsWith('//')) return s.replace(/^\/\/.*?\//, Replacement.replace(/^https?:/, ''))
            if (/^[^/]+\//.test(s)) return s.replace(/^[^/]+\//, `${getHost()}/`)
            return s
        }

        const Ofetch = self.fetch
        if (Ofetch) {
            self.fetch = (input, init) => {
                try {
                    const s = typeof input === 'string' ? input : (input && input.url)
                    if (typeof s === 'string') {
                        const r = replaceUrl(s)
                        if (r !== s) {
                            if (typeof input === 'string') input = r
                            else {
                                const Req = self.Request || Request
                                if (Req) input = new Req(r, input)
                            }
                        }
                    }
                } catch (_) {}
                return Ofetch(input, init)
            }
        }

        if (self.XMLHttpRequest) {
            const OX = self.XMLHttpRequest
            class X extends OX {
                open(...args) {
                    try {
                        if (typeof args[1] === 'string') args[1] = replaceUrl(args[1])
                    } catch (_) {}
                    return super.open(...args)
                }
            }
            self.XMLHttpRequest = X
        }
    }

    const buildWorkerPrelude = () => {
        const contextKey = getContextKey()
        if (workerPreludeCache && workerPreludeContextKey === contextKey) return workerPreludeCache

        const cfg = {
            forceReplace: shouldApplyReplacement(),
            replacement: getReplacement(),
            replacementHost: getReplacementHost(),
        }
        const runtime = `(${installCcbWorkerRuntime.toString()})(${JSON.stringify(cfg)});`
        workerPreludeContextKey = contextKey
        workerPreludeCache = `(() => {\n` +
            `  if (self.__CCB_WORKER_PRELUDE__) return;\n` +
            `  self.__CCB_WORKER_PRELUDE__ = true;\n` +
            `  try { ${runtime} } catch (_) {}\n` +
            `})();\n`
        return workerPreludeCache
    }

    const xhrMemoUnset = {}

    const interceptNetResponse = (theWindow => {
        const interceptors = []
        const register = (handler) => interceptors.push(handler)

        const handle = (response, url, meta) => interceptors.reduce((modified, h) => {
            const ret = h(modified, url, meta)
            return ret ? ret : modified
        }, response)

        const hookWindow = (w) => {
            try {
                if (!w || !w.XMLHttpRequest || !w.fetch) return false
                const hooked = w.__CCB_NET_HOOKED__
                if (hooked && hooked.xhr === w.XMLHttpRequest && hooked.fetch === w.fetch) return true

                const OX = w.XMLHttpRequest
                class XHR extends OX {
                    open(...args) {
                        this._ccbIntercept = false
                        this._ccbResponseMemo = xhrMemoUnset
                        this._ccbResponseTextMemo = xhrMemoUnset
                        this._ccbFallbackTried = false
                        this._ccbSentUrl = ''
                        this._ccbOrigUrl = ''
                        try {
                            if (typeof args[1] === 'string') {
                                const before = args[1]
                                const after = replaceMediaUrl(before)
                                if (after !== before) {
                                    this._ccbOrigUrl = before
                                    args[1] = after
                                }
                                this._ccbSentUrl = args[1]
                            }
                            this._ccbIntercept = !!handle(null, args[1], { type: 'xhr', xhr: this })
                        } catch (_) {}
                        return super.open(...args)
                    }
                    // 运行时回退：换过地址的媒体分片如果播不出来，就地用原地址重发一次。
                    // 只做一次，防死循环；只对媒体分片做，别碰接口请求。
                    send(body) {
                        try {
                            const sent = this._ccbSentUrl
                            if (this._ccbOrigUrl && typeof sent === 'string' && PROBE_URL_RE.test(sent)) {
                                this.addEventListener('loadend', () => {
                                    if (this._ccbFallbackTried) return
                                    if (this.readyState !== 4) return
                                    if (!isFallbackWorthy(this.status)) return
                                    this._ccbFallbackTried = true
                                    try { this._ccbRetry(sent, body) } catch (_) {}
                                }, { once: true })
                            }
                        } catch (_) {}
                        // 速度计：媒体分片用 loadend 里的 loaded 记字节数，
                        // 这是浏览器免费给的，不用额外请求。只在成功时才计。
                        try {
                            const su = this._ccbSentUrl
                            if (typeof su === 'string' && PROBE_URL_RE.test(su)) {
                                const t0 = nowMs()
                                this.addEventListener('loadend', (ev) => {
                                    try {
                                        if (this.status < 200 || this.status >= 300) return
                                        const bytes = ev && typeof ev.loaded === 'number' ? ev.loaded : 0
                                        if (bytes > 0) recordTransfer(t0, nowMs(), bytes)
                                    } catch (_) {}
                                }, { once: true })
                            }
                        } catch (_) {}
                        return super.send(body)
                    }
                    // 用原始地址重发，把结果灌回本实例
                    _ccbRetry(sentUrl, body) {
                        const orig = this._ccbOrigUrl
                        const self = this
                        // 记一笔：这条分片在这个节点上没有，以后别再换它
                        try { writeFileHealth(sentUrl, 'nofile', 'runtime ' + self.status) } catch (_) {}
                        try {
                            const r = new OX()
                            r.open('GET', orig, true)
                            try { r.responseType = self.responseType } catch (_) {}
                            try {
                                for (const h of (self._ccbReqHeaders || [])) r.setRequestHeader(h[0], h[1])
                            } catch (_) {}
                            r.onload = () => {
                                try {
                                    Object.defineProperty(self, 'status', { get: () => r.status, configurable: true })
                                    Object.defineProperty(self, 'statusText', { get: () => r.statusText, configurable: true })
                                    Object.defineProperty(self, 'responseURL', { get: () => r.responseURL || orig, configurable: true })
                                    Object.defineProperty(self, 'response', { get: () => r.response, configurable: true })
                                    Object.defineProperty(self, 'responseText', { get: () => r.responseText, configurable: true })
                                } catch (_) {}
                                try { self.dispatchEvent(new Event('load')) } catch (_) {}
                                try { self.dispatchEvent(new Event('loadend')) } catch (_) {}
                            }
                            r.onerror = () => {
                                try { self.dispatchEvent(new Event('error')) } catch (_) {}
                                try { self.dispatchEvent(new Event('loadend')) } catch (_) {}
                            }
                            r.send(body || null)
                        } catch (_) {
                            try { self.dispatchEvent(new Event('error')) } catch (_) {}
                        }
                    }
                    setRequestHeader(name, value) {
                        try { (this._ccbReqHeaders || (this._ccbReqHeaders = [])).push([name, value]) } catch (_) {}
                        return super.setRequestHeader(name, value)
                    }
                    get responseText() {
                        if (!this._ccbIntercept || this.readyState !== this.DONE) return super.responseText
                        if (this._ccbResponseTextMemo !== xhrMemoUnset) return this._ccbResponseTextMemo
                        const value = handle(super.responseText, this.responseURL, { type: 'xhr', xhr: this })
                        this._ccbResponseTextMemo = value
                        return value
                    }
                    get response() {
                        if (!this._ccbIntercept || this.readyState !== this.DONE) return super.response
                        // responseType 为 '' 或 'text' 时 response 就是 responseText,复用同一份缓存避免重复处理
                        const rt = this.responseType
                        if (rt === '' || rt === 'text') return this.responseText
                        if (this._ccbResponseMemo !== xhrMemoUnset) return this._ccbResponseMemo
                        const value = handle(super.response, this.responseURL, { type: 'xhr', xhr: this })
                        this._ccbResponseMemo = value
                        return value
                    }
                }
                w.XMLHttpRequest = XHR

                const Ofetch = w.fetch
                w.fetch = (input, init) => {
                    const s0 = typeof input === 'string' ? input : (input && input.url)
                    let origUrl = ''
                    if (typeof s0 === 'string') {
                        const r = replaceMediaUrl(s0)
                        if (r !== s0) {
                            if (PROBE_URL_RE.test(s0)) origUrl = s0
                            if (typeof input === 'string') input = r
                            else input = new (w.Request || Request)(r, input)
                        }
                    }

                    const s = typeof input === 'string' ? input : (input && input.url)
                    const shouldIntercept = handle(null, s, { type: 'fetch', input, init })

                    // 用原地址重发一次
                    const retryOriginal = () => {
                        try {
                            const ri = (typeof input === 'string')
                                ? origUrl
                                : new (w.Request || Request)(origUrl, input)
                            return Ofetch(ri, init)
                        } catch (_) {
                            return Ofetch(origUrl, init)
                        }
                    }

                    const proceed = () => {
                        if (!shouldIntercept) return Ofetch(input, init)
                        return Ofetch(input, init).then(resp => {
                            // 老引擎没有 Response.body 属性,不能把"属性缺失"当成"空响应体"
                            if (('body' in resp && !resp.body) || resp.status === 204 || resp.status === 205 || resp.status === 304) return resp
                            return resp.text().then(text => {
                                let out = text
                                try {
                                    out = handle(text, s, { type: 'fetch', input, init, response: resp })
                                } catch (e) {
                                    logger('处理响应失败:', e)
                                }
                                // 重建响应会让原来的 content-length 失真,url/redirected 也会丢失,尽量补回
                                let headers = resp.headers
                                try { headers = new (w.Headers || Headers)(resp.headers); headers.delete('content-length') } catch (_) {}
                                const next = new (w.Response || Response)(out, { status: resp.status, statusText: resp.statusText, headers })
                                try {
                                    Object.defineProperty(next, 'url', { value: resp.url, configurable: true })
                                    Object.defineProperty(next, 'redirected', { value: resp.redirected, configurable: true })
                                } catch (_) {}
                                return next
                            })
                        })
                    }

                    // 运行时回退（fetch 版）。
                    // B 站播放器现在大量走 fetch，只在 XHR 上做回退根本覆盖不到，
                    // 所以这里必须同样处理：状态码不对 or 网络错，就用原地址重发一次。
                    if (!origUrl) return proceed()
                    return proceed().then((resp) => {
                        if (!resp || !isFallbackWorthy(resp.status)) return resp
                        try { writeFileHealth(s, 'nofile', 'fetch ' + resp.status) } catch (_) {}
                        return retryOriginal().catch(() => resp)
                    }, () => {
                        try { writeFileHealth(s, 'nofile', 'fetch neterr') } catch (_) {}
                        return retryOriginal()
                    })
                }

                try {
                    const bHooked = w.__CCB_BLOB_HOOKED__
                    if (w.Blob && (!bHooked || bHooked !== w.Blob)) {
                        const OBlob = w.Blob
                        w.Blob = function (parts, options) {
                            if (!shouldInstallWorkerHooks()) return new OBlob(parts, options)
                            const type = options && options.type ? String(options.type) : ''
                            const looksJs = /javascript/i.test(type)
                                || (Array.isArray(parts) && parts.some(p => typeof p === 'string' && /importScripts|WorkerGlobalScope|bili/i.test(p)))
                            if (looksJs) {
                                const injected = [buildWorkerPrelude(), ...(Array.isArray(parts) ? parts : [parts])]
                                return new OBlob(injected, options)
                            }

                            return new OBlob(parts, options)
                        }
                        w.__CCB_BLOB_HOOKED__ = w.Blob
                    }
                } catch (_) {}

                try {
                    const wHooked = w.__CCB_WORKER_WRAPPED__
                    if (w.Worker && (!wHooked || wHooked !== w.Worker)) {
                        const OWorker = w.Worker
                        w.Worker = function (scriptURL, options) {
                            try {
                                if (!shouldInstallWorkerHooks()) return new OWorker(scriptURL, options)
                                const raw = (typeof scriptURL === 'string') ? scriptURL : String(scriptURL)
                                if (raw.startsWith('blob:') || raw.startsWith('data:')) return new OWorker(scriptURL, options)
                                const isModule = options && options.type === 'module'
                                const wrapperCode = isModule
                                    ? `${buildWorkerPrelude()}\nimport ${JSON.stringify(raw)};\n`
                                    : `${buildWorkerPrelude()}\nimportScripts(${JSON.stringify(raw)});\n`
                                const blob = new w.Blob([wrapperCode], { type: 'application/javascript' })
                                const url = w.URL.createObjectURL(blob)
                                return new OWorker(url, options)
                            } catch (_) {
                                return new OWorker(scriptURL, options)
                            }
                        }
                        w.__CCB_WORKER_WRAPPED__ = w.Worker
                    }
                } catch (_) {}

                w.__CCB_NET_HOOKED__ = { xhr: w.XMLHttpRequest, fetch: w.fetch }
                // 留一份原始 XHR，探针要用。绝不能让它走 hook，否则
                // 探测 → 改写 → 再探测 会成环，还会给图片加 Range 头把图弄灰。
                try {
                    if (!w.__CCB_ORIG_XHR__) w.__CCB_ORIG_XHR__ = OX
                } catch (_) {}
                return true
            } catch (_) {
                return false
            }
        }

        hookWindow(theWindow)
        register._hookWindow = hookWindow
        return register
    })(unsafeWindow)

    const PLAYURL_PATH_RE = /(?:\/x\/player\/wbi\/playurl|\/x\/player\/playurl|\/pgc\/player\/web\/playurl|\/pgc\/player\/web\/v2\/playurl|\/pgc\/player\/api\/playurl|\/pugv\/player\/web\/playurl|\/ogv\/player\/playview)/

    interceptNetResponse((response, url) => {
        if (!isCcbEnabled()) return
        const u = typeof url === 'string' ? url : (url && url.url) || String(url)
        if (!PLAYURL_PATH_RE.test(u)) return
        if (response === null) return true

        try {
            if (typeof response === 'string') {
                const obj = JSON.parse(response)
                transformPlayUrlResponse(obj)
                return JSON.stringify(obj)
            }
            if (response && typeof response === 'object') {
                transformPlayUrlResponse(response)
                return response
            }
        } catch (e) {
            logger('处理 playurl 失败:', e)
        }
    })

    interceptNetResponse((response, url) => {
        if (!isCcbEnabled()) return
        const config = getCcbConfig()
        if (!config.liveMode) return
        const raw = typeof url === 'string' ? url : (url && url.url) || ''
        let u
        try { u = new URL(raw || String(url), location.href) } catch (_) { return }
        const p = u.pathname || ''
        if (!(/\/xlive\/web-room\/v\d+\/index\/getRoomPlayInfo\/?$/.test(p) || /\/room\/v1\/Room\/playUrl\/?$/.test(p))) return
        if (response === null) return true
        if (!isLiveRoomPage()) return
        try {
            const obj = typeof response === 'string' ? JSON.parse(response) : response
            transformLiveNeptune(obj)
            return (typeof response === 'string') ? JSON.stringify(obj) : obj
        } catch (e) {
            logger('处理直播 playurl 失败:', e)
        }
    })

    interceptNetResponse((response, url) => {
        if (!isCcbEnabled()) return
        const config = getCcbConfig()
        if (!config.liveMode) return
        const u = typeof url === 'string' ? url : (url && url.url) || String(url)
        if (!u.includes('/xlive/play-gateway/master/url')) return
        if (response === null) return true
        return replaceBilivideoInText(response)
    })

    const installLiveBootstrapHooks = () => {
        if (!getLiveMode() || !isLiveRoomPage() || !isCcbEnabled()) return
        const seen = new WeakSet()
        const tryRewrite = (obj) => {
            if (!obj || typeof obj !== 'object') return
            if (seen.has(obj)) return
            seen.add(obj)
            transformLiveNeptune(obj)
        }
        try {
            const propName = '__NEPTUNE_IS_MY_WAIFU__'
            let internal = unsafeWindow[propName]
            if (internal && typeof internal === 'object') tryRewrite(internal)
            Object.defineProperty(unsafeWindow, propName, {
                configurable: true,
                get: () => internal,
                set: (v) => {
                    internal = v
                    if (v && typeof v === 'object') tryRewrite(v)
                }
            })
        } catch (e) {
            logger('直播首播 Hook 安装失败:', String(e))
        }
    }

    installLiveBootstrapHooks()

    const watchGlobal = (name, handler) => {
        try {
            if (unsafeWindow[name] && typeof unsafeWindow[name] === 'object') handler(unsafeWindow[name])
            let internal = unsafeWindow[name]
            Object.defineProperty(unsafeWindow, name, {
                configurable: true,
                get: () => internal,
                set: (v) => {
                    internal = v
                    if (v && typeof v === 'object') handler(v)
                }
            })
        } catch (_) {}
    }

    watchGlobal('__playinfo__', (obj) => {
        if (!isCcbEnabled()) return
        try { transformPlayUrlResponse(obj) } catch (_) {}
    })
    watchGlobal('__INITIAL_STATE__', (obj) => {
        if (!isCcbEnabled()) return
        try { transformPlayUrlResponse(obj) } catch (_) {}
    })

    const createButton = (text, primary, second) => {
        const btn = document.createElement('button')
        btn.textContent = text
        btn.style.cssText = [
            'border:0',
            'border-radius:8px',
            'padding:8px 10px',
            'cursor:pointer',
            'color:#fff',
            `background:${primary ? '#2b74ff' : (second ? '#1bc543ff' : '#444')}`,
        ].join(';')
        return btn
    }

    let regionList = [manualRegionName]
    let cdnDataCache = null

    // CDN 数据必须是 { 地区: 节点数组 },任一地区值不是数组就整体作废
    const isCdnData = (data) => !!data
        && typeof data === 'object'
        && !Array.isArray(data)
        && Object.values(data).every(Array.isArray)

    const readStoredEntry = (key, isData) => {
        let entry
        try {
            entry = GM_getValue(key, null)
            if (typeof entry === 'string') entry = JSON.parse(entry)
        } catch (_) {
            return null
        }
        const ok = entry
            && typeof entry === 'object'
            && !Array.isArray(entry)
            && Number.isFinite(entry.fetchedAt)
            && isData(entry.data)
        return ok ? entry : null
    }

    const getStoredDataCache = () => ({
        region: readStoredEntry(regionCacheStored, data => Array.isArray(data) && data.every(v => typeof v === 'string')),
        cdn: readStoredEntry(cdnCacheStored, isCdnData),
    })

    const getRegionOptions = (regions) => [manualRegionName, ...regions.filter(v => v && v !== manualRegionName && v !== '编辑')]

    const loadDataCache = () => {
        const dataCache = getStoredDataCache()
        regionList = dataCache.region ? getRegionOptions(dataCache.region.data) : [manualRegionName]
        cdnDataCache = dataCache.cdn ? dataCache.cdn.data : null
        return dataCache
    }

    const storeRegionData = (data) => {
        GM_setValue(regionCacheStored, { data, fetchedAt: Date.now() })
    }

    const storeCdnData = (data) => {
        GM_setValue(cdnCacheStored, { data, fetchedAt: Date.now() })
    }

    const requestText = (url) => new Promise((resolve, reject) => {
        const fetchFallback = () => fetch(url).then(r => r.text()).then(resolve, reject)
        try {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    onload: (res) => {
                        const ok = res && typeof res.status === 'number' ? (res.status >= 200 && res.status < 300) : true
                        if (!ok) fetchFallback()
                        else resolve(res.responseText || '')
                    },
                    onerror: fetchFallback,
                    ontimeout: fetchFallback,
                })
                return
            }
        } catch (_) {}
        fetchFallback()
    })

    const requestJson = async (url) => JSON.parse(await requestText(url))

    // 数据源：优先用自己的 Pages，失败再退回上游原作者的。
    // 原因：fork 刚建的时候 Pages 还没部署过，api/ 下是空的；上游那份是原作者
    // 每周维护的，一直在。所以不能只认一个地址，否则首次装上去面板会是一片空白。
    const upstreamApi = 'https://kanda-akihito-kun.github.io/ccb/api'
    const apiFallbacks = (u) => {
        // 传入的已经是完整 URL，把它换成上游同一路径的那份
        if (typeof u !== 'string') return []
        if (u.indexOf(api) !== 0) return []
        const rest = u.slice(api.length)
        return [u, upstreamApi + rest]
    }
    const requestJsonWithFallback = async (url) => {
        const urls = apiFallbacks(url)
        let lastErr = null
        for (const u of urls) {
            try {
                const txt = await requestText(u)
                if (!txt || !txt.trim()) throw new Error('empty response')
                return JSON.parse(txt)
            } catch (e) {
                lastErr = e
                if (u !== urls[urls.length - 1]) logger('数据源失败，换下一个:', u, String(e && e.message || e))
            }
        }
        throw lastErr || new Error('no data source available')
    }

    const appendOption = (parent, value) => {
        const opt = document.createElement('option')
        opt.value = value
        opt.textContent = value
        parent.appendChild(opt)
    }

    // 优先恢复已保存的选择,其次沿用当前选中项,都不在列表里时显式回落,不依赖浏览器的隐式首项
    const applySelectValue = (selectEl, values, preferred, current, fallback) => {
        if (!values.length) return
        if (values.includes(preferred)) selectEl.value = preferred
        else if (values.includes(current)) selectEl.value = current
        else selectEl.value = values.includes(fallback) ? fallback : values[0]
    }

    const renderRegionOptions = (selectEl, regions, preferred) => {
        const current = selectEl.value
        selectEl.textContent = ''
        for (const v of regions) appendOption(selectEl, v)
        applySelectValue(selectEl, regions, preferred, current)
    }

    const CDN_NODE_RE = /^cn-([a-z0-9]+)-([a-z0-9]+)-/
    // 只有这三个是运营商缩写,其余 token 原样展示
    const ispLabelMap = { cm: '移动', ct: '电信', cu: '联通' }

    // 仅用于下拉框展示分组,不改变节点列表本身
    const groupCdnNodes = (list) => {
        const groups = []
        const byLabel = new Map()
        const ungrouped = []
        for (const node of list) {
            const m = typeof node === 'string' ? CDN_NODE_RE.exec(node) : null
            if (!m) {
                ungrouped.push(node)
                continue
            }
            const label = `${m[1]} · ${ispLabelMap[m[2]] || m[2]}`
            let group = byLabel.get(label)
            if (!group) {
                group = { label, nodes: [] }
                byLabel.set(label, group)
                groups.push(group)
            }
            group.nodes.push(node)
        }
        // 未分组项含列表首项(使用默认源)时置顶,否则置尾
        if (ungrouped.length) {
            const bucket = { label: null, nodes: ungrouped }
            if (ungrouped[0] === list[0]) groups.unshift(bucket)
            else groups.push(bucket)
        }
        return groups
    }

    const renderNodeOptions = (selectEl, nodes, preferred) => {
        const current = selectEl.value
        selectEl.textContent = ''
        for (const group of groupCdnNodes(nodes)) {
            if (!group.label) {
                for (const v of group.nodes) appendOption(selectEl, v)
                continue
            }
            const optgroup = document.createElement('optgroup')
            optgroup.label = group.label
            for (const v of group.nodes) appendOption(optgroup, v)
            selectEl.appendChild(optgroup)
        }
        applySelectValue(selectEl, nodes, preferred, current, defaultCdnNode)
    }

    // onSuccess 放在 try 外,避免重绘异常被当成请求失败吞掉
    const getRegionList = async (onSuccess) => {
        let ok = false
        try {
            const data = await requestJsonWithFallback(`${api}/region.json`)
            if (!Array.isArray(data)) return
            const regions = data.filter(v => typeof v === 'string')
            regionList = getRegionOptions(regions)
            storeRegionData(regions)
            ok = true
        } catch (_) {}
        if (ok && onSuccess) onSuccess()
    }

    const getCdnData = async (onSuccess) => {
        let ok = false
        try {
            const data = await requestJsonWithFallback(`${api}/cdn.json`)
            if (!isCdnData(data)) throw new TypeError('无效 CDN 数据')
            cdnDataCache = data
            storeCdnData(data)
            ok = true
        } catch (_) {
            if (!cdnDataCache) cdnDataCache = {}
        }
        if (ok && onSuccess) onSuccess()
    }

    const getCdnListByRegion = (region) => {
        if (region === manualRegionName || region === '编辑') return [defaultCdnNode]
        const data = cdnDataCache || {}
        const regionData = Array.isArray(data[region]) ? data[region].filter(v => typeof v === 'string') : []
        return [defaultCdnNode, ...regionData]
    }

    // 首次打开需要等待网络,期间再次触发菜单会重复插入面板,用标记挡住并发调用
    let panelOpening = false
    // 请求可能一直不回调,等待设上限,超时后先渲染,迟到的响应仍由后台重绘补上
    const panelDataWaitMs = 8000

    const openPanel = async () => {
        const existing = document.querySelector('#ccb-settings-panel')
        if (existing) {
            existing.remove()
            return
        }
        if (panelOpening) return
        panelOpening = true

        let root = null
        const panelControls = []
        try {
            const dataCache = loadDataCache()
            const isPanelOpen = () => root && root.isConnected
            const rerenderRegions = () => {
                if (!isPanelOpen()) return
                for (const controls of panelControls) controls.renderRegions()
            }
            const rerenderNodes = () => {
                if (!isPanelOpen()) return
                for (const controls of panelControls) controls.renderNodes()
            }
            const regionRequest = getRegionList(rerenderRegions)
            const cdnRequest = getCdnData(rerenderNodes)
            // 只等待本地没有存档的资源,已有存档的先渲染再后台刷新
            const pending = []
            if (!dataCache.region) pending.push(regionRequest)
            if (!dataCache.cdn) pending.push(cdnRequest)
            if (pending.length) await Promise.race([
                Promise.all(pending),
                new Promise(resolve => setTimeout(resolve, panelDataWaitMs)),
            ])
        } finally {
            panelOpening = false
        }

        root = document.createElement('div')
        root.id = 'ccb-settings-panel'
        root.style.cssText = [
            'position:fixed',
            'z-index:2147483647',
            'right:18px',
            'top:18px',
            'width:360px',
            'max-width:calc(100vw - 36px)',
            'max-height:calc(100vh - 36px)',
            'overflow:auto',
            'background:rgba(20,20,20,.96)',
            'border:1px solid #333',
            'border-radius:10px',
            'box-shadow:0 8px 24px rgba(0,0,0,.35)',
            'color:#fff',
            'font-size:12px',
            'font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,"PingFang SC","Microsoft YaHei",sans-serif',
        ].join(';')

        const header = document.createElement('div')
        header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-bottom:1px solid #2f2f2f'
        const title = document.createElement('div')
        title.textContent = 'CCB 设置'
        title.style.cssText = 'font-weight:700;font-size:13px'
        const closeBtn = createButton('关闭', false, false)
        closeBtn.addEventListener('click', () => { try { root.remove() } catch (_) {} })
        header.appendChild(title)
        header.appendChild(closeBtn)
        root.appendChild(header)

        const body = document.createElement('div')
        body.style.cssText = 'padding:12px'
        root.appendChild(body)

        const mkRow = (labelText) => {
            const row = document.createElement('div')
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin:10px 0'
            const label = document.createElement('div')
            label.textContent = labelText
            label.style.cssText = 'color:#bbb'
            row.appendChild(label)
            return { row, label }
        }

        const mkSectionTitle = (text) => {
            const t = document.createElement('div')
            t.textContent = text
            t.style.cssText = 'font-weight:700;font-size:12px;margin:2px 0 8px;color:#e5e5e5'
            return t
        }

        const mkSectionBox = () => {
            const box = document.createElement('div')
            box.style.cssText = 'border:1px solid #2f2f2f;border-radius:10px;padding:10px;margin:10px 0;background:rgba(0,0,0,.12)'
            return box
        }

        const mkSelect = (options, value, renderOptions) => {
            const sel = document.createElement('select')
            sel.style.cssText = 'flex:1;background:#111;color:#fff;border:1px solid #333;border-radius:8px;padding:8px'
            renderOptions(sel, options, value)
            return sel
        }

        const mkInput = (value) => {
            const inp = document.createElement('input')
            inp.type = 'text'
            inp.placeholder = '输入节点域名或URL'
            inp.style.cssText = 'flex:1;background:#111;color:#fff;border:1px solid #333;border-radius:8px;padding:8px;outline:none'
            inp.value = value || ''
            return inp
        }

        const mountRegionAndNode = (ctx, hostBox) => {
            const region = getRegion(ctx)
            let nodeValue = getTargetCdnNode(ctx)
            let nodeSelect = null
            let nodeInput = null

            const { row: regionRow } = mkRow('地区')
            const regionSelect = mkSelect(regionList, region, renderRegionOptions)
            regionRow.appendChild(regionSelect)
            hostBox.appendChild(regionRow)

            const { row: nodeRow } = mkRow('节点')
            hostBox.appendChild(nodeRow)

            const clearRowControl = () => {
                if (nodeSelect) nodeValue = nodeSelect.value
                while (nodeRow.childNodes.length > 1) nodeRow.removeChild(nodeRow.lastChild)
                nodeSelect = null
                nodeInput = null
            }

            // 已保存的节点不在列表里时补进选项,保证显示与存储一致(不写入存储)
            const withStoredNode = (list, stored) => (stored && typeof stored === 'string' && !list.includes(stored))
                ? [...list, stored]
                : list

            // persist 仅在用户操作时为 true,后台刷新重绘不写入存储
            const renderNodeControl = (regionValue, persist) => {
                const stored = getTargetCdnNode(ctx)
                if (regionValue === manualRegionName) {
                    if (nodeInput) return
                    clearRowControl()
                    const inp = mkInput(stored === defaultCdnNode ? '' : stored)
                    nodeInput = inp
                    nodeRow.appendChild(inp)
                    inp.addEventListener('input', () => {
                        const v = inp.value.trim()
                        nodeValue = v ? v : defaultCdnNode
                        setTargetCdnNode(ctx, nodeValue)
                    })
                    return
                }

                const list = getCdnListByRegion(regionValue)
                // 用户切换地区时按列表回落并写入,其余场景只如实展示已保存的节点
                const options = persist ? list : withStoredNode(list, stored)
                if (nodeSelect) {
                    renderNodeOptions(nodeSelect, options, stored)
                    nodeValue = nodeSelect.value
                    if (persist) setTargetCdnNode(ctx, nodeValue)
                    return
                }
                clearRowControl()
                const sel = mkSelect(options, options.includes(stored) ? stored : defaultCdnNode, renderNodeOptions)
                nodeSelect = sel
                nodeValue = sel.value
                nodeRow.appendChild(sel)
                sel.addEventListener('change', () => {
                    nodeValue = sel.value
                    setTargetCdnNode(ctx, nodeValue)
                })
                if (persist) setTargetCdnNode(ctx, nodeValue)
            }

            renderNodeControl(regionSelect.value, false)
            regionSelect.addEventListener('change', () => {
                const next = regionSelect.value
                setRegion(ctx, next)
                renderNodeControl(next, true)
            })
            panelControls.push({
                renderRegions: () => {
                    renderRegionOptions(regionSelect, regionList, getRegion(ctx))
                    renderNodeControl(regionSelect.value, false)
                },
                renderNodes: () => { renderNodeControl(regionSelect.value, false) },
            })
        }

        const stats = readAggregateStats()
        const statsLine = document.createElement('div')
        statsLine.style.cssText = 'color:#9c9;margin:0 0 8px'
        statsLine.textContent = stats.host
            ? `已改写 ${stats.count} 个媒体请求 → ${stats.host}`
            : `已改写 ${stats.count} 个媒体请求`
        body.appendChild(statsLine)

        const mainBox = mkSectionBox()
        mainBox.appendChild(mkSectionTitle('视频 | 课堂 | 番剧(需特殊设置)'))
        body.appendChild(mainBox)
        mountRegionAndNode('main', mainBox)

        const liveBox = mkSectionBox()
        liveBox.appendChild(mkSectionTitle('直播'))
        body.appendChild(liveBox)
        mountRegionAndNode('live', liveBox)

        const diagnosticsBox = mkSectionBox()
        diagnosticsBox.appendChild(mkSectionTitle('测速'))
        body.appendChild(diagnosticsBox)
        mountRegionAndNode('diagnostics', diagnosticsBox)

        const actions = document.createElement('div')
        actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px'
        const powerBtn = createButton(getPowerMode() ? '强力替换模式：ON' : '强力替换模式：OFF', true, false)
        powerBtn.addEventListener('click', () => {
            const next = !getPowerMode()
            GM_setValue(powerModeStored, next)
            invalidateCcbCaches()
            powerBtn.textContent = next ? '强力替换模式：ON' : '强力替换模式：OFF'
        })
        const liveBtn = createButton(getLiveMode() ? '适用直播和番剧：ON' : '适用直播和番剧：OFF', true, false)
        liveBtn.addEventListener('click', () => {
            const next = !getLiveMode()
            GM_setValue(liveModeStored, next)
            invalidateCcbCaches()
            liveBtn.textContent = next ? '适用直播和番剧：ON' : '适用直播和番剧：OFF'
        })
        const applyBtn = createButton('应用并刷新', false, true)
        applyBtn.addEventListener('click', () => { location.reload() })
        actions.appendChild(powerBtn)
        actions.appendChild(liveBtn)
        actions.appendChild(applyBtn)
        body.appendChild(actions)

        document.documentElement.appendChild(root)
    }

    // ---------- 视频页状态条：显示当前实际用的是设定值还是回退 ----------
    // 数据来源就是上面那张健康表 + 改写计数：
    //   设定值 = 配的那个 CDN 主机当前被判为可用（或还没探过）
    //   回退   = 那个主机被判为坏，改写时被跳过，实际走的是 B 站原地址
    const statusBarId = 'ccb-cdn-status'
    // 1 秒一次：速度数字每跳一次都是 5 秒前的陈旧值会很难看，跟测速计时器对齐
    const statusRefreshMs = 1000

    // 状态条要能分清三种情况，别一律说「回退」：
    //   设定值   —— 当前分片走的是你配的 CDN，探过且可用
    //   未探测   —— 走设定的 CDN，还没验
    //   部分回退 —— CDN 通，但这段分片那个节点上没有（403/404），只这一条退回原地址
    //   回退     —— 节点连不上/连续失败，整体退回
    const describeHealth = (host) => {
        if (!host) return { level: 'off', text: '未启用' }
        const store = healthStore()
        const hostEntry = store.hosts[host]
        const hostTs = hostEntry && Number.isFinite(Number(hostEntry.ts)) ? Number(hostEntry.ts) : 0
        const hostAge = hostTs ? Math.max(0, Math.round((Date.now() - hostTs) / 1000)) : -1

        if (readHostDead(host)) {
            return {
                level: 'bad',
                text: `回退 · ${host} 连不上（连续 ${Number(hostEntry.fails) || 0} 次），已整体退回 B 站原地址${hostAge >= 0 ? `（${hostAge}s 前）` : ''}`,
            }
        }

        // 统计这份页面里已经探过的分片
        let ok = 0, nofile = 0
        const now = Date.now()
        for (const k in store.files) {
            const e = store.files[k]
            if (!e || k.indexOf(host) !== 0) continue
            const ts = Number(e.ts)
            if (!Number.isFinite(ts) || now - ts > healthGoodTtlMs) continue
            if (e.state === 'ok') ok++
            else if (e.state === 'nofile') nofile++
        }

        if (ok === 0 && nofile === 0) {
            return { level: 'unknown', text: `设定值 · ${host} 未探测` }
        }
        if (nofile > 0 && ok > 0) {
            return {
                level: 'warn',
                text: `部分回退 · ${host} 通，但有 ${nofile} 段分片该节点没有，已单条退回`,
            }
        }
        if (nofile > 0 && ok === 0) {
            return {
                level: 'warn',
                text: `部分回退 · ${host} 通，但已探到的 ${nofile} 段分片该节点都没有`,
            }
        }
        return { level: 'ok', text: `设定值 · ${host} 可用（已验 ${ok} 段）` }
    }

    const buildStatusBar = () => {
        const bar = document.createElement('div')
        bar.id = statusBarId
        // 固定右下角的小浮标。试过贴到标签栏下面、工具栏下面、评论区上面，
        // 每次都要赌 B 站的版式，改一次版就压一次。干脆不赌了：脱离文档流，
        // 钉在视口右下角，页面怎么变都不会跟内容重合。
        bar.style.cssText = [
            'position:fixed',
            'right:16px',
            'bottom:16px',
            'z-index:2147483000',
            'max-width:min(520px,calc(100vw - 32px))',
            'padding:7px 12px',
            'border-radius:999px',
            'font-size:12px',
            'line-height:1.5',
            'display:flex',
            'align-items:center',
            'gap:7px',
            'box-shadow:0 2px 12px rgba(0,0,0,.28)',
            'backdrop-filter:blur(6px)',
            'background:rgba(20,20,20,.82)',
            'color:#ddd',
            'user-select:none',
            'pointer-events:none',
            'white-space:nowrap',
            'overflow:hidden',
            'text-overflow:ellipsis',
            'font-family:system-ui,-apple-system,Segoe UI,sans-serif',
        ].join(';')
        const dot = document.createElement('span')
        dot.dataset.ccbDot = '1'
        dot.style.cssText = 'width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:#999'
        const text = document.createElement('span')
        text.dataset.ccbText = '1'
        text.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
        const extra = document.createElement('span')
        extra.dataset.ccbExtra = '1'
        extra.style.cssText = 'color:#888;font-size:11px;flex:0 0 auto'
        const speed = document.createElement('span')
        speed.dataset.ccbSpeed = '1'
        speed.style.cssText = 'color:#4cc9f0;font-size:12px;font-variant-numeric:tabular-nums;flex:0 0 auto;display:none'
        const buf = document.createElement('span')
        buf.dataset.ccbBuf = '1'
        buf.style.cssText = 'color:#8a8a8a;font-size:11px;font-variant-numeric:tabular-nums;flex:0 0 auto;display:none'
        bar.appendChild(dot)
        bar.appendChild(text)
        bar.appendChild(speed)
        bar.appendChild(buf)
        bar.appendChild(extra)
        return bar
    }

    const paintStatusBar = (bar) => {
        if (!bar || !bar.isConnected) return
        const cfg = getCcbConfig()
        const dot = bar.querySelector('[data-ccb-dot]')
        const text = bar.querySelector('[data-ccb-text]')
        const extra = bar.querySelector('[data-ccb-extra]')
        const speedEl = bar.querySelector('[data-ccb-speed]')
        const bufEl = bar.querySelector('[data-ccb-buf]')
        if (!dot || !text || !extra) return

        // 速度与缓冲：跟 CDN 状态无关，始终显示（有数才显示）
        if (speedEl) {
            const s = formatSpeed()
            if (s) {
                speedEl.textContent = s
                speedEl.style.display = ''
            } else {
                speedEl.textContent = ''
                speedEl.style.display = 'none'
            }
        }
        if (bufEl) {
            const b = formatBuffer()
            if (b) {
                bufEl.textContent = '缓冲 ' + b
                bufEl.style.display = ''
            } else {
                bufEl.textContent = ''
                bufEl.style.display = 'none'
            }
        }

        if (!shouldApplyReplacement()) {
            const theme = cfg.node === defaultCdnNode ? '未启用（使用默认源）' : '当前页不适用（需在直播/番剧页并开启对应开关）'
            dot.style.background = '#999'
            text.textContent = theme
            text.style.color = '#888'
            extra.textContent = ''
            bar.style.background = 'rgba(128,128,128,.08)'
            return
        }

        const host = cfg.replacementHost
        const info = describeHealth(host)
        if (info.level === 'ok') {
            dot.style.background = '#2fb344'
            text.style.color = '#2fb344'
            bar.style.background = 'rgba(47,179,68,.08)'
        } else if (info.level === 'bad') {
            dot.style.background = '#e5534b'
            text.style.color = '#e5534b'
            bar.style.background = 'rgba(229,83,75,.10)'
        } else {
            dot.style.background = '#d29922'
            text.style.color = '#d29922'
            bar.style.background = 'rgba(210,153,34,.08)'
        }
        text.textContent = info.text
        const stats = readAggregateStats()
        extra.textContent = stats.count > 0 ? `已改写 ${stats.count} 个请求` : ''
    }

    // 状态条绝不能插进 B 站的 Vue 组件树里。
    // 视频页是 Vue 2 应用（控制台那两条 $scopedSlots / __patch__ 就是它），
    // 把节点 insertBefore 到 #arc_toolbar_report 这类位置，会让虚拟 DOM 与
    // 真实 DOM 的索引错位，下一次 patch 直接抛
    //   HierarchyRequestError: Failed to execute 'appendChild'
    // 然后整块不渲染——评论区、推荐位的封面全停在灰底占位上。
    // 所以：挂在 body 末尾，position:absolute，位置按标签栏底边算。
    //
    // 版式位置（抓 bilibili 真实 HTML 确认）：
    //   #viewbox_report.video-info-container   标题 + 播放数
    //   #arc_toolbar_report.video-toolbar-container  点赞/投币/收藏
    //   .video-tag-container                   标签行  ← 要贴在它下面
    // 之前贴在 arc_toolbar_report 下方，正好压住标签行，所以重合。
    const ANCHOR_SELECTORS = ['.video-tag-container', '#arc_toolbar_report', '#viewbox_report']

    const findAnchor = () => {
        for (const sel of ANCHOR_SELECTORS) {
            const el = document.querySelector(sel)
            if (el) return el
        }
        return null
    }

    // 用 fixed + 视口坐标，不再用 absolute + 文档坐标。
    // absolute 挂在 body 上时，top 要自己加 scrollY，而且一旦 body 有 margin、
    // transform 或者被别的容器撑开，算出来的位置就会整体偏移——上次就偏到了
    // 评论区标题上。fixed 直接吃 getBoundingClientRect 的视口坐标，跟滚动无关，
    // 也不会被任何祖先的 containing block 影响。
    // 目标是贴在标题右侧。但标题长短不一：短标题右边有大片留白，长标题会一直顶到
    // 容器右边缘，这时候硬贴就会溢出或者盖住别的元素。所以按实测宽度分三档退让：
    //   1. 标题右侧留白 >= 徽章宽度 → 贴右边，与标题垂直居中
    //   2. 放不下但标题下面还有一行空 → 落到标题下方
    //   3. 都不行 → 退回右下角浮标，绝不压内容
    // 全程用 fixed + getBoundingClientRect 的视口坐标，不掺 scrollY，
    // 避免上次那种整体偏移。
    // 真实结构（抓 bilibili HTML 确认）：
    //   #viewbox_report.video-info-container
    //     .video-info-title > .video-info-title-inner > h1.video-title
    //     .video-info-meta > .video-info-detail-list   ← 播放量/弹幕/日期，占左侧
    //                                                    右侧空白，运行时插入两个声明：
    //                                                    「该内容疑似使用AI技术合成…」
    //                                                    「未经作者授权，禁止转载」
    //     #arc_toolbar_report.video-toolbar-container
    //     .video-tag-container
    //
    // 主人要的位置：紧接在那两个声明后面，也就是这一行的右侧空白处。
    // 声明是运行时渲染的、类名不稳定，所以不找声明节点，直接钉在行右边缘：
    // 那行的右端本来就有留白，徽章右对齐贴上去，视觉上就在声明后面。
    // 如果这一行太挤（声明长到把右侧占满），就落到这一行下方。
    const META_SELECTORS = [
        '#viewbox_report .video-info-meta',
        '.video-info-meta',
        '.video-info-detail-list',
    ]
    const BADGE_MIN_W = 260

    const findFirst = (sels) => {
        for (const sel of sels) {
            const el = document.querySelector(sel)
            if (el) return el
        }
        return null
    }

    const positionStatusBar = (bar) => {
        if (!bar || !bar.isConnected) return
        bar.style.visibility = 'visible'
        bar.style.right = 'auto'
        bar.style.bottom = 'auto'

        const meta = findFirst(META_SELECTORS)

        // 量徽章宽度（未布局时为 0，先逼一次）
        if (!bar.offsetWidth) {
            const pl = bar.style.left, pt = bar.style.top
            bar.style.left = '-9999px'; bar.style.top = '0'
            void bar.offsetWidth
            bar.style.left = pl; bar.style.top = pt
        }
        const badgeW = Math.min(Math.max(bar.offsetWidth || BADGE_MIN_W, 200), 460)
        const badgeH = bar.offsetHeight || 28

        const vw = window.innerWidth || document.documentElement.clientWidth || 0
        const vh = window.innerHeight || document.documentElement.clientHeight || 0

        if (!meta) {
            bar.style.left = 'auto'
            bar.style.right = '16px'
            bar.style.bottom = '16px'
            bar.style.maxWidth = 'min(460px,calc(100vw - 32px))'
            return
        }

        let ar
        try { ar = meta.getBoundingClientRect() } catch (_) { return }
        if (!ar || (!ar.width && !ar.height)) return

        if (ar.bottom < -80 || ar.top > vh + 80) {
            bar.style.visibility = 'hidden'
            return
        }

        // 这一行右侧空白到底有多宽：量 detail-list 里最后一个可见子元素到行右缘的距离
        let usedRight = ar.left
        try {
            const list = meta.querySelector('.video-info-detail-list') || meta
            const kids = list.children
            for (let i = 0; i < kids.length; i++) {
                const r = kids[i].getBoundingClientRect()
                if (r.width > 0 && r.height > 0 && r.right > usedRight) usedRight = r.right
            }
        } catch (_) {}

        const vwRight = vw - 16
        const rowRight = Math.min(ar.right, vwRight)
        const freeRight = rowRight - usedRight

        if (freeRight >= badgeW) {
            // 右侧够放：右对齐贴这一行，垂直居中，就在那两个声明后面
            bar.style.left = Math.round(rowRight - badgeW) + 'px'
            bar.style.top = Math.round(ar.top + (ar.height - badgeH) / 2) + 'px'
            bar.style.maxWidth = Math.round(badgeW) + 'px'
            return
        }

        // 右侧被占满：落到这一行下方，左对齐这一行起点
        const belowTop = ar.bottom + 6
        bar.style.left = Math.round(ar.left) + 'px'
        bar.style.top = Math.round(belowTop) + 'px'
        bar.style.maxWidth = Math.round(Math.max(240, rowRight - ar.left)) + 'px'
    }

    const mountStatusBar = () => {
        if (window.top !== window) return
        if (document.getElementById(statusBarId)) return
        if (!document.body) return false
        const bar = buildStatusBar()
        // 只挂 body，不碰任何 Vue 管理的节点
        document.body.appendChild(bar)
        paintStatusBar(bar)
        return true
    }

    const startStatusBar = () => {
        if (window.top !== window) return
        let painting = false
        const tick = () => {
            if (painting) return
            let bar = document.getElementById(statusBarId)
            if (!bar) bar = mountStatusBar() ? document.getElementById(statusBarId) : null
            if (!bar) return
            painting = true
            try {
                paintStatusBar(bar)
                positionStatusBar(bar)
            } finally { painting = false }
        }
        tick()
        // 测速计时器独立跑（1 秒一次），状态条自己按 statusRefreshMs 重绘
        startSpeedMeter()
        // 位置靠滚动和尺寸变化重算，不用 MutationObserver：
        // 观察 Vue 管的节点会跟它的 patch 抢，之前就是这么把评论区弄灰的。
        window.addEventListener('scroll', tick, { passive: true })
        window.addEventListener('resize', tick, { passive: true })
        setInterval(tick, statusRefreshMs)
    }

    if (window.top === window) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', startStatusBar, { once: true })
        } else {
            startStatusBar()
        }
    }

    if (window.top === window) {
        const stripNodeSuffix = (s) => String(s).replace(/(?:\.bilivideo\.(?:com|cn)|\.edge\.mountaintoys\.cn)$/i, '')
        const mainNodeName = stripNodeSuffix(getTargetCdnNode('main'))
        const diagnosticsNodeName = stripNodeSuffix(getTargetCdnNode('diagnostics'))
        const liveNodeName = stripNodeSuffix(getTargetCdnNode('live'))
        GM_registerMenuCommand(`📺CCB (${mainNodeName} | ${liveNodeName} | ${diagnosticsNodeName})`, () => { openPanel() })
        GM_registerMenuCommand('阅读文档 | 建议反馈 | 版本回退', () => { window.open('https://github.com/StillMi/ccb') })
        GM_registerMenuCommand('原版 CCB by 鼠鼠今天吃嘉然', () => { window.open('https://github.com/Kanda-Akihito-Kun/ccb') })
    }

    logger('CCB 加载完成', { host: location.host, path: location.pathname })
})()
