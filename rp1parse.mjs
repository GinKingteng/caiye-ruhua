// rp1 文本 DSL → 绝对坐标元件树
export function parseRp1(text) {
  const pages = [];
  let cur = null;
  const stack = [];   // {indent, node}

  const lines = String(text || '').split(/\r?\n/);

  for (const raw of lines) {
    if (!raw.trim()) continue;
    if (/^\s*#/.test(raw) || /^\s*palette:/.test(raw) || /^\s*\$/.test(raw)) continue;
    if (/^\s*schema\b|^\s*target=/.test(raw)) continue;

    const indent = raw.match(/^ */)[0].length;
    const s = raw.trim();

    if (s.startsWith('page ')) {
      const m = s.match(/^page\s+#(\S+)\s+\[(\d+)x(\d+)\]/);
      const nm = s.match(/name="((?:[^"\\]|\\.)*)"/);
      cur = { id: m ? m[1] : `page_${pages.length + 1}`, w: m ? +m[2] : 1440, h: m ? +m[3] : 900,
              name: nm ? JSON.parse(`"${nm[1]}"`) : `页面 ${pages.length + 1}`, els: [] };
      pages.push(cur);
      stack.length = 0;
      stack.push({ indent, node: null });
      continue;
    }
    if (!cur) continue;

    // 元件行：type #id [WxH] ...属性
    const em = s.match(/^([a-zA-Z][a-zA-Z0-9-]*)\s+#(\S+)\s+\[(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\](.*)$/);
    if (!em) continue;
    const [, type, id, w, h, restAll] = em;
    let rest = restAll;

    // 文本：第一个引号串（可能在属性中间）
    let text = null;
    const tm = rest.match(/"((?:[^"\\]|\\.)*)"/);
    if (tm) text = JSON.parse(`"${tm[1]}"`);

    const attr = (k) => {
      const m = rest.match(new RegExp(`(?:^|\\s)${k}=("((?:[^"\\\\]|\\\\.)*)"|[^\\s]+)`));
      if (!m) return null;
      return m[2] !== undefined ? JSON.parse(`"${m[2]}"`) : m[1];
    };

    let x = parseFloat(attr('x') || 0);
    let y = parseFloat(attr('y') || 0);

    // 找父节点
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parentFrame = stack.length ? stack[stack.length - 1].node : null;
    const baseX = parentFrame ? parentFrame.absX + parentFrame.x : 0;
    const baseY = parentFrame ? parentFrame.absY + parentFrame.y : 0;

    const node = {
      type, id, w: +w, h: +h, x, y,
      absX: baseX, absY: baseY,
      text,
      fill: attr('fill'), stroke: attr('stroke'), strokeWidth: attr('strokeWidth') ? +attr('strokeWidth') : null,
      radius: attr('radius') ? +attr('radius') : null,
      color: attr('color'), fontSize: attr('fontSize') ? +attr('fontSize') : null,
      fontWeight: attr('fontWeight') ? +attr('fontWeight') : null,
      align: attr('align'), layout: attr('layout')
    };
    cur.els.push(node);
    stack.push({ indent, node });
  }
  return pages;
}
