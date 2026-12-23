// ==UserScript==
// @name         B站 CDN 加速 Pro（智能测速 + 多CDN并发 + 流式下载
// @namespace    https://greasyfork.org/
// @version      2.0.0
// @description  B站视频智能CDN加速，平滑加权轮询、多CDN并发分块、动态健康评分、失败回退、实时速度、流式下载、首页跳过推荐
// @author       you
// @match        https://www.bilibili.com/*
// @run-at       document-start
// @grant        none
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    /* ============================================================
     * 01. 基础环境
     * ============================================================ */

    const W = window;

    const VERSION = '2.0.0';

    const KEY = 'bcdn_cfg_v2';

    const OLD_KEY = 'bcdn_cfg_v1';

    const DOMAIN = '.bilivideo.com';

    const KB = 1024;
    const MB = 1024 * KB;

    const rawFetch = W.fetch.bind(W);

    const XP = W.XMLHttpRequest.prototype;

    const rawOpen = XP.open;
    const rawSend = XP.send;
    const rawAbort = XP.abort;
    const rawSetHeader = XP.setRequestHeader;

    const NOW = () => performance.now();

    const clamp = (n, min, max) =>
        Math.max(min, Math.min(max, n));

    const LIMIT = Object.freeze({
        // 测速数据量
        TEST_BYTES: 2 * MB,

        // 测速最大等待时间
        TEST_TIMEOUT: 8000,

        // 单次分块请求最长时间
        CHUNK_TIMEOUT: 15000,

        // 请求长时间没有收到新数据
        STALL_TIMEOUT: 3600,

        // 单分块最大候选节点数量，不含原始地址
        MAX_CANDIDATES: 4,

        // 自动测速有效期
        TEST_VALID_MS: 24 * 60 * 60 * 1000,

        // 开启分块的最小请求大小
        MIN_MULTI_BYTES: 512 * KB,

        // 最小分块
        MIN_CHUNK: 256 * KB,

        // 最大分块
        MAX_CHUNK: 2 * MB,

        // 单次允许接管的最大 Range
        MAX_RANGE: 256 * MB,

        // 节点基础冷却时间
        COOLDOWN_BASE: 15000,

        // 节点最大冷却时间
        COOLDOWN_MAX: 5 * 60 * 1000,

        // 最大候选节点池
        MAX_POOL: 6,

        // 延迟自动测速
        AUTO_TEST_DELAY: 5000,

        // 速度统计刷新间隔
        SPEED_INTERVAL: 1000,

        // 首页查找搜索框超时时间
        FEED_TIMEOUT: 12000
    });

    /* ============================================================
     * 02. CDN 节点列表
     * ============================================================ */

    const NODES = [
        {
            id: 'upos-sz-mirrorali',
            label: '阿里云'
        },
        {
            id: 'upos-sz-mirroralib',
            label: '阿里云B'
        },
        {
            id: 'cn-hbwh-fx-bcache-07',
            label: '湖北'
        },
        {
            id: 'upos-sz-mirrorcos',
            label: '腾讯云'
        },
        {
            id: 'upos-sz-mirrorcosb',
            label: '腾讯云B'
        },
        {
            id: 'upos-sz-mirrorcosov',
            label: '腾讯云海外'
        },
        {
            id: 'upos-sz-mirrorhw',
            label: '华为云'
        },
        {
            id: 'upos-sz-mirrorhwb',
            label: '华为云B'
        },
        {
            id: 'cn-sccd-fx-01-06',
            label: '成都B'
        },
        {
            id: 'upos-sz-mirrorbos',
            label: '百度云'
        },
        {
            id: 'upos-sz-mirror08c',
            label: '08c'
        },
        {
            id: 'upos-sz-mirror08h',
            label: '08h'
        },
        {
            id: 'cn-sccd-fx-01-03',
            label: '成都'
        },
        {
            id: 'upos-sz-estgcos',
            label: '腾讯云(estg)'
        },
        {
            id: 'upos-sz-estgoss',
            label: '阿里云(estg)'
        }
    ];

    const NODE_MAP = new Map(
        NODES.map(node => [node.id, node])
    );

    const NODE_IDS = new Set(
        NODES.map(node => node.id)
    );

    const labelOf = id =>
        NODE_MAP.get(id)?.label || id;

    /* ============================================================
     * 03. 配置管理
     * ============================================================ */

    const defaults = {
        enabled: true,

        node: 'upos-sz-mirrorali',

        multi: true,

        threads: 6,

        globalLimit: 10,

        autoTest: true,

        autoSelect: true,

        skipFeed: false,

        showSpeed: true,

        debug: false,

        results: {},

        testedAt: 0
    };

    function loadConfig() {
        let obj = {};

        try {
            const value =
                localStorage.getItem(KEY) ||
                localStorage.getItem(OLD_KEY);

            obj = JSON.parse(value || '{}');

            if (!obj || typeof obj !== 'object') {
                obj = {};
            }
        } catch (_) {
            obj = {};
        }

        const c = {
            ...defaults,
            ...obj
        };

        if (!NODE_IDS.has(c.node)) {
            c.node = defaults.node;
        }

        c.threads = clamp(
            Math.floor(Number(c.threads) || 6),
            1,
            16
        );

        c.globalLimit = clamp(
            Math.floor(Number(c.globalLimit) || 10),
            2,
            24
        );

        for (const key of [
            'enabled',
            'multi',
            'autoTest',
            'autoSelect',
            'skipFeed',
            'showSpeed',
            'debug'
        ]) {
            if (typeof c[key] !== 'boolean') {
                c[key] = defaults[key];
            }
        }

        if (
            !c.results ||
            typeof c.results !== 'object' ||
            Array.isArray(c.results)
        ) {
            c.results = {};
        }

        const safeResults = {};

        for (const node of NODES) {
            const r = c.results[node.id];

            if (!r || typeof r !== 'object') {
                continue;
            }

            if (
                Number.isFinite(r.speed) &&
                r.speed > 0
            ) {
                safeResults[node.id] = {
                    speed: r.speed,
                    latency: Number(r.latency) || 0
                };
            } else if (r.err) {
                safeResults[node.id] = {
                    err: String(r.err).slice(0, 80)
                };
            }
        }

        c.results = safeResults;

        c.testedAt = Number.isFinite(c.testedAt)
            ? c.testedAt
            : 0;

        return c;
    }

    let cfg = loadConfig();

    function saveConfig() {
        try {
            localStorage.setItem(
                KEY,
                JSON.stringify(cfg)
            );
        } catch (_) {
            // localStorage 不可用时保持内存配置
        }
    }

    /* ============================================================
     * 04. 全局运行状态
     * ============================================================ */

    const state = {
        sample: null,

        sampleScore: 0,

        samplePage: location.href,

        testing: false,

        autoTried: false,

        testController: null,

        autoTimer: null,

        currentSpeed: 0,

        totalBytes: 0,

        speedBytes: 0,

        lastSpeedTime: NOW(),

        activeJobs: 0,

        successChunks: 0,

        failedChunks: 0,

        fallbackChunks: 0,

        activeControllers: new Set(),

        lastError: ''
    };

    let ui = null;

    function log(...args) {
        if (cfg.debug) {
            console.log('[BCDN]', ...args);
        }
    }

    function warn(...args) {
        if (cfg.debug) {
            console.warn('[BCDN]', ...args);
        }
    }

    function formatSpeed(speed) {
        if (!Number.isFinite(speed) || speed <= 0) {
            return '0 KB/s';
        }

        if (speed >= MB) {
            return (speed / MB).toFixed(2) + ' MB/s';
        }

        return (speed / KB).toFixed(1) + ' KB/s';
    }

    function formatBytes(bytes) {
        if (bytes >= 1024 * MB) {
            return (
                bytes / (1024 * MB)
            ).toFixed(2) + ' GB';
        }

        if (bytes >= MB) {
            return (bytes / MB).toFixed(2) + ' MB';
        }

        return (bytes / KB).toFixed(1) + ' KB';
    }

    function abortError(message = 'Aborted') {
        return new DOMException(
            message,
            'AbortError'
        );
    }

    function checkAbort(signal) {
        if (signal?.aborted) {
            throw signal.reason || abortError();
        }
    }

    function connectAbort(signal, controller) {
        if (!signal) {
            return () => {};
        }

        const handler = () => {
            if (!controller.signal.aborted) {
                controller.abort(
                    signal.reason || abortError()
                );
            }
        };

        if (signal.aborted) {
            handler();
            return () => {};
        }

        signal.addEventListener(
            'abort',
            handler,
            { once: true }
        );

        return () => {
            signal.removeEventListener(
                'abort',
                handler
            );
        };
    }

    /* ============================================================
     * 05. URL 及媒体类型识别
     * ============================================================ */

    function parseURL(value) {
        try {
            return new URL(
                value,
                location.href
            );
        } catch (_) {
            return null;
        }
    }

    function isMediaHost(hostname) {
        return /(?:^|\.)bilivideo\.(?:com|cn)$/i.test(hostname);
    }

    function isMediaURL(value) {
        const u = value instanceof URL ? value : parseURL(value);

        if (!u) return false;
        if (u.protocol !== 'https:') return false;
        if (u.username || u.password) return false;

        const host = u.hostname.toLowerCase();

        // 普通 CDN 和 MCDN
        const isBiliVideo =
            /(?:^|\.)bilivideo\.(?:com|cn)$/i.test(host);

        // Mountaintoys 边缘节点
        const isMountaintoys =
            /(?:^|\.)edge\.mountaintoys\.cn$/i.test(host);

        if (!isBiliVideo && !isMountaintoys) {
            return false;
        }

        // 识别媒体资源路径
        return /^\/(?:v1\/resource\/)?upgcxcode\//i.test(u.pathname);
    }
    
     function replaceMediaURL(value, source = '媒体请求') {
        if (!cfg.enabled || !value) return value;

        const u = parseURL(value);

        if (!u || !isMediaURL(u)) return value;

        const oldHost = u.host;
        const oldPath = u.pathname;
        const newHost = targetHost();

        // 强制替换目标域名
        u.hostname = newHost;

        // 清除原始边缘节点端口
        u.port = '';

        // 转换边缘节点资源路径
        if (/^\/v1\/resource\/upgcxcode\//i.test(u.pathname)) {
            u.pathname = u.pathname.replace(
                /^\/v1\/resource\//i,
                '/'
            );
        }

        if (oldHost !== u.host || oldPath !== u.pathname) {
            state.rewritten++;

            console.log(
                '[BCDN] 强制改写媒体地址',
                {
                    来源: source,
                    原始Host: oldHost,
                    目标Host: u.host,
                    原始路径: oldPath,
                    目标路径: u.pathname
                }
            );

            refreshUI();
        }

        return u.href;
    }

    function getNodeID(value) {
        const u = value instanceof URL
            ? value
            : parseURL(value);

        if (!u) {
            return null;
        }

        const hostname = u.hostname;

        if (!hostname.endsWith(DOMAIN)) {
            return null;
        }

        const id = hostname.slice(
            0,
            -DOMAIN.length
        );

        return NODE_IDS.has(id)
            ? id
            : null;
    }

    function withNode(url, node) {
        if (!NODE_IDS.has(node)) {
            throw new Error('未知 CDN 节点');
        }

        const u = parseURL(url);

        if (!u || !isMediaURL(u)) {
            throw new Error('无效媒体地址');
        }

        u.protocol = 'https:';
        u.hostname = node + DOMAIN;
        u.port = '';

        return u.href;
    }

    function looksLikeAudio(url) {
        const u = parseURL(url);

        if (!u) {
            return false;
        }

        return (
            /(?:^|[-_/])30(?:2\d{2}|3\d{2})(?=[-_.\/]|$)/i
                .test(u.pathname) ||
            /\.m4a$/i.test(u.pathname)
        );
    }

    function parseRange(value) {
        const m = /^bytes=(\d+)-(\d+)$/i.exec(
            String(value || '').trim()
        );

        if (!m) {
            return null;
        }

        const start = Number(m[1]);
        const end = Number(m[2]);

        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end < start
        ) {
            return null;
        }

        const size = end - start + 1;

        if (
            !Number.isSafeInteger(size) ||
            size <= 0 ||
            size > LIMIT.MAX_RANGE
        ) {
            return null;
        }

        return {
            start,
            end,
            size
        };
    }

    function canAccelerateHeaders(headers) {
        // 不将附带身份认证或其他特殊语义的请求
        // 转发至替换后的 CDN 地址。
        for (const [name] of headers) {
            if (![
                'range',
                'accept',
                'accept-language'
            ].includes(name.toLowerCase())) {
                return false;
            }
        }

        return true;
    }

    function shouldAccelerate(url, range) {
        return (
            cfg.enabled &&
            !!range &&
            isMediaURL(url)
        );
    }

    function shouldMulti(range) {
        return (
            cfg.multi &&
            cfg.threads > 1 &&
            range.size >= LIMIT.MIN_MULTI_BYTES
        );
    }

    /* ============================================================
     * 06. 全局请求调度器
     *
     * 统一限制：
     *   - 分块下载
     *   - 补块请求
     *   - 单节点下载
     *   - 节点测速
     * ============================================================ */

    class RequestScheduler {
        constructor(getLimit) {
            this.getLimit = getLimit;

            this.running = 0;

            this.queue = [];

            this.sequence = 0;
        }

        acquire(signal, priority = 0) {
            return new Promise(
                (resolve, reject) => {
                    if (signal?.aborted) {
                        reject(
                            signal.reason ||
                            abortError()
                        );
                        return;
                    }

                    const task = {
                        resolve,
                        reject,
                        signal,
                        priority,
                        seq: this.sequence++,
                        created: NOW(),
                        onAbort: null
                    };

                    task.onAbort = () => {
                        const index =
                            this.queue.indexOf(task);

                        if (index !== -1) {
                            this.queue.splice(index, 1);

                            reject(
                                signal.reason ||
                                abortError()
                            );
                        }
                    };

                    signal?.addEventListener(
                        'abort',
                        task.onAbort,
                        { once: true }
                    );

                    this.queue.push(task);

                    this.pump();
                }
            );
        }

        pump() {
            const limit = clamp(
                Number(this.getLimit()) || 1,
                1,
                24
            );

            while (
                this.running < limit &&
                this.queue.length
            ) {
                const now = NOW();

                // 等待时间越长，优先级逐渐提升，
                // 防止低优先级测速长期饥饿。
                this.queue.sort((a, b) => {
                    const pa =
                        a.priority +
                        Math.floor(
                            (now - a.created) / 5000
                        );

                    const pb =
                        b.priority +
                        Math.floor(
                            (now - b.created) / 5000
                        );

                    return pb - pa ||
                        a.seq - b.seq;
                });

                const task = this.queue.shift();

                task.signal?.removeEventListener(
                    'abort',
                    task.onAbort
                );

                if (task.signal?.aborted) {
                    task.reject(
                        task.signal.reason ||
                        abortError()
                    );

                    continue;
                }

                this.running++;

                let released = false;

                task.resolve(() => {
                    if (released) {
                        return;
                    }

                    released = true;

                    this.running = Math.max(
                        0,
                        this.running - 1
                    );

                    this.pump();
                });
            }
        }

        async run(fn, signal, priority = 0) {
            const release = await this.acquire(
                signal,
                priority
            );

            try {
                checkAbort(signal);

                return await fn();
            } finally {
                release();
            }
        }

        get waiting() {
            return this.queue.length;
        }
    }

    const scheduler = new RequestScheduler(
        () => cfg.globalLimit
    );

    /* ============================================================
     * 07. 节点健康管理
     * ============================================================ */

    class NodeHealth {
        constructor(id) {
            this.id = id;

            this.speed = 0;

            this.latency = 0;

            this.successes = 0;

            this.failures = 0;

            this.consecutiveFailures = 0;

            this.cooldownUntil = 0;

            this.probing = false;

            this.lastSuccess = 0;

            this.lastFailure = 0;

            this.lastError = '';

            this.inflight = 0;

            this.currentWeight = 0;
        }

        get testSpeed() {
            return Number(
                cfg.results[this.id]?.speed
            ) || 0;
        }

        get effectiveSpeed() {
            if (this.speed && this.testSpeed) {
                return (
                    this.speed * 0.75 +
                    this.testSpeed * 0.25
                );
            }

            return (
                this.speed ||
                this.testSpeed ||
                0
            );
        }

        get successRate() {
            // 贝叶斯平滑，防止少量样本造成剧烈波动
            return (
                (this.successes + 4) /
                (this.successes + this.failures + 5)
            );
        }

        get cooling() {
            return Date.now() < this.cooldownUntil;
        }

        get needsProbe() {
            return (
                this.consecutiveFailures > 0 &&
                !this.cooling
            );
        }

        get available() {
            if (this.cooling) {
                return false;
            }

            if (
                this.needsProbe &&
                this.probing
            ) {
                return false;
            }

            return true;
        }

        begin() {
            if (!this.available) {
                return false;
            }

            if (this.needsProbe) {
                this.probing = true;
            }

            this.inflight++;

            return true;
        }

        finish() {
            this.inflight = Math.max(
                0,
                this.inflight - 1
            );

            if (this.inflight === 0) {
                this.probing = false;
            }
        }

        success(bytes, elapsed, latency) {
            const speed =
                bytes / Math.max(
                    elapsed / 1000,
                    0.001
                );

            if (bytes >= 32 * KB) {
                this.speed = this.speed
                    ? this.speed * 0.72 + speed * 0.28
                    : speed;
            }

            if (
                Number.isFinite(latency) &&
                latency >= 0
            ) {
                this.latency = this.latency
                    ? this.latency * 0.75 +
                      latency * 0.25
                    : latency;
            }

            this.successes++;

            this.consecutiveFailures = 0;

            this.cooldownUntil = 0;

            this.probing = false;

            this.lastSuccess = Date.now();

            this.lastError = '';

            this.normalizeHistory();
        }

        failure(error) {
            this.failures++;

            this.consecutiveFailures++;

            this.lastFailure = Date.now();

            this.lastError = String(
                error?.message || error || '失败'
            );

            const delay = Math.min(
                LIMIT.COOLDOWN_MAX,

                LIMIT.COOLDOWN_BASE *
                Math.pow(
                    2,
                    Math.min(
                        this.consecutiveFailures - 1,
                        6
                    )
                )
            );

            this.cooldownUntil =
                Date.now() + delay;

            this.currentWeight = 0;

            this.probing = false;

            this.normalizeHistory();

            warn(
                '节点进入冷却',
                this.id,
                delay,
                this.lastError
            );
        }

        normalizeHistory() {
            if (
                this.successes +
                this.failures > 100
            ) {
                this.successes = Math.floor(
                    this.successes * 0.5
                );

                this.failures = Math.floor(
                    this.failures * 0.5
                );
            }
        }

        score() {
            if (!this.available) {
                return 0;
            }

            const speed =
                this.effectiveSpeed ||
                512 * KB;

            const reliability =
                0.25 + this.successRate * 0.75;

            const latencyPenalty =
                1 / (
                    1 +
                    (this.latency || 100) / 1800
                );

            const loadPenalty =
                1 / (
                    1 + this.inflight * 0.14
                );

            const probePenalty =
                this.needsProbe
                    ? 0.35
                    : 1;

            return (
                speed *
                reliability *
                latencyPenalty *
                loadPenalty *
                probePenalty
            );
        }

        reset() {
            this.failures = 0;
            this.consecutiveFailures = 0;
            this.cooldownUntil = 0;
            this.probing = false;
            this.lastError = '';
            this.currentWeight = 0;
        }

        get statusText() {
            if (this.cooling) {
                return (
                    '冷却 ' +
                    Math.ceil(
                        (
                            this.cooldownUntil -
                            Date.now()
                        ) / 1000
                    ) +
                    's'
                );
            }

            if (this.probing) {
                return '恢复探测';
            }

            if (this.needsProbe) {
                return '等待恢复';
            }

            if (this.inflight > 0) {
                return '下载中';
            }

            if (this.effectiveSpeed > 0) {
                return '正常';
            }

            return '未测速';
        }
    }

    const healthMap = new Map(
        NODES.map(node => [
            node.id,
            new NodeHealth(node.id)
        ])
    );

    function getHealth(id) {
        return healthMap.get(id);
    }

    /* ============================================================
     * 08. 平滑加权轮询 SWRR
     * ============================================================ */

    class SmoothWeightedRoundRobin {
        getPool() {
            const preferred = getHealth(cfg.node);

            const available = Array.from(
                healthMap.values()
            ).filter(node => {
                if (!node.available) {
                    return false;
                }

                return (
                    node.effectiveSpeed > 0 ||
                    node.id === cfg.node ||
                    node.needsProbe
                );
            });

            available.sort(
                (a, b) => b.score() - a.score()
            );

            if (!available.length) {
                return [];
            }

            const best = Math.max(
                available[0].score(),
                1
            );

            const pool = available
                .filter(node =>
                    node.score() >= best * 0.15 ||
                    node.id === cfg.node ||
                    node.needsProbe
                )
                .slice(0, LIMIT.MAX_POOL);

            if (
                preferred?.available &&
                !pool.includes(preferred)
            ) {
                if (
                    pool.length >= LIMIT.MAX_POOL
                ) {
                    pool.pop();
                }

                pool.unshift(preferred);
            }

            // 让冷却结束的节点有机会重新接受探测
            const recovery = available.find(
                node =>
                    node.needsProbe &&
                    !pool.includes(node)
            );

            if (recovery) {
                if (
                    pool.length >= LIMIT.MAX_POOL
                ) {
                    pool.pop();
                }

                pool.push(recovery);
            }

            return pool;
        }

        next(excluded = new Set()) {
            const pool = this.getPool().filter(
                node =>
                    !excluded.has(node.id) &&
                    node.available
            );

            if (!pool.length) {
                return null;
            }

            const best = Math.max(
                1,
                ...pool.map(node => node.score())
            );

            let totalWeight = 0;

            let selected = null;

            for (const node of pool) {
                const weight = clamp(
                    Math.round(
                        node.score() / best * 100
                    ),
                    1,
                    100
                );

                node.currentWeight = clamp(
                    node.currentWeight + weight,
                    -2000,
                    2000
                );

                totalWeight += weight;

                if (
                    !selected ||
                    node.currentWeight >
                    selected.currentWeight
                ) {
                    selected = node;
                }
            }

            selected.currentWeight -= totalWeight;

            return selected;
        }

        candidates(multi) {
            const result = [];

            const used = new Set();

            const preferred = getHealth(cfg.node);

            if (
                !multi &&
                preferred?.available
            ) {
                result.push(preferred);

                used.add(preferred.id);
            } else {
                const first = this.next();

                if (first) {
                    result.push(first);

                    used.add(first.id);
                }
            }

            const alternatives = this.getPool()
                .filter(node => !used.has(node.id))
                .sort(
                    (a, b) =>
                        b.score() - a.score()
                );

            for (const node of alternatives) {
                if (
                    result.length >=
                    LIMIT.MAX_CANDIDATES
                ) {
                    break;
                }

                result.push(node);

                used.add(node.id);
            }

            return result;
        }
    }

    const roundRobin =
        new SmoothWeightedRoundRobin();

    /* ============================================================
     * 09. 严格校验 Content-Range
     * ============================================================ */

    function validateRangeResponse(
        response,
        start,
        requestedEnd,
        expectedTotal = null
    ) {
        if (response.status !== 206) {
            throw new Error(
                'HTTP ' + response.status
            );
        }

        const value =
            response.headers.get('Content-Range');

        if (!value) {
            throw new Error(
                'Content-Range 不可见或缺失'
            );
        }

        const match =
            /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(
                value.trim()
            );

        if (!match) {
            throw new Error(
                'Content-Range 格式错误'
            );
        }

        const actualStart = Number(match[1]);

        const actualEnd = Number(match[2]);

        const total = Number(match[3]);

        if (
            !Number.isSafeInteger(actualStart) ||
            !Number.isSafeInteger(actualEnd) ||
            !Number.isSafeInteger(total) ||
            total <= 0 ||
            actualStart < 0 ||
            actualEnd < actualStart ||
            actualEnd >= total
        ) {
            throw new Error(
                'Content-Range 数值非法'
            );
        }

        if (actualStart !== start) {
            throw new Error(
                'Content-Range 起始位置不匹配'
            );
        }

        const expectedEnd = Math.min(
            requestedEnd,
            total - 1
        );

        if (actualEnd !== expectedEnd) {
            throw new Error(
                'Content-Range 结束位置不匹配'
            );
        }

        if (
            expectedTotal !== null &&
            total !== expectedTotal
        ) {
            throw new Error(
                '不同 CDN 文件总长度不一致'
            );
        }

        const length =
            actualEnd - actualStart + 1;

        const contentLength =
            response.headers.get('Content-Length');

        if (contentLength !== null) {
            if (
                !/^\d+$/.test(contentLength) ||
                Number(contentLength) !== length
            ) {
                throw new Error(
                    'Content-Length 不匹配'
                );
            }
        }

        const encoding =
            response.headers.get('Content-Encoding');

        if (
            encoding &&
            encoding.toLowerCase() !== 'identity'
        ) {
            throw new Error(
                '不支持压缩的 Range 响应'
            );
        }

        const type =
            response.headers.get('Content-Type') ||
            'application/octet-stream';

        if (
            /^(?:text\/html|application\/json)/i
                .test(type)
        ) {
            throw new Error(
                '收到非媒体响应'
            );
        }

        return {
            start: actualStart,
            end: actualEnd,
            total,
            length,
            type
        };
    }

    /* ============================================================
     * 10. 实时下载速度统计
     * ============================================================ */

    function addTraffic(bytes) {
        if (
            !Number.isFinite(bytes) ||
            bytes <= 0
        ) {
            return;
        }

        state.speedBytes += bytes;

        state.totalBytes += bytes;
    }

    function updateSpeed() {
        const now = NOW();

        const elapsed =
            (now - state.lastSpeedTime) / 1000;

        if (elapsed <= 0) {
            return;
        }

        const instant =
            state.speedBytes / elapsed;

        if (instant > 0) {
            state.currentSpeed =
                state.currentSpeed > 0
                    ? state.currentSpeed * 0.3 +
                      instant * 0.7
                    : instant;
        } else {
            state.currentSpeed = 0;
        }

        state.speedBytes = 0;

        state.lastSpeedTime = now;

        ui?.updateStats();
    }

    setInterval(
        updateSpeed,
        LIMIT.SPEED_INTERVAL
    );

    /* ============================================================
     * 11. 单次 Range 请求
     *
     * 特性：
     *   - 请求总超时
     *   - 无数据停滞超时
     *   - 严格 Range 校验
     *   - 实际字节长度校验
     *   - 父任务取消传播
     *   - 全局请求并发限制
     * ============================================================ */

    async function downloadRange({
        url,
        start,
        end,
        signal,
        expectedTotal = null,
        timeout = LIMIT.CHUNK_TIMEOUT,
        stallTimeout = LIMIT.STALL_TIMEOUT,
        testing = false,
        headers = null,
        requestOptions = {},
        priority = 10
    }) {
        return scheduler.run(
            async () => {
                checkAbort(signal);

                const controller =
                    new AbortController();

                const unlink = connectAbort(
                    signal,
                    controller
                );

                let totalTimer = null;

                let stallTimer = null;

                let timeoutError = null;

                let reader = null;

                let response = null;

                let completed = false;

                const started = NOW();

                const stopByTimeout = message => {
                    if (controller.signal.aborted) {
                        return;
                    }

                    timeoutError = new Error(message);

                    timeoutError.name =
                        'TimeoutError';

                    controller.abort(timeoutError);
                };

                const resetStallTimer = () => {
                    clearTimeout(stallTimer);

                    stallTimer = setTimeout(
                        () => stopByTimeout(
                            '请求停滞'
                        ),
                        stallTimeout
                    );
                };

                totalTimer = setTimeout(
                    () => stopByTimeout(
                        '请求总超时'
                    ),
                    timeout
                );

                resetStallTimer();

                try {
                    const h = new Headers(
                        headers || undefined
                    );

                    h.set(
                        'Range',
                        `bytes=${start}-${end}`
                    );

                    response = await rawFetch(
                        url,
                        {
                            method: 'GET',

                            credentials: 'omit',

                            mode: 'cors',

                            redirect: 'follow',

                            cache: testing
                                ? 'no-store'
                                : 'default',

                            ...requestOptions,

                            headers: h,

                            signal: controller.signal
                        }
                    );

                    const latency = NOW() - started;

                    resetStallTimer();

                    const info =
                        validateRangeResponse(
                            response,
                            start,
                            end,
                            expectedTotal
                        );

                    if (!response.body) {
                        throw new Error(
                            '响应体为空'
                        );
                    }

                    reader = response.body.getReader();

                    const output = new Uint8Array(
                        info.length
                    );

                    let offset = 0;

                    while (true) {
                        checkAbort(
                            controller.signal
                        );

                        const {
                            done,
                            value
                        } = await reader.read();

                        if (done) {
                            break;
                        }

                        if (
                            !value ||
                            value.byteLength === 0
                        ) {
                            continue;
                        }

                        resetStallTimer();

                        if (
                            offset + value.byteLength >
                            output.byteLength
                        ) {
                            throw new Error(
                                '实际数据超出 Range'
                            );
                        }

                        output.set(value, offset);

                        offset += value.byteLength;

                        if (!testing) {
                            addTraffic(
                                value.byteLength
                            );
                        }
                    }

                    checkAbort(
                        controller.signal
                    );

                    if (offset !== info.length) {
                        throw new Error(
                            `数据长度错误 ${offset}/${info.length}`
                        );
                    }

                    completed = true;

                    return {
                        data: output,

                        ...info,

                        latency,

                        elapsed: Math.max(
                            NOW() - started,
                            1
                        ),

                        url: response.url || url
                    };
                } catch (error) {
                    if (signal?.aborted) {
                        throw (
                            signal.reason ||
                            abortError()
                        );
                    }

                    if (timeoutError) {
                        throw timeoutError;
                    }

                    throw error;
                } finally {
                    clearTimeout(totalTimer);

                    clearTimeout(stallTimer);

                    unlink();

                    if (!completed) {
                        if (!controller.signal.aborted) {
                            controller.abort();
                        }

                        try {
                            if (reader) {
                                reader.cancel()
                                    .catch(() => {});
                            } else {
                                response?.body
                                    ?.cancel()
                                    .catch(() => {});
                            }
                        } catch (_) {
                            // 响应流已经关闭
                        }
                    }

                    try {
                        reader?.releaseLock();
                    } catch (_) {
                        // 忽略
                    }
                }
            },
            signal,
            priority
        );
    }

    /* ============================================================
     * 12. 分块请求及自动回退
     * ============================================================ */

    async function fetchChunk({
        originalURL,
        start,
        end,
        signal,
        expectedTotal = null,
        multi = true,
        headers = null,
        requestOptions = {}
    }) {
        checkAbort(signal);

        const candidates =
            roundRobin.candidates(multi);

        const attempted = new Set();

        let lastError = null;

        for (const node of candidates) {
            checkAbort(signal);

            let url;

            try {
                url = withNode(
                    originalURL,
                    node.id
                );
            } catch (_) {
                continue;
            }

            // 原始地址统一留到最后回退
            if (
                url === originalURL ||
                attempted.has(url)
            ) {
                continue;
            }

            if (!node.begin()) {
                continue;
            }

            attempted.add(url);

            try {
                const result = await downloadRange({
                    url,
                    start,
                    end,
                    signal,
                    expectedTotal,
                    headers,
                    requestOptions,
                    priority: 10
                });

                node.success(
                    result.data.byteLength,
                    result.elapsed,
                    result.latency
                );

                state.successChunks++;

                log(
                    '分块完成',
                    node.id,
                    start,
                    end,
                    formatSpeed(
                        result.data.byteLength /
                        (result.elapsed / 1000)
                    )
                );

                return result;
            } catch (error) {
                if (signal.aborted) {
                    throw (
                        signal.reason ||
                        abortError()
                    );
                }

                lastError = error;

                node.failure(error);

                state.lastError =
                    error.message || String(error);
            } finally {
                node.finish();
            }
        }

        /*
         * 所有替换 CDN 失败：
         * 回退播放器最初提供的原始 URL。
         */

        checkAbort(signal);

        state.fallbackChunks++;

        const originalNode = getHealth(
            getNodeID(originalURL)
        );

        try {
            const result = await downloadRange({
                url: originalURL,
                start,
                end,
                signal,
                expectedTotal,
                headers,
                requestOptions,
                priority: 15
            });

            originalNode?.success(
                result.data.byteLength,
                result.elapsed,
                result.latency
            );

            state.successChunks++;

            return result;
        } catch (error) {
            if (signal.aborted) {
                throw (
                    signal.reason ||
                    abortError()
                );
            }

            originalNode?.failure(error);

            state.failedChunks++;

            state.lastError =
                error.message || String(error);

            warn(
                '所有候选及原始地址失败',
                start,
                end,
                lastError,
                error
            );

            throw error;
        }
    }

    /* ============================================================
     * 13. 流式下载任务
     *
     * 不再一次性创建整个文件的 ArrayBuffer。
     *
     * 首块：
     *   获取文件总长度、响应类型并完成严格校验。
     *
     * 后续：
     *   有限窗口并发预读，按原始顺序输出。
     * ============================================================ */

    class StreamDownloadJob {
        constructor({
            url,
            range,
            signal,
            headers,
            requestOptions
        }) {
            this.url = url;

            this.range = range;

            this.headers = headers;

            this.requestOptions =
                requestOptions || {};

            this.multi = shouldMulti(range);

            this.threads = this.multi
                ? clamp(
                    Math.min(
                        cfg.threads,
                        cfg.globalLimit
                    ),
                    1,
                    16
                )
                : 1;

            this.chunkSize = this.multi
                ? clamp(
                    Math.ceil(
                        range.size / this.threads
                    ),
                    LIMIT.MIN_CHUNK,
                    LIMIT.MAX_CHUNK
                )
                : Math.min(
                    range.size,
                    LIMIT.MAX_CHUNK
                );

            this.controller =
                new AbortController();

            this.signal = this.controller.signal;

            this.unlink = connectAbort(
                signal,
                this.controller
            );

            this.pending = new Map();

            this.nextSchedule = 0;

            this.nextOutput = 0;

            this.count = 0;

            this.total = null;

            this.realEnd = range.end;

            this.length = 0;

            this.type =
                'application/octet-stream';

            this.closed = false;

            this.error = null;

            this.streamController = null;

            this.started = false;

            this.onAbort = () => {
                if (this.closed) {
                    return;
                }

                this.fail(
                    this.signal.reason ||
                    abortError()
                );
            };

            this.signal.addEventListener(
                'abort',
                this.onAbort,
                { once: true }
            );
        }

        async chunk(index) {
            const start =
                this.range.start +
                index * this.chunkSize;

            const end = Math.min(
                this.realEnd,
                start + this.chunkSize - 1
            );

            return fetchChunk({
                originalURL: this.url,

                start,

                end,

                signal: this.signal,

                expectedTotal: this.total,

                multi: this.multi,

                headers: this.headers,

                requestOptions:
                    this.requestOptions
            });
        }

        async init() {
            checkAbort(this.signal);

            this.started = true;

            state.activeJobs++;

            state.activeControllers.add(
                this.controller
            );

            try {
                const first = await this.chunk(0);

                checkAbort(this.signal);

                this.total = first.total;

                this.type = first.type;

                this.realEnd = Math.min(
                    this.range.end,
                    this.total - 1
                );

                this.length =
                    this.realEnd -
                    this.range.start + 1;

                if (this.length <= 0) {
                    throw new Error(
                        '无效媒体长度'
                    );
                }

                this.count = Math.ceil(
                    this.length /
                    this.chunkSize
                );

                this.pending.set(
                    0,
                    Promise.resolve({
                        ok: true,
                        result: first
                    })
                );

                this.nextSchedule = 1;

                return this;
            } catch (error) {
                this.fail(error);

                throw error;
            }
        }

        fillWindow() {
            if (this.closed) {
                return;
            }

            // 未消费的数据块受到窗口限制，
            // 避免播放器暂停后无限预下载。
            while (
                this.nextSchedule < this.count &&
                this.pending.size < this.threads
            ) {
                const index =
                    this.nextSchedule++;

                const promise =
                    this.chunk(index)
                        .then(
                            result => ({
                                ok: true,
                                result
                            }),

                            error => {
                                this.fail(error);

                                return {
                                    ok: false,
                                    error
                                };
                            }
                        );

                this.pending.set(
                    index,
                    promise
                );
            }
        }

        async readNext() {
            if (this.error) {
                throw this.error;
            }

            if (
                this.closed ||
                this.nextOutput >= this.count
            ) {
                return null;
            }

            this.fillWindow();

            const index = this.nextOutput;

            const promise =
                this.pending.get(index);

            if (!promise) {
                const error = new Error(
                    '下载窗口状态异常'
                );

                this.fail(error);

                throw error;
            }

            const item = await promise;

            if (this.error) {
                throw this.error;
            }

            if (!item.ok) {
                throw item.error;
            }

            const result = item.result;

            const expectedStart =
                this.range.start +
                index * this.chunkSize;

            if (
                result.start !== expectedStart ||
                result.total !== this.total
            ) {
                const error = new Error(
                    '分块顺序或总长度不一致'
                );

                this.fail(error);

                throw error;
            }

            this.pending.delete(index);

            this.nextOutput++;

            this.fillWindow();

            return result.data;
        }

        responseHeaders() {
            return new Headers({
                'Content-Type': this.type,

                'Content-Length':
                    String(this.length),

                'Content-Range':
                    `bytes ${this.range.start}-${this.realEnd}/${this.total}`,

                'Accept-Ranges': 'bytes'
            });
        }

        createStream() {
            const job = this;

            return new ReadableStream(
                {
                    start(controller) {
                        job.streamController =
                            controller;

                        if (job.error) {
                            controller.error(
                                job.error
                            );
                        }
                    },

                    async pull(controller) {
                        try {
                            if (job.error) {
                                throw job.error;
                            }

                            const data =
                                await job.readNext();

                            if (
                                job.closed &&
                                job.error
                            ) {
                                throw job.error;
                            }

                            if (data === null) {
                                if (!job.closed) {
                                    controller.close();

                                    job.finish();
                                }

                                return;
                            }

                            controller.enqueue(data);

                            if (
                                job.nextOutput >=
                                job.count
                            ) {
                                controller.close();

                                job.finish();
                            }
                        } catch (error) {
                            job.fail(error);

                            try {
                                controller.error(error);
                            } catch (_) {
                                // 已经结束
                            }
                        }
                    },

                    cancel(reason) {
                        job.cancel(
                            reason ||
                            abortError()
                        );
                    }
                },
                {
                    highWaterMark: 1
                }
            );
        }

        async collect(onProgress) {
            const output = new Uint8Array(
                this.length
            );

            let offset = 0;

            try {
                while (
                    this.nextOutput < this.count
                ) {
                    const data =
                        await this.readNext();

                    if (!data) {
                        break;
                    }

                    if (
                        offset + data.byteLength >
                        output.byteLength
                    ) {
                        throw new Error(
                            '合并数据超出预期长度'
                        );
                    }

                    output.set(data, offset);

                    offset += data.byteLength;

                    onProgress?.(
                        offset,
                        this.length
                    );
                }

                if (offset !== this.length) {
                    throw new Error(
                        '最终合并长度不匹配'
                    );
                }

                this.finish();

                return output.buffer;
            } catch (error) {
                this.fail(error);

                throw error;
            }
        }

        fail(error) {
            if (this.closed) {
                return;
            }

            this.error =
                error ||
                new Error('下载失败');

            this.closed = true;

            if (!this.signal.aborted) {
                this.controller.abort(
                    this.error
                );
            }

            if (this.streamController) {
                try {
                    this.streamController.error(
                        this.error
                    );
                } catch (_) {
                    // 流已经结束
                }
            }

            this.cleanup();
        }

        cancel(reason) {
            if (this.closed) {
                return;
            }

            this.closed = true;

            if (!this.signal.aborted) {
                this.controller.abort(
                    reason || abortError()
                );
            }

            this.cleanup();
        }

        finish() {
            if (this.closed) {
                return;
            }

            this.closed = true;

            this.cleanup();
        }

        cleanup() {
            this.unlink?.();

            this.signal.removeEventListener(
                'abort',
                this.onAbort
            );

            this.pending.clear();

            state.activeControllers.delete(
                this.controller
            );

            if (this.started) {
                state.activeJobs = Math.max(
                    0,
                    state.activeJobs - 1
                );

                this.started = false;
            }
        }
    }

    async function createDownloadJob(options) {
        const job = new StreamDownloadJob(options);

        try {
            return await job.init();
        } catch (error) {
            job.fail(error);

            throw error;
        }
    }

    /* ============================================================
     * 14. 视频样本采集
     *
     * 不直接修改播放器的原始播放地址。
     * 通过 Fetch / XHR 请求阶段选择 CDN，
     * 确保原始 URL 始终存在。
     * ============================================================ */

    const PLAYURL_RE =
        /\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/web\/(?:v2\/)?playurl)(?:\/|$)/i;

    function isPlayURL(value) {
        const u = parseURL(value);

        if (!u) {
            return false;
        }

        if (
            !/(?:^|\.)bilibili\.com$/i
                .test(u.hostname)
        ) {
            return false;
        }

        return PLAYURL_RE.test(
            u.pathname
        );
    }

    function extractURLs(item) {
        if (
            !item ||
            typeof item !== 'object'
        ) {
            return [];
        }

        const list = [
            item.baseUrl,
            item.base_url,
            item.url
        ];

        for (const key of [
            'backupUrl',
            'backup_url'
        ]) {
            if (Array.isArray(item[key])) {
                list.push(...item[key]);
            }
        }

        return Array.from(
            new Set(
                list.filter(
                    value =>
                        typeof value === 'string' &&
                        isMediaURL(value)
                )
            )
        );
    }

    function acceptVideoSample(
        item,
        isDurl = false
    ) {
        const urls = extractURLs(item);

        if (!urls.length) {
            return;
        }

        const mime = String(
            item.mimeType ||
            item.mime_type ||
            ''
        );

        if (/^audio\//i.test(mime)) {
            return;
        }

        const valid = urls.filter(
            url => !looksLikeAudio(url)
        );

        if (!valid.length) {
            return;
        }

        const url =
            valid.find(value => {
                const u = parseURL(value);

                return u?.hostname.startsWith(
                    'upos-'
                );
            }) ||
            valid[0];

        let score = isDurl
            ? 100
            : 1000;

        const bandwidth = Math.max(
            0,
            Number(item.bandwidth) || 0
        );

        const height = Math.max(
            0,
            Number(item.height) || 0
        );

        score += Math.min(
            bandwidth / 10000,
            5000
        );

        score += Math.min(height, 4320);

        if (/^video\//i.test(mime)) {
            score += 500;
        }

        if (
            !state.sample ||
            score >= state.sampleScore
        ) {
            state.sample = url;

            state.sampleScore = score;

            state.samplePage = location.href;

            log(
                '已获得视频测速样本',
                parseURL(url)?.hostname
            );
        }
    }

    function inspectPlayData(
        obj,
        depth = 0,
        seen = new WeakSet()
    ) {
        if (
            !obj ||
            typeof obj !== 'object' ||
            depth > 8 ||
            seen.has(obj)
        ) {
            return;
        }

        seen.add(obj);

        const dash = obj.dash;

        if (
            dash &&
            Array.isArray(dash.video)
        ) {
            for (const video of dash.video) {
                acceptVideoSample(video);
            }
        }

        // 明确不采集 dash.audio、dolby.audio、
        // flac.audio 等音频数据。

        if (Array.isArray(obj.durl)) {
            for (const item of obj.durl) {
                acceptVideoSample(
                    item,
                    true
                );
            }
        }

        for (const key of [
            'data',
            'result',
            'video_info',
            'videoInfo',
            'playurl',
            'play_url',
            'playinfo',
            'playInfo'
        ]) {
            if (obj[key]) {
                inspectPlayData(
                    obj[key],
                    depth + 1,
                    seen
                );
            }
        }

        if (depth === 0) {
            onSample();
        }
    }

    function safeInspect(data) {
        try {
            inspectPlayData(data);
        } catch (error) {
            warn(
                '解析播放信息失败',
                error
            );
        }
    }

    function onSample() {
        if (
            !cfg.enabled ||
            !cfg.autoTest ||
            !state.sample ||
            state.autoTried ||
            state.testing
        ) {
            return;
        }

        const fresh =
            Date.now() - cfg.testedAt >= 0 &&
            Date.now() - cfg.testedAt <
            LIMIT.TEST_VALID_MS;

        const hasResult =
            Object.values(cfg.results)
                .some(result =>
                    Number(result?.speed) > 0
                );

        if (fresh && hasResult) {
            return;
        }

        state.autoTried = true;

        clearTimeout(state.autoTimer);

        state.autoTimer = setTimeout(
            () => {
                if (
                    cfg.enabled &&
                    cfg.autoTest &&
                    state.sample &&
                    !state.testing
                ) {
                    runTest(false);
                }
            },
            LIMIT.AUTO_TEST_DELAY
        );
    }

    /* ============================================================
     * 15. 首屏 __playinfo__ 监听
     * ============================================================ */

    function installPlayInfoHook() {
        try {
            const descriptor =
                Object.getOwnPropertyDescriptor(
                    W,
                    '__playinfo__'
                );

            if (
                descriptor &&
                (
                    !descriptor.configurable ||
                    descriptor.get ||
                    descriptor.set ||
                    descriptor.writable === false
                )
            ) {
                safeInspect(W.__playinfo__);

                return;
            }

            let value = W.__playinfo__;

            if (value) {
                safeInspect(value);
            }

            Object.defineProperty(
                W,
                '__playinfo__',
                {
                    configurable: true,

                    enumerable:
                        descriptor?.enumerable ??
                        true,

                    get() {
                        return value;
                    },

                    set(newValue) {
                        value = newValue;

                        safeInspect(newValue);
                    }
                }
            );
        } catch (error) {
            warn(
                '__playinfo__ 监听失败',
                error
            );
        }
    }

    installPlayInfoHook();

    /* ============================================================
     * 16. Fetch 请求接管
     * ============================================================ */

    function getInputURL(input) {
        if (typeof input === 'string') {
            return input;
        }

        if (input instanceof URL) {
            return input.href;
        }

        if (input instanceof Request) {
            return input.url;
        }

        return String(input);
    }

    function getMediaRequestOptions(req) {
        const opts = {
            cache: req.cache,
            redirect: req.redirect,
            referrerPolicy: req.referrerPolicy
        };

        if (
            req.referrer &&
            req.referrer !== 'about:client'
        ) {
            opts.referrer = req.referrer;
        }

        return opts;
    }

    function makeStreamResponse(job) {
        const response = new Response(
            job.createStream(),
            {
                status: 206,

                statusText: 'Partial Content',

                headers: job.responseHeaders()
            }
        );

        // Response 构造器生成的 url 默认是空字符串。
        // 尽可能保留播放器原始 URL。
        try {
            Object.defineProperty(
                response,
                'url',
                {
                    configurable: true,

                    get: () => job.url
                }
            );
        } catch (_) {
            // 不影响响应体读取
        }

        return response;
    }

    W.fetch = async function (
        input,
        init
    ) {
        let url;

        try {
            url = getInputURL(input);
        } catch (_) {
            return rawFetch(input, init);
        }

        /*
         * 播放信息接口：
         * 通过 clone() 旁路读取样本，
         * 不修改播放器原始接口响应。
         */
        if (isPlayURL(url)) {
            const response = await rawFetch(
                input,
                init
            );

            if (response.ok) {
                try {
                    response.clone()
                        .json()
                        .then(safeInspect)
                        .catch(() => {});
                } catch (_) {
                    // 不影响播放器
                }
            }

            return response;
        }

        if (
            !cfg.enabled ||
            !isMediaURL(url)
        ) {
            return rawFetch(input, init);
        }

        if (
            typeof ReadableStream === 'undefined'
        ) {
            return rawFetch(input, init);
        }

        let req;

        try {
            const method = String(
                init?.method ||
                (
                    input instanceof Request
                        ? input.method
                        : 'GET'
                )
            ).toUpperCase();

            if (method !== 'GET') {
                return rawFetch(input, init);
            }

            req = new Request(input, init);
        } catch (_) {
            return rawFetch(input, init);
        }

        if (
            req.method !== 'GET' ||
            req.mode === 'no-cors' ||
            req.mode === 'same-origin' ||
            req.credentials === 'include' ||
            req.integrity ||
            req.keepalive ||
            req.redirect !== 'follow' ||
            !canAccelerateHeaders(req.headers)
        ) {
            return rawFetch(input, init);
        }

        const range = parseRange(
            req.headers.get('Range')
        );

        if (
            !shouldAccelerate(
                req.url,
                range
            )
        ) {
            return rawFetch(input, init);
        }

        let job = null;

        try {
            checkAbort(req.signal);

            job = await createDownloadJob({
                url: req.url,

                range,

                signal: req.signal,

                headers: req.headers,

                requestOptions:
                    getMediaRequestOptions(req)
            });

            checkAbort(req.signal);

            return makeStreamResponse(job);
        } catch (error) {
            job?.cancel(error);

            if (req.signal.aborted) {
                throw (
                    req.signal.reason ||
                    abortError()
                );
            }

            warn(
                'Fetch 接管失败，原始请求回退',
                error
            );

            /*
             * 此时尚未向调用方返回合成 Response，
             * 可以完整地恢复原生 Fetch 请求。
             */
            return rawFetch(input, init);
        }
    };

    /* ============================================================
     * 17. XHR 播放信息监听
     * ============================================================ */

    const xhrRecords = new WeakMap();

    function observePlayXHR(xhr, record) {
        const onLoad = () => {
            if (
                xhrRecords.get(xhr) !== record
            ) {
                return;
            }

            try {
                if (
                    xhr.status < 200 ||
                    xhr.status >= 300
                ) {
                    return;
                }

                const type = xhr.responseType;

                if (type === 'json') {
                    safeInspect(xhr.response);
                } else if (
                    type === '' ||
                    type === 'text'
                ) {
                    safeInspect(
                        JSON.parse(
                            xhr.responseText
                        )
                    );
                }
            } catch (_) {
                // 原始 XHR 正常传递
            }
        };

        xhr.addEventListener(
            'load',
            onLoad,
            { once: true }
        );

        record.removeObserver = () => {
            xhr.removeEventListener(
                'load',
                onLoad
            );
        };
    }

    /* ============================================================
     * 18. XHR 兼容辅助函数
     * ============================================================ */

    const XHR_OVERRIDE_KEYS = [
        'readyState',
        'status',
        'statusText',
        'responseURL',
        'response',
        'responseText',
        'responseXML',
        'getResponseHeader',
        'getAllResponseHeaders'
    ];

    function restoreXHR(xhr, record) {
        if (!record?.overrides) {
            return;
        }

        for (const k of XHR_OVERRIDE_KEYS) {
            if (!record.overrides.has(k)) {
                continue;
            }

            try {
                const oldDescriptor =
                    record.overrides.get(k);

                if (oldDescriptor) {
                    Object.defineProperty(
                        xhr,
                        k,
                        oldDescriptor
                    );
                } else {
                    delete xhr[k];
                }
            } catch (_) {
                // 忽略不可恢复的非标准浏览器属性
            }
        }

        record.overrides.clear();

        record.overrides = null;
    }

    function defineXHRProperty(
        xhr,
        record,
        name,
        descriptor
    ) {
        if (!record.overrides) {
            record.overrides = new Map();
        }

        if (!record.overrides.has(name)) {
            record.overrides.set(
                name,

                Object.getOwnPropertyDescriptor(
                    xhr,
                    name
                )
            );
        }

        Object.defineProperty(
            xhr,
            name,
            {
                configurable: true,

                ...descriptor
            }
        );
    }

    function fireXHR(
        xhr,
        type,
        loaded = 0,
        total = 0
    ) {
        let event;

        if (type === 'readystatechange') {
            event = new Event(type);
        } else {
            try {
                event = new ProgressEvent(
                    type,
                    {
                        lengthComputable:
                            total > 0,

                        loaded,

                        total
                    }
                );
            } catch (_) {
                event = new Event(type);
            }
        }

        xhr.dispatchEvent(event);
    }

    /* ============================================================
     * 19. XHR 二进制请求接管
     * ============================================================ */

    function takeoverXHR(
        xhr,
        record,
        range,
        args
    ) {
        const controller =
            new AbortController();

        const started = NOW();

        const timeout = Number(xhr.timeout) || 0;

        const responseType = xhr.responseType;

        let timer = null;

        let finished = false;

        let published = false;

        let job = null;

        let readyState = 1;

        let status = 0;

        let statusText = '';

        let responseURL = '';

        let response = null;

        let responseHeaders = new Headers();

        let loaded = 0;

        let total = 0;

        let lastProgress = 0;

        const isCurrent = () =>
            xhrRecords.get(xhr) === record;

        const alive = () =>
            !finished && isCurrent();

        const cleanupTimer = () => {
            clearTimeout(timer);
            timer = null;
        };

        function defineProperties() {
            defineXHRProperty(
                xhr,
                record,
                'readyState',
                {
                    get: () => readyState
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'status',
                {
                    get: () => status
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'statusText',
                {
                    get: () => statusText
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'responseURL',
                {
                    get: () => responseURL
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'response',
                {
                    get: () =>
                        readyState === 4
                            ? response
                            : null
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'responseText',
                {
                    get() {
                        throw new DOMException(
                            '二进制响应不可读取 responseText',
                            'InvalidStateError'
                        );
                    }
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'responseXML',
                {
                    get() {
                        throw new DOMException(
                            '二进制响应不可读取 responseXML',
                            'InvalidStateError'
                        );
                    }
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'getResponseHeader',
                {
                    writable: true,

                    value(name) {
                        if (
                            readyState < 2 ||
                            status === 0
                        ) {
                            return null;
                        }

                        return responseHeaders.get(
                            String(name)
                        );
                    }
                }
            );

            defineXHRProperty(
                xhr,
                record,
                'getAllResponseHeaders',
                {
                    writable: true,

                    value() {
                        if (
                            readyState < 2 ||
                            status === 0
                        ) {
                            return '';
                        }

                        let text = '';

                        responseHeaders.forEach(
                            (value, name) => {
                                text +=
                                    `${name}: ${value}\r\n`;
                            }
                        );

                        return text;
                    }
                }
            );
        }

        function terminate(
            type,
            silent = false
        ) {
            if (finished) {
                return;
            }

            finished = true;

            cleanupTimer();

            record.session = null;

            controller.abort(
                abortError(type)
            );

            job?.cancel(
                abortError(type)
            );

            if (silent || !isCurrent()) {
                return;
            }

            try {
                if (!record.overrides) {
                    defineProperties();
                }
            } catch (_) {
                restoreXHR(xhr, record);
            }

            status = 0;

            statusText = '';

            responseURL = '';

            response = null;

            responseHeaders = new Headers();

            readyState = 4;

            fireXHR(
                xhr,
                'readystatechange'
            );

            if (!isCurrent()) {
                return;
            }

            fireXHR(xhr, type, 0, 0);

            if (!isCurrent()) {
                return;
            }

            fireXHR(
                xhr,
                'loadend',
                0,
                0
            );

            if (
                type === 'abort' &&
                isCurrent()
            ) {
                readyState = 0;
            }
        }

        function fallbackNative() {
            if (!alive()) {
                return;
            }

            finished = true;

            cleanupTimer();

            controller.abort();

            job?.cancel();

            record.session = null;

            restoreXHR(xhr, record);

            if (!isCurrent()) {
                return;
            }

            try {
                if (timeout > 0) {
                    const remaining =
                        timeout -
                        (NOW() - started);

                    if (remaining <= 0) {
                        finished = false;

                        terminate('timeout');

                        return;
                    }

                    xhr.timeout = Math.max(
                        1,
                        Math.ceil(remaining)
                    );

                    xhr.addEventListener(
                        'loadend',
                        () => {
                            if (isCurrent()) {
                                try {
                                    xhr.timeout =
                                        timeout;
                                } catch (_) {
                                    // 忽略
                                }
                            }
                        },
                        { once: true }
                    );
                }

                /*
                 * 原始 open() 从未被篡改，
                 * 因此这里直接恢复浏览器原始下载。
                 */
                rawSend.apply(xhr, args);
            } catch (error) {
                warn(
                    '原生 XHR 回退失败',
                    error
                );

                finished = false;

                terminate('error');
            }
        }

        record.session = {
            abort() {
                terminate('abort');
            },

            dispose() {
                terminate(
                    'abort',
                    true
                );
            }
        };

        if (timeout > 0) {
            timer = setTimeout(
                () => {
                    if (alive()) {
                        terminate('timeout');
                    }
                },
                timeout
            );
        }

        (async () => {
            try {
                job = await createDownloadJob({
                    url: record.url,

                    range,

                    signal: controller.signal,

                    headers: record.headers,

                    requestOptions: {}
                });

                if (!alive()) {
                    job.cancel();

                    return;
                }

                defineProperties();

                published = true;

                total = job.length;

                fireXHR(
                    xhr,
                    'loadstart',
                    0,
                    0
                );

                if (!alive()) {
                    return;
                }

                responseHeaders =
                    job.responseHeaders();

                status = 206;

                statusText =
                    'Partial Content';

                responseURL = record.url;

                readyState = 2;

                fireXHR(
                    xhr,
                    'readystatechange'
                );

                if (!alive()) {
                    return;
                }

                const buffer = await job.collect(
                    (current, size) => {
                        if (!alive()) {
                            return;
                        }

                        loaded = current;

                        total = size;

                        if (readyState !== 3) {
                            readyState = 3;

                            fireXHR(
                                xhr,
                                'readystatechange'
                            );
                        }

                        if (!alive()) {
                            return;
                        }

                        const now = NOW();

                        if (
                            now - lastProgress >= 50 ||
                            loaded === total
                        ) {
                            lastProgress = now;

                            fireXHR(
                                xhr,
                                'progress',
                                loaded,
                                total
                            );
                        }
                    }
                );

                if (!alive()) {
                    return;
                }

                if (responseType === 'blob') {
                    response = new Blob(
                        [buffer],
                        {
                            type: job.type
                        }
                    );
                } else {
                    response = buffer;
                }

                loaded = buffer.byteLength;

                total = loaded;

                finished = true;

                cleanupTimer();

                record.session = null;

                readyState = 4;

                fireXHR(
                    xhr,
                    'readystatechange'
                );

                if (!isCurrent()) {
                    return;
                }

                fireXHR(
                    xhr,
                    'load',
                    loaded,
                    total
                );

                if (!isCurrent()) {
                    return;
                }

                fireXHR(
                    xhr,
                    'loadend',
                    loaded,
                    total
                );
            } catch (error) {
                if (
                    !alive() ||
                    controller.signal.aborted
                ) {
                    return;
                }

                warn(
                    'XHR 下载异常',
                    error
                );

                if (!published) {
                    fallbackNative();
                } else {
                    /*
                     * 已经公布响应头及进度，
                     * 不再伪造第二次完整生命周期。
                     */
                    terminate('error');
                }
            }
        })();
    }

    /* ============================================================
     * 20. 安装 XHR Hook
     * ============================================================ */

    XP.open = function (
        method,
        url,
        ...rest
    ) {
        const previous = xhrRecords.get(this);

        if (previous) {
            previous.session?.dispose();

            previous.removeObserver?.();

            restoreXHR(this, previous);

            xhrRecords.delete(this);
        }

        const parsed = parseURL(String(url));

        const absoluteURL =
            parsed?.href || String(url);

        const record = {
            method: String(method).toUpperCase(),

            url: absoluteURL,

            async:
                rest.length === 0 ||
                rest[0] === undefined ||
                Boolean(rest[0]),

            hasUserInfo:
                rest[1] != null ||
                rest[2] != null,

            headers: new Headers(),

            session: null,

            overrides: null,

            removeObserver: null,

            sent: false
        };

        xhrRecords.set(this, record);

        try {
            const result = rawOpen.call(
                this,
                method,
                url,
                ...rest
            );

            if (isPlayURL(absoluteURL)) {
                observePlayXHR(
                    this,
                    record
                );
            }

            return result;
        } catch (error) {
            xhrRecords.delete(this);

            throw error;
        }
    };

    XP.setRequestHeader = function (
        name,
        value
    ) {
        const record = xhrRecords.get(this);

        if (record?.session) {
            throw new DOMException(
                '请求已经发送',
                'InvalidStateError'
            );
        }

        const result = rawSetHeader.call(
            this,
            name,
            value
        );

        if (record) {
            try {
                record.headers.append(
                    String(name),
                    String(value)
                );
            } catch (_) {
                // 保留原生行为
            }
        }

        return result;
    };

    XP.send = function (...args) {
        const record = xhrRecords.get(this);

        if (!record) {
            return rawSend.apply(
                this,
                args
            );
        }

        if (
            record.session ||
            record.sent
        ) {
            throw new DOMException(
                '请求已经发送',
                'InvalidStateError'
            );
        }

        const type = this.responseType;

        const range = parseRange(
            record.headers.get('Range')
        );

        const supported =
            record.async &&
            record.method === 'GET' &&
            !record.hasUserInfo &&
            !this.withCredentials &&
            this.readyState === 1 &&
            (
                type === 'arraybuffer' ||
                type === 'blob'
            ) &&
            canAccelerateHeaders(
                record.headers
            ) &&
            shouldAccelerate(
                record.url,
                range
            );

        if (!supported) {
            return rawSend.apply(
                this,
                args
            );
        }

        record.sent = true;

        takeoverXHR(
            this,
            record,
            range,
            args
        );

        return undefined;
    };

    XP.abort = function () {
        const record = xhrRecords.get(this);

        if (record?.session) {
            record.session.abort();

            return;
        }

        if (
            record?.overrides &&
            this.readyState === 4
        ) {
            restoreXHR(this, record);
        }

        return rawAbort.call(this);
    };

    /* ============================================================
     * 21. 视频节点测速
     * ============================================================ */

    async function testNode(
        node,
        sample,
        signal
    ) {
        const url = withNode(
            sample,
            node.id
        );

        const offset = Math.floor(
            Math.random() * 32
        ) * KB;

        const start = offset;

        const end =
            start +
            LIMIT.TEST_BYTES - 1;

        try {
            const result = await downloadRange({
                url,

                start,

                end,

                signal,

                timeout: LIMIT.TEST_TIMEOUT,

                stallTimeout: Math.min(
                    LIMIT.STALL_TIMEOUT,
                    3500
                ),

                testing: true,

                priority: 0
            });

            checkAbort(signal);

            const speed =
                result.data.byteLength /
                (result.elapsed / 1000);

            if (
                !Number.isFinite(speed) ||
                speed <= 0
            ) {
                throw new Error('无有效数据');
            }

            node.success(
                result.data.byteLength,
                result.elapsed,
                result.latency
            );

            return {
                speed,

                latency: Math.round(
                    result.latency
                )
            };
        } catch (error) {
            if (signal.aborted) {
                throw (
                    signal.reason ||
                    abortError()
                );
            }

            node.failure(error);

            return {
                err: String(
                    error.message || '失败'
                ).slice(0, 80)
            };
        }
    }

    function stopTest() {
        if (state.testController) {
            state.testController.abort(
                abortError('停止测速')
            );
        }
    }

    async function runTest(manual = true) {
        if (state.testing) {
            if (manual) {
                stopTest();
            }

            return;
        }

        if (!cfg.enabled) {
            ui?.msg(
                '请先启用 CDN 加速',
                'warn'
            );

            return;
        }

        if (!state.sample) {
            ui?.msg(
                '未采集到视频地址，请打开视频页面并播放后重试',
                'warn'
            );

            return;
        }

        clearTimeout(state.autoTimer);

        state.autoTried = true;

        state.testing = true;

        const controller =
            new AbortController();

        state.testController = controller;

        const sample = state.sample;

        const results = {};

        ui?.busy(true);

        try {
            /*
             * 逐节点测速，避免多个测速任务互相争抢带宽，
             * 同时使用低优先级调度。
             */

            for (
                let index = 0;
                index < NODES.length;
                index++
            ) {
                checkAbort(
                    controller.signal
                );

                const config = NODES[index];

                const node = getHealth(
                    config.id
                );

                ui?.msg(
                    `测速 ${index + 1}/${NODES.length}：${config.label}`
                );

                const result = await testNode(
                    node,
                    sample,
                    controller.signal
                );

                results[node.id] = result;

                ui?.renderList(results);

                log(
                    '测速结果',
                    node.id,
                    result
                );
            }

            const successful = NODES
                .map(node => ({
                    ...node,

                    ...results[node.id]
                }))
                .filter(node =>
                    Number(node.speed) > 0
                )
                .sort(
                    (a, b) =>
                        b.speed - a.speed
                );

            if (successful.length) {
                cfg.results = results;

                cfg.testedAt = Date.now();

                const best = successful[0];

                if (cfg.autoSelect) {
                    cfg.node = best.id;
                }

                saveConfig();

                ui?.msg(
                    `完成：${successful.length}/${NODES.length} 个节点可用，最快 ${best.label} ${formatSpeed(best.speed)}`,
                    'ok'
                );
            } else {
                /*
                 * 全部失败时不清空原有成功测速数据，
                 * 避免网络波动导致配置丢失。
                 */
                ui?.msg(
                    '全部测速失败，已保留原测速配置，请检查网络或刷新视频页面',
                    'warn'
                );
            }
        } catch (error) {
            if (controller.signal.aborted) {
                ui?.msg(
                    '测速已停止，保留原有设置',
                    'warn'
                );
            } else {
                warn('测速异常', error);

                ui?.msg(
                    '测速异常：' +
                    String(error.message || error),
                    'warn'
                );
            }
        } finally {
            state.testing = false;

            state.testController = null;

            ui?.busy(false);

            ui?.refresh();
        }
    }

    /* ============================================================
     * 22. 节点恢复及运行控制
     * ============================================================ */

    function resetHealth() {
        for (const node of healthMap.values()) {
            node.reset();
        }

        ui?.renderList();

        ui?.msg(
            '已经解除全部节点冷却限制',
            'ok'
        );
    }

    function resetStatistics() {
        state.currentSpeed = 0;

        state.speedBytes = 0;

        state.totalBytes = 0;

        state.successChunks = 0;

        state.failedChunks = 0;

        state.fallbackChunks = 0;

        state.lastError = '';

        state.lastSpeedTime = NOW();

        ui?.updateStats();

        ui?.msg(
            '运行统计已清空',
            'ok'
        );
    }

    function clearTestResults() {
        stopTest();

        cfg.results = {};

        cfg.testedAt = 0;

        state.autoTried = false;

        clearTimeout(state.autoTimer);

        for (const node of healthMap.values()) {
            node.reset();

            node.speed = 0;

            node.latency = 0;

            node.successes = 0;
        }

        saveConfig();

        ui?.refresh();

        ui?.msg(
            '测速缓存及健康记录已清除',
            'ok'
        );
    }

    function setEnabled(enabled) {
        cfg.enabled = Boolean(enabled);

        saveConfig();

        if (!cfg.enabled) {
            stopTest();

            clearTimeout(state.autoTimer);

            state.autoTried = false;

            /*
             * 不强行中断已经向播放器交付数据的流，
             * 让当前任务完成，新请求直接走原生网络。
             */

            ui?.msg(
                '已停用，新请求使用原始地址',
                'warn'
            );
        } else {
            ui?.msg(
                'CDN 加速已启用',
                'ok'
            );

            onSample();
        }

        ui?.refresh();
    }

    /* ============================================================
     * 23. 首页跳过推荐
     * ============================================================ */

    const FEED_STYLE_ID =
        'bcdn-feed-style-v2';

    let feedObserver = null;

    let feedTimer = null;

    let feedFocused = false;

    let feedInteractionCleanup = null;

    function isHomePage() {
        return (
            location.hostname ===
            'www.bilibili.com' &&
            location.pathname === '/'
        );
    }

    function stopFeedObserver() {
        feedObserver?.disconnect();

        feedObserver = null;

        clearTimeout(feedTimer);

        feedTimer = null;

        feedInteractionCleanup?.();

        feedInteractionCleanup = null;
    }

    function removeFeedStyle() {
        document
            .getElementById(FEED_STYLE_ID)
            ?.remove();
    }

    function installFeedStyle() {
        if (
            !document.documentElement ||
            document.getElementById(
                FEED_STYLE_ID
            )
        ) {
            return;
        }

        const style =
            document.createElement('style');

        style.id = FEED_STYLE_ID;

        /*
         * 不再使用 .bili-grid 之类过于宽泛的选择器，
         * 避免误伤搜索结果、视频页面及其他布局。
         */

        style.textContent = `
            body .bili-feed4-layout,
            body .feed2,
            body .recommended-container_floor-aside,
            body .feed-roll-btn,
            body .floor-single-card,
            body .recommended-container_floor-aside + .feed-roll-btn,
            body .bili-feed4 .container > .recommended-container_floor-aside {
                display: none !important;
                visibility: hidden !important;
            }

            body .bili-feed4-layout,
            body .feed2 {
                min-height: 0 !important;
                height: 0 !important;
                overflow: hidden !important;
            }
        `;

        document.documentElement.appendChild(
            style
        );
    }

    function tryFocusSearch() {
        if (
            !cfg.skipFeed ||
            !isHomePage() ||
            feedFocused
        ) {
            return false;
        }

        const input =
            document.querySelector(
                '.nav-search-input'
            ) ||
            document.querySelector(
                '.nav-search-content input'
            ) ||
            document.querySelector(
                '#nav-searchform input[type="text"]'
            ) ||
            document.querySelector(
                'input[placeholder*="搜索"]'
            );

        if (
            !input ||
            input.disabled ||
            input.readOnly ||
            !input.getClientRects().length
        ) {
            return false;
        }

        const active =
            document.activeElement;

        if (
            active &&
            active !== document.body &&
            active !== document.documentElement &&
            active !== input
        ) {
            return false;
        }

        try {
            input.focus({
                preventScroll: true
            });
        } catch (_) {
            try {
                input.focus();
            } catch (_) {
                return false;
            }
        }

        if (
            document.activeElement === input
        ) {
            feedFocused = true;

            stopFeedObserver();

            return true;
        }

        return false;
    }

    function applyFeed() {
        stopFeedObserver();

        removeFeedStyle();

        feedFocused = false;

        if (
            !cfg.skipFeed ||
            !isHomePage()
        ) {
            return;
        }

        if (!document.documentElement) {
            return;
        }

        installFeedStyle();

        if (tryFocusSearch()) {
            return;
        }

        let scheduled = false;

        feedObserver = new MutationObserver(
            () => {
                if (scheduled) {
                    return;
                }

                scheduled = true;

                requestAnimationFrame(() => {
                    scheduled = false;

                    tryFocusSearch();
                });
            }
        );

        feedObserver.observe(
            document.documentElement,
            {
                childList: true,
                subtree: true
            }
        );

        const onInteraction = event => {
            if (!event.isTrusted) {
                return;
            }

            /*
             * 用户已经开始操作页面时，
             * 停止自动抢占输入焦点。
             */
            feedFocused = true;

            stopFeedObserver();
        };

        document.addEventListener(
            'pointerdown',
            onInteraction,
            true
        );

        document.addEventListener(
            'keydown',
            onInteraction,
            true
        );

        feedInteractionCleanup = () => {
            document.removeEventListener(
                'pointerdown',
                onInteraction,
                true
            );

            document.removeEventListener(
                'keydown',
                onInteraction,
                true
            );
        };

        feedTimer = setTimeout(
            stopFeedObserver,
            LIMIT.FEED_TIMEOUT
        );
    }

    /* ============================================================
     * 24. SPA 路由切换监听
     * ============================================================ */

    let lastPage =
        location.pathname +
        location.search;

    function routeChanged() {
        const current =
            location.pathname +
            location.search;

        if (current === lastPage) {
            return;
        }

        lastPage = current;

        const currentPage =
            new URL(location.href);

        const previousPage =
            parseURL(state.samplePage);

        const videoChanged =
            !previousPage ||
            previousPage.pathname !==
            currentPage.pathname ||
            previousPage.searchParams.get('p') !==
            currentPage.searchParams.get('p');

        if (videoChanged) {
            stopTest();

            clearTimeout(state.autoTimer);

            state.sample = null;

            state.sampleScore = 0;

            state.autoTried = false;

            state.samplePage = location.href;
        }

        applyFeed();

        ui?.refresh();
    }

    function installRouteHook() {
        for (const method of [
            'pushState',
            'replaceState'
        ]) {
            try {
                const original =
                    history[method];

                history[method] = function (
                    ...args
                ) {
                    const result =
                        original.apply(
                            this,
                            args
                        );

                    queueMicrotask(
                        routeChanged
                    );

                    return result;
                };
            } catch (_) {
                // 由低频检查兼容
            }
        }

        W.addEventListener(
            'popstate',
            routeChanged
        );

        W.addEventListener(
            'pageshow',
            routeChanged
        );

        // 兼容部分路由框架重写 History 方法
        setInterval(
            routeChanged,
            2000
        );
    }

    installRouteHook();

    /* ============================================================
     * 25. UI 辅助函数
     * ============================================================ */

    function createElement(
        tag,
        className = '',
        text = ''
    ) {
        const element =
            document.createElement(tag);

        if (className) {
            element.className = className;
        }

        if (text !== '') {
            element.textContent = text;
        }

        return element;
    }

    function appendOption(
        select,
        value,
        label
    ) {
        const option =
            document.createElement('option');

        option.value = String(value);

        option.textContent = label;

        select.appendChild(option);
    }

    function getHealthPercent(node) {
        if (node.cooling) {
            return 0;
        }

        if (!node.effectiveSpeed) {
            return null;
        }

        const fastest = Math.max(
            1,

            ...Array.from(
                healthMap.values()
            ).map(item =>
                item.effectiveSpeed
            )
        );

        const speedScore = clamp(
            node.effectiveSpeed / fastest,
            0,
            1
        );

        const latencyScore =
            1 / (
                1 +
                (node.latency || 100) / 800
            );

        const penalty = Math.min(
            50,
            node.consecutiveFailures * 15
        );

        return clamp(
            Math.round(
                (
                    speedScore * 0.4 +
                    node.successRate * 0.4 +
                    latencyScore * 0.2
                ) * 100 - penalty
            ),
            0,
            100
        );
    }

    /* ============================================================
     * 26. 悬浮控制面板
     * ============================================================ */

    function buildUI() {
        if (W.top !== W) {
            return;
        }

        if (!document.documentElement) {
            return;
        }

        const host =
            document.createElement('div');

        host.id = 'bcdn-pro-host';

        host.style.cssText = `
            position: fixed;
            left: 16px;
            bottom: 16px;
            z-index: 2147483647;
            display: block;
            width: auto;
            height: auto;
            font-family: "Microsoft YaHei", sans-serif;
        `;

        const root = host.attachShadow({
            mode: 'closed'
        });

        root.innerHTML = `
<style>
:host {
    all: initial;
}

* {
    box-sizing: border-box;
}

[hidden] {
    display: none !important;
}

.fab {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;

    min-width: 54px;
    min-height: 48px;

    padding: 7px 10px;

    background: linear-gradient(
        135deg,
        #00aeec,
        #0086c9
    );

    color: #fff;

    border: 1px solid #ffffff28;
    border-radius: 15px;

    box-shadow: 0 4px 16px #0005;

    cursor: pointer;
    user-select: none;

    transition:
        transform .15s,
        background .15s;

    font-family:
        -apple-system,
        BlinkMacSystemFont,
        "Microsoft YaHei",
        sans-serif;
}

.fab:hover {
    transform: translateY(-2px);
}

.fab.off {
    background: #565d6b;
}

.fab-title {
    font-size: 13px;
    font-weight: 800;
    line-height: 18px;
}

.fab-speed {
    margin-top: 2px;
    font-size: 10px;
    white-space: nowrap;
    line-height: 14px;
    font-weight: 600;
}

.panel {
    position: absolute;

    left: 0;
    bottom: calc(100% + 12px);

    width: min(
        390px,
        calc(100vw - 32px)
    );

    max-height: min(
        85vh,
        calc(100vh - 100px)
    );

    overflow: auto;

    padding: 15px;

    border-radius: 16px;
    border: 1px solid #ffffff18;

    background: #171c27;
    color: #e3e8f2;

    box-shadow:
        0 12px 48px #0009;

    font: 13px/1.6
        -apple-system,
        BlinkMacSystemFont,
        "Microsoft YaHei",
        sans-serif;

    scrollbar-width: thin;
    scrollbar-color: #45506a #171c27;
}

.panel::-webkit-scrollbar {
    width: 5px;
}

.panel::-webkit-scrollbar-thumb {
    border-radius: 5px;
    background: #45506a;
}

.row {
    display: flex;

    justify-content: space-between;
    align-items: center;

    gap: 8px;
}

.title {
    font-size: 17px;
    font-weight: 800;

    margin-bottom: 12px;
}

.version {
    font-size: 10px;
    color: #8d9ab0;
    font-weight: 400;
}

.close {
    cursor: pointer;
    color: #a1aec4;
    font-size: 20px;
    line-height: 20px;
}

.close:hover {
    color: #fff;
}

.box {
    background: #202736;

    border: 1px solid #323b50;
    border-radius: 10px;

    padding: 11px;

    margin-bottom: 11px;
}

.box-title {
    font-size: 13px;
    font-weight: 700;
    margin-bottom: 8px;
}

.current {
    color: #4ade80;

    word-break: break-all;

    font-size: 12px;
    font-weight: 700;

    margin: 4px 0 9px;
}

.hint {
    font-size: 11px;
    color: #929fb5;

    margin-top: 6px;
    line-height: 1.6;
}

label {
    display: flex;

    align-items: center;

    gap: 6px;

    cursor: pointer;

    user-select: none;
}

input[type="checkbox"] {
    margin: 0;

    width: 15px;
    height: 15px;

    accent-color: #00aeec;

    flex-shrink: 0;
}

select {
    max-width: 100%;

    height: 30px;

    padding: 3px 7px;

    background: #151b28;
    color: #e3e8f2;

    border: 1px solid #3d4961;
    border-radius: 6px;

    font-size: 12px;

    outline: none;
}

select:focus {
    border-color: #00aeec;
}

.full {
    width: 100%;
}

.setting {
    margin-top: 9px;
}

.stats-grid {
    display: grid;

    grid-template-columns: 1fr 1fr;

    gap: 8px;
}

.stat {
    padding: 8px 9px;

    border-radius: 8px;

    background: #151c29;

    min-width: 0;
}

.stat-name {
    color: #92a0b7;

    font-size: 11px;
}

.stat-value {
    color: #e3e8f2;

    font-size: 15px;
    font-weight: 700;

    margin-top: 2px;

    word-break: break-all;
}

.stat-value.speed {
    color: #4ade80;
}

.stat-value.blue {
    color: #38bdf8;
}

button {
    border: none;
    border-radius: 8px;

    padding: 9px 10px;

    background: #00a1d6;
    color: #fff;

    font-size: 13px;
    font-weight: 700;

    cursor: pointer;

    transition:
        opacity .15s,
        background .15s;

    font-family: inherit;
}

button:hover {
    opacity: .88;
}

button:disabled {
    opacity: .5;
    cursor: not-allowed;
}

button.primary {
    width: 100%;

    padding: 11px;

    font-size: 14px;

    background: linear-gradient(
        135deg,
        #00aeec,
        #008dc8
    );
}

button.stop {
    background: #dc524d;
}

button.secondary {
    flex: 1;

    background: #303c53;

    font-size: 11px;
    font-weight: 500;

    padding: 7px 5px;
}

.msg {
    min-height: 18px;

    margin: 8px 0;

    color: #a5b2c7;

    font-size: 12px;

    word-break: break-word;
}

.msg.ok {
    color: #4ade80;
}

.msg.warn {
    color: #fbbf24;
}

.node-head {
    display: grid;

    grid-template-columns:
        minmax(0, 1fr)
        82px
        47px;

    gap: 5px;

    align-items: center;

    font-size: 11px;
    color: #8d9ab0;

    padding: 4px 2px;
}

.node {
    display: grid;

    grid-template-columns:
        minmax(0, 1fr)
        82px
        47px;

    gap: 5px;

    align-items: center;

    border-bottom: 1px solid #ffffff0a;

    padding: 6px 2px;

    font-size: 12px;

    cursor: pointer;
}

.node:hover {
    background: #ffffff08;
}

.node:last-child {
    border-bottom: none;
}

.node-name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.node-label {
    font-weight: 600;
}

.node-id {
    font-size: 10px;

    color: #8594ad;

    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.node-speed {
    font-size: 11px;

    text-align: right;

    white-space: nowrap;
}

.node-health {
    font-size: 11px;

    text-align: right;

    font-weight: 700;
}

.node.best .node-label {
    color: #4ade80;
}

.node.selected .node-label {
    color: #38bdf8;
}

.node.error .node-speed {
    color: #fb7185;
}

.node.error .node-health {
    color: #fb7185;
}

.node-health.good {
    color: #4ade80;
}

.node-health.medium {
    color: #fbbf24;
}

.node-health.bad {
    color: #fb7185;
}

.node-health.unknown {
    color: #8492ac;
}

.link {
    color: #38bdf8;

    font-size: 12px;

    cursor: pointer;

    text-decoration: none;
}

.link:hover {
    text-decoration: underline;
}

.footer {
    margin-top: 10px;

    font-size: 11px;

    color: #8391ab;
}

.divider {
    height: 1px;

    margin: 10px 0;

    background: #ffffff10;
}

.small {
    font-size: 11px;
    color: #9babc3;
}
</style>

<div
    class="fab"
    id="fab"
    title="B站 CDN 加速 Pro"
>
    <div class="fab-title">CDN</div>
    <div class="fab-speed" id="fabSpeed">
        0 KB/s
    </div>
</div>

<div class="panel" id="panel" hidden>

    <div class="row title">
        <div>
            B站 CDN 加速 Pro
            <span class="version">v${VERSION}</span>
        </div>

        <div class="close" id="close">×</div>
    </div>

    <div class="box">
        <div class="row">
            <label>
                <input type="checkbox" id="enabled">
                <b>启用 CDN 加速</b>
            </label>

            <span class="small" id="runningState">
                运行中
            </span>
        </div>

        <div class="current" id="currentNode"></div>

        <select class="full" id="node"></select>

        <div class="hint">
            首选节点用于单节点下载；多 CDN 模式根据速度和健康状态动态分配。
        </div>
    </div>

    <div class="box">
        <div class="box-title">实时下载状态</div>

        <div class="stats-grid">

            <div class="stat">
                <div class="stat-name">
                    实时下载速度
                </div>
                <div
                    class="stat-value speed"
                    id="speed"
                >
                    0 KB/s
                </div>
            </div>

            <div class="stat">
                <div class="stat-name">
                    已下载流量
                </div>
                <div
                    class="stat-value"
                    id="traffic"
                >
                    0 KB
                </div>
            </div>

            <div class="stat">
                <div class="stat-name">
                    并发 / 全局上限
                </div>
                <div
                    class="stat-value blue"
                    id="concurrency"
                >
                    0 / 10
                </div>
            </div>

            <div class="stat">
                <div class="stat-name">
                    活跃任务 / 排队
                </div>
                <div
                    class="stat-value"
                    id="jobs"
                >
                    0 / 0
                </div>
            </div>

            <div class="stat">
                <div class="stat-name">
                    成功 / 失败分块
                </div>
                <div
                    class="stat-value"
                    id="chunks"
                >
                    0 / 0
                </div>
            </div>

            <div class="stat">
                <div class="stat-name">
                    原始地址补块
                </div>
                <div
                    class="stat-value"
                    id="fallback"
                >
                    0
                </div>
            </div>

        </div>

        <div class="hint" id="lastError"></div>
    </div>

    <div class="box">

        <label>
            <input type="checkbox" id="multi">
            <b>多 CDN 并发分块下载</b>
        </label>

        <div class="row setting">
            <span>单任务并发数</span>
            <select id="threads"></select>
        </div>

        <div class="row setting">
            <span>页面全局并发限制</span>
            <select id="globalLimit"></select>
        </div>

        <div class="hint">
            分块大小 256 KB～2 MB，使用平滑加权轮询。
            单次请求最长 15 秒，连续 4.5 秒无数据自动换源。
        </div>

        <div class="divider"></div>

        <label class="setting">
            <input type="checkbox" id="autoTest">
            自动测速（24 小时有效）
        </label>

        <label class="setting">
            <input type="checkbox" id="autoSelect">
            测速完成后自动选择最快节点
        </label>

        <label class="setting">
            <input type="checkbox" id="showSpeed">
            悬浮按钮显示实时下载速度
        </label>

        <label class="setting">
            <input type="checkbox" id="skipFeed">
            首页跳过推荐并聚焦搜索框
        </label>

        <label class="setting">
            <input type="checkbox" id="debug">
            开启控制台调试日志
        </label>

    </div>

    <button class="primary" id="test">
        ⚡ 视频测速并选择最快节点
    </button>

    <div class="msg" id="message"></div>

    <div class="box">

        <div class="row box-title">
            <span>CDN 节点健康状态</span>

            <span
                class="small"
                id="availableNodes"
            ></span>
        </div>

        <div class="node-head">
            <span>节点名称</span>

            <span style="text-align:right">
                速度 / 状态
            </span>

            <span style="text-align:right">
                健康
            </span>
        </div>

        <div id="nodeList"></div>

        <div class="hint">
            点击节点可手动指定首选节点。
            失败节点会自动冷却，冷却结束后重新加入探测。
        </div>

    </div>

    <div class="row">

        <button
            class="secondary"
            id="resetHealth"
        >
            恢复节点
        </button>

        <button
            class="secondary"
            id="resetStats"
        >
            清空统计
        </button>

        <button
            class="secondary"
            id="clearTests"
        >
            清除测速
        </button>

    </div>

    <div class="footer">

        <div class="row">
            <span id="testedAt">
                暂无测速记录
            </span>

            <span class="link" id="help">
                使用说明
            </span>
        </div>

        <div class="hint">
            新设置对后续请求生效。
            速度统计仅包括脚本接管的媒体流量，不包含测速流量。
        </div>

    </div>

</div>
        `;

        const $ = id =>
            root.getElementById(id);

        for (const node of NODES) {
            appendOption(
                $('node'),
                node.id,
                `${node.label} · ${node.id}`
            );
        }

        for (let i = 1; i <= 16; i++) {
            appendOption(
                $('threads'),
                i,
                String(i)
            );
        }

        for (let i = 2; i <= 24; i++) {
            appendOption(
                $('globalLimit'),
                i,
                String(i)
            );
        }

        const api = {
            msg(text, className = '') {
                $('message').textContent = text;

                $('message').className =
                    'msg ' + className;
            },

            busy(busy) {
                $('test').textContent = busy
                    ? '■ 停止测速'
                    : '⚡ 视频测速并选择最快节点';

                $('test').classList.toggle(
                    'stop',
                    busy
                );
            },

            refresh() {
                $('enabled').checked =
                    cfg.enabled;

                $('multi').checked =
                    cfg.multi;

                $('autoTest').checked =
                    cfg.autoTest;

                $('autoSelect').checked =
                    cfg.autoSelect;

                $('showSpeed').checked =
                    cfg.showSpeed;

                $('skipFeed').checked =
                    cfg.skipFeed;

                $('debug').checked =
                    cfg.debug;

                $('node').value =
                    cfg.node;

                $('threads').value =
                    String(cfg.threads);

                $('globalLimit').value =
                    String(cfg.globalLimit);

                $('threads').disabled =
                    !cfg.multi;

                $('currentNode').textContent =
                    `首选：${labelOf(cfg.node)} · ${cfg.node}`;

                $('runningState').textContent =
                    cfg.enabled
                        ? '运行中'
                        : '已停用';

                $('fab').classList.toggle(
                    'off',
                    !cfg.enabled
                );

                $('fabSpeed').hidden =
                    !cfg.showSpeed;

                $('testedAt').textContent =
                    cfg.testedAt
                        ? '上次测速：' +
                          new Date(
                              cfg.testedAt
                          ).toLocaleString()
                        : '暂无测速记录';

                api.updateStats();

                api.renderList();
            },

            updateStats() {
                const speedText = formatSpeed(
                    state.currentSpeed
                );

                $('fabSpeed').textContent =
                    cfg.enabled
                        ? speedText
                        : '已停用';

                $('speed').textContent =
                    speedText;

                $('traffic').textContent =
                    formatBytes(
                        state.totalBytes
                    );

                $('concurrency').textContent =
                    `${scheduler.running} / ${cfg.globalLimit}`;

                $('jobs').textContent =
                    `${state.activeJobs} / ${scheduler.waiting}`;

                $('chunks').textContent =
                    `${state.successChunks} / ${state.failedChunks}`;

                $('fallback').textContent =
                    String(
                        state.fallbackChunks
                    );

                $('lastError').textContent =
                    state.lastError
                        ? '最近异常：' +
                          state.lastError.slice(
                              0,
                              100
                          )
                        : '';

                if (
                    !$('panel').hidden &&
                    !state.testing
                ) {
                    api.renderList();
                }
            },

            renderList(liveResults = null) {
                const list = $('nodeList');

                const fragment =
                    document.createDocumentFragment();

                const rows = NODES.map(
                    config => {
                        const health =
                            getHealth(
                                config.id
                            );

                        const result =
                            liveResults?.[
                                config.id
                            ] ||
                            cfg.results[
                                config.id
                            ] ||
                            {};

                        const speed =
                            liveResults?.[
                                config.id
                            ]?.speed ||
                            health.effectiveSpeed ||
                            result.speed ||
                            0;

                        return {
                            config,
                            health,
                            result,
                            speed,
                            score:
                                getHealthPercent(
                                    health
                                )
                        };
                    }
                );

                rows.sort((a, b) => {
                    if (
                        a.health.cooling !==
                        b.health.cooling
                    ) {
                        return a.health.cooling
                            ? 1
                            : -1;
                    }

                    return (
                        b.speed - a.speed
                    );
                });

                const best = rows.find(
                    row =>
                        row.speed > 0 &&
                        !row.health.cooling
                );

                const available = rows.filter(
                    row =>
                        row.speed > 0 &&
                        row.health.available
                ).length;

                $('availableNodes').textContent =
                    `${available}/${NODES.length} 可用`;

                for (const row of rows) {
                    const {
                        config,
                        health,
                        result,
                        speed,
                        score
                    } = row;

                    const item =
                        createElement(
                            'div',
                            'node'
                        );

                    if (row === best) {
                        item.classList.add(
                            'best'
                        );
                    }

                    if (
                        config.id === cfg.node
                    ) {
                        item.classList.add(
                            'selected'
                        );
                    }

                    if (
                        health.cooling ||
                        (
                            !speed &&
                            result.err
                        )
                    ) {
                        item.classList.add(
                            'error'
                        );
                    }

                    const name =
                        createElement(
                            'div',
                            'node-name'
                        );

                    const label =
                        createElement(
                            'div',
                            'node-label',

                            (
                                row === best
                                    ? '★ '
                                    : ''
                            ) +

                            config.label +

                            (
                                config.id ===
                                cfg.node
                                    ? ' ✓'
                                    : ''
                            )
                        );

                    const id =
                        createElement(
                            'div',
                            'node-id',
                            config.id
                        );

                    name.append(
                        label,
                        id
                    );

                    let statusText = '';

                    if (health.cooling) {
                        statusText =
                            health.statusText;
                    } else if (
                        health.needsProbe ||
                        health.probing
                    ) {
                        statusText =
                            health.statusText;
                    } else if (speed > 0) {
                        statusText =
                            formatSpeed(speed);
                    } else if (result.err) {
                        statusText = '测速失败';
                    } else {
                        statusText = '未测速';
                    }

                    const speedElement =
                        createElement(
                            'div',
                            'node-speed',
                            statusText
                        );

                    let scoreClass = 'unknown';

                    if (score !== null) {
                        if (score >= 75) {
                            scoreClass = 'good';
                        } else if (
                            score >= 45
                        ) {
                            scoreClass = 'medium';
                        } else {
                            scoreClass = 'bad';
                        }
                    }

                    const healthElement =
                        createElement(
                            'div',

                            'node-health ' +
                            scoreClass,

                            score === null
                                ? '--'
                                : String(score)
                        );

                    item.title = [
                        config.id,

                        '状态：' +
                        health.statusText,

                        '实时速度：' +
                        formatSpeed(
                            health.speed
                        ),

                        '历史测速：' +
                        formatSpeed(
                            health.testSpeed
                        ),

                        '响应延迟：' +
                        Math.round(
                            health.latency
                        ) +
                        ' ms',

                        '成功次数：' +
                        health.successes,

                        '失败次数：' +
                        health.failures,

                        '连续失败：' +
                        health.consecutiveFailures,

                        '正在请求：' +
                        health.inflight,

                        '最近错误：' +
                        (
                            health.lastError ||
                            result.err ||
                            '无'
                        )
                    ].join('\n');

                    item.append(
                        name,
                        speedElement,
                        healthElement
                    );

                    item.addEventListener(
                        'click',
                        () => {
                            cfg.node =
                                config.id;

                            // 用户手动选择时允许重新尝试
                            health.reset();

                            saveConfig();

                            api.refresh();

                            api.msg(
                                '已选择首选节点：' +
                                config.label,
                                'ok'
                            );
                        }
                    );

                    fragment.appendChild(
                        item
                    );
                }

                list.replaceChildren(
                    fragment
                );
            }
        };

        /* ---------------- UI 事件 ---------------- */

        $('fab').addEventListener(
            'click',
            () => {
                $('panel').hidden =
                    !$('panel').hidden;

                if (!$('panel').hidden) {
                    api.refresh();
                }
            }
        );

        $('close').addEventListener(
            'click',
            () => {
                $('panel').hidden = true;
            }
        );

        $('enabled').addEventListener(
            'change',
            event => {
                setEnabled(
                    event.target.checked
                );
            }
        );

        $('node').addEventListener(
            'change',
            event => {
                const id = event.target.value;

                if (!NODE_IDS.has(id)) {
                    return;
                }

                cfg.node = id;

                getHealth(id)?.reset();

                saveConfig();

                api.refresh();

                api.msg(
                    '已指定首选节点：' +
                    labelOf(id),
                    'ok'
                );
            }
        );

        $('multi').addEventListener(
            'change',
            event => {
                cfg.multi =
                    event.target.checked;

                saveConfig();

                api.refresh();

                api.msg(
                    cfg.multi
                        ? '多 CDN 分块已启用'
                        : '已切换为单节点模式',
                    'ok'
                );
            }
        );

        $('threads').addEventListener(
            'change',
            event => {
                cfg.threads = clamp(
                    Number(
                        event.target.value
                    ),
                    1,
                    16
                );

                saveConfig();

                api.refresh();

                api.msg(
                    `单任务并发已设置为 ${cfg.threads}`,
                    'ok'
                );
            }
        );

        $('globalLimit').addEventListener(
            'change',
            event => {
                cfg.globalLimit = clamp(
                    Number(
                        event.target.value
                    ),
                    2,
                    24
                );

                saveConfig();

                scheduler.pump();

                api.refresh();

                api.msg(
                    `页面全局并发限制：${cfg.globalLimit}`,
                    'ok'
                );
            }
        );

        $('autoTest').addEventListener(
            'change',
            event => {
                cfg.autoTest =
                    event.target.checked;

                saveConfig();

                if (cfg.autoTest) {
                    state.autoTried = false;

                    onSample();
                } else {
                    clearTimeout(
                        state.autoTimer
                    );
                }

                api.msg(
                    cfg.autoTest
                        ? '自动测速已开启'
                        : '自动测速已关闭',
                    'ok'
                );
            }
        );

        $('autoSelect').addEventListener(
            'change',
            event => {
                cfg.autoSelect =
                    event.target.checked;

                saveConfig();
            }
        );

        $('showSpeed').addEventListener(
            'change',
            event => {
                cfg.showSpeed =
                    event.target.checked;

                saveConfig();

                api.refresh();
            }
        );

        $('skipFeed').addEventListener(
            'change',
            event => {
                cfg.skipFeed =
                    event.target.checked;

                saveConfig();

                applyFeed();

                api.msg(
                    cfg.skipFeed
                        ? '首页推荐已隐藏'
                        : '首页推荐已恢复',
                    'ok'
                );
            }
        );

        $('debug').addEventListener(
            'change',
            event => {
                cfg.debug =
                    event.target.checked;

                saveConfig();

                api.msg(
                    cfg.debug
                        ? '调试日志已开启'
                        : '调试日志已关闭',
                    'ok'
                );
            }
        );

        $('test').addEventListener(
            'click',
            () => {
                runTest(true);
            }
        );

        $('resetHealth').addEventListener(
            'click',
            resetHealth
        );

        $('resetStats').addEventListener(
            'click',
            resetStatistics
        );

        $('clearTests').addEventListener(
            'click',
            clearTestResults
        );

        $('help').addEventListener(
            'click',
            () => {
                alert(
                    [
                        '【B站 CDN 加速 Pro】',

                        '',

                        '1. 打开任意 B站视频并播放。',

                        '',

                        '2. 点击“视频测速并选择最快节点”，脚本将使用当前视频轨道进行测速。',

                        '',

                        '3. 推荐单任务并发 4～8，全局并发 8～12。',

                        '',

                        '4. 多 CDN 模式会根据节点速度、延迟、成功率和当前负载进行动态分配。',

                        '',

                        '5. 节点请求失败后会进入冷却状态，冷却结束后自动重新探测。',

                        '',

                        '6. 分块必须通过 Content-Range 严格校验，不合格的节点会被放弃。',

                        '',

                        '7. 所有替换节点失败时，优先回退播放器原始地址。',

                        '',

                        '8. Fetch 使用流式输出，XHR 二进制响应需要完成合并后返回。',

                        '',

                        '9. 首页跳过推荐只是隐藏推荐区域，不会修改账号设置。',

                        '',

                        '10. 如果出现播放异常，关闭加速并刷新页面即可恢复原生请求。',

                        '',

                        '测速理论最大媒体数据量约 30 MB，实际流量可能因失败重试和网络协议有所增加。'
                    ].join('\n')
                );
            }
        );

        document.documentElement.appendChild(
            host
        );

        ui = api;

        api.refresh();

        api.busy(state.testing);

        if (state.sample) {
            api.msg(
                '已经采集到视频测速样本',
                'ok'
            );
        }
    }

    /* ============================================================
     * 27. 多标签页配置同步
     * ============================================================ */

    W.addEventListener(
        'storage',
        event => {
            if (event.key !== KEY) {
                return;
            }

            cfg = loadConfig();

            scheduler.pump();

            if (!cfg.enabled) {
                stopTest();

                clearTimeout(
                    state.autoTimer
                );
            }

            applyFeed();

            ui?.refresh();

            log(
                '已经同步其他标签页的配置'
            );
        }
    );

    /* ============================================================
     * 28. 页面生命周期
     * ============================================================ */

    W.addEventListener(
        'pagehide',
        () => {
            stopTest();

            clearTimeout(
                state.autoTimer
            );

            stopFeedObserver();

            for (
                const controller of
                Array.from(
                    state.activeControllers
                )
            ) {
                try {
                    controller.abort(
                        abortError('页面离开')
                    );
                } catch (_) {
                    // 忽略
                }
            }
        }
    );

    W.addEventListener(
        'pageshow',
        event => {
            if (!event.persisted) {
                return;
            }

            state.autoTried = false;

            applyFeed();

            onSample();

            ui?.refresh();
        }
    );

    /* ============================================================
     * 29. 初始化
     * ============================================================ */

    function ready(callback) {
        if (
            document.readyState === 'loading'
        ) {
            document.addEventListener(
                'DOMContentLoaded',
                callback,
                { once: true }
            );
        } else {
            callback();
        }
    }

    /*
     * document-start 阶段尽早隐藏首页推荐，
     * 减少推荐页面先显示再隐藏的闪烁现象。
     */

    if (
        document.documentElement &&
        cfg.skipFeed &&
        isHomePage()
    ) {
        installFeedStyle();
    }

    ready(() => {
        try {
            buildUI();
        } catch (error) {
            console.error(
                '[BCDN] 控制面板初始化失败',
                error
            );
        }

        try {
            applyFeed();
        } catch (error) {
            warn(
                '首页优化初始化失败',
                error
            );
        }

        try {
            if (
                !state.sample &&
                W.__playinfo__
            ) {
                safeInspect(
                    W.__playinfo__
                );
            }
        } catch (_) {
            // 忽略
        }

        onSample();

        log(
            'B站 CDN 加速 Pro 初始化完成',
            VERSION
        );
    });

})();
