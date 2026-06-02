// ==UserScript==
// @name         ET8论坛 粘贴上传图片
// @namespace    https://bbs.et8.net/
// @version      6.2.0
// @description  在发帖/回帖/高级编辑页面，按 Ctrl+V 直接将剪贴板图片上传为附件。如果图片大小超过论坛限制（如PNG/JPG大于1.95MB，BMP大于512KB），将自动转换为JPEG并压缩。
//               支持：发新帖(newthread)、回帖(newreply)、高级编辑(editpost)。
//               注意：showthread 内的快速编辑不支持附件上传，请点"进入高级模式"后再使用。
// @author       Antigravity
// @match        *://bbs.et8.net/bbs/newthread.php*
// @match        *://bbs.et8.net/bbs/newreply.php*
// @match        *://bbs.et8.net/bbs/editpost.php*
// @grant        none
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    // ═══════════════════════════════════════════════════════════════
    //  参数收集
    //
    //  从 form[name="vbform"] 读取上传附件所需的隐藏字段：
    //    securitytoken / posthash / poststarttime / f / t / p / editpost
    //
    //  posthash 是临时草稿令牌（每次打开编辑页随机生成），
    //  服务端用它把上传的附件绑定到当前编辑会话，
    //  发帖/保存后附件正式挂到帖子上，posthash 随即作废。
    // ═══════════════════════════════════════════════════════════════
    function collectParams() {
        const form = document.querySelector('form[name="vbform"]')
                  || document.querySelector('form#vbform');
        if (!form) return null;

        const fv = (name) => {
            const el = form.elements[name];
            if (!el) return '';
            return typeof el.value === 'string' ? el.value : (el[0]?.value ?? '');
        };

        const securitytoken = fv('securitytoken')
                           || (typeof SECURITYTOKEN !== 'undefined' ? SECURITYTOKEN : '');
        const f = fv('f') || new URLSearchParams(location.search).get('f') || '';
        const t = fv('t') || new URLSearchParams(location.search).get('t') || '0';
        const p = fv('p') || '0';

        return {
            s:             fv('s'),
            securitytoken,
            do:            'manageattach',
            t, f, p,
            poststarttime: fv('poststarttime'),
            editpost:      fv('editpost') || '0',
            posthash:      fv('posthash'),
        };
    }

    function buildUploadUrl() {
        const dir = location.pathname.replace(/\/[^/]+$/, '');
        return `${location.origin}${dir}/newattachment.php?do=manageattach&p=`;
    }

    // ═══════════════════════════════════════════════════════════════
    //  随机文件名：时间戳 + 8位 crypto 随机十六进制，杜绝重名
    // ═══════════════════════════════════════════════════════════════
    function randomFilename(mimeType) {
        const ext = mimeType.split('/')[1].replace('jpeg', 'jpg');
        const buf = new Uint8Array(4);
        crypto.getRandomValues(buf);
        const hex = Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
        return `paste_${Date.now()}_${hex}.${ext}`;
    }

    // ═══════════════════════════════════════════════════════════════
    //  防抖 + 上传互斥锁
    //  DEBOUNCE_MS 内重复触发只执行一次；上传中再触发提示等待
    // ═══════════════════════════════════════════════════════════════
    const DEBOUNCE_MS    = 1500;
    let   _uploading     = false;
    let   _debounceTimer = null;

    function withGuard(fn) {
        if (_uploading)    { toast('⏳ 上一张图片还在上传中，请稍候…', 'info', 2000); return; }
        if (_debounceTimer){ toast('⚡ 操作太频繁，请稍候再试',        'info', 1500); return; }
        _debounceTimer = setTimeout(() => { _debounceTimer = null; }, DEBOUNCE_MS);
        fn();
    }

    // ═══════════════════════════════════════════════════════════════
    //  UI：Toast 通知 + 上传遮罩
    // ═══════════════════════════════════════════════════════════════
    function injectStyles() {
        if (document.getElementById('__et8_sty__')) return;
        const s = document.createElement('style');
        s.id = '__et8_sty__';
        s.textContent = `
            #__et8_toast__ {
                position:fixed; bottom:28px; left:50%;
                transform:translateX(-50%) translateY(14px);
                background:#12192b; color:#e2e8f0;
                padding:10px 22px; border-radius:10px;
                font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;
                box-shadow:0 6px 28px rgba(0,0,0,.55);
                z-index:2147483647; opacity:0; pointer-events:none;
                transition:opacity .22s,transform .22s;
                white-space:nowrap; max-width:88vw;
                overflow:hidden; text-overflow:ellipsis;
            }
            #__et8_toast__.show { opacity:1; transform:translateX(-50%) translateY(0); }
            #__et8_toast__.ok   { border-left:4px solid #68d391; }
            #__et8_toast__.err  { border-left:4px solid #fc8181; }
            #__et8_toast__.info { border-left:4px solid #63b3ed; }

            #__et8_mask__ {
                display:none; position:fixed; inset:0;
                background:rgba(0,0,0,.5); z-index:2147483646;
                align-items:center; justify-content:center;
                flex-direction:column; gap:14px;
                color:#fff; font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;
            }
            #__et8_mask__.on { display:flex; }
            #__et8_mask__ .sp {
                width:44px; height:44px;
                border:4px solid rgba(255,255,255,.25);
                border-top-color:#fff; border-radius:50%;
                animation:et8spin .75s linear infinite;
            }
            @keyframes et8spin { to { transform:rotate(360deg); } }

            #__et8_hint__ {
                display:block; margin:5px 0 4px; padding:5px 11px;
                background:#0d2137; color:#7ec8e3;
                border-left:3px solid #3b9fd8; border-radius:5px;
                font-size:12px; line-height:1.5;
            }
            #__et8_hint__ kbd {
                background:#1e3a52; color:#e2e8f0;
                padding:1px 5px; border-radius:3px;
                font-size:11px; font-family:monospace;
                border:1px solid #4a7fa5;
            }
            #__et8_log__ { margin:3px 0; font-size:12px; }
            #__et8_log__ div { padding:2px 0; color:#68d391; }
        `;
        document.head.appendChild(s);
    }

    let _toastTimer;
    function toast(msg, type = 'info', ms = 3500) {
        let el = document.getElementById('__et8_toast__');
        if (!el) { el = document.createElement('div'); el.id = '__et8_toast__'; document.body.appendChild(el); }
        el.textContent = msg;
        el.className = type;
        void el.offsetWidth;
        el.classList.add('show');
        clearTimeout(_toastTimer);
        _toastTimer = setTimeout(() => el.classList.remove('show'), ms);
    }

    function mask(show, msg = '正在上传图片，请稍候…') {
        let el = document.getElementById('__et8_mask__');
        if (!el) {
            el = document.createElement('div'); el.id = '__et8_mask__';
            el.innerHTML = '<div class="sp"></div><span></span>';
            document.body.appendChild(el);
        }
        el.querySelector('span').textContent = msg;
        el.classList.toggle('on', show);
    }

    // ═══════════════════════════════════════════════════════════════
    //  图片格式转换（转为 JPEG）
    // ═══════════════════════════════════════════════════════════════
    function convertToJpeg(blob) {
        return new Promise((resolve) => {
            const img = new Image();
            const url = URL.createObjectURL(blob);
            img.onload = () => {
                URL.revokeObjectURL(url);
                const canvas = document.createElement('canvas');
                canvas.width = img.width;
                canvas.height = img.height;
                const ctx = canvas.getContext('2d');
                // 填充白色背景（防止 PNG 的透明部分变黑）
                ctx.fillStyle = '#FFFFFF';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(img, 0, 0);
                canvas.toBlob((newBlob) => {
                    resolve(newBlob || blob); // 转换失败则回退到原文件
                }, 'image/jpeg', 0.90); // 质量 0.90 兼顾清晰度与体积
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                resolve(blob);
            };
            img.src = url;
        });
    }

    // ═══════════════════════════════════════════════════════════════
    //  核心：上传图片到 newattachment.php
    // ═══════════════════════════════════════════════════════════════
    async function uploadImage(file) {
        const params = collectParams();

        if (!params) {
            toast('❌ 找不到发帖表单（form[name=vbform]）', 'err', 5000);
            return;
        }
        if (!params.securitytoken) {
            toast('❌ 缺少 securitytoken，请刷新页面重试', 'err', 5000);
            return;
        }
        if (!params.posthash) {
            toast('❌ 缺少 posthash，请刷新页面重试', 'err', 5000);
            return;
        }

        _uploading = true;

        try {
            let uploadBlob = file;

            // 根据论坛大小限制决定是否需要格式转换/压缩
            const LIMIT_1_95MB = 1.95 * 1024 * 1024;
            const LIMIT_512KB = 512 * 1024;
            let shouldConvert = false;

            if (file.type === 'image/png' || file.type === 'image/gif') {
                shouldConvert = file.size > LIMIT_1_95MB;
            } else if (file.type === 'image/bmp') {
                shouldConvert = file.size > LIMIT_512KB;
            } else if (file.type !== 'image/jpeg' && file.type !== 'image/jpg') {
                // 对于其他不常见的剪贴板图片格式（比如 webp），统一转 jpeg
                shouldConvert = true;
            } else {
                // 如果本身是 jpeg，但大小超了，尝试重新压缩
                shouldConvert = file.size > LIMIT_1_95MB;
            }

            if (shouldConvert) {
                mask(true, '正在将图片转换为 JPEG 或进行压缩以满足论坛大小限制…');
                uploadBlob = await convertToJpeg(file);
            }

            const finalExt = uploadBlob.type === 'image/jpeg' ? 'image/jpeg' : uploadBlob.type;
            const finalFile = new File([uploadBlob], randomFilename(finalExt), { type: finalExt });

            const fd = new FormData();
            for (const [k, v] of Object.entries(params)) fd.append(k, v);
            fd.append('MAX_FILE_SIZE', '16777216');
            fd.append('attachment[]', finalFile, finalFile.name);
            fd.append('upload', '上传');

            mask(true, `正在上传 ${finalFile.name}（${(finalFile.size / 1024).toFixed(1)} KB）…`);

            const resp = await fetch(buildUploadUrl(), {
                method: 'POST', body: fd, credentials: 'include',
            });

            if (!resp.ok) { toast(`❌ HTTP ${resp.status}，上传失败`, 'err', 6000); return; }

            const html = await resp.text();
            const errMatch = html.match(/(?:无法|不能|错误|失败|too large|invalid|exceed|超过)[^<]{0,80}/i);
            if (errMatch) { toast(`❌ ${errMatch[0].trim()}`, 'err', 7000); return; }

            toast(`✅ "${finalFile.name}" 上传成功！发帖/保存时附件会自动关联。`, 'ok', 5000);
            logUpload(finalFile.name, finalFile.size);

        } catch (err) {
            toast(`❌ 网络错误：${err.message}`, 'err', 6000);
            console.error('[ET8粘贴上传]', err);
        } finally {
            mask(false);
            _uploading = false;
        }
    }

    function logUpload(name, size) {
        let log = document.getElementById('__et8_log__');
        if (!log) {
            log = document.createElement('div'); log.id = '__et8_log__';
            const hint = document.getElementById('__et8_hint__');
            hint ? hint.after(log) : document.body.appendChild(log);
        }
        const row = document.createElement('div');
        row.textContent = `✔ ${name}（${(size / 1024).toFixed(1)} KB）已上传`;
        log.appendChild(row);
    }

    // ═══════════════════════════════════════════════════════════════
    //  事件监听
    // ═══════════════════════════════════════════════════════════════
    function imageFromClipboard(dt) {
        if (!dt?.items) return null;
        for (const item of dt.items) {
            if (item.kind === 'file' && item.type.startsWith('image/')) {
                const blob = item.getAsFile();
                if (blob) return new File([blob], randomFilename(item.type), { type: item.type });
            }
        }
        return null;
    }

    // paste 事件：覆盖绝大多数粘贴场景
    function onPaste(e) {
        const file = imageFromClipboard(e.clipboardData);
        if (!file) return;          // 没有图片，放行
        e.preventDefault();
        withGuard(() => uploadImage(file));
    }

    // keydown 备用路径：用 Clipboard API 主动读取（需 HTTPS + 权限）
    // 仅在焦点不在文本框时启用（文本框内靠 paste 事件覆盖）
    function onKeyDown(e) {
        if (!((e.ctrlKey || e.metaKey) && e.key === 'v')) return;
        const active = document.activeElement;
        if (active && (active.tagName === 'TEXTAREA' ||
            (active.tagName === 'INPUT' && active.type !== 'file'))) return;
        if (!navigator.clipboard?.read) return;

        navigator.clipboard.read().then(items => {
            for (const item of items) {
                const imgType = item.types.find(t => t.startsWith('image/'));
                if (imgType) {
                    item.getType(imgType).then(blob => {
                        const file = new File([blob], randomFilename(imgType), { type: imgType });
                        withGuard(() => uploadImage(file));
                    });
                    return;
                }
            }
        }).catch(() => {});
    }

    // ═══════════════════════════════════════════════════════════════
    //  初始化：插入提示条，注册事件
    // ═══════════════════════════════════════════════════════════════
    function insertHint() {
        if (document.getElementById('__et8_hint__')) return;
        const hint = document.createElement('div');
        hint.id = '__et8_hint__';
        hint.innerHTML = '💡 截图后在页面空白处按 <kbd>Ctrl+V</kbd> 可直接上传图片为附件，无需打开"管理附件"窗口';

        // 插在"管理附件"按钮前（已从真实 HTML 确认该 ID 存在）
        const btn = document.getElementById('manage_attachments_button');
        const al  = document.getElementById('attachlist');
        const anchor = btn || al;
        if (anchor) anchor.parentNode.insertBefore(hint, anchor);
    }

    function init() {
        injectStyles();
        insertHint();
        document.addEventListener('paste',   onPaste,   true);
        document.addEventListener('keydown', onKeyDown, true);
        console.log('[ET8粘贴上传 v6.0] 已激活 ✓');
    }

    init();

})();
