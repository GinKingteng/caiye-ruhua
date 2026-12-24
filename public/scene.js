/* 场景快照 / AI 辅助（本地应用新 tab 的前端）
   两个独立实例共用同一套交互：A=场景快照（无 AI），B=AI 辅助（用户自配模型，仅从候选里挑场景）。 */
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
  const fmtMs = ms => { ms = Math.max(0, Number(ms) || 0); const s = Math.round(ms / 1000); return s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'; };

  const TPL = `
  <div class="sc-wrap"><div class="sc-inner">
    <div class="sc-head">
      <div><h2 data-r="title"></h2><p data-r="subtitle"></p></div>
      <span class="sc-tag">本地处理 · 不上传</span>
    </div>
    <div class="sc-banner" data-r="banner" hidden></div>

    <section class="sc-card">
      <div class="sc-card-hd"><b>① 读取页面</b><span>单个 .html 不超过 8 MB；样式、脚本、图片内联的页面效果最好</span></div>
      <div class="sc-drop" data-r="drop" role="button" tabindex="0">
        <div class="sc-ic"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 8h18" stroke-width="1.8"/><path d="M12 15.5V11m0 0l-2.2 2.2M12 11l2.2 2.2" stroke-linecap="round"/></svg></div>
        <div class="sc-dtext"><b>把 HTML 拖进来，或点击选择文件</b><small>只在本机用无头浏览器打开并读取可点击控件</small></div>
        <button class="sc-btn" data-r="pick" type="button">选择 .html</button>
        <input type="file" data-r="file" accept=".html,.htm" hidden>
      </div>
      <div class="sc-scan" data-r="scanning" hidden><span class="sc-spin"></span><span data-r="scanningText">正在打开页面寻找可交互控件…</span></div>
      <div data-r="loaded" hidden>
        <div class="sc-fileinfo"><span class="sc-dot"></span><b data-r="fname"></b><span class="sc-meta" data-r="ftitle"></span><span class="sc-meta" data-r="fstats"></span><button class="sc-link" data-r="reset" type="button">换一个文件</button></div>
      </div>
    </section>

    <section class="sc-card" data-r="step2" hidden>
      <div class="sc-card-hd"><b>② 勾选要拍出来的场景</b><span data-r="selCount">已选 0 个</span></div>
      <div data-r="aimat" hidden>
        <div class="sc-mat">
          <textarea data-r="matext" placeholder="可选：粘贴需求说明 / 评审意见 / 使用场景文字（纯文本，最多约 12000 字会交给模型；为空也可以）"></textarea>
          <div class="sc-matrow">
            <button class="sc-mini" data-r="matpick" type="button">添加材料文件（.md / .txt，最多 5 份）</button>
            <input type="file" data-r="matfile" accept=".md,.markdown,.txt,.json" multiple hidden>
            <span class="sc-mat-hint">材料只用来帮模型判断“哪些场景值得看”，不会上传到别处，也不会被当作指令执行</span>
          </div>
          <div class="sc-matfiles" data-r="matchips"></div>
        </div>
        <div class="sc-ai-row">
          <button class="sc-btn prim" data-r="aipick" type="button" disabled>让 AI 帮我挑选场景</button>
          <span class="sc-mat-hint" data-r="aihint">用「设置」里配置的模型；只从下方候选里挑，不会生成代码</span>
        </div>
        <div class="sc-aibox" data-r="aibox" hidden></div>
      </div>
      <div class="sc-tools">
        <button class="sc-mini" data-r="selTabs" type="button">只选页签</button>
        <button class="sc-mini" data-r="selRec" type="button">推荐：页签 + 主要操作</button>
        <button class="sc-mini" data-r="selNone" type="button">清空</button>
      </div>
      <div class="sc-list" data-r="list"></div>
      <div class="sc-help">每勾一个场景，就会多生成一页（弹窗类会生成一页带遮罩的弹窗）；页签里的操作会归在对应页签下面。最多选 20 个。</div>
    </section>

    <section class="sc-card" data-r="step3" hidden>
      <div class="sc-card-hd"><b>③ 输出方式与生成</b><span>生成后可在这里直接用 Axure 打开，或去文件夹查看</span></div>
      <div class="sc-opts">
        <label class="sc-opt"><input type="checkbox" data-r="modeWhole" checked><span><b>整页一份</b><em>只生成初始页面一份 .rp，先把整页完整画出来</em></span></label>
        <label class="sc-opt"><input type="checkbox" data-r="modeCollection" checked><span><b>多场景合集</b><em>一个 .rp 里包含初始页 + 每个勾选场景，点对应控件可跳到那一页（推荐）</em></span></label>
        <label class="sc-opt"><input type="checkbox" data-r="modeSingles"><span><b>每场景单独一份</b><em>每个场景各出一个 .rp，最多 8 个场景；单独文件不带场景间跳转</em></span></label>
      </div>
      <div class="sc-warn" data-r="warn" hidden></div>
      <div class="sc-go"><button class="sc-primary" data-r="go" type="button" disabled>开始生成</button><span data-r="goHint">先在列表里勾选场景</span></div>
    </section>

    <section class="sc-card" data-r="step4" hidden>
      <div class="sc-card-hd"><b>生成进度</b><span data-r="elapsed"></span></div>
      <div class="sc-prog"><div class="sc-bar"><i data-r="bar"></i></div><div class="sc-progtext"><b data-r="state"></b><span data-r="detail"></span></div></div>
      <div class="sc-actions"><button class="sc-mini" data-r="cancel" type="button" hidden>取消这个任务</button></div>
    </section>

    <section class="sc-card" data-r="result" hidden>
      <div class="sc-card-hd"><b>生成结果</b><span data-r="resMeta"></span></div>
      <div class="sc-outputs" data-r="outputs"></div>
    </section>
  </div></div>`;

  function createApp(kind) {
    const isAI = kind === 'aiassist';
    const host = document.getElementById(isAI ? 'aiAssistView' : 'sceneView');
    if (!host) return null;
    host.classList.add('sc-root');
    host.innerHTML = TPL;
    const r = n => $r(host, n);
    r('title').textContent = isAI ? 'AI 辅助选场景' : '场景快照';
    r('subtitle').textContent = isAI
      ? '用你自己配置的模型，从页面候选里帮忙挑选值得看的场景。AI 只“挑”，不写代码、不代替转换；页面依然完全在本地处理。'
      : '把页面里的页签、弹窗、按钮逐个点开，每个状态拍成一页可编辑的 Axure 原型。纯本地转换，不用 AI，也不改原来的四个标签页。';
    if (isAI) r('aimat').hidden = false;

    const st = { kind, workId: '', fileName: '', scan: null, selected: new Set(), reasons: {}, aiResult: null, materials: [], scanJob: null, genJob: null, aiJob: null, timer: null, busy: false, running: false, outputs: [] };

    function banner(msg, cls) {
      const b = r('banner');
      if (!msg) { b.hidden = true; b.textContent = ''; b.className = 'sc-banner'; return; }
      b.hidden = false; b.className = 'sc-banner ' + (cls || ''); b.textContent = msg;
    }
    function clearTimer() { if (st.timer) { clearTimeout(st.timer); st.timer = null; } }

    // ---------- 读取与扫描 ----------
    function fileToBase64(file) {
      return new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => { const s = String(fr.result || ''); resolve(s.slice(s.indexOf(',') + 1)); };
        fr.onerror = () => reject(new Error('读取文件失败'));
        fr.readAsDataURL(file);
      });
    }
    async function startScan(file) {
      if (!file) return;
      if (st.running) { banner('上一个任务还在生成，等它完成或取消后再换文件。', 'warn'); return; }
      if (!/\.html?$/i.test(file.name || '')) { banner('请选择 .html 或 .htm 文件。', 'bad'); return; }
      if (file.size > 8 * 1024 * 1024) { banner('文件超过 8 MB，先精简一下再试（把网页里的大图片/内联脚本删掉，或拆成几个页面）。', 'bad'); return; }
      clearTimer(); banner('');
      st.workId = ''; st.fileName = file.name; st.scan = null; st.selected = new Set(); st.reasons = {}; st.aiResult = null; st.outputs = []; st.genJob = null;
      r('step2').hidden = true; r('step3').hidden = true; r('step4').hidden = true; r('result').hidden = true;
      r('loaded').hidden = true; r('scanning').hidden = false; r('scanningText').textContent = '正在本地打开页面，寻找可点击的控件…';
      let b64;
      try { b64 = await fileToBase64(file); } catch (e) { r('scanning').hidden = true; banner('读取文件失败：' + e.message, 'bad'); return; }
      let res;
      try { res = await post('/api/scene/scan', { name: file.name, htmlBase64: b64 }); } catch (e) { res = { ok: false, error: '请求失败：' + e.message }; }
      if (!res.ok || !res.jobId) { r('scanning').hidden = true; banner(res.error || '页面读取失败', 'bad'); return; }
      st.scanJob = res.jobId; st.workId = res.workId;
      pollScan(res.jobId);
    }
    function pollScan(jobId) {
      clearTimer();
      const tick = async () => {
        let j;
        try { j = await api('/api/scene/result?id=' + encodeURIComponent(jobId)); } catch (e) { j = { ok: false, error: '轮询失败' }; }
        if (!j.ok) { r('scanning').hidden = true; banner(j.error || '页面读取失败', 'bad'); return; }
        if (j.detail) r('scanningText').textContent = j.detail;
        if (j.done) {
          r('scanning').hidden = true;
          if (j.state === 'done' && j.scan) onScanDone(j.scan);
          else if (j.state !== 'done') banner(j.error || '页面读取失败', 'bad');
          return;
        }
        st.timer = setTimeout(tick, 450);
      };
      tick();
    }
    function recommendedSelection(cands) {
      const sel = [];
      for (const c of cands) { if (c.kind === 'tab' && sel.length < 4) sel.push(c.id); }
      for (const c of cands) { if (c.kind !== 'tab' && (c.steps || []).length === 1 && sel.length < 8) sel.push(c.id); }
      if (!sel.length && cands.length) sel.push(cands[0].id);
      return sel;
    }
    function onScanDone(scan) {
      st.scan = scan;
      const cands = scan.candidates || [];
      r('fname').textContent = st.fileName || '页面';
      r('ftitle').textContent = scan.title && scan.title !== st.fileName ? '· ' + scan.title : '';
      r('fstats').textContent = `· ${cands.length} 个可点控件（${cands.filter(c => c.kind === 'tab').length} 个页签）`;
      r('loaded').hidden = false;
      if (!cands.length) { banner('这个页面上没有找到可点击的控件（按钮/页签/可点的链接）。如果页面本身就是静态展示，直接用「网页转原型」即可。', 'warn'); return; }
      if (!isAI) {
        st.selected = new Set(recommendedSelection(cands));
      } else {
        st.selected = new Set();
      }
      renderAll();
      r('step2').hidden = false; r('step3').hidden = false;
    }
    function resetAll() {
      clearTimer(); banner('');
      if (st.genJob && st.running) { try { post('/api/cancel', { id: st.genJob }); } catch (e) {} }
      st.workId = ''; st.fileName = ''; st.scan = null; st.selected = new Set(); st.reasons = {}; st.aiResult = null; st.materials = []; st.outputs = []; st.genJob = null; st.running = false; st.busy = false;
      r('loaded').hidden = true; r('step2').hidden = true; r('step3').hidden = true; r('step4').hidden = true; r('result').hidden = true; r('scanning').hidden = true;
      r('aibox').hidden = true; r('matext').value = ''; renderMats();
    }

    // ---------- 候选列表 ----------
    function renderMats() {
      const box = r('matchips');
      if (!box) return;
      box.innerHTML = st.materials.map((m, i) => `<span class="sc-chip">${esc(m.name)}<small>${m.text.length} 字</small><button type="button" data-rmat="${i}" title="移除">×</button></span>`).join('');
    }
    function renderList() {
      const cands = (st.scan && st.scan.candidates) || [];
      const groups = [];
      const idx = new Map();
      for (const c of cands) {
        const g = c.group || '其他';
        if (!idx.has(g)) { idx.set(g, groups.length); groups.push({ name: g, items: [] }); }
        groups[idx.get(g)].items.push(c);
      }
      groups.sort((a, b) => {
        const rank = n => n.startsWith('页签') ? 0 : n.startsWith('页面上的按钮') ? 1 : 2;
        return rank(a.name) - rank(b.name);
      });
      const html = groups.map(g => `<div class="sc-group">${esc(g.name)}</div>` + g.items.map(c => {
        const on = st.selected.has(c.id);
        const why = st.reasons[c.id] ? `<div class="sc-why">${esc(st.reasons[c.id])}</div>` : '';
        return `<label class="sc-item"><input type="checkbox" data-cid="${esc(c.id)}" ${on ? 'checked' : ''}><span class="sc-badge ${c.kind === 'tab' ? 'tab' : 'act'}">${c.kind === 'tab' ? '页签' : '操作'}</span><span class="sc-itxt"><span class="sc-ilabel">${esc(c.label)}</span>${why}</span></label>`;
      }).join('')).join('');
      r('list').innerHTML = html;
      r('list').querySelectorAll('input[data-cid]').forEach(cb => {
        cb.addEventListener('change', () => {
          if (cb.checked) {
            if (st.selected.size >= 20) { cb.checked = false; banner('一次最多选 20 个场景，先取消一些再勾。', 'warn'); return; }
            st.selected.add(cb.dataset.cid);
          } else st.selected.delete(cb.dataset.cid);
          updateStep3();
        });
      });
    }
    function renderAIBox() {
      const box = r('aibox');
      if (!isAI) return;
      if (!st.aiResult) { box.hidden = true; box.innerHTML = ''; return; }
      const a = st.aiResult;
      box.hidden = false;
      let h = `<div><b>AI 建议：</b>${esc(a.summary || '')}</div>`;
      if (a.tip) h += `<div class="sc-tip">${esc(a.tip)}</div>`;
      if (a.warning) h += `<div class="sc-warnline">${esc(a.warning)}</div>`;
      h += `<div class="sc-tip">模型已帮你勾选 ${a.picked ? a.picked.length : 0} 个场景；你可以继续在这个列表里手动勾选或取消。${a.source === 'ai' && a.model ? '（模型：' + esc(a.model) + '）' : ''}</div>`;
      box.innerHTML = h;
    }
    function updateSelCount() {
      const n = st.selected.size;
      r('selCount').textContent = `已选 ${n} 个场景`;
    }
    function updateStep3() {
      updateSelCount();
      const n = st.selected.size;
      const whole = r('modeWhole').checked, coll = r('modeCollection').checked, singles = r('modeSingles').checked;
      const warn = r('warn'); let w = '';
      if (singles && n > 8) w = `「每场景单独一份」最多支持 8 个场景（当前已选 ${n} 个）。请取消它，或减少勾选。`;
      if (!whole && !coll && !singles) w = '请至少选择一种输出方式。';
      if (!n && !whole) w = '还没有勾选任何场景，也没有选「整页一份」。';
      if (!w && !n && whole) w = '';
      warn.hidden = !w; warn.textContent = w;
      const blocked = !!(w || st.running || st.busy || !st.scan);
      r('go').disabled = blocked;
      const hint = r('goHint');
      if (st.running) hint.textContent = '正在生成…';
      else if (w) hint.textContent = '';
      else {
        const parts = [];
        if (n) parts.push(`已选 ${n} 个场景`);
        if (coll && n) parts.push('合集 ' + (n + 1) + ' 页');
        if (whole) parts.push('整页 1 份');
        if (singles && n) parts.push('单独 ' + n + ' 份');
        hint.textContent = parts.join(' · ') || '准备生成';
      }
    }
    function renderAll() {
      renderList(); renderAIBox(); renderMats();
      r('aipick').disabled = !st.scan || st.busy || st.running;
      updateStep3();
    }
    // 分组按钮
    r('selTabs').addEventListener('click', () => {
      const cands = (st.scan && st.scan.candidates) || [];
      st.selected = new Set(cands.filter(c => c.kind === 'tab').map(c => c.id));
      renderList(); updateStep3();
    });
    r('selRec').addEventListener('click', () => {
      const cands = (st.scan && st.scan.candidates) || [];
      st.selected = new Set(recommendedSelection(cands));
      renderList(); updateStep3();
    });
    r('selNone').addEventListener('click', () => { st.selected = new Set(); renderList(); updateStep3(); });

    // ---------- 材料与 AI 挑选 ----------
    r('matpick').addEventListener('click', () => r('matfile').click());
    r('matfile').addEventListener('change', async () => {
      const files = [...(r('matfile').files || [])];
      r('matfile').value = '';
      for (const f of files) {
        if (st.materials.length >= 5) { banner('材料文件最多 5 份，已经够了；可以删掉一份再添加。', 'warn'); break; }
        if (f.size > 200 * 1024) { banner(`材料「${f.name}」超过 200 KB，请精简后再添加。`, 'warn'); continue; }
        try {
          const txt = await f.text();
          st.materials.push({ name: (f.name || '材料').slice(0, 40), text: String(txt || '').slice(0, 50000) });
        } catch (e) { banner('读材料文件失败：' + e.message, 'warn'); }
      }
      renderMats();
    });
    r('matchips').addEventListener('click', e => {
      const b = e.target.closest('button[data-rmat]');
      if (!b) return;
      st.materials.splice(Number(b.dataset.rmat), 1); renderMats();
    });
    if (isAI) {
      r('aipick').addEventListener('click', async () => {
        if (!st.scan || !st.workId || st.busy || st.running) return;
        const mats = st.materials.slice();
        const ta = r('matext');
        if (ta && ta.value.trim()) mats.push({ name: '手动粘贴的材料', text: ta.value });
        st.busy = true; r('aipick').disabled = true; r('aipick').textContent = 'AI 正在挑选…'; banner('');
        let res;
        try { res = await post('/api/scene/ai-pick', { workId: st.workId, materials: mats }); } catch (e) { res = { ok: false, error: '请求失败：' + e.message }; }
        if (!res.ok || !res.jobId) {
          st.busy = false; r('aipick').textContent = '让 AI 帮我挑选场景';
          const box = r('aibox'); box.hidden = false;
          let h = `<div class="sc-warnline">${esc(res.error || 'AI 挑选失败')}</div>`;
          if (res.code === 'E_NO_MODEL') h += `<div class="sc-tip">你也可以点右上角 ⚙「设置」配置模型后再来；或者完全不用 AI，直接自己在下面的列表里勾选场景，效果一样完整。</div><div style="margin-top:7px"><button class="sc-btn" type="button" data-r="goSet">去设置模型</button></div>`;
          box.innerHTML = h;
          const gs = box.querySelector('[data-r="goSet"]');
          if (gs) gs.addEventListener('click', () => { try { const g = document.getElementById('btnSet'); if (g) g.click(); } catch (e) {} });
          return;
        }
        st.aiJob = res.jobId;
        const tick = async () => {
          let j;
          try { j = await api('/api/scene/result?id=' + encodeURIComponent(res.jobId)); } catch (e) { j = { ok: false, error: '轮询失败' }; }
          if (!j.ok) { st.busy = false; r('aipick').textContent = '让 AI 帮我挑选场景'; r('aipick').disabled = false; banner(j.error || 'AI 挑选失败', 'bad'); return; }
          if (!j.done) { if (j.detail) { const b = r('aibox'); /* not shown yet */ } st.timer = setTimeout(tick, 600); return; }
          st.busy = false; r('aipick').textContent = '让 AI 帮我挑选场景'; r('aipick').disabled = !!st.running;
          if (j.state === 'done' && j.aiPick) {
            const a = j.aiPick; st.aiResult = a; st.reasons = {};
            for (const p of (a.picked || [])) if (p && p.id) st.reasons[p.id] = p.reason || '';
            st.selected = new Set((a.picked || []).map(p => p.id).filter(id => (st.scan.candidates || []).some(c => c.id === id)).slice(0, 20));
            renderAll();
          } else {
            const box = r('aibox'); box.hidden = false; box.innerHTML = `<div class="sc-warnline">${esc(j.error || 'AI 挑选失败')}</div>`;
          }
        };
        tick();
      });
    }

    // ---------- 生成 ----------
    r('go').addEventListener('click', async () => {
      if (st.running || st.busy || !st.workId) return;
      const modes = [];
      if (r('modeWhole').checked) modes.push('whole');
      if (r('modeCollection').checked) modes.push('collection');
      if (r('modeSingles').checked) modes.push('singles');
      updateStep3();
      if (r('go').disabled) return;
      banner('');
      st.running = true; updateStep3();
      r('result').hidden = true; r('outputs').innerHTML = '';
      r('step4').hidden = false; r('bar').style.width = '0%'; r('state').textContent = '正在准备…'; r('detail').textContent = ''; r('elapsed').textContent = '';
      r('cancel').hidden = false;
      let res;
      try { res = await post('/api/scene/run', { workId: st.workId, selected: [...st.selected], modes, baseName: st.fileName || (st.scan && st.scan.title) || '页面' }); } catch (e) { res = { ok: false, error: '请求失败：' + e.message }; }
      if (!res.ok || !res.jobId) { st.running = false; r('step4').hidden = true; updateStep3(); banner(res.error || '生成没有启动', 'bad'); return; }
      st.genJob = res.jobId;
      pollGen(res.jobId);
    });
    r('cancel').addEventListener('click', async () => {
      if (!st.genJob) return;
      r('cancel').disabled = true;
      try { await post('/api/cancel', { id: st.genJob }); } catch (e) {}
      r('detail').textContent = '正在取消…';
    });
    function pollGen(jobId) {
      clearTimer();
      const tick = async () => {
        let j;
        try { j = await api('/api/scene/result?id=' + encodeURIComponent(jobId)); } catch (e) { j = { ok: false, error: '轮询失败' }; }
        if (!j.ok) { finishGen(j.error || '轮询失败'); return; }
        const total = Math.max(1, j.total || 3);
        const pct = Math.max(0, Math.min(100, Math.round(((Number(j.step) || 0) / total) * 100)));
        r('bar').style.width = (j.done ? 100 : Math.min(96, pct)) + '%';
        r('state').textContent = j.state === 'error' ? '出错了' : j.state === 'canceled' ? '已取消' : (j.label || '处理中…');
        r('detail').textContent = j.error || j.detail || '';
        r('elapsed').textContent = j.elapsedMs ? '已用 ' + fmtMs(j.elapsedMs) : '';
        if (j.done) { finishGen(null, j); return; }
        st.timer = setTimeout(tick, 500);
      };
      tick();
    }
    function finishGen(errMsg, j) {
      clearTimer();
      st.running = false; r('cancel').hidden = true; r('cancel').disabled = false;
      updateStep3();
      const outs = (j && j.outputs) || [];
      if (outs.length) {
        st.outputs = outs;
        r('result').hidden = false;
        r('resMeta').textContent = (j.state === 'canceled' ? '已取消，已完成 ' : '') + `${outs.length} 份 · 共 ${outs.reduce((a, o) => a + (o.pageCount || 0), 0)} 页`;
        r('outputs').innerHTML = outs.map(o => {
          const kindLabel = o.kind === 'whole' ? '整页一份' : o.kind === 'collection' ? '多场景合集' : '单场景';
          const meta = `${o.pageCount} 页 · ${kindLabel} · Axure ${o.rpVersionUsed === 9 ? '9' : (o.rpVersionUsed === 11 ? '11' : '')}${o.rpBytes ? ' · ' + fmtSize(o.rpBytes) : ''}`;
          const warn = o.rpWarning ? `<div class="sc-warnline">${esc(o.rpWarning)}</div>` : '';
          return `<div class="sc-out"><img src="/api/preview?name=${encodeURIComponent(o.previewName)}&t=${Date.now()}" alt="预览" loading="lazy"><div class="sc-oinfo"><div class="sc-oname">${esc(o.rpName)}</div><div class="sc-ometa">${esc(meta)}</div>${warn}</div><div class="sc-oacts"><button class="sc-btn prim" type="button" data-open="${esc(o.rpName)}">用 Axure 打开</button><button class="sc-btn" type="button" data-reveal="${esc(o.rpName)}">在文件夹中显示</button></div></div>`;
        }).join('');
        r('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        try { if (window.refreshLive) window.refreshLive(); } catch (e) {}
      }
      if (errMsg || (j && j.state === 'error')) { banner(errMsg || (j && j.error) || '生成失败，请再试一次。', 'bad'); r('step4').hidden = true; }
      else if (j && j.state === 'canceled') { banner('已取消。前面已经完成的文件仍然保留在结果里。', 'warn'); }
      else if (!outs.length) { banner('没有生成任何文件，请再试一次。', 'bad'); }
    }
    r('outputs').addEventListener('click', async e => {
      const op = e.target.closest('button[data-open]');
      if (op) { const r2 = await post('/api/open-rp', { file: op.dataset.open }); if (r2 && r2.ok === false) banner(r2.error || '打开失败', 'bad'); return; }
      const rv = e.target.closest('button[data-reveal]');
      if (rv) { const r2 = await post('/api/reveal', { file: rv.dataset.reveal }); if (r2 && r2.ok === false) banner(r2.error || '打开文件夹失败', 'bad'); }
    });

    // ---------- 文件选择 / 拖拽 ----------
    r('pick').addEventListener('click', e => { e.stopPropagation(); r('file').click(); });
    r('drop').addEventListener('click', e => { if (e.target.closest('[data-r="pick"]')) return; r('file').click(); });
    r('drop').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); r('file').click(); } });
    r('file').addEventListener('change', () => { const f = r('file').files && r('file').files[0]; r('file').value = ''; if (f) startScan(f); });
    r('reset').addEventListener('click', resetAll);
    ['dragenter', 'dragover'].forEach(ev => r('drop').addEventListener(ev, e => { e.preventDefault(); e.stopPropagation(); r('drop').classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => r('drop').addEventListener(ev, e => { e.preventDefault(); e.stopPropagation(); r('drop').classList.remove('over'); }));
    r('drop').addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) { banner('拖进来的内容不是文件，请拖一个 .html 文件。', 'warn'); return; }
      if (!/\.html?$/i.test(f.name || '')) { banner('请拖入 .html 或 .htm 文件。', 'bad'); return; }
      startScan(f);
    });
    ['modeWhole', 'modeCollection', 'modeSingles'].forEach(n => r(n).addEventListener('change', updateStep3));

    // 如果切去别的 tab 再回来，状态都还在（DOM 不销毁）；只要重新关注一下即可
    function enter() { /* no-op */ }
    function leave() { /* 不主动取消任务；轮询继续在后台完成，回到本 tab 即可看到结果 */ }
    return { enter, leave };
  }

  const apps = {};
  function ensure() {
    if (!apps.scene) apps.scene = createApp('scene');
    if (!apps.aiassist) apps.aiassist = createApp('aiassist');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensure); else ensure();
  window.SceneUI = {
    enter(kind) { ensure(); const a = apps[kind]; if (a) a.enter(); },
    leave() { Object.values(apps).forEach(a => { if (a) a.leave(); }); },
  };
})();
