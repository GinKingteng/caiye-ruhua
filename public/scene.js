/* 场景快照（M0 新版界面 · 新任务 API）
   流程：POST /api/tasks(deferArtifact) 建任务 → GET snapshot-groups 拿分类候选与推荐选择
        → 用户勾选想生成的状态 → POST artifacts(method=snapshot) → 轮询任务/产物 → 预览/打开/定位 .rp
   不再显示或调用旧版 /api/scene/* 接口；纯本地识别，不调用模型。 */
(function () {
  if (window.SceneUI) return;
  const TOKEN = window.__CAIYE_TOKEN || '';
  const $r = (root, name) => root.querySelector('[data-r="' + name + '"]');
  async function api(path, opt) {
    const o = Object.assign({ method: 'GET' }, opt || {});
    o.headers = Object.assign({ 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN }, o.headers || {});
    let res;
    try { res = await fetch(path, o); } catch (e) { return { ok: false, error: '连不上本地服务，请确认应用还在运行。' }; }
    let j = null;
    try { j = await res.json(); } catch (e) { j = null; }
    if (!j || typeof j !== 'object') return { ok: false, error: '本地服务返回异常（HTTP ' + res.status + '）' };
    if (!res.ok && !j.error) j.error = '请求失败（HTTP ' + res.status + '）';
    return j;
  }
  const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data || {}) });
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const fmtSec = sec => sec < 60 ? Math.round(sec) + ' 秒' : Math.floor(sec / 60) + ' 分 ' + Math.round(sec % 60) + ' 秒';
  const fileToBase64 = file => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => { const s = String(fr.result || ''); const i = s.indexOf(','); res(i >= 0 ? s.slice(i + 1) : ''); }; fr.onerror = () => rej(new Error('读取文件失败')); fr.readAsDataURL(file); });
  const hashStr = s => { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(36); };
  const M0 = () => window.__M0__ || null;
  const refreshM0 = () => { try { const m = M0(); if (m && m.refreshGo) m.refreshGo(); } catch (e) {} };
  const curRpVersion = () => { try { const m = M0(); return (m && m.state && m.state.opt && Number(m.state.opt.rpVersion) === 9) ? 9 : 11; } catch (e) { return 11; } };
  // 页面没有任何可点选的内部状态（例如门户全是外链，或按钮由脚本动态绑定）时，
  // 仍应让用户至少能保留「初始画面」生成一页原型，不能卡在已选 0/0。
  function withInitialFallback(info) {
    if (!info || typeof info !== 'object') return info;
    const hasStates = Array.isArray(info.groups) && info.groups.some((g) => Array.isArray(g.states) && g.states.length);
    if (!hasStates) {
      info.initialOnlyFallback = true;
      info.candidateCount = 1;
      info.groups = [{
        groupId: 'g-initial', kind: 'initial', label: '初始画面',
        desc: '没有发现点按后会变化的内部画面，可直接保留当前初始画面',
        stateCount: 1, defaultSelectedCount: 1, defaultSelected: true,
        states: [{ stateId: '__initial__', label: '初始页面（当前画面）', kind: 'initial', groupId: 'g-initial', defaultSelected: true, reason: '默认保留；当前页始终可生成' }],
      }];
      info.defaultSelection = { mode: 'custom', stateIds: ['__initial__'] };
    }
    return info;
  }

  const TPL = `
  <div class="sc-wrap"><div class="sc-inner">
    <div class="sc-head">
      <div><h2>按操作还原</h2><p>把网页里点按后的画面留下来：弹窗、菜单展开收起、页签按钮小层级切换等，自动归类后由你挑想保留的画面，再还原成 Axure 原型。</p></div>
      <span class="sc-tag">只在本机处理</span>
    </div>
    <div class="sc-banner" data-r="banner" hidden></div>
    <div class="sc-fileinfo" data-r="filestate" hidden style="margin:0 2px 12px">
      <span class="sc-dot"></span><b data-r="fname"></b>
      <span class="sc-scan" data-r="scanline" hidden style="margin:0"><span class="sc-spin"></span><span data-r="scantext">正在读取网页、找出点按后会变化的地方…</span></span>
      <span class="sc-meta" data-r="fmeta"></span>
    </div>

    <section class="sc-card" data-r="step2" hidden>
      <div class="sc-card-hd"><b>① 勾选想保留的画面</b><span data-r="selCount">已选 0 个</span></div>
      <div class="sc-tools">
        <button class="sc-mini" data-r="selRec" type="button">按类别选代表（推荐）</button>
        <button class="sc-mini" data-r="selAll" type="button">全选</button>
        <button class="sc-mini" data-r="selNone" type="button">取消全选</button>
        <span class="sc-tools-tip" data-r="tooltip">已按类别勾好代表画面（每类 1–2 个）；同一类想看更多，再自己勾</span>
      </div>
      <div class="sc-list" data-r="list"></div>
      <div class="sc-help">每个勾选的画面会变成一个 Axure 画面（弹窗保留遮罩；需要先点别的按钮才出现的画面，标题会写明前置操作）。生成方式在下面可选：多页跳转保留画面间跳转、画面多时自动分卷；平铺一页把初始页面和所选画面铺在同一页。两种都选就各生成一份。</div>
    </section>

    <section class="sc-card" data-r="step3" hidden>
      <div class="sc-card-hd"><b>② 生成 Axure 原型</b><span class="sc-hd-tools"><label class="sc-rp" for="scRpVer"><span>Axure 版本</span><select id="scRpVer" data-r="rpver" aria-label="Axure 版本"><option value="11">Axure 11（推荐）</option><option value="9">Axure 9</option></select></label></span></div>
      <div class="sc-layout" role="group" aria-label="生成方式（可多选）">
        <div class="sc-layout-hd"><b>生成方式</b><span>可多选；都选就各生成一份 Axure 原型，结果里可切换预览</span></div>
        <label class="sc-layout-opt"><input type="checkbox" value="collection" data-r="layCollection" checked><span><b>多页跳转（推荐）</b><em>每个画面一页，页内按钮和链接可以点着跳到对应画面，保留画面间跳转；画面多时自动分卷 .rp</em></span></label>
        <label class="sc-layout-opt"><input type="checkbox" value="flat" data-r="layFlat" checked><span><b>平铺一页</b><em>初始页面和所选画面按网格排在同一页 Axure 里，一次看全，不分卷</em></span></label>
      </div>
      <div class="sc-goal">
        <div class="sc-goal-hd"><b data-r="planTitle">多页 Axure 原型</b><span data-r="planInfo"></span></div>
        <p class="sc-goal-desc" data-r="planDesc"></p>
      </div>
      <div class="sc-warn" data-r="warn" hidden></div>
      <div class="sc-go"><button class="sc-primary" data-r="go" type="button">生成 Axure 原型</button><span data-r="goHint"></span></div>
    </section>

    <section class="sc-card" data-r="step4" hidden>
      <div class="sc-card-hd"><b>生成进度</b><span data-r="elapsed"></span></div>
      <div class="sc-prog"><div class="sc-bar"><i data-r="bar"></i></div><div class="sc-progtext"><b data-r="state"></b><span data-r="detail"></span></div></div>
    </section>

    <section class="sc-card" data-r="result" hidden>
      <div class="sc-card-hd"><b>生成结果</b><span data-r="resMeta"></span></div>
      <div class="sc-outputs" data-r="outputs"></div>
      <div class="sc-note" data-r="outNote">说明：生成的是可编辑的 Axure 原型，多页跳转保留画面间跳转，平铺一页把所有画面铺在同一页；原网页里的实时计算、拖拽等动态逻辑不在其中。</div>
    </section>
  </div></div>
  <div class="sc-lightbox" data-r="lightbox" hidden role="dialog" aria-modal="true" aria-label="操作后画面预览">
    <div class="sc-lightbox-box" role="document">
      <div class="sc-lightbox-hd"><b data-r="lbTitle">画面预览</b><button type="button" class="sc-lb-close" data-r="lbClose">关闭</button></div>
      <div class="sc-lightbox-body"><img data-r="lbImg" alt="操作后的画面预览" hidden><div class="sc-lightbox-msg" data-r="lbMsg" hidden>正在生成预览…</div></div>
      <div class="sc-lightbox-ft"><span data-r="lbSub"></span><span>点击空白处或按 Esc 关闭</span></div>
    </div>
  </div>`;

  function createApp() {
    const host = document.getElementById('sceneView');
    if (!host) return null;
    if (host.__sceneApp) return host.__sceneApp;
    host.classList.add('sc-root');
    host.innerHTML = TPL;
    const r = n => $r(host, n);
    const st = { seq: 0, taskId: '', versionId: 'v1', fileName: '', info: null, selected: new Set(), layouts: new Set(['collection', 'flat']), busy: '', gen: null, pollTimer: null, pollBusy: false, lastArts: [], previews: new Map(), previewQueue: new Set(), previewBusy: false, previewTimer: null, previewObs: null, lightboxId: null, lightboxPrevFocus: null };
    const lbEl = r('lightbox');
    if (lbEl) {
      lbEl.addEventListener('click', (e) => { if (e.target === lbEl) closeLightbox(); });
      lbEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLightbox(); } });
    }
    const lbClose = r('lbClose');
    if (lbClose) lbClose.addEventListener('click', (e) => { e.preventDefault(); closeLightbox(); });
    const orderLayouts = () => ['collection', 'flat'].filter(x => st.layouts.has(x));

    function setBanner(msg, kind) {
      const b = r('banner'); if (!b) return;
      if (!msg) { b.hidden = true; b.textContent = ''; b.className = 'sc-banner'; return; }
      b.hidden = false; b.className = 'sc-banner ' + (kind || ''); b.textContent = msg;
    }
    function showSection(name, on) { const el = r(name); if (el) el.hidden = !on; }
    function orderedSelection() {
      const out = []; const info = st.info; if (!info) return out;
      for (const g of (info.groups || [])) for (const s of (g.states || [])) if (st.selected.has(s.stateId)) out.push(s.stateId);
      return out;
    }
    function maxPerVolume() { return (st.info && st.info.volumePolicy && st.info.volumePolicy.maxStatePagesPerVolume) || 24; }
    function stopPoll() { if (st.pollTimer) { clearInterval(st.pollTimer); st.pollTimer = null; } st.pollBusy = false; }

    const cssId = (v) => (window.CSS && typeof CSS.escape === 'function') ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, '\\$&');
    function thumbEl(id) { return host.querySelector('[data-r="list"] [data-thumb="' + cssId(id) + '"]'); }
    function paintThumb(el, id) {
      if (!el) return;
      const p = st.previews.get(id);
      if (!p) { el.innerHTML = '<span class="sc-thumb-msg">预览生成中</span>'; el.title = '点击放大查看操作后的画面（预览生成中）'; return; }
      el.textContent = '';
      el.title = p.error ? String(p.error) : '点击放大查看操作后的画面';
      if (p.dataUrl) {
        const img = document.createElement('img');
        img.src = p.dataUrl; img.alt = ''; img.draggable = false;
        el.appendChild(img); el.classList.add('has');
      } else {
        const msg = document.createElement('span');
        msg.className = 'sc-thumb-msg';
        msg.textContent = p.error ? '暂无预览' : '预览生成中';
        el.appendChild(msg); el.classList.remove('has');
      }
    }
    function stateMetaOf(id) {
      for (const g of ((st.info && st.info.groups) || [])) for (const s of (g.states || [])) if (String(s.stateId) === String(id)) return s;
      return null;
    }
    function lightboxPaint() {
      const id = st.lightboxId; const lb = r('lightbox'); if (!id || !lb || lb.hidden) return;
      const img = r('lbImg'), msg = r('lbMsg'); if (!img || !msg) return;
      const p = st.previews.get(id);
      if (p && p.dataUrl) {
        img.src = p.dataUrl; img.hidden = false; msg.hidden = true;
      } else {
        img.hidden = true; img.removeAttribute('src'); msg.hidden = false;
        msg.textContent = p && p.error ? '这个画面暂时无法预览' : '正在生成预览…';
        msg.title = p && p.error ? String(p.error) : '';
      }
    }
    function openLightbox(id) {
      const s = stateMetaOf(id); if (!s) return;
      st.lightboxId = id; st.lightboxPrevFocus = document.activeElement;
      const steps = (s.steps || []).map(x => x && x.label).filter(Boolean);
      r('lbTitle').textContent = s.label || id;
      r('lbSub').textContent = steps.length > 1
        ? '前置操作：先点 ' + steps.slice(0, -1).join(' → ') + '，再点 ' + steps[steps.length - 1]
        : (steps.length === 1 ? '点击「' + steps[0] + '」后的画面' : '当前初始画面');
      r('lightbox').hidden = false;
      lightboxPaint();
      if (!st.previews.has(id)) { st.previewQueue.add(id); schedulePreviewFlush(0); }
      const c = r('lbClose'); if (c && typeof c.focus === 'function') { try { c.focus(); } catch (e) {} }
    }
    function closeLightbox() {
      const lb = r('lightbox'); if (!lb || lb.hidden) return;
      lb.hidden = true; st.lightboxId = null;
      const img = r('lbImg'); if (img) img.removeAttribute('src');
      const pf = st.lightboxPrevFocus; st.lightboxPrevFocus = null;
      if (pf && typeof pf.focus === 'function') { try { pf.focus(); } catch (e) {} }
    }
    function resetPreviews() {
      if (st.previewObs) { try { st.previewObs.disconnect(); } catch (e) {} st.previewObs = null; }
      if (st.previewTimer) { clearTimeout(st.previewTimer); st.previewTimer = null; }
      closeLightbox();
      st.previews = new Map(); st.previewQueue = new Set(); st.previewBusy = false;
    }
    function schedulePreviewFlush(delay) {
      if (st.previewTimer) return;
      st.previewTimer = setTimeout(() => { st.previewTimer = null; flushPreviewQueue().catch(() => {}); }, delay == null ? 90 : delay);
    }
    async function flushPreviewQueue() {
      if (st.previewBusy || !st.info || !st.taskId || !st.previewQueue.size) return;
      const ids = Array.from(st.previewQueue).slice(0, 6);
      for (const id of ids) st.previewQueue.delete(id);
      st.previewBusy = true;
      const seq = st.seq; const tid = st.taskId; const vid = st.versionId;
      try {
        const res = await api('/api/tasks/' + encodeURIComponent(tid) + '/versions/' + encodeURIComponent(vid) + '/snapshot-previews?ids=' + encodeURIComponent(ids.join(',')));
        if (seq !== st.seq) return;
        if (!res || !res.ok) throw new Error((res && res.error && (res.error.message || res.error)) || '预览生成失败');
        for (const id of ids) {
          const p = res.previews && res.previews[id];
          if (p && p.ok && p.dataUrl) st.previews.set(id, { dataUrl: p.dataUrl });
          else st.previews.set(id, { error: (p && p.error) || '暂无预览' });
          paintThumb(thumbEl(id), id);
        }
        if (ids.includes(st.lightboxId)) lightboxPaint();
      } catch (e) {
        if (seq !== st.seq) return;
        for (const id of ids) {
          st.previews.set(id, { error: '预览生成失败' });
          paintThumb(thumbEl(id), id);
        }
        if (ids.includes(st.lightboxId)) lightboxPaint();
      } finally {
        if (seq === st.seq) {
          st.previewBusy = false;
          if (st.previewQueue.size) schedulePreviewFlush(50);
        }
      }
    }
    function observeThumbs() {
      if (st.previewObs) { try { st.previewObs.disconnect(); } catch (e) {} st.previewObs = null; }
      const listEl = r('list'); if (!listEl) return;
      const missing = Array.from(listEl.querySelectorAll('[data-thumb]')).filter((el) => {
        const id = el.getAttribute('data-thumb'); return id && !st.previews.has(id);
      });
      if (!missing.length) return;
      if (typeof IntersectionObserver === 'function') {
        const io = new IntersectionObserver((entries) => {
          for (const ent of entries) {
            if (!ent.isIntersecting || !ent.target.isConnected) continue;
            const id = ent.target.getAttribute('data-thumb');
            if (id && st.info && !st.previews.has(id)) { st.previewQueue.add(id); schedulePreviewFlush(); }
            io.unobserve(ent.target);
          }
        }, { root: listEl, rootMargin: '140px 0px' });
        st.previewObs = io;
        for (const el of missing) io.observe(el);
      } else {
        for (const el of missing) { const id = el.getAttribute('data-thumb'); if (id) st.previewQueue.add(id); }
        schedulePreviewFlush();
      }
    }

    function renderGroups() {
      const info = st.info; const list = r('list'); if (!info || !list) return;
      const tip = r('tooltip');
      if (tip) tip.textContent = info.initialOnlyFallback ? '当前网页没有可点选的内部画面，已默认保留初始页面，可直接生成' : '已按类别勾好代表画面（每类 1–2 个）；同一类想看更多，再自己勾';
      let h = '';
      for (const g of (info.groups || [])) {
        const total = (g.states || []).length;
        const sel = (g.states || []).filter(s => st.selected.has(s.stateId)).length;
        const desc = g.desc ? `<span class="sc-gdesc">${esc(g.desc)}</span>` : '';
        const gid = esc(g.groupId);
        h += `<div class="sc-group" data-gid="${gid}"><span class="sc-gtitle"><span class="sc-badge ${g.kind === 'tab' ? 'tab' : 'act'}">${esc(g.label || g.kind)}</span>${desc}</span><span class="sc-gtools"><button type="button" class="sc-gbulk" data-gact="all" data-gid="${gid}" aria-label="全选 ${esc(g.label || g.kind)}">全选</button><button type="button" class="sc-gbulk" data-gact="none" data-gid="${gid}" aria-label="不选 ${esc(g.label || g.kind)}">不选</button><span class="sc-gcnt" data-gcnt="${gid}">${sel}/${total}</span></span></div>`;
        for (const s of (g.states || [])) {
          const on = st.selected.has(s.stateId);
          const steps = (s.steps || []).map(x => x.label).filter(Boolean);
          let sub = '';
          if (steps.length > 1) sub = '前置：先点 ' + steps.slice(0, -1).join(' → ') + '，再点 ' + steps[steps.length - 1];
          if (s.reason) sub += (sub ? ' · ' : '') + s.reason;
          h += `<label class="sc-item"><input type="checkbox" data-sid="${esc(s.stateId)}" ${on ? 'checked' : ''}><span class="sc-itxt"><span class="sc-ilabel">${esc(s.label || s.stateId)}${s.defaultSelected ? ' <span class="sc-badge tab">推荐</span>' : ''}</span>${sub ? `<span class="sc-why">${esc(sub)}</span>` : ''}</span><span class="sc-thumb" data-thumb="${esc(s.stateId)}" role="button" tabindex="0" title="点击放大查看操作后的画面" aria-label="放大查看画面预览"><span class="sc-thumb-msg">预览生成中</span></span></label>`;
        }
      }
      const keepTop = list.scrollTop;
      list.innerHTML = h;
      list.scrollTop = keepTop;
      list.querySelectorAll('[data-thumb]').forEach((el) => {
        const id = el.getAttribute('data-thumb');
        if (id && st.previews.has(id)) paintThumb(el, id);
      });
      syncSelection();
      observeThumbs();
    }
    function syncSelection() {
      const info = st.info; if (!info) return;
      for (const g of (info.groups || [])) {
        const el = host.querySelector('[data-gcnt="' + (window.CSS && CSS.escape ? CSS.escape(g.groupId) : g.groupId) + '"]');
        if (el) el.textContent = (g.states || []).filter(s => st.selected.has(s.stateId)).length + '/' + (g.states || []).length;
      }
      r('selCount').textContent = '已选 ' + st.selected.size + ' / ' + (info.candidateCount || 0) + ' 个画面';
      renderStep3();
    }
    function renderStep3() {
      const n = st.selected.size; const max = maxPerVolume();
      const cols = orderLayouts();
      const wantColl = cols.includes('collection'), wantFlat = cols.includes('flat');
      const volCount = n > 0 && wantColl ? Math.ceil(n / max) : 0;
      const collPages = n > 0 && wantColl ? n + volCount : 0;
      const info = st.info;
      const initialFallback = !!(info && info.initialOnlyFallback);
      const rv = r('rpver'); if (rv) { rv.value = String(curRpVersion()); rv.disabled = !!(st.busy || st.gen); }
      const lc = r('layCollection'); const lf = r('layFlat');
      if (lc) { lc.checked = initialFallback ? false : wantColl; lc.disabled = initialFallback || !!(st.busy || st.gen); }
      if (lf) { lf.checked = initialFallback ? false : wantFlat; lf.disabled = initialFallback || !!(st.busy || st.gen); }
      const pt = r('planTitle'); if (pt) pt.textContent = '';
      let ptxt = '生成 Axure 原型', pinfo = '还没有勾选画面', pdesc = '先在上面勾选至少 1 个想保留的画面；也可以点「按类别选代表（推荐）」。';
      if (initialFallback) {
        ptxt = n > 0 ? '生成初始画面 Axure 原型' : '生成 Axure 原型';
        pinfo = n > 0 ? '仅保留初始画面 → 1 页原型' : '还没有勾选初始画面';
        pdesc = n > 0 ? '这个网页没有发现可点选的内部画面；将直接把当前初始画面生成一份可编辑的 Axure 原型，不需要选择多页跳转或平铺方式。' : '请勾选上面的「初始页面（当前画面）」，即可生成初始画面原型。';
      } else if (n > 0 && cols.length === 0) {
        ptxt = '至少选择一种生成方式'; pinfo = '还没有勾选生成方式';
        pdesc = '在上面勾选「多页跳转」或「平铺一页」，也可以两个都选，一次生成两份可切换的 Axure 原型。';
      } else if (n > 0 && wantColl && wantFlat) {
        ptxt = '生成 2 份 Axure 原型';
        pinfo = `已选 ${n} 个画面 → 多页跳转（${volCount > 1 ? '分 ' + volCount + ' 份 .rp，' : ''}共 ${collPages} 页） + 平铺一页（1 页，含初始页面共 ${n + 1} 个画面）`;
        pdesc = '两份都会生成：多页跳转保留画面间跳转，平铺一页把所有画面铺在同一页。生成后在结果里切换预览，用 Axure 打开跟随当前选中的那份。';
      } else if (n > 0 && wantColl) {
        ptxt = '生成多页跳转 Axure 原型';
        pinfo = `已选 ${n} 个画面 → ${volCount > 1 ? '分 ' + volCount + ' 份 .rp' : '1 份 .rp'}（共 ${collPages} 页）`;
        pdesc = volCount > 1 ? `每个画面一页，每 ${max} 个画面自动分一卷，每卷都有第一页，可单独打开。` : '每个勾选的画面变成 Axure 里的一页，页内的按钮和链接可跳到对应画面页；点「生成 Axure 原型」后只在本机生成。';
      } else if (n > 0 && wantFlat) {
        ptxt = '生成平铺一页 Axure 原型';
        pinfo = `已选 ${n} 个画面 → 1 页平铺（含初始页面共 ${n + 1} 个画面）`;
        pdesc = '把初始页面和所选的每个画面按网格平铺在同一个 Axure 页面里，不分卷；适合一次看全所有状态。';
      }
      if (pt) pt.textContent = ptxt;
      r('planInfo').textContent = pinfo; r('planDesc').textContent = pdesc;
      const warnings = [];
      if (info && info.candidateCount > 0 && n === info.candidateCount && info.candidateCount > 16) warnings.push('已全选所有画面，生成页数较多、会更慢；建议只保留每类需要的代表。');
      if (n > 0 && cols.length === 0 && !initialFallback) warnings.push('至少勾选一种生成方式：多页跳转 / 平铺一页。');
      r('warn').hidden = warnings.length === 0; r('warn').textContent = warnings.join(' ');
      const go = r('go'); go.disabled = n === 0 || (!initialFallback && cols.length === 0) || !!st.busy || !!st.gen;
      go.textContent = st.gen ? '生成中…' : (st.busy === 'scanning' ? '正在读取…' : '生成 Axure 原型');
      r('goHint').textContent = initialFallback ? (n === 0 ? '至少勾选初始画面' : '只在本机生成；仅保留初始画面，输出 1 页 .rp') : (n === 0 ? '至少勾选 1 个画面' : (cols.length === 0 ? '至少选择一种生成方式' : (st.gen ? '正在本机生成，完成会自动显示结果' : (wantColl && wantFlat ? '只在本机生成；将生成两份，可在结果里切换预览' : (wantFlat ? '只在本机生成；平铺输出为 1 页 .rp，不分卷' : '只在本机生成；只挑需要的画面会更快')))));
    }

    async function pollOnce() {
      if (!st.gen || !st.taskId || st.pollBusy) return 'idle';
      st.pollBusy = true;
      try {
        const rj = await api('/api/tasks/' + encodeURIComponent(st.taskId));
        if (!rj.ok) { r('detail').textContent = '查询进度暂时失败，正在自动重试…'; return 'pending'; }
        const g = st.gen; if (!g) return 'idle';
        const all = Array.isArray(rj.artifacts) ? rj.artifacts : [];
        let arts = all.filter(a => a.method === 'snapshot' && a.snapshot && a.snapshot.snapshotGroupId === g.groupId && !a.retiredAt);
        if (!arts.length) arts = all.filter(a => g.artifactIds.includes(a.id));
        g.artifactIds = Array.from(new Set(g.artifactIds.concat(arts.map(a => a.id))));
        if (g.partCount < 1) g.partCount = Math.max(1, Number(g.partCount) || 0);
        else if (arts.length > g.partCount) g.partCount = arts.length;
        const done = arts.filter(a => a.status === 'done');
        let cur = arts.find(a => a.status === 'running') || arts.find(a => a.status === 'queued') || arts.filter(a => a.status === 'done').slice(-1)[0];
        const runAny = arts.some(a => a.status === 'running' || a.status === 'queued');
        let frac = done.length / Math.max(1, g.partCount);
        if (cur && runAny && cur.progress && cur.progress.total > 0) {
          const cp = Math.max(0, Math.min(1, (Number(cur.progress.completed) || 0) / Number(cur.progress.total)));
          if (cur.status === 'running') frac = Math.min(0.985, (done.length + cp * 0.92) / Math.max(1, g.partCount));
        }
        r('bar').style.width = Math.max(2, Math.round(frac * 100)) + '%';
        r('elapsed').textContent = '已用 ' + fmtSec((Date.now() - g.t0) / 1000);
        const curPart = cur && cur.snapshot && cur.snapshot.part ? cur.snapshot.part : (done.length + (runAny ? 1 : 0) || 1);
        if (runAny) {
          r('state').textContent = cur && cur.status === 'running' ? `正在生成第 ${curPart}/${g.partCount} 份` : `排队中（第 ${curPart}/${g.partCount} 份）`;
          r('detail').textContent = cur && cur.progress && cur.progress.label ? (cur.progress.label + (cur.progress.detail ? ' · ' + cur.progress.detail : '')) : '后台正在准备';
        } else if (arts.length >= g.partCount && arts.every(a => ['done', 'failed', 'canceled', 'interrupted'].includes(a.status))) {
          // 终端状态在 finish 里统一渲染
        }
        if (arts.length >= g.partCount && arts.length > 0 && arts.every(a => ['done', 'failed', 'canceled', 'interrupted'].includes(a.status))) { finish(arts); return 'done'; }
        return 'pending';
      } finally { st.pollBusy = false; }
    }
    function startPoll() { stopPoll(); st.pollTimer = setInterval(() => { pollOnce().catch(() => {}); }, 900); }

    function finish(arts) {
      stopPoll();
      const done = arts.filter(a => a.status === 'done');
      const bad = arts.filter(a => ['failed', 'canceled', 'interrupted'].includes(a.status));
      const gen = st.gen;
      st.gen = null; st.busy = ''; refreshM0(); st.lastArts = arts;
      r('bar').style.width = '100%';
      r('elapsed').textContent = gen ? '已用 ' + fmtSec((Date.now() - gen.t0) / 1000) : '';
      r('state').textContent = bad.length ? (done.length ? '部分完成' : '生成失败') : '完成';
      r('detail').textContent = `已生成 ${done.length}/${arts.length} 份原型（共 ${done.reduce((n, a) => n + (Number(a.pageCount) || 0), 0)} 页）`;
      renderOutputs(done, arts, bad);
      renderStep3();
      try { if (M0() && M0().refreshTasks) M0().refreshTasks(); } catch (e) {}
    }
    function renderOutputs(done, arts, bad) {
      const box = r('outputs'); const sec = r('result');
      let h = '';
      if (bad.length) {
        const msg = (bad[0].error && (bad[0].error.message || bad[0].error)) || '生成没有完成，可以再点一次「生成 Axure 原型」重试。';
        h += `<div class="sc-banner bad" style="margin-bottom:10px">${esc(typeof msg === 'string' ? msg : '生成没有完成，请重试')}</div>`;
      }
      for (const a of done) {
        const pg = Number(a.pageCount) || (Array.isArray(a.pages) ? a.pages.length : 0);
        const labels = (a.snapshot && Array.isArray(a.snapshot.stateLabels)) ? a.snapshot.stateLabels : [];
        const isFlat = !!(a.snapshot && a.snapshot.layout === 'flat');
        const idx = pg >= 1 ? `<img src="/api/artifacts/${encodeURIComponent(a.id)}/preview?page=1" alt="第 1 页预览" loading="lazy">` : '';
        const partTxt = (a.snapshot && a.snapshot.parts > 1) ? ` · 第 ${a.snapshot.part}/${a.snapshot.parts} 卷` : '';
        const metaTxt = isFlat
          ? `平铺 1 页 · 含 ${1 + (Number(a.snapshot.stateCount) || labels.length)} 个画面 · ${fmtSize(a.bytes || 0)} · Axure ${a.rpVersionUsed || 11}.x`
          : `${pg} 页${partTxt} · ${fmtSize(a.bytes || 0)} · Axure ${a.rpVersionUsed || 11}.x`;
        h += `<div class="sc-out" data-art="${esc(a.id)}">${idx}<div class="sc-oinfo"><div class="sc-oname">${esc(a.rpName || a.artifactName || (isFlat ? '平铺一页原型.rp' : '多页原型.rp'))}</div><div class="sc-ometa">${metaTxt}</div>${labels.length ? `<div class="sc-oscenes">含画面：初始页面、${esc(labels.join('、'))}</div>` : ''}</div><div class="sc-oacts"><button class="sc-btn prim" type="button" data-open="${esc(a.id)}">用 Axure 打开</button><button class="sc-btn" type="button" data-reveal="${esc(a.id)}">在文件夹中显示</button></div></div>`;
      }
      box.innerHTML = h;
      sec.hidden = !(done.length || bad.length);
      const totalPages = done.reduce((n, a) => n + (Number(a.pageCount) || 0), 0);
      r('resMeta').textContent = done.length ? `${done.length} 份 · 共 ${totalPages} 页` : '';
    }

    async function scanFile(file) {
      if (!file) return;
      const seq = ++st.seq; stopPoll();
      resetPreviews();
      st.taskId = ''; st.versionId = 'v1'; st.fileName = file.name || 'page.html'; st.info = null; st.selected = new Set(); st.layouts = new Set(['collection', 'flat']); st.gen = null; st.busy = 'scanning'; st.lastArts = []; refreshM0();
      r('fname').textContent = st.fileName; r('fmeta').textContent = ''; r('filestate').hidden = false; r('scanline').hidden = false; r('scantext').textContent = '正在读取网页、找出点按后会变化的地方…';
      setBanner(''); showSection('step2', false); showSection('step3', false); showSection('step4', false); showSection('result', false);
      r('outputs').innerHTML = '';
      try {
        const b64 = await fileToBase64(file);
        if (seq !== st.seq) return;
        const created = await post('/api/tasks', { htmlBase64: b64, name: st.fileName, title: st.fileName.replace(/\.html?$/i, '') || st.fileName, kind: 'web', subkind: 'scene', method: 'snapshot', rpVersionRequested: curRpVersion(), deferArtifact: true, clientRequestId: 'm0snap-create-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) });
        if (seq !== st.seq) return;
        if (!created.ok) { throw new Error((created.error && (created.error.message || created.error)) || '创建扫描任务失败'); }
        const tid = created.taskId || (created.task && created.task.id); const vid = created.versionId || (created.version && created.version.id) || 'v1';
        if (!tid) throw new Error('本地服务没有返回任务编号');
        st.taskId = tid; st.versionId = vid;
        // 进入与本地转换一致的左右工作区：左栏立刻预览原网页，右栏显示本场景面板（先扫描提示，随后展开分类选择）
        try { if (M0() && M0().refreshTasks) await M0().refreshTasks(); } catch (e) {}
        if (M0() && typeof M0().enterSceneTask === 'function') { try { await M0().enterSceneTask(tid, vid); } catch (e) {} }
        if (seq !== st.seq) return;
        r('scantext').textContent = '正在打开网页、按类别整理可选的画面…';
        const g = await api('/api/tasks/' + encodeURIComponent(tid) + '/versions/' + encodeURIComponent(vid) + '/snapshot-groups');
        if (seq !== st.seq) return;
        if (!g.ok) throw new Error((g.error && (g.error.message || g.error)) || '读取可选画面失败');
        withInitialFallback(g);
        st.info = g; st.selected = new Set((g.defaultSelection && g.defaultSelection.stateIds) || []);
        r('scanline').hidden = true; r('fmeta').textContent = g.initialOnlyFallback ? '没有发现点按后会变化的内部画面，已默认保留初始画面' : `找到 ${g.candidateCount || 0} 个可点击项，分成 ${(g.groups || []).length} 类`;
        st.busy = ''; refreshM0();
        showSection('step2', true); showSection('step3', true);
        renderGroups();
        try { if (M0() && M0().refreshTasks) M0().refreshTasks(); } catch (e) {}
      } catch (e) {
        if (seq !== st.seq) return;
        st.busy = ''; refreshM0(); r('scanline').hidden = true; r('fmeta').textContent = '读取失败';
        setBanner('读取网页失败：' + ((e && e.message) || String(e)) + '。请确认文件是完整的本地 .html（单个不超过 8 MB）。', 'bad');
      }
    }

    async function onGenerate() {
      if (!st.info || !st.taskId || st.gen || st.busy) return;
      const ids = orderedSelection();
      if (!ids.length) { setBanner('先勾选至少 1 个想保留的画面。', 'warn'); return; }
      const initialFallback = !!(st.info.initialOnlyFallback);
      const layouts = initialFallback ? ['collection'] : orderLayouts();
      if (!layouts.length) { setBanner('先选择生成方式：多页跳转、平铺一页，或两个都选。', 'warn'); return; }
      const realIds = initialFallback ? [] : ids;
      const rpVersion = curRpVersion();
      const cidBase = 'm0snap-' + st.taskId + '-' + hashStr(rpVersion + '|' + layouts.join('+') + '|' + ids.join(',') + (initialFallback ? '|initial' : ''));
      setBanner('');
      st.busy = 'generating'; refreshM0(); stopPoll();
      st.gen = { groupId: '', artifactIds: [], jobIds: [], partCount: layouts.length, totalPages: 0, t0: Date.now() };
      showSection('result', false); r('outputs').innerHTML = ''; showSection('step4', true);
      r('bar').style.width = '10%'; r('elapsed').textContent = '已用 0 秒'; r('state').textContent = '正在提交生成任务…'; r('detail').textContent = `已选 ${ids.length} 个画面 · 生成方式：${layouts.map(x => x === 'flat' ? '平铺一页' : '多页跳转').join(' + ')}`;
      renderStep3();
      try {
        const arts = []; let firstErr = '';
        for (let i = 0; i < layouts.length; i++) {
          const layout = layouts[i];
          r('bar').style.width = (10 + Math.round((i / layouts.length) * 30)) + '%';
          r('detail').textContent = `已选 ${ids.length} 个画面 · 正在提交${layout === 'flat' ? '平铺一页' : '多页跳转'}…`;
          const res = await post('/api/tasks/' + encodeURIComponent(st.taskId) + '/versions/' + encodeURIComponent(st.versionId) + '/artifacts', { method: 'snapshot', rpVersion, clientRequestId: cidBase + '-' + layout, options: initialFallback ? { selectedStateIds: [], initialOnly: true, layout: 'collection' } : { selectedStateIds: ids, layout } });
          if (!st.gen) return;
          if (!res.ok) { firstErr = (res.error && (res.error.message || res.error)) || '提交生成失败'; continue; }
          const got = Array.isArray(res.artifactIds) ? res.artifactIds.slice() : [];
          arts.push(...got); st.gen.artifactIds.push(...got); st.gen.jobIds.push(...(Array.isArray(res.jobIds) ? res.jobIds : []));
        }
        if (!arts.length) {
          st.gen = null; st.busy = ''; refreshM0(); r('state').textContent = '提交失败'; r('detail').textContent = firstErr || '提交生成失败'; setBanner(firstErr || '提交生成失败', 'bad'); renderStep3(); return;
        }
        r('bar').style.width = '45%'; r('state').textContent = '已提交，正在打开结果…';
        if (M0() && typeof M0().sceneHandoff === 'function') {
          const tid = st.taskId;
          st.lastArts = arts.slice(); st.gen = null; st.busy = '';
          showSection('step4', false); renderStep3(); refreshM0();
          if (firstErr) { try { if (typeof M0().toast === 'function') M0().toast('部分生成方式提交失败：' + firstErr, 5000); } catch (e) {} }
          try { await M0().sceneHandoff(tid, arts); }
          catch (e) { setBanner('打开生成结果失败：' + ((e && e.message) || String(e)) + '，可再点一次「生成 Axure 原型」。', 'bad'); }
          return;
        }
        await pollOnce();
        if (st.gen) startPoll();
      } catch (e) {
        if (!st.gen) return;
        st.gen = null; st.busy = ''; refreshM0(); r('state').textContent = '生成失败'; r('detail').textContent = (e && e.message) || String(e); setBanner('生成失败：' + ((e && e.message) || String(e)) + '，可以再点一次「生成 Axure 原型」重试。', 'bad'); renderStep3();
      }
    }

    const list = r('list');
    list.addEventListener('change', (e) => {
      const cb = e.target && e.target.closest ? e.target.closest('input[data-sid]') : null;
      if (!st.info || !cb || st.gen || st.busy) return;
      const id = cb.getAttribute('data-sid');
      if (cb.checked) st.selected.add(id); else st.selected.delete(id);
      syncSelection();
    });
    list.addEventListener('click', (e) => {
      const th = e.target && e.target.closest ? e.target.closest('[data-thumb]') : null;
      if (th && st.info) {
        e.preventDefault(); e.stopPropagation();
        const id = th.getAttribute('data-thumb');
        if (id) openLightbox(id);
        return;
      }
      const btn = e.target && e.target.closest ? e.target.closest('button[data-gact]') : null;
      if (!btn || !st.info || st.gen || st.busy) return;
      const gid = btn.getAttribute('data-gid'); const act = btn.getAttribute('data-gact');
      const g = (st.info.groups || []).find(x => String(x.groupId) === String(gid));
      if (!g) return;
      for (const s of (g.states || [])) {
        if (act === 'all') st.selected.add(s.stateId); else st.selected.delete(s.stateId);
      }
      renderGroups();
    });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const th = e.target && e.target.closest ? e.target.closest('[data-thumb]') : null;
      if (!th || !st.info) return;
      e.preventDefault(); e.stopPropagation();
      const id = th.getAttribute('data-thumb');
      if (id) openLightbox(id);
    });
    r('selRec').addEventListener('click', () => { if (!st.info || st.gen || st.busy) return; st.selected = new Set((st.info.defaultSelection && st.info.defaultSelection.stateIds) || []); renderGroups(); });
    r('selAll').addEventListener('click', () => { if (!st.info || st.gen || st.busy) return; st.selected = new Set(); for (const g of (st.info.groups || [])) for (const s of (g.states || [])) st.selected.add(s.stateId); renderGroups(); });
    r('selNone').addEventListener('click', () => { if (!st.info || st.gen || st.busy) return; st.selected = new Set(); renderGroups(); });
    host.querySelectorAll('input[type="checkbox"][data-r="layCollection"],input[type="checkbox"][data-r="layFlat"]').forEach(el => el.addEventListener('change', () => {
      if (st.gen || st.busy) { renderStep3(); return; }
      const v = el.value === 'flat' ? 'flat' : 'collection';
      if (el.checked) st.layouts.add(v); else st.layouts.delete(v);
      renderStep3();
    }));
    r('go').addEventListener('click', () => { onGenerate().catch(() => {}); });
    r('rpver').addEventListener('change', () => {
      const rv = r('rpver');
      if (st.gen || st.busy) { rv.value = String(curRpVersion()); return; }
      try { if (M0() && M0().setRpVersion) M0().setRpVersion(rv.value); } catch (e) {}
      rv.value = String(curRpVersion()); renderStep3();
    });
    r('outputs').addEventListener('click', async (e) => {
      const b = e.target && e.target.closest ? e.target.closest('[data-open],[data-reveal]') : null; if (!b) return;
      const isOpen = b.hasAttribute('data-open'); const id = b.getAttribute(isOpen ? 'data-open' : 'data-reveal');
      b.disabled = true;
      try {
        const res = await post('/api/artifacts/' + encodeURIComponent(id) + (isOpen ? '/open-axure' : '/reveal'), {});
        if (!res.ok) setBanner((res.error && (res.error.message || res.error)) || (isOpen ? '没能用 Axure 打开' : '没能在文件夹中显示'), 'bad'); else setBanner('');
      } catch (err) { setBanner('操作失败：' + ((err && err.message) || String(err)), 'bad'); }
      finally { b.disabled = false; }
    });

    function resetState() {
      stopPoll(); st.seq++; resetPreviews(); st.taskId = ''; st.versionId = 'v1'; st.fileName = ''; st.info = null; st.selected = new Set(); st.layouts = new Set(['collection', 'flat']); st.busy = ''; st.gen = null; st.lastArts = [];
      ['filestate', 'step2', 'step3', 'step4', 'result'].forEach(n => showSection(n, false));
      setBanner(''); const o = r('outputs'); if (o) o.innerHTML = '';
      refreshM0();
    }
    function syncRp() { const rv = r('rpver'); if (rv) rv.value = String(curRpVersion()); }
    host.__sceneApp = { scanFile, isBusy: () => !!st.busy, reset: resetState, hasSession: (id) => !!(id && st.taskId === id && st.info), syncRp, selection: () => ({ stateIds: orderedSelection(), layouts: orderLayouts(), layout: orderLayouts()[0] || '' }) };
    return host.__sceneApp;
  }

  function ensure() { if (!window.SceneUI) return; const app = createApp(); return app; }
  window.SceneUI = {
    ensure,
    scanFile: (file) => { const app = ensure(); if (!app) return; app.scanFile(file).catch(() => {}); },
    isBusy: () => { const el = document.getElementById('sceneView'); return !!(el && el.__sceneApp && el.__sceneApp.isBusy()); },
    hasSession: (id) => { const el = document.getElementById('sceneView'); return !!(el && el.__sceneApp && el.__sceneApp.hasSession && el.__sceneApp.hasSession(id)); },
    enter: () => { ensure(); },
    leave: () => { const app = ensure(); if (app && app.reset && !(app.isBusy && app.isBusy())) app.reset(); },
    reset: () => { const app = ensure(); if (app && app.reset) app.reset(); },
    syncRp: () => { const el = document.getElementById('sceneView'); const app = el && el.__sceneApp; if (app && app.syncRp) app.syncRp(); },
    selection: () => { const el = document.getElementById('sceneView'); const app = el && el.__sceneApp; return app && app.selection ? app.selection() : null; },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensure); else ensure();
})();
