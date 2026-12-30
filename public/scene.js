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
    try { res = await fetch(path, o); } catch (e) { return { ok: false, error: L('连不上本地服务，请确认应用还在运行。', 'Cannot reach the local service; make sure the app is still running.') }; }
    let j = null;
    try { j = await res.json(); } catch (e) { j = null; }
    if (!j || typeof j !== 'object') return { ok: false, error: L('本地服务返回异常（HTTP ' + res.status + '）', 'The local service returned an unexpected response (HTTP ' + res.status + ')') };
    if (!res.ok && !j.error) j.error = L('请求失败（HTTP ' + res.status + '）', 'Request failed (HTTP ' + res.status + ')');
    return j;
  }
  const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data || {}) });
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isEnUi = () => ((window.__i18n && window.__i18n.lang) || document.documentElement.getAttribute('lang') || 'zh-CN') === 'en-US';
  const L = (zh, en) => isEnUi() ? en : zh;
  // 固定分组名走词典（可见文本由 i18n 观察器翻；aria-label 是拼接串，需要先把分组名翻好再拼）
  const trLabel = (s) => { try { const f = (typeof window.t === 'function' ? window.t : (window.__i18n && window.__i18n.t)); if (typeof f === 'function') { const r = f(String(s == null ? '' : s)); if (r) return r; } } catch (e) {} return s == null ? '' : String(s); };
  const locLabel = (s) => { const v = String(s == null ? '' : s); if (!isEnUi()) return v; return v.replace(/^悬停 · /, 'Hover · ').replace(/^聚焦 · /, 'Focus · ').replace(/^输入后 · /, 'After input · '); };
  const fmtSize = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const fmtSec = sec => isEnUi() ? (sec < 60 ? Math.round(sec) + ' s' : Math.floor(sec / 60) + ' m ' + Math.round(sec % 60) + ' s') : (sec < 60 ? Math.round(sec) + ' 秒' : Math.floor(sec / 60) + ' 分 ' + Math.round(sec % 60) + ' 秒');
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
      <div><h2>按操作还原</h2></div>
      <span class="sc-tag">只在本机处理</span>
    </div>
    <div class="sc-steps" aria-label="操作步骤">
      <span class="sc-stepper on"><i>1</i><b>选择画面</b></span>
      <span class="sc-step-line" aria-hidden="true"></span>
      <span class="sc-stepper"><i>2</i><b>生成原型</b></span>
    </div>
    <div class="sc-banner" data-r="banner" hidden></div>
    <div class="sc-fileinfo" data-r="filestate" hidden style="margin:0 2px 12px">
      <span class="sc-dot"></span><b data-r="fname"></b>
      <span class="sc-scan" data-r="scanline" hidden style="margin:0"><span class="sc-spin"></span><span data-r="scantext">正在扫描网页…</span></span>
      <span class="sc-meta" data-r="fmeta"></span>
    </div>

    <section class="sc-card" data-r="step2" hidden>
      <div class="sc-card-hd"><b>选择画面</b><span data-r="selCount">已选 0 个</span></div>
      <div class="sc-tools">
        <button class="sc-mini" data-r="selRec" type="button" title="按类别自动挑出代表画面（每类 1–2 个）">推荐勾选</button>
        <button class="sc-mini" data-r="selAll" type="button">全选</button>
        <button class="sc-mini" data-r="selNone" type="button">取消全选</button>
        <span class="sc-tools-tip" data-r="tooltip" hidden></span>
      </div>
      <div class="sc-tools sc-tools--find">
        <input class="sc-search" data-r="search" type="search" placeholder="搜索画面" aria-label="搜索画面">
        <label class="sc-check"><input type="checkbox" data-r="onlySel"><span>只看已选</span></label>
        <span class="sc-seg" role="group" aria-label="分组方式">
          <button type="button" class="sc-segbtn on" data-gview="category" aria-pressed="true">按类别</button>
          <button type="button" class="sc-segbtn" data-gview="path" aria-pressed="false">按操作路径</button>
        </span>
      </div>
      <div class="sc-hovernote" data-r="hoverNote" hidden>悬停、聚焦、输入后的画面默认不勾选；需要的话在下面手动勾选，或按类别全选。</div>
      <div class="sc-list" data-r="list"></div>
    </section>

    <section class="sc-card" data-r="step3" hidden>
      <div class="sc-card-hd"><b>生成原型</b><span class="sc-hd-tools"><label class="sc-rp" for="scRpVer"><span>Axure 版本</span><select id="scRpVer" data-r="rpver" aria-label="Axure 版本"><option value="11">Axure 11（推荐）</option><option value="9">Axure 9</option></select></label></span></div>
      <div class="sc-layout" role="group" aria-label="生成方式（可多选）">
        <div class="sc-layout-hd"><b>生成方式</b><span>可多选，各生成一份</span></div>
        <label class="sc-layout-opt"><input type="checkbox" value="collection" data-r="layCollection" checked><span><b>多页跳转（推荐）</b><em>每个画面一页，保留画面间跳转</em></span></label>
        <label class="sc-layout-opt"><input type="checkbox" value="flat" data-r="layFlat" checked><span><b>平铺一页</b><em>所有画面放在同一页，一次看全</em></span></label>
      </div>
      <div class="sc-ixopt">
        <label class="sc-layout-opt"><input type="checkbox" data-r="ix"><span><b>交互版（悬停 / 聚焦 / 输入写成 Axure 交互）</b><em>勾选的悬停、聚焦、输入画面会写成 Axure 原生交互（悬停显示、聚焦显示、输入后显示等）；只覆盖能识别的显示/隐藏目标，其余保留画面页并在结果里提示。Axure 9 / 11 均可用（基础事件）。</em></span></label>
      </div>
      <div class="sc-goal">
        <div class="sc-goal-hd"><b data-r="planTitle">多页 Axure 原型</b><span data-r="planInfo"></span></div>
      </div>
      <div class="sc-warn" data-r="warn" hidden></div>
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
  <div class="sc-foot" data-r="foot" hidden>
    <span data-r="goHint"></span>
    <button class="sc-primary sc-foot-go" data-r="go" type="button">生成 Axure 原型</button>
  </div>
  <div class="sc-lightbox" data-r="lightbox" hidden role="dialog" aria-modal="true" aria-label="操作后画面预览">
    <div class="sc-lightbox-box" role="document">
      <div class="sc-lightbox-hd">
        <div class="sc-lb-titlewrap"><b data-r="lbTitle">画面预览</b><input type="text" class="sc-lb-name" data-r="lbName" maxlength="40" hidden aria-label="画面名称"></div>
        <div class="sc-lightbox-tools">
          <div class="sc-lb-views" data-r="lbViews" hidden role="group" aria-label="操作前后对比">
            <button type="button" class="sc-lb-view" data-lbview="before" aria-pressed="false">操作前</button>
            <button type="button" class="sc-lb-view on" data-lbview="after" aria-pressed="true">操作后</button>
          </div>
          <button type="button" class="sc-lb-rename" data-r="lbRename">改名</button>
          <button type="button" class="sc-lb-close" data-r="lbClose">关闭</button>
        </div>
      </div>
      <div class="sc-lightbox-body"><img data-r="lbImg" alt="操作后的画面预览" hidden><div class="sc-lightbox-msg" data-r="lbMsg" hidden>正在生成预览…</div></div>
      <div class="sc-lightbox-ft"><span><span data-r="lbSub"></span><span class="sc-lb-warn" data-r="lbWarn" hidden>未检测到画面变化</span></span><span>点击空白处或按 Esc 关闭</span></div>
    </div>
  </div>`;

  function createApp() {
    const host = document.getElementById('sceneView');
    if (!host) return null;
    if (host.__sceneApp) return host.__sceneApp;
    host.classList.add('sc-root');
    host.innerHTML = TPL;
    const r = n => $r(host, n);
    const st = { seq: 0, taskId: '', versionId: 'v1', fileName: '', info: null, selected: new Set(), layouts: new Set(['collection', 'flat']), ix: false, busy: '', gen: null, pollTimer: null, pollBusy: false, lastArts: [], previews: new Map(), previewQueue: new Set(), previewBusy: false, previewTimer: null, previewObs: null, lightboxId: null, lightboxPrevFocus: null, lbView: 'after', renaming: false, customLabels: new Map(), search: '', onlySelected: false, groupMode: 'category', collapsed: new Set(), _displayGroups: null, restored: false };
    const lbEl = r('lightbox');
    if (lbEl) {
      lbEl.addEventListener('click', (e) => { if (e.target === lbEl) closeLightbox(); });
      lbEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLightbox(); } });
    }
    const lbClose = r('lbClose');
    if (lbClose) lbClose.addEventListener('click', (e) => { e.preventDefault(); closeLightbox(); });
    const lbViews = r('lbViews');
    if (lbViews) lbViews.addEventListener('click', (e) => {
      const b = e.target && e.target.closest ? e.target.closest('[data-lbview]') : null;
      if (!b || !st.lightboxId) return;
      st.lbView = b.getAttribute('data-lbview') === 'before' ? 'before' : 'after';
      lightboxPaint();
    });
    const lbRename = r('lbRename');
    if (lbRename) lbRename.addEventListener('click', () => startLightboxRename());
    const lbName = r('lbName');
    if (lbName) {
      lbName.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitLightboxRename(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelLightboxRename(); }
      });
      lbName.addEventListener('blur', () => { if (st.renaming) commitLightboxRename(); });
    }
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

    function allStatesOf(info) { const a = []; for (const g of ((info && info.groups) || [])) for (const s of (g.states || [])) a.push(s); return a; }
    function displayLabelOf(s, id) {
      const k = String(s && s.stateId != null ? s.stateId : id);
      return st.customLabels.get(k) || (s && (s.label || s.stateId)) || k;
    }
    function loadScenePrefs(info) {
      const out = { ids: [], labels: {} };
      try {
        const raw = localStorage.getItem('caiye.scene.prefs.v1.' + String((info && info.sourceSha256) || ''));
        if (!raw) return out;
        const d = JSON.parse(raw);
        if (d && Array.isArray(d.stateIds)) out.ids = d.stateIds.map(String);
        if (d && d.labels && typeof d.labels === 'object') {
          const valid = new Set(allStatesOf(info).map((s) => String(s.stateId)));
          for (const [k, v] of Object.entries(d.labels)) {
            if (valid.has(String(k)) && typeof v === 'string' && v.trim()) out.labels[String(k)] = v.trim().slice(0, 40);
          }
        }
      } catch (e) {}
      return out;
    }
    function saveScenePrefs() {
      if (!st.info) return;
      try {
        const labels = {};
        for (const [id, name] of st.customLabels) labels[id] = name;
        localStorage.setItem('caiye.scene.prefs.v1.' + String(st.info.sourceSha256 || ''), JSON.stringify({ stateIds: Array.from(st.selected), labels }));
      } catch (e) {}
    }
    function resetPicking() {
      st.customLabels = new Map(); st.search = ''; st.onlySelected = false; st.groupMode = 'category'; st.collapsed = new Set(); st._displayGroups = null; st.restored = false; st.ix = false;
      const se = r('search'); if (se) se.value = '';
      const os = r('onlySel'); if (os) os.checked = false;
      host.querySelectorAll('[data-gview]').forEach((b) => {
        const on = b.getAttribute('data-gview') === 'category';
        b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    const cssId = (v) => (window.CSS && typeof CSS.escape === 'function') ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, '\\$&');
    function thumbEl(id) { return host.querySelector('[data-r="list"] [data-thumb="' + cssId(id) + '"]'); }
    function paintThumb(el, id) {
      if (!el) return;
      const p = st.previews.get(id);
      if (!p) { el.innerHTML = '<span class="sc-thumb-msg">预览生成中</span>'; el.title = '点击放大查看操作后的画面（预览生成中）'; return; }
      el.textContent = '';
      el.classList.remove('has', 'unchanged');
      if (p.dataUrl) {
        el.title = p.changed === false ? '未检测到画面变化 · 点击放大查看' : '点击放大查看操作后的画面';
        const img = document.createElement('img');
        img.src = p.dataUrl; img.alt = ''; img.draggable = false;
        el.appendChild(img); el.classList.add('has');
        if (p.changed === false) {
          const flag = document.createElement('span');
          flag.className = 'sc-thumb-flag'; flag.textContent = '未变化';
          el.appendChild(flag); el.classList.add('unchanged');
        }
      } else {
        el.title = p.error ? String(p.error) : '点击放大查看操作后的画面';
        const msg = document.createElement('span');
        msg.className = 'sc-thumb-msg';
        msg.textContent = p.error ? '点不开' : '预览生成中';
        el.appendChild(msg);
      }
    }
    function stateMetaOf(id) {
      for (const g of ((st.info && st.info.groups) || [])) for (const s of (g.states || [])) if (String(s.stateId) === String(id)) return s;
      return null;
    }
    function lightboxPaint() {
      const id = st.lightboxId; const lb = r('lightbox'); if (!id || !lb || lb.hidden) return;
      const img = r('lbImg'), msg = r('lbMsg'); if (!img || !msg) return;
      const before = st.lbView === 'before';
      const target = before ? '__base__' : id;
      const p = st.previews.get(target);
      if (p && p.dataUrl) {
        img.src = p.dataUrl; img.hidden = false; msg.hidden = true;
      } else {
        img.hidden = true; img.removeAttribute('src'); msg.hidden = false;
        msg.textContent = p && p.error
          ? (before ? '操作前画面暂时不可用' : '这个画面暂时无法预览')
          : (before ? '正在生成操作前画面…' : '正在生成预览…');
        msg.title = p && p.error ? String(p.error) : '';
      }
      const views = r('lbViews');
      if (views) views.hidden = !(id !== '__initial__' && id !== '__base__');
      views && views.querySelectorAll('[data-lbview]').forEach((b) => {
        const on = b.getAttribute('data-lbview') === (before ? 'before' : 'after');
        b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      const warn = r('lbWarn');
      if (warn) warn.hidden = !(!before && id !== '__initial__' && id !== '__base__' && p && p.changed === false);
    }
    function openLightbox(id) {
      const s = stateMetaOf(id); if (!s) return;
      st.lightboxId = id; st.lightboxPrevFocus = document.activeElement; st.lbView = 'after'; st.renaming = false;
      const steps = (s.steps || []).map(x => x && x.label).filter(Boolean);
      const t = r('lbTitle'), inp = r('lbName');
      t.textContent = locLabel(displayLabelOf(s, id)); t.hidden = false;
      if (inp) { inp.hidden = true; inp.value = ''; }
      const ren = r('lbRename'); if (ren) ren.hidden = !(id !== '__initial__' && id !== '__base__');
      let lbSubText;
      if (s.kind === 'hover') {
        lbSubText = L('悬停「' + (steps[0] || '') + '」后出现的画面', 'View shown after hovering “' + (steps[0] || '') + '”');
      } else if (s.kind === 'input') {
        lbSubText = s.trigger === 'focus'
          ? L('聚焦「' + (steps[0] || '') + '」后出现的画面', 'View shown after focusing “' + (steps[0] || '') + '”')
          : L('在「' + (steps[0] || '') + '」输入' + (s.exampleText ? '「' + s.exampleText + '」' : '') + '后出现的画面', 'View shown after typing' + (s.exampleText ? ' “' + s.exampleText + '”' : '') + ' into “' + (steps[0] || '') + '”');
      } else {
        lbSubText = steps.length > 1
          ? L('前置操作：先点 ' + steps.slice(0, -1).join(' → ') + '，再点 ' + steps[steps.length - 1], 'Prerequisite actions: click ' + steps.slice(0, -1).join(' → ') + ', then click ' + steps[steps.length - 1])
          : (steps.length === 1 ? L('点击「' + steps[0] + '」后的画面', 'View shown after clicking “' + steps[0] + '”') : L('当前初始画面', 'Current initial view'));
      }
      r('lbSub').textContent = lbSubText;
      r('lightbox').hidden = false;
      if (!st.previews.has(id)) { st.previewQueue.add(id); schedulePreviewFlush(0); }
      if (id !== '__initial__' && id !== '__base__' && !st.previews.has('__base__')) {
        st.previewQueue.add('__base__'); schedulePreviewFlush(0);
      }
      lightboxPaint();
      const c = r('lbClose'); if (c && typeof c.focus === 'function') { try { c.focus(); } catch (e) {} }
    }
    function closeLightbox() {
      const lb = r('lightbox'); if (!lb || lb.hidden) return;
      lb.hidden = true; st.lightboxId = null; st.renaming = false;
      const t = r('lbTitle'), inp = r('lbName');
      if (t) t.hidden = false; if (inp) inp.hidden = true;
      const img = r('lbImg'); if (img) img.removeAttribute('src');
      const pf = st.lightboxPrevFocus; st.lightboxPrevFocus = null;
      if (pf && typeof pf.focus === 'function') { try { pf.focus(); } catch (e) {} }
    }
    function startLightboxRename() {
      const id = st.lightboxId; if (!id || id === '__initial__' || id === '__base__') return;
      const s = stateMetaOf(id); if (!s) return;
      st.renaming = true;
      const inp = r('lbName'), t = r('lbTitle'), ren = r('lbRename');
      if (inp) { inp.value = displayLabelOf(s, id); inp.hidden = false; }
      if (t) t.hidden = true; if (ren) ren.hidden = true;
      try { if (inp) { inp.focus(); inp.select(); } } catch (e) {}
    }
    function cancelLightboxRename() {
      if (!st.renaming) return;
      st.renaming = false;
      const inp = r('lbName'), t = r('lbTitle'), ren = r('lbRename');
      if (inp) { inp.hidden = true; inp.value = ''; }
      if (t) t.hidden = false;
      if (ren) ren.hidden = !(st.lightboxId && st.lightboxId !== '__initial__' && st.lightboxId !== '__base__');
      const c = r('lbClose'); try { c && c.focus(); } catch (e) {}
    }
    function commitLightboxRename() {
      if (!st.renaming) return;
      st.renaming = false;
      const id = st.lightboxId, s = stateMetaOf(id), inp = r('lbName'), t = r('lbTitle'), ren = r('lbRename');
      const name = (inp && inp.value ? inp.value : '').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (id && s && name) {
        const orig = s.label || id;
        if (name !== orig) st.customLabels.set(id, name); else st.customLabels.delete(id);
      }
      if (inp) { inp.hidden = true; inp.value = ''; }
      if (t) { t.hidden = false; if (id && s) t.textContent = locLabel(displayLabelOf(s, id)); }
      if (ren) ren.hidden = !(id && id !== '__initial__' && id !== '__base__');
      saveScenePrefs();
      if (st.info) renderGroups();
      const c = r('lbClose'); try { c && c.focus(); } catch (e) {}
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
          if (p && p.ok && p.dataUrl) st.previews.set(id, { dataUrl: p.dataUrl, changed: typeof p.changed === 'boolean' ? p.changed : null });
          else st.previews.set(id, { error: (p && p.error) || '暂无预览' });
          paintThumb(thumbEl(id), id);
        }
        if (st.lightboxId && (ids.includes(st.lightboxId) || ids.includes('__base__'))) lightboxPaint();
      } catch (e) {
        if (seq !== st.seq) return;
        for (const id of ids) {
          st.previews.set(id, { error: '预览生成失败' });
          paintThumb(thumbEl(id), id);
        }
        if (st.lightboxId && (ids.includes(st.lightboxId) || ids.includes('__base__'))) lightboxPaint();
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

    function buildDisplayGroups() {
      const info = st.info; if (!info) return [];
      let src;
      if (st.groupMode === 'path') {
        const map = new Map();
        for (const g of (info.groups || [])) for (const s of (g.states || [])) {
          const steps = (s.steps || []).map(x => x && x.label).filter(Boolean);
          const path = steps.length > 1 ? steps.slice(0, -1).join(' → ') : '页面顶层';
          if (!map.has(path)) map.set(path, {
            groupId: 'path-' + map.size, kind: 'path',
            label: path === '页面顶层' ? L('直接点（页面顶层）', 'Direct clicks (page top level)') : L('先点「' + path + '」', 'After clicking “' + path + '” first'),
            desc: path === '页面顶层' ? L('不需要前置操作、直接在页面上点的画面', 'Views shown by direct clicks with no prerequisite action') : L('进入这条路径后能选的后续画面', 'Follow-up views available after entering this path'),
            states: [],
          });
          map.get(path).states.push(s);
        }
        src = Array.from(map.values());
      } else {
        src = (info.groups || []).map((g) => ({ ...g, states: (g.states || []).slice() }));
      }
      const q = st.search.trim().toLowerCase();
      const out = [];
      for (const g of src) {
        let states = g.states.filter((s) => !st.onlySelected || st.selected.has(s.stateId));
        if (q) states = states.filter((s) => {
          const hay = [displayLabelOf(s, s.stateId), s.label || '', s.context || '',
            (s.steps || []).map((x) => (x && x.label) || '').join(' '), g.label || '', g.desc || ''].join(' ').toLowerCase();
          return hay.includes(q);
        });
        if (states.length) out.push({ ...g, states });
      }
      return out;
    }

    function renderGroups() {
      const info = st.info; const list = r('list'); if (!info || !list) return;
      const groups = buildDisplayGroups(); st._displayGroups = groups;
      const hn = r('hoverNote');
      if (hn) hn.hidden = !(info.groups || []).some((g) => g.kind === 'hover' || g.kind === 'input');
      const tip = r('tooltip');
      const shown = groups.reduce((n, g) => n + g.states.length, 0);
      if (tip) {
        const bits = [];
        if (info.initialOnlyFallback) bits.push('已默认保留初始画面');
        if (st.restored) bits.push('已恢复上次勾选');
        if (st.search.trim() || st.onlySelected) bits.push('显示 ' + shown + ' 个');
        tip.textContent = bits.join(' · ');
        tip.hidden = bits.length === 0;
      }
      let h = '';
      if (!groups.length) h = '<div class="sc-empty">没有匹配的画面</div>';
      for (const g of groups) {
        const total = (g.states || []).length;
        const sel = (g.states || []).filter(s => st.selected.has(s.stateId)).length;
        const gidRaw = String(g.groupId); const gid = esc(gidRaw);
        const kind = esc(String(g.kind || ''));
        const collapseAllowed = !st.search.trim() && !st.onlySelected;
        const collapsed = collapseAllowed && st.collapsed.has(gidRaw);
        h += `<div class="sc-group" data-kind="${kind}" data-gid="${gid}"><span class="sc-gtitle"${g.desc ? ` title="${esc(g.desc)}"` : ''}><span class="sc-badge ${g.kind === 'tab' ? 'tab' : 'act'}">${esc(g.label || g.kind)}</span></span><span class="sc-gtools"><button type="button" class="sc-gbulk" data-gact="all" data-gid="${gid}" aria-label="${esc(L('全选 ' + trLabel(g.label || g.kind), 'Select all in ' + trLabel(g.label || g.kind)))}">${esc(L('全选', 'All'))}</button><button type="button" class="sc-gbulk" data-gact="none" data-gid="${gid}" aria-label="${esc(L('不选 ' + trLabel(g.label || g.kind), 'Deselect all in ' + trLabel(g.label || g.kind)))}">${esc(L('不选', 'None'))}</button>${collapseAllowed ? `<button type="button" class="sc-gfold" data-gfold="${gid}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? esc(L('展开这一类', 'Expand this group')) : esc(L('收起这一类', 'Collapse this group'))}">${collapsed ? esc(L('展开', 'Expand')) : esc(L('收起', 'Collapse'))}</button>` : ''}<span class="sc-gcnt" data-gcnt="${gid}">${sel}/${total}</span></span></div>`;
        if (collapsed) continue;
        h += '<div class="sc-cards">';
        for (const s of (g.states || [])) {
          const on = st.selected.has(s.stateId);
          const steps = (s.steps || []).map(x => x && x.label).filter(Boolean);
          const parts = [];
          if (s.kind === 'hover') parts.push(L('悬停后出现的画面', 'View shown after hover'));
          else if (s.kind === 'input') parts.push(s.trigger === 'focus' ? L('聚焦后出现的画面', 'View shown after focus') : L('示例输入：' + (s.exampleText || 'test'), 'Example input: ' + (s.exampleText || 'test')));
          if (steps.length > 1) parts.push(L('先 ' + steps.slice(0, -1).join(' → '), 'First ' + steps.slice(0, -1).join(' → ')));
          const shownLabel = locLabel(displayLabelOf(s, s.stateId));
          if (s.context && !shownLabel.includes(s.context)) parts.push(s.context);
          const subTxt = parts.join(' · ');
          h += `<label class="sc-item"><input type="checkbox" data-sid="${esc(s.stateId)}" ${on ? 'checked' : ''} aria-label="${esc(L('选择 ' + shownLabel, 'Select ' + shownLabel))}"><span class="sc-thumb" data-thumb="${esc(s.stateId)}" role="button" tabindex="0" title="点击放大查看操作后的画面" aria-label="放大查看画面预览"><span class="sc-thumb-msg">预览生成中</span></span><span class="sc-itxt"><span class="sc-ilabel">${esc(shownLabel)}${s.defaultSelected ? ' <span class="sc-badge tab">推荐</span>' : ''}</span>${subTxt ? `<span class="sc-why"${s.steps && s.steps.length > 1 ? ` title="${esc(steps.join(' → '))}"` : ''}>${esc(subTxt)}</span>` : ''}</span></label>`;
        }
        h += '</div>';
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
      for (const g of (st._displayGroups || [])) {
        const el = host.querySelector('[data-gcnt="' + cssId(g.groupId) + '"]');
        if (el) el.textContent = (g.states || []).filter(s => st.selected.has(s.stateId)).length + '/' + (g.states || []).length;
      }
      r('selCount').textContent = L('已选 ' + st.selected.size + ' / ' + (info.candidateCount || 0) + ' 个画面', 'Selected ' + st.selected.size + ' / ' + (info.candidateCount || 0) + ' views');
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
      const ixEl = r('ix'); if (ixEl) { ixEl.checked = !!st.ix; ixEl.disabled = !!(st.busy || st.gen); }
      const lc = r('layCollection'); const lf = r('layFlat');
      if (lc) { lc.checked = initialFallback ? false : wantColl; lc.disabled = initialFallback || !!(st.busy || st.gen); }
      if (lf) { lf.checked = initialFallback ? false : wantFlat; lf.disabled = initialFallback || !!(st.busy || st.gen); }
      const pt = r('planTitle'); if (pt) pt.textContent = '';
      let ptxt = '生成 Axure 原型', pinfo = '还没有勾选画面', pdesc = '先在上面勾选至少 1 个想保留的画面；也可以点「按类别选代表（推荐）」。';
      if (initialFallback) {
        ptxt = n > 0 ? '生成初始画面 Axure 原型' : '生成 Axure 原型';
        pinfo = n > 0 ? L('仅保留初始画面 → 1 页原型', 'Initial view only → 1-page prototype') : '还没有勾选初始画面';
        pdesc = n > 0 ? '这个网页没有发现可点选的内部画面；将直接把当前初始画面生成一份可编辑的 Axure 原型，不需要选择多页跳转或平铺方式。' : '请勾选上面的「初始页面（当前画面）」，即可生成初始画面原型。';
      } else if (n > 0 && cols.length === 0) {
        ptxt = '至少选择一种生成方式'; pinfo = '还没有勾选生成方式';
        pdesc = '在上面勾选「多页跳转」或「平铺一页」，也可以两个都选，一次生成两份可切换的 Axure 原型。';
      } else if (n > 0 && wantColl && wantFlat) {
        ptxt = '生成 2 份 Axure 原型';
        pinfo = L(`已选 ${n} 个画面 → 多页跳转（${volCount > 1 ? '分 ' + volCount + ' 份 .rp，' : ''}共 ${collPages} 页） + 平铺一页（1 页，含初始页面共 ${n + 1} 个画面）`,
          `Selected ${n} views → Multi-page navigation (${volCount > 1 ? volCount + ' .rp files, ' : ''}${collPages} pages total) + Single flat page (1 page, ${n + 1} views incl. initial page)`);
        pdesc = '两份都会生成：多页跳转保留画面间跳转，平铺一页把所有画面铺在同一页。生成后在结果里切换预览，用 Axure 打开跟随当前选中的那份。';
      } else if (n > 0 && wantColl) {
        ptxt = '生成多页跳转 Axure 原型';
        pinfo = L(`已选 ${n} 个画面 → ${volCount > 1 ? '分 ' + volCount + ' 份 .rp' : '1 份 .rp'}（共 ${collPages} 页）`,
          `Selected ${n} views → ${volCount > 1 ? volCount + ' .rp files' : '1 .rp file'} (${collPages} pages total)`);
        pdesc = volCount > 1 ? L(`每个画面一页，每 ${max} 个画面自动分一卷，每卷都有第一页，可单独打开。`, `One page per view; every ${max} views form a volume, each with its own first page and openable separately.`) : '每个勾选的画面变成 Axure 里的一页，页内的按钮和链接可跳到对应画面页；点「生成 Axure 原型」后只在本机生成。';
      } else if (n > 0 && wantFlat) {
        ptxt = '生成平铺一页 Axure 原型';
        pinfo = L(`已选 ${n} 个画面 → 1 页平铺（含初始页面共 ${n + 1} 个画面）`, `Selected ${n} views → 1 flat page (${n + 1} views incl. initial page)`);
        pdesc = '把初始页面和所选的每个画面按网格平铺在同一个 Axure 页面里，不分卷；适合一次看全所有状态。';
      }
      if (n > 0 && !initialFallback) {
        const estSec = Math.max(8, Math.round(n * 2.4 + (wantColl ? volCount * 8 : 0) + (wantFlat ? 8 : 0)));
        pdesc += L(' 预计约 ' + (estSec < 60 ? estSec + ' 秒' : Math.ceil(estSec / 60) + ' 分钟') + '（粗略估计，仅供参考）。',
          ' Estimated about ' + (estSec < 60 ? estSec + ' s' : Math.ceil(estSec / 60) + ' min') + ' (rough estimate only).');
      }
      if (pt) pt.textContent = ptxt;
      r('planInfo').textContent = pinfo + (st.ix ? L(' · 交互版', ' · Interactive') : '');
      const warnings = [];
      if (st.ix && n > 0) {
        let ixPick = 0;
        for (const id of st.selected) { const sm = stateMetaOf(id); if (sm && (sm.kind === 'hover' || sm.kind === 'input')) ixPick++; }
        if (!ixPick) warnings.push(L('交互版只对勾选的「悬停 / 聚焦 / 输入」画面生效；当前没有勾选这类画面，会按普通画面页生成。', 'Interactive mode only applies to selected hover / focus / input views; none are selected, so normal view pages will be generated.'));
      }
      if (info && info.candidateCount > 0 && n === info.candidateCount && info.candidateCount > 16) warnings.push('已全选所有画面，生成页数较多、会更慢；建议只保留每类需要的代表。');
      if (n > 0 && cols.length === 0 && !initialFallback) warnings.push('至少勾选一种生成方式：多页跳转 / 平铺一页。');
      r('warn').hidden = warnings.length === 0; r('warn').textContent = warnings.join(' ');
      const go = r('go'); go.disabled = n === 0 || (!initialFallback && cols.length === 0) || !!st.busy || !!st.gen;
      go.textContent = st.gen ? '生成中…' : (st.busy === 'scanning' ? '正在读取…' : '生成 Axure 原型');
      r('goHint').textContent = st.gen ? '正在本机生成…'
        : (n === 0 ? (initialFallback ? '勾选初始画面' : '先选画面')
          : ((!initialFallback && cols.length === 0) ? '选择生成方式'
            : ((!initialFallback && wantColl && wantFlat) ? '将生成 2 份' : '')));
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
        r('elapsed').textContent = L('已用 ' + fmtSec((Date.now() - g.t0) / 1000), 'Elapsed ' + fmtSec((Date.now() - g.t0) / 1000));
        const curPart = cur && cur.snapshot && cur.snapshot.part ? cur.snapshot.part : (done.length + (runAny ? 1 : 0) || 1);
        if (runAny) {
          r('state').textContent = cur && cur.status === 'running' ? L(`正在生成第 ${curPart}/${g.partCount} 份`, `Generating ${curPart}/${g.partCount}`) : L(`排队中（第 ${curPart}/${g.partCount} 份）`, `Queued (${curPart}/${g.partCount})`);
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
      r('elapsed').textContent = gen ? L('已用 ' + fmtSec((Date.now() - gen.t0) / 1000), 'Elapsed ' + fmtSec((Date.now() - gen.t0) / 1000)) : '';
      r('state').textContent = bad.length ? (done.length ? '部分完成' : '生成失败') : '完成';
      const _pages = done.reduce((n, a) => n + (Number(a.pageCount) || 0), 0);
      r('detail').textContent = L('已生成 ' + done.length + '/' + arts.length + ' 份原型（共 ' + _pages + ' 页）', 'Generated ' + done.length + '/' + arts.length + ' outputs (' + _pages + ' pages total)');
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
        const ixUsed = !!(a.options && a.options.ix === true) || !!(a.snapshot && a.snapshot.ix === true) || !!(a.interactionSummary && a.interactionSummary.ix && a.interactionSummary.ix.enabled);
        const pg = Number(a.pageCount) || (Array.isArray(a.pages) ? a.pages.length : 0);
        const labels = (a.snapshot && Array.isArray(a.snapshot.stateLabels)) ? a.snapshot.stateLabels : [];
        const isFlat = !!(a.snapshot && a.snapshot.layout === 'flat');
        const idx = pg >= 1 ? `<img data-prev="${esc(a.id)}" src="/api/artifacts/${encodeURIComponent(a.id)}/preview?page=1" alt="第 1 页预览" loading="lazy">` : '';
        const pageOpts = [];
        for (let pi = 1; pi <= pg; pi++) {
          const plabel = pi === 1 ? L('初始页面', 'Initial page') : (labels[pi - 2] || L('画面 ' + (pi - 1), 'View ' + (pi - 1)));
          pageOpts.push(`<option value="${pi}">${esc(L('第 ' + pi + ' 页 · ' + plabel, 'Page ' + pi + ' · ' + plabel))}</option>`);
        }
        const pager = pg > 1 ? `<select class="sc-pagesel" data-pagefor="${esc(a.id)}" aria-label="选择要预览的页">${pageOpts.join('')}</select>` : '';
        const fails = (a.snapshot && Array.isArray(a.snapshot.failedStates)) ? a.snapshot.failedStates : [];
        const failTxt = fails.length ? `<div class="sc-ofail">${esc(L('有 ' + fails.length + ' 个画面未能采集，已跳过：' + fails.map((f) => '「' + (f.label || f.stateId) + '」' + (f.error ? '（' + f.error + '）' : '')).join('；'), 'Failed to capture ' + fails.length + ' views; skipped: ' + fails.map((f) => '“' + (f.label || f.stateId) + '”' + (f.error ? ' (' + f.error + ')' : '')).join('; ')))}</div>` : '';
        const ixWarnList = (a.interactionSummary && Array.isArray(a.interactionSummary.warnings)) ? a.interactionSummary.warnings.filter((w) => /^交互版[:：]/.test(String(w))) : [];
        const ixTxt = ixWarnList.length ? `<div class="sc-ofail">${esc(L('交互版提示：', 'Interactive mode notes: ') + ixWarnList.join('；'))}</div>` : '';
        const partTxt = (a.snapshot && a.snapshot.parts > 1) ? L(' · 第 ' + a.snapshot.part + '/' + a.snapshot.parts + ' 卷', ' · Volume ' + a.snapshot.part + '/' + a.snapshot.parts) : '';
        const metaTxt = (isFlat
          ? L('平铺 1 页 · 含 ' + (1 + (Number(a.snapshot.stateCount) || labels.length)) + ' 个画面 · ' + fmtSize(a.bytes || 0) + ' · Axure ' + (a.rpVersionUsed || 11) + '.x', '1 flat page · ' + (1 + (Number(a.snapshot.stateCount) || labels.length)) + ' views · ' + fmtSize(a.bytes || 0) + ' · Axure ' + (a.rpVersionUsed || 11) + '.x')
          : L(pg + ' 页' + partTxt + ' · ' + fmtSize(a.bytes || 0) + ' · Axure ' + (a.rpVersionUsed || 11) + '.x', pg + ' pages' + partTxt + ' · ' + fmtSize(a.bytes || 0) + ' · Axure ' + (a.rpVersionUsed || 11) + '.x')) + (ixUsed ? L(' · 交互版', ' · Interactive') : '');
        h += `<div class="sc-out" data-art="${esc(a.id)}">${idx}<div class="sc-oinfo"><div class="sc-oname">${esc(a.rpName || a.artifactName || (isFlat ? '平铺一页原型.rp' : '多页原型.rp'))}</div><div class="sc-ometa">${metaTxt}</div>${labels.length ? `<div class="sc-oscenes">${esc(L('含画面：初始页面、' + labels.join('、'), 'Views included: initial page, ' + labels.join(', ')))}</div>` : ''}${pager}${failTxt}</div>${ixTxt}<div class="sc-oacts"><button class="sc-btn prim" type="button" data-open="${esc(a.id)}">用 Axure 打开</button><button class="sc-btn" type="button" data-reveal="${esc(a.id)}">在文件夹中显示</button></div></div>`;
      }
      box.innerHTML = h;
      sec.hidden = !(done.length || bad.length);
      const totalPages = done.reduce((n, a) => n + (Number(a.pageCount) || 0), 0);
      r('resMeta').textContent = done.length ? L(done.length + ' 份 · 共 ' + totalPages + ' 页', done.length + (done.length === 1 ? ' output' : ' outputs') + ' · ' + totalPages + (totalPages === 1 ? ' page' : ' pages') + ' total') : '';
      const noteEl = r('outNote');
      if (noteEl) noteEl.textContent = done.some((a) => (a.options && a.options.ix === true) || (a.snapshot && a.snapshot.ix === true))
        ? L('说明：生成的是可编辑的 Axure 原型。交互版会把已勾选的悬停 / 聚焦 / 输入画面写成 Axure 原生交互（悬停显示 / 隐藏、聚焦显示 / 隐藏、输入后显示）；只覆盖能识别的显示/隐藏目标，其余画面保留为画面页并在结果里提示。Axure 9 / 11 都支持这些基础事件。', 'Note: the output is an editable Axure prototype. Interactive mode writes the selected hover / focus / input views as native Axure interactions (show / hide on hover or focus, show after input). Only recognizable show / hide targets are covered; other views stay as static pages with a note in the results. Axure 9 and 11 both support these basic events.')
        : L('说明：生成的是可编辑的 Axure 原型，多页跳转保留画面间跳转，平铺一页把所有画面铺在同一页；原网页里的实时计算、拖拽等动态逻辑不在其中。', 'Note: the output is an editable Axure prototype; multi-page navigation keeps jumps between views, and the single flat page puts all views on one page. Live calculations, drag-and-drop and other dynamic logic from the original webpage are not included.');
    }

    async function scanFile(file) {
      if (!file) return;
      const seq = ++st.seq; stopPoll();
      resetPreviews();
      resetPicking();
      st.taskId = ''; st.versionId = 'v1'; st.fileName = file.name || 'page.html'; st.info = null; st.selected = new Set(); st.layouts = new Set(['collection', 'flat']); st.gen = null; st.busy = 'scanning'; st.lastArts = []; refreshM0();
      r('fname').textContent = st.fileName; r('fmeta').textContent = ''; r('filestate').hidden = false; r('scanline').hidden = false; r('scantext').textContent = '正在扫描网页…';
      setBanner(''); showSection('step2', false); showSection('step3', false); showSection('step4', false); showSection('result', false); showSection('foot', false);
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
        r('scantext').textContent = '正在整理画面…';
        const g = await api('/api/tasks/' + encodeURIComponent(tid) + '/versions/' + encodeURIComponent(vid) + '/snapshot-groups');
        if (seq !== st.seq) return;
        if (!g.ok) throw new Error((g.error && (g.error.message || g.error)) || '读取可选画面失败');
        withInitialFallback(g);
        st.info = g; st.selected = new Set((g.defaultSelection && g.defaultSelection.stateIds) || []);
        const prefs = loadScenePrefs(g);
        const validIds = new Set(allStatesOf(g).map((s) => String(s.stateId)));
        if (prefs.ids.length) {
          const kept = prefs.ids.filter((id) => validIds.has(id));
          if (kept.length) { st.selected = new Set(kept); st.restored = true; }
        }
        for (const [id, name] of Object.entries(prefs.labels)) if (validIds.has(id)) st.customLabels.set(id, name);
        r('scanline').hidden = true; r('fmeta').textContent = g.initialOnlyFallback ? '没有可切换的画面' : L((g.candidateCount || 0) + ' 个画面 · ' + ((g.groups || []).length) + ' 类', (g.candidateCount || 0) + ' views · ' + ((g.groups || []).length) + ' groups');
        st.busy = ''; refreshM0();
        showSection('step2', true); showSection('step3', true); showSection('foot', true);
        renderGroups();
        try { if (M0() && M0().refreshTasks) M0().refreshTasks(); } catch (e) {}
      } catch (e) {
        if (seq !== st.seq) return;
        st.busy = ''; refreshM0(); r('scanline').hidden = true; r('fmeta').textContent = '读取失败';
        setBanner(L('读取网页失败：' + ((e && e.message) || String(e)) + '。请确认文件是完整的本地 .html（单个不超过 8 MB）。', 'Failed to read the webpage: ' + ((e && e.message) || String(e)) + '. Make sure the file is a complete local .html (single file ≤ 8 MB).'), 'bad');
      }
    }

    async function resumeTask(tid, vid) {
      if (!tid) return;
      const seq = ++st.seq; stopPoll(); resetPreviews(); resetPicking();
      st.taskId = tid; st.versionId = vid || 'v1'; st.fileName = ''; st.info = null;
      st.selected = new Set(); st.layouts = new Set(['collection', 'flat']); st.gen = null; st.busy = 'scanning'; st.lastArts = [];
      refreshM0();
      const nameEl = r('fname'); if (nameEl) nameEl.textContent = '正在恢复已保存的网页…';
      const fm = r('fmeta'); if (fm) fm.textContent = '';
      const fs = r('filestate'); if (fs) fs.hidden = false;
      const sl = r('scanline'); if (sl) sl.hidden = false;
      const stt = r('scantext'); if (stt) stt.textContent = '正在恢复画面…';
      setBanner(''); showSection('step2', false); showSection('step3', false); showSection('step4', false); showSection('result', false); showSection('foot', false);
      r('outputs').innerHTML = '';
      try {
        if (M0() && typeof M0().enterSceneTask === 'function') { try { await M0().enterSceneTask(tid, st.versionId); } catch (e) {} }
        const g = await api('/api/tasks/' + encodeURIComponent(tid) + '/versions/' + encodeURIComponent(st.versionId) + '/snapshot-groups');
        if (seq !== st.seq) return;
        if (!g.ok) throw new Error((g.error && (g.error.message || g.error)) || '读取已保存的画面失败');
        withInitialFallback(g);
        st.info = g; st.selected = new Set((g.defaultSelection && g.defaultSelection.stateIds) || []);
        const prefs = loadScenePrefs(g);
        const validIds = new Set(allStatesOf(g).map((s) => String(s.stateId)));
        if (prefs.ids.length) {
          const kept = prefs.ids.filter((id) => validIds.has(id));
          if (kept.length) { st.selected = new Set(kept); st.restored = true; }
        }
        for (const [id, name] of Object.entries(prefs.labels)) if (validIds.has(id)) st.customLabels.set(id, name);
        st.fileName = g.sourceName || g.title || '页面';
        if (nameEl) nameEl.textContent = st.fileName;
        if (fm) fm.textContent = g.initialOnlyFallback ? '没有可切换的画面' : `${g.candidateCount || 0} 个画面 · ${(g.groups || []).length} 类`;
        st.busy = ''; refreshM0();
        showSection('step2', true); showSection('step3', true); showSection('foot', true);
        renderGroups();
        if (sl) sl.hidden = true;
      } catch (e) {
        if (seq !== st.seq) return;
        st.busy = ''; refreshM0();
        if (sl) sl.hidden = true;
        if (fm) fm.textContent = '恢复失败';
        setBanner(L('恢复这条任务的画面失败：' + ((e && e.message) || String(e)) + '。可以重新拖入原 HTML 再读取一次。', 'Failed to restore the views for this task: ' + ((e && e.message) || String(e)) + '. Drag the original HTML in again to re-read it.'), 'bad');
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
      const labelOverrides = {};
      for (const id of ids) {
        const s = stateMetaOf(id); if (!s) continue;
        const custom = st.customLabels.get(String(id));
        const orig = s.label || id;
        if (custom && custom !== orig) labelOverrides[String(id)] = custom.slice(0, 40);
      }
      const labelKey = Object.keys(labelOverrides).length
        ? '|L' + hashStr(Object.keys(labelOverrides).sort().map((k) => k + '\u0001' + labelOverrides[k]).join('\u0002')) : '';
      const rpVersion = curRpVersion();
      const cidBase = 'm0snap-' + st.taskId + '-' + hashStr(rpVersion + '|' + layouts.join('+') + '|' + ids.join(',') + (initialFallback ? '|initial' : '') + labelKey + (st.ix ? '|ix' : ''));
      setBanner('');
      st.busy = 'generating'; refreshM0(); stopPoll();
      st.gen = { groupId: '', artifactIds: [], jobIds: [], partCount: layouts.length, totalPages: 0, t0: Date.now() };
      showSection('result', false); r('outputs').innerHTML = ''; showSection('step4', true);
      r('bar').style.width = '10%'; r('elapsed').textContent = '已用 0 秒'; r('state').textContent = '正在提交生成任务…'; r('detail').textContent = L(`已选 ${ids.length} 个画面 · 生成方式：${layouts.map(x => x === 'flat' ? '平铺一页' : '多页跳转').join(' + ')}`,
        `Selected ${ids.length} views · Methods: ${layouts.map(x => x === 'flat' ? 'Single flat page' : 'Multi-page navigation').join(' + ')}`);
      renderStep3();
      try {
        const arts = []; let firstErr = '';
        for (let i = 0; i < layouts.length; i++) {
          const layout = layouts[i];
          r('bar').style.width = (10 + Math.round((i / layouts.length) * 30)) + '%';
          r('detail').textContent = L(`已选 ${ids.length} 个画面 · 正在提交${layout === 'flat' ? '平铺一页' : '多页跳转'}…`, `Selected ${ids.length} views · Submitting ${layout === 'flat' ? 'single flat page' : 'multi-page navigation'}…`);
          const res = await post('/api/tasks/' + encodeURIComponent(st.taskId) + '/versions/' + encodeURIComponent(st.versionId) + '/artifacts', { method: 'snapshot', rpVersion, clientRequestId: cidBase + '-' + layout, options: { ...(initialFallback ? { selectedStateIds: [], initialOnly: true, layout: 'collection' } : { selectedStateIds: ids, layout, ...(Object.keys(labelOverrides).length ? { stateLabels: labelOverrides } : {}) }), ...(st.ix ? { ix: true } : {}) } });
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
          if (firstErr) { try { if (typeof M0().toast === 'function') M0().toast(L('部分生成方式提交失败：' + firstErr, 'Some generation methods failed to submit: ' + firstErr), 5000); } catch (e) {} }
          try { await M0().sceneHandoff(tid, arts); }
          catch (e) { setBanner(L('打开生成结果失败：' + ((e && e.message) || String(e)) + '，可再点一次「生成 Axure 原型」。', 'Failed to open the generated result: ' + ((e && e.message) || String(e)) + '. Click “Generate Axure prototype” again.'), 'bad'); }
          return;
        }
        await pollOnce();
        if (st.gen) startPoll();
      } catch (e) {
        if (!st.gen) return;
        st.gen = null; st.busy = ''; refreshM0(); r('state').textContent = '生成失败'; r('detail').textContent = (e && e.message) || String(e); setBanner(L('生成失败：' + ((e && e.message) || String(e)) + '，可以再点一次「生成 Axure 原型」重试。', 'Generation failed: ' + ((e && e.message) || String(e)) + '. Click “Generate Axure prototype” again to retry.'), 'bad'); renderStep3();
      }
    }

    const list = r('list');
    list.addEventListener('change', (e) => {
      const cb = e.target && e.target.closest ? e.target.closest('input[data-sid]') : null;
      if (!st.info || !cb || st.gen || st.busy) return;
      const id = cb.getAttribute('data-sid');
      if (cb.checked) st.selected.add(id); else st.selected.delete(id);
      st.restored = false;
      syncSelection();
      saveScenePrefs();
    });
    list.addEventListener('click', (e) => {
      const th = e.target && e.target.closest ? e.target.closest('[data-thumb]') : null;
      if (th && st.info) {
        e.preventDefault(); e.stopPropagation();
        const id = th.getAttribute('data-thumb');
        if (id) openLightbox(id);
        return;
      }
      const fold = e.target && e.target.closest ? e.target.closest('[data-gfold]') : null;
      if (fold && st.info) {
        const gid = fold.getAttribute('data-gfold');
        if (st.collapsed.has(gid)) st.collapsed.delete(gid); else st.collapsed.add(gid);
        renderGroups();
        return;
      }
      const btn = e.target && e.target.closest ? e.target.closest('button[data-gact]') : null;
      if (!btn || !st.info || st.gen || st.busy) return;
      const gid = btn.getAttribute('data-gid'); const act = btn.getAttribute('data-gact');
      const g = (st._displayGroups || []).find(x => String(x.groupId) === String(gid));
      if (!g) return;
      for (const s of (g.states || [])) {
        if (act === 'all') st.selected.add(s.stateId); else st.selected.delete(s.stateId);
      }
      st.restored = false;
      renderGroups();
      saveScenePrefs();
    });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const th = e.target && e.target.closest ? e.target.closest('[data-thumb]') : null;
      if (!th || !st.info) return;
      e.preventDefault(); e.stopPropagation();
      const id = th.getAttribute('data-thumb');
      if (id) openLightbox(id);
    });
    r('selRec').addEventListener('click', () => { if (!st.info || st.gen || st.busy) return; st.selected = new Set((st.info.defaultSelection && st.info.defaultSelection.stateIds) || []); st.restored = false; renderGroups(); saveScenePrefs(); });
    r('selAll').addEventListener('click', () => { if (!st.info || st.gen || st.busy) return; st.selected = new Set(); for (const g of (st.info.groups || [])) for (const s of (g.states || [])) st.selected.add(s.stateId); st.restored = false; renderGroups(); saveScenePrefs(); });
    r('selNone').addEventListener('click', () => { if (!st.info || st.gen || st.busy) return; st.selected = new Set(); st.restored = false; renderGroups(); saveScenePrefs(); });
    const searchEl = r('search');
    if (searchEl) searchEl.addEventListener('input', () => { st.search = searchEl.value || ''; renderGroups(); });
    const onlySelEl = r('onlySel');
    if (onlySelEl) onlySelEl.addEventListener('change', () => { st.onlySelected = !!onlySelEl.checked; renderGroups(); });
    host.querySelectorAll('[data-gview]').forEach((btn) => btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-gview') === 'path' ? 'path' : 'category';
      if (st.groupMode === mode) return;
      st.groupMode = mode; st.collapsed = new Set();
      host.querySelectorAll('[data-gview]').forEach((b) => {
        const on = b.getAttribute('data-gview') === mode;
        b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      renderGroups();
    }));
    const ixToggle = r('ix');
    if (ixToggle) ixToggle.addEventListener('change', () => { if (st.gen || st.busy) { ixToggle.checked = !!st.ix; return; } st.ix = !!ixToggle.checked; renderStep3(); });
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
      } catch (err) { setBanner(L('操作失败：' + ((err && err.message) || String(err)), 'Operation failed: ' + ((err && err.message) || String(err))), 'bad'); }
      finally { b.disabled = false; }
    });
    r('outputs').addEventListener('change', (e) => {
      const sel = e.target && e.target.closest ? e.target.closest('.sc-pagesel') : null;
      if (!sel) return;
      const id = sel.getAttribute('data-pagefor');
      const img = id ? r('outputs').querySelector('img[data-prev="' + cssId(id) + '"]') : null;
      if (img) {
        img.src = '/api/artifacts/' + encodeURIComponent(id) + '/preview?page=' + encodeURIComponent(sel.value || '1');
        img.alt = L('第 ' + (sel.value || '1') + ' 页预览', 'Page ' + (sel.value || '1') + ' preview');
      }
    });

    function resetState() {
      stopPoll(); st.seq++; resetPreviews(); resetPicking(); st.taskId = ''; st.versionId = 'v1'; st.fileName = ''; st.info = null; st.selected = new Set(); st.layouts = new Set(['collection', 'flat']); st.busy = ''; st.gen = null; st.lastArts = [];
      ['filestate', 'step2', 'step3', 'step4', 'result', 'foot'].forEach(n => showSection(n, false));
      setBanner(''); const o = r('outputs'); if (o) o.innerHTML = '';
      refreshM0();
    }
    function syncRp() { const rv = r('rpver'); if (rv) rv.value = String(curRpVersion()); }
    const fmetaText = (g) => g.initialOnlyFallback ? '没有可切换的画面' : L((g.candidateCount || 0) + ' 个画面 · ' + ((g.groups || []).length) + ' 类', (g.candidateCount || 0) + ' views · ' + ((g.groups || []).length) + ' groups');
    // 语言切换：L()/T() 直接生成的文案不经过词典还原，这里把候选列表、计数、摘要、结果与预览副标题按当前语言重绘一遍（不改变已勾选状态与前缀）
    function relabelAfterLang() {
      try {
        const g = st.info; if (!g) return;
        const fm = r('fmeta'); if (fm) fm.textContent = fmetaText(g);
        renderGroups();
        renderStep3();
        if (Array.isArray(st.lastArts) && st.lastArts.length) {
          const done = st.lastArts.filter(a => a.status === 'done');
          const bad = st.lastArts.filter(a => ['failed', 'canceled', 'interrupted'].includes(a.status));
          renderOutputs(done, st.lastArts, bad);
          const dt = r('detail');
          if (dt) { const _pages = done.reduce((n, a) => n + (Number(a.pageCount) || 0), 0); dt.textContent = L('已生成 ' + done.length + '/' + st.lastArts.length + ' 份原型（共 ' + _pages + ' 页）', 'Generated ' + done.length + '/' + st.lastArts.length + ' outputs (' + _pages + ' pages)'); }
          const se = r('state'); if (se) se.textContent = bad.length ? (done.length ? '部分完成' : '生成失败') : '完成';
        }
        if (st.lightboxId) lightboxPaint();
      } catch (e) {}
    }
    if (!window.__sceneLangListener) {
      window.__sceneLangListener = true;
      window.addEventListener('caiye:langchange', () => { try { const a = document.getElementById('sceneView'); if (a && a.__sceneApp && a.__sceneApp.relabel) a.__sceneApp.relabel(); } catch (e) {} });
    }
    host.__sceneApp = { scanFile, resumeTask, relabel: relabelAfterLang, isBusy: () => !!st.busy, reset: resetState, hasSession: (id) => !!(id && st.taskId === id && st.info), syncRp, selection: () => ({ stateIds: orderedSelection(), layouts: orderLayouts(), layout: orderLayouts()[0] || '' }) };
    return host.__sceneApp;
  }

  function ensure() { if (!window.SceneUI) return; const app = createApp(); return app; }
  window.SceneUI = {
    ensure,
    scanFile: (file) => { const app = ensure(); if (!app) return; app.scanFile(file).catch(() => {}); },
    resumeTask: (tid, vid) => { const app = ensure(); return app ? app.resumeTask(tid, vid) : Promise.resolve(); },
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
