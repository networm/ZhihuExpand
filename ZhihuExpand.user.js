// ==UserScript==
// @name         知乎问题评论展开
// @namespace    http://tampermonkey.net/
// @version      2026-10-16-1
// @description  滚动到底部若干次，模拟点击展开长文与所有评论，供 SingleFile 保存用；支持问题/回答、专栏文章、想法
// @author       You
// @match        https://www.zhihu.com/question/*
// @match        https://www.zhihu.com/pin/*
// @match        https://zhuanlan.zhihu.com/p/*
// @match        https://www.zhihu.com/p/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=zhihu.com
// @grant        none
// @license      GPL-3.0 License
// @downloadURL https://update.greasyfork.org/scripts/494012/%E7%9F%A5%E4%B9%8E%E8%AF%84%E8%AE%BA%E5%B1%95%E5%BC%80.user.js
// @updateURL https://update.greasyfork.org/scripts/494012/%E7%9F%A5%E4%B9%8E%E8%AF%84%E8%AE%BA%E5%B1%95%E5%BC%80.meta.js
// ==/UserScript==

/*
 * 页面类型：
 *   question —— www.zhihu.com/question/<id>[/answer/<id>]：操作栏第 2 个按钮是“评论”，点击后弹出评论区
 *   article  —— zhuanlan.zhihu.com/p/<id>（含 www.zhihu.com/p/<id> 别名）：评论内联，操作栏含 BottomActions-CommentBtn
 *   pin      —— www.zhihu.com/pin/<id>：想法正文 + 内联评论，操作栏为 ContentItem-actions PinToolbar-actions
 *
 * 真实 DOM 实测结论（决定了下面的实现细节）：
 *   1. 知乎按钮文本普遍带字面 U+200B（零宽空格），例如 "\u200B7 条评论"，所以文本匹配前必须剥离零宽字符；
 *   2. 赞同按钮旁边紧跟一个文本为空的“反对”按钮（VoteButton--down），位置型选择器（nth-child）可能点到反对，
 *      因此所有点击都先用文本校验，赞同/喜欢/收藏/分享等一律列入黑名单；
 *   3. 回复折叠按钮形如 <button class="Button Button--secondary Button--grey css-7dh30y">展开其他 3 条回复</button>；
 *   4. 脚本自身耗时是硬约束（< 9s），因此所有循环都带轮次上限，并受全局 deadlineMs 约束。
 */

const CONFIG = {
    deadlineMs: 8200,          // 硬预算：脚本自身耗时必须小于 9s，留出收尾余量
    scrollMaxRounds: 10,       // 页面高度不再增长就提前退出（想法页约 3 轮即可）
    scrollDelay: 100,
    clickDelay: 120,
    settleDelay: 250,
    maxPasses: 4,              // “点到稳定”的最大轮数，防死循环
    closeCommentOverlay: true, // 打开评论弹层后是否关闭（仅 question 类型）
    rerunOnRouteChange: true,  // 知乎是 SPA，站内跳转到受支持路由时重跑一次
};

const sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay));
const log = (...args) => console.log('[知乎展开]', ...args);

// 预算控制
let T0 = performance.now();
const remaining = () => CONFIG.deadlineMs - (performance.now() - T0);
const pause = (ms) => sleep(Math.max(0, Math.min(ms, remaining())));

// 文本工具：剥离零宽字符后再比较，避免 "\u200B9 条评论" 这类文本匹配失败
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const textOf = (el) => (el && el.textContent ? el.textContent : '').replace(ZERO_WIDTH, '').replace(/\s+/g, ' ').trim();

const RE_QUESTION_MORE = /^显示全部$/;
const RE_LONG_TEXT = /^(展开阅读全文|展开全文|显示全部)$/;
const RE_REPLY = /^(展开其他|查看全部|展开更多)\s*[\d,]*\s*条回复$/;
const RE_DANGER = /^(赞同|喜欢|收藏|分享|关注|举报|反对|申请转载|发布)/;
const isDangerous = (label) => !label || RE_DANGER.test(label) || label === '回复';
// 评论入口文案：实测为“评论”“9 条评论”（前面常带 U+200B），此处放宽以兼容“添加评论/写评论/评论（12）”
const isCommentLabel = (label) =>
    /^(评论|添加评论|写评论)$/.test(label) || /条评论$/.test(label) || /^评论[\s（(]/.test(label);

const clicked = new WeakSet();
let running = false;

function pageKind() {
    const { pathname } = location;
    if (/^\/question\//.test(pathname)) return 'question';
    if (/^\/pin\//.test(pathname)) return 'pin';
    if (/^\/p\/\d+/.test(pathname)) return 'article';
    return 'unknown';
}

function findButtons(re, scope = document) {
    return Array.from(scope.querySelectorAll('button, [role="button"], a')).filter((el) => re.test(textOf(el)));
}

function clickOnce(el, label) {
    if (!el || !el.isConnected || clicked.has(el)) return false;
    const text = textOf(el);
    if (isDangerous(text)) {
        log(`跳过疑似互动按钮（${label}）: ${text}`);
        return false;
    }
    try {
        el.click();
        clicked.add(el);
        return true;
    } catch (e) {
        console.error('[知乎展开] 点击失败', label, e);
        return false;
    }
}

/** 单轮点击：用于“评论”这类点第二次可能被收起/切换的按钮 */
async function clickAllOnce(getEls, label) {
    const els = getEls().filter((el) => el && el.isConnected && !clicked.has(el) && !isDangerous(textOf(el)));
    log(`找到 ${els.length} 个${label}`);
    let count = 0;
    for (let i = 0; i < els.length; i++) {
        if (remaining() <= 0) {
            log('已到时间预算上限，停止点击');
            break;
        }
        if (clickOnce(els[i], label)) {
            count++;
            log(`点击了第 ${count} 个${label}`);
        }
        await pause(CONFIG.clickDelay);
    }
    return count;
}

/** 反复点击到稳定：用于“展开其他回复”这类点开后会继续出现新按钮的场景 */
async function expandUntilStable(getEls, label) {
    let count = 0;
    for (let pass = 0; pass < CONFIG.maxPasses && remaining() > 0; pass++) {
        const els = getEls().filter((el) => el && el.isConnected && !clicked.has(el) && !isDangerous(textOf(el)));
        if (!els.length) break;
        for (const el of els) {
            if (remaining() <= 0) break;
            if (clickOnce(el, label)) count++;
            await pause(CONFIG.clickDelay);
        }
        await pause(CONFIG.settleDelay);
    }
    log(`展开 ${count} 个${label}`);
    return count;
}

/** 滚动到底部：页面高度不再增长即提前退出 */
async function scrollToBottom() {
    let last = -1;
    let stable = 0;
    for (let i = 0; i < CONFIG.scrollMaxRounds && remaining() > 0; i++) {
        const height = document.documentElement.scrollHeight;
        window.scrollTo(0, height);
        window.scrollBy(0, -100);
        stable = height === last ? stable + 1 : 0;
        last = height;
        if (stable >= 2) break;
        await pause(CONFIG.scrollDelay);
    }
}

const questionMoreCandidates = () => {
    const byClass = document.querySelector('button.QuestionRichText-more');
    const byText = findButtons(RE_QUESTION_MORE);
    return Array.from(new Set([byClass, ...byText].filter(Boolean)));
};

const longTextCandidates = () => {
    const byClass = Array.from(document.querySelectorAll('button[class*="expandButton"]'));
    return Array.from(new Set([...byClass, ...findButtons(RE_LONG_TEXT)]));
};

const replyCandidates = () => findButtons(RE_REPLY);

/** 评论区按钮：语义类优先，旧的位置型选择器只作为候选（必须文本校验才点） */
const commentCandidates = () => {
    const legacy = Array.from(document.querySelectorAll('div.ContentItem-actions > button:nth-child(2)'));
    const semantic = Array.from(
        document.querySelectorAll(
            'button[class*="BottomActions-CommentBtn"], [class*="ContentItem-actions"] button, [class*="PinToolbar-actions"] button'
        )
    );
    return Array.from(new Set([...legacy, ...semantic])).filter((el) => isCommentLabel(textOf(el)));
};

const hasInlineComments = () =>
    document.querySelector('[class*="CommentContent"], [class*="CommentItem"], [class*="CommentList"]') !== null;

async function expandQuestionDetail() {
    const btn = questionMoreCandidates()[0];
    if (clickOnce(btn, '问题描述显示全部')) await pause(CONFIG.settleDelay);
}

const isVisible = (el) => !!(el && el.getClientRects().length > 0);

const isCloseControl = (btn) =>
    /关闭|close/i.test(btn.getAttribute('aria-label') || '') ||
    /^[×✕✖x]$/.test(textOf(btn)) ||
    /closebutton/i.test(String(btn.className));

/**
 * 关闭评论弹层：三种页面类型通用。
 * 只在“确实装有评论内容的弹层/抽屉”里找关闭控件，避免误关登录二维码等无关弹窗；
 * 找不到关闭按钮时兜底发 Esc（知乎弹层一般响应 Esc）。
 */
async function closeCommentOverlay(label = '关闭评论弹层') {
    if (!CONFIG.closeCommentOverlay) return false;
    const overlays = Array.from(
        document.querySelectorAll('[class*="Modal"], [class*="modal"], [class*="Drawer"]')
    ).filter((el) => el.querySelector('[class*="Comment"], [class*="comment"]'));

    const candidates = Array.from(
        new Set(
            [
                document.querySelector('div.css-1aq8hf9 > button'), // 回答页实测可用的关闭键
                ...overlays.flatMap((el) => Array.from(el.querySelectorAll('button'))),
            ].filter(Boolean)
        )
    ).filter((btn) => isCloseControl(btn) && !clicked.has(btn));

    const btn = candidates.find(isVisible) || candidates[0];
    if (btn) {
        const ok = clickOnce(btn, label);
        if (ok) await pause(CONFIG.settleDelay);
        return ok;
    }

    // 兜底：识别到评论弹层但没有关闭按钮（例如只能按 Esc 关闭）
    if (!overlays.length) return false;
    try {
        overlays[0].dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })
        );
        log('未找到关闭按钮，已按 Esc 尝试关闭评论弹层');
        await pause(CONFIG.settleDelay);
        return true;
    } catch (e) {
        console.error('[知乎展开] Esc 关闭失败', e);
        return false;
    }
}

async function expandZhihu() {
    if (running || remaining() <= 0) return;
    running = true;
    T0 = performance.now();
    const kind = pageKind();
    const stats = { longText: 0, commentButtons: 0, replies: 0, closedOverlay: false };
    log('页面类型', kind, location.href);

    try {
        if (kind === 'question') await expandQuestionDetail();

        await scrollToBottom();
        stats.longText += await expandUntilStable(longTextCandidates, '"展开阅读全文"按钮');

        stats.commentButtons += await clickAllOnce(commentCandidates, '评论区按钮');
        // 评论弹层会遮挡页面并锁住滚动，三种页面类型都在打开后立即关闭，保证后续滚动/展开有效
        await pause(300); // 等评论弹层渲染出关闭按钮（沿用原脚本的等待时长）
        stats.closedOverlay = await closeCommentOverlay();
        if (!stats.closedOverlay) {
            await pause(250);
            stats.closedOverlay = await closeCommentOverlay();
        }

        stats.replies += await expandUntilStable(replyCandidates, '其他回复');
        await scrollToBottom();
        stats.replies += await expandUntilStable(replyCandidates, '其他回复');

        // 收尾：无论哪种页面类型，最终都不留下打开的评论弹层
        await pause(200);
        if (await closeCommentOverlay('收尾关闭评论弹层')) stats.closedOverlay = true;

        await pause(300);
        window.scrollTo(0, 0);
        log('已滚动到页面顶部');
        log('自动化操作完成', {
            kind,
            ms: Math.round(performance.now() - T0),
            longText: stats.longText,
            commentButtons: stats.commentButtons,
            replies: stats.replies,
            closedOverlay: stats.closedOverlay,
            inlineComments: hasInlineComments(),
        });
    } catch (e) {
        console.error('[知乎展开] 执行出错（不影响继续用 SingleFile 保存）', e);
    } finally {
        running = false;
    }
}

// 站内路由跳转（知乎为 SPA，点击站内链接不会重新注入脚本）
if (CONFIG.rerunOnRouteChange) {
    let lastPath = location.pathname;
    const onRouteChange = () => {
        if (location.pathname === lastPath) return;
        lastPath = location.pathname;
        if (pageKind() === 'unknown') return;
        setTimeout(expandZhihu, 800);
    };
    for (const method of ['pushState', 'replaceState']) {
        const original = history[method];
        history[method] = function (...args) {
            const ret = original.apply(this, args);
            setTimeout(onRouteChange, 0);
            return ret;
        };
    }
    window.addEventListener('popstate', onRouteChange);
}

// 执行函数
expandZhihu();
