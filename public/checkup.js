/* checkup.js — 裁页入画「原型体检 / 提炼设计规范」前端工作台
 * 独立 IIFE，不读写 app.js 的 S；接口前缀 /api/checkup/*；鉴权复用 window.__CAIYE_TOKEN（cookie 用于 iframe/img）。
 * 依赖：checkup-zip.js（window.CKZip，仅文件夹打包上传用）。
 */
(function () {
  'use strict';

  var MB = 1024 * 1024;
  // 与后端 checkup/input/limits.mjs 保持一致
  var LIMITS = { rp: 100 * MB, zip: 200 * MB, html: 50 * MB, folder: 500 * MB, docx: 50 * MB, pdf: 100 * MB, text: 10 * MB, spec: 200 * MB, maxFiles: 20000, maxDepth: 12 };
  function specLimitFor(name) {
    var n = String(name || '').toLowerCase();
    if (/\.(md|txt|json)$/.test(n)) return LIMITS.text;
    if (/\.docx$/.test(n)) return LIMITS.docx;
    if (/\.pdf$/.test(n)) return LIMITS.pdf;
    if (/\.rp$/.test(n)) return LIMITS.rp;
    if (/\.zip$/.test(n)) return LIMITS.zip;
    return LIMITS.html;
  }
  function limitText(bytes) { return Math.round(bytes / MB) + 'MB'; }

  var CAT = { ST: '结构', WD: '视觉', IX: '交互', VS: '规范', CT: '内容' };
  var SEV = { high: '高', medium: '中', low: '低' };
  function sevLabel(sev) { return sev === 'high' ? L('高', 'High') : sev === 'medium' ? L('中', 'Medium') : sev === 'low' ? L('低', 'Low') : String(sev || ''); }
  function sevChip(sev) { return esc(sevLabel(sev) || sev); }
  var SEV_ORDER = { high: 0, medium: 1, low: 2 };
  var STATUS = { 'open': '待处理', 'confirmed': '已确认', 'false-positive': '误报', 'ignored': '忽略' };
  var REASON = {
    'no-spec': ['未上传规范', 'No spec uploaded'],
    'generic-html': ['通用 HTML 无交互数据', 'Generic HTML has no interaction data'],
    'ai-disabled': ['未开启 AI 语义检查', 'AI semantic check is off'],
    'unsupported-type': ['不支持的元件类型', 'Unsupported widget type'],
    'limits': ['超出解析上限', 'Exceeds parse limits'],
    'no-nav-data': ['缺少导航数据', 'Missing navigation data'],
    'input-kind': ['输入类型不支持', 'Input type not supported'],
    'no-data': ['缺少数据', 'Missing data'],
    'not_applicable': ['不适用', 'Not applicable']
  };
  var MANUAL_REASON = { conflict: '规范条款冲突（待人工确认）', subjective: '主观审美 / 体验判断', missingData: '缺少可用数据', parseLimited: '源文件解析受限', 'missing-data': '缺少可用数据', 'parse-limited': '源文件解析受限', 'subjective-judgment': '主观审美 / 体验判断' };
  function manualReasonLabel(r) { return MANUAL_REASON[r] || r || '需人工判断'; }
  function manualReasonKey(r) { return r === 'missing-data' ? 'missingData' : (r === 'parse-limited' ? 'parseLimited' : (r === 'subjective-judgment' ? 'subjective' : r)); }
  var META_LABEL = { actual: '实际值', expected: '期望值', background: '背景色', foreground: '前景色', color: '颜色', ratio: '对比度', fontSize: '字号', lineHeight: '行高', fontFamily: '字体', width: '宽度', height: '高度', size: '尺寸', count: '数量', opacity: '不透明度', overlap: '重叠', gap: '间距', page: '页面', node: '元件' };
  var MISSING_LABEL = { 'render-timeout': '截图渲染超时', 'render-failed': '截图渲染失败', 'no-render': '没有可渲染的页面', 'out-of-range': '问题位置超出页面范围' };
  var INPUT_KIND = { 'rp': 'Axure .rp', 'html-zip': 'HTML 包（.zip）', 'html-single': '单页 HTML', 'spec': '设计规范文档', 'html-folder': 'HTML 文件夹' };

  function T(x) { return (window.t && typeof window.t === 'function') ? window.t(x) : x; }
  function EN() { return ((window.__i18n && window.__i18n.lang) || document.documentElement.getAttribute('lang') || 'zh-CN') === 'en-US'; }
  function L(zh, en) { return EN() ? en : zh; }
  // B2：检查器自己生成的固定规则标题/详情模板/建议模板（不是被检查页面原文）。英文界面时按原文模板翻译；中文原样。
  // ---------- 规则库固定文案英文化（只影响英文界面；中文源句与数据保持原样） ----------
  var RT_NAMES = {
    '空页面': 'Empty page',
    '页面标题缺失或默认名': 'Page title missing or default name',
    '页面重名': 'Duplicate page name',
    '孤立页面': 'Orphan page',
    '跳转目标不存在或空链接': 'Missing link target or empty link',
    '导航与页面不一致': 'Navigation and pages out of sync',
    '解析完整性告警': 'Parse integrity warning',
    '元件超出画布或父容器': 'Widget outside canvas or parent container',
    '疑似意外重叠': 'Possible unintended overlap',
    '可点击元件空文本': 'Clickable widget with empty text',
    '图片缺失或加载失败': 'Image missing or failed to load',
    '默认名或无意义命名': 'Default or meaningless name',
    '表单控件缺标签': 'Form control missing label',
    '重复元件名称或 ID': 'Duplicate widget name or ID',
    '按钮或可点击元件无交互': 'Button or clickable widget without interaction',
    '显示动作被隐藏祖先遮蔽': 'Show action blocked by hidden ancestor',
    '条件恒真或恒假': 'Condition always true or always false',
    '不可达隐藏层': 'Unreachable hidden layer',
    '弹窗打开后无关闭出口': 'Dialog opens with no way to close',
    '表单提交无校验或无反馈': 'Form submit without validation or feedback',
    '同一元件同一事件重复绑定': 'Same widget and event bound more than once',
    '文本对比度不足': 'Insufficient text contrast',
    '字号过小': 'Font size too small',
    '文本溢出或截断': 'Text overflow or truncation',
    '内容被背景或浮层遮挡': 'Content hidden by background or overlay',
    '颜色不在规范色板内': 'Color not in the spec palette',
    '与规范数值偏差': 'Deviation from spec values',
    '占位文案或未替换': 'Placeholder copy not replaced',
    '测试数据': 'Test data',
    '错别字或用词错误': 'Typos or wrong wording',
    '术语不一致': 'Inconsistent terminology',
    '文案缺失': 'Missing copy',
    '敏感或隐私信息': 'Sensitive or private information',
    '链接或 URL 占位与格式问题': 'Placeholder link or URL format issue'
  };
  var RT_PREFIX = {
    '空页面': 'Empty page',
    '页面使用默认名': 'Page uses a default name',
    '页面重名': 'Duplicate page name',
    '孤立页面': 'Orphan page',
    '跳转目标不存在': 'Link target not found',
    '空链接': 'Empty link',
    '站内跳转目标不存在': 'Internal link target not found',
    '页面不在任何导航里': 'Page not in any navigation',
    '解析完整性告警': 'Parse integrity warning',
    '元件超出画布': 'Widget outside canvas',
    '可点击元件无文案': 'Clickable widget has no text',
    '图片缺失或加载失败': 'Image missing or failed to load',
    '元件名无意义': 'Widget name is meaningless',
    '元件未命名': 'Unnamed widget',
    '表单控件缺标签': 'Form control missing label',
    '重复元件名称': 'Duplicate widget name',
    '重复元件 ID': 'Duplicate widget ID',
    '可点击元件无交互': 'Clickable widget has no interaction',
    '显示动作被隐藏祖先遮蔽': 'Show action blocked by hidden ancestor',
    '条件恒真': 'Condition always true',
    '条件恒假': 'Condition always false',
    '不可达隐藏层': 'Unreachable hidden layer',
    '弹窗/动态面板打开后无关闭出口': 'Dialog/dynamic panel opens with no way to close',
    '表单提交无校验或无反馈': 'Form submit lacks validation or feedback',
    '同一事件重复绑定': 'Duplicate binding for the same event',
    '同一事件无条件重复绑定': 'Duplicate unconditional binding for the same event',
    '文本对比度不足': 'Insufficient text contrast',
    '字号过小': 'Font size too small',
    '文本溢出/截断': 'Text overflow/truncation',
    '内容被浮层遮挡': 'Content occluded by an overlay',
    '占位文案未替换': 'Placeholder copy not replaced',
    '疑似测试数据': 'Possible test data',
    '术语不一致': 'Inconsistent terminology',
    '文案缺失': 'Missing copy',
    '占位/非法链接': 'Placeholder/invalid link',
    '人工核对': 'Manual review',
    '颜色不在规范色板内': 'Color not in the spec palette',
    '对比度低于规范阈值': 'Contrast below the spec threshold',
    '语义建议': 'Semantic suggestion'
  };
  var RT_EXACT = {
    // 静态标题
    '页面标题缺失': 'Page title missing',
    '链接目标为空': 'Empty link target',
    '对比度低于规范阈值': 'Contrast below the spec threshold',
    // 修复建议（规则库固定句）
    '字号调到 ≥ 12px；正文建议 ≥ 14px': 'Increase the font size to ≥ 12px; body text should be ≥ 14px',
    '加宽元件/容器，或缩小字号、换行；或改为省略号 + tooltip': 'Widen the widget/container, reduce the font size, wrap the text, or use an ellipsis + tooltip',
    '把浮层/遮罩移到内容后面，或调整层级与位置': 'Move the overlay/mask behind the content, or adjust stacking order and position',
    '这个页面只有底板，补充页面标题、内容与主操作，或删除该页': 'This page has only a background plate; add a page title, content and a primary action, or delete the page',
    '把页面名改成业务名称，如「订单管理」': 'Rename the page to a business name, e.g. “Order management”',
    '重命名其中一个页面': 'Rename one of the pages',
    '给该页加一个入口（菜单/按钮/链接），或删除该页': 'Add an entry point for this page (menu/button/link), or delete the page',
    '把跳转目标改成已存在的页面，或移除空链接': 'Point the link to an existing page, or remove the empty link',
    '在导航里补上该页入口，或确认它是否需要出现在导航中': 'Add an entry for this page to the navigation, or confirm whether it should appear there',
    '有类型未解析/渲染失败：按提示检查对应页或提供 HTML 导出重试': 'Some types could not be parsed/rendered: follow the hints to check the affected pages, or provide an HTML export and try again',
    '把元件挪回画布/容器内，或关闭父容器的裁剪，或放大容器': 'Move the widget back inside the canvas/container, turn off the parent’s clipping, or enlarge the container',
    '调整两个元件的间距，避免文字互相遮挡': 'Adjust the spacing between the two widgets so text does not overlap',
    '给按钮/链接加上文案，或提供图标并配 tooltip': 'Add text to the button/link, or provide an icon with a tooltip',
    '补上图片文件，或换成本地 resources 里存在的图片': 'Add the image file, or switch to an image that exists in local resources',
    '用业务语义命名（如「按钮-新建订单」），方便后续维护': 'Use business-meaningful names (e.g. “Button - New order”) for easier maintenance',
    '给输入框加一个可见标签（或 placeholder + aria-label）': 'Add a visible label to the input (or a placeholder + aria-label)',
    '重命名其中一个元件，避免后续交互绑定到错误的元件': 'Rename one of the widgets so interactions do not bind to the wrong one',
    '给该按钮/链接加点击动作（跳转/显示/提交），或在原型中标注为静态展示': 'Add a click action (navigate/show/submit) to the button/link, or mark it as static in the prototype',
    '先显示被隐藏的父容器，再显示子元件；或把父容器设为初始可见': 'Show the hidden parent container before the child; or make the parent visible initially',
    '检查这个条件表达式是否写死；动态条件请引用变量': 'Check whether this condition is hard-coded; reference a variable for dynamic conditions',
    '为这个隐藏层加一个显示入口，或改为初始可见，或删除': 'Add a way to show this hidden layer, make it visible initially, or delete it',
    '在弹窗里加「取消/关闭」按钮，或给遮罩加点击关闭': 'Add a “Cancel/Close” button to the dialog, or make the mask close it on click',
    '提交按钮加必填校验与成功/失败提示（如直接显示「请输入手机号」）': 'Add required-field validation and success/failure feedback to the submit button (e.g. show “Enter your phone number”)',
    '合并重复的事件绑定，保留一个': 'Merge the duplicate event bindings and keep one',
    '把占位文案换成真实业务文案': 'Replace placeholder copy with real business copy',
    '换成真实示例数据（如「张伟」「138****5678」），避免测试数据上线': 'Use realistic sample data (e.g. “Zhang Wei”, “138****5678”) so test data does not ship',
    '补上标题/空态文案，或图标按钮配 tooltip': 'Add the title/empty-state copy, or pair the icon button with a tooltip',
    '删除或替换为脱敏后的示例数据': 'Delete it or replace it with masked sample data',
    '把占位链接换成有效目标 URL，或改成页面跳转': 'Replace the placeholder link with a valid target URL, or turn it into a page navigation',
    '请对照规范原文与原型人工核对': 'Compare the spec text with the prototype manually',
    '把该颜色改为规范色板中的 ': 'Change the color to ',
    // 固定标签 / 原因片段
    '疑似密钥': 'Suspected secret key',
    '身份证号': 'ID card number',
    '银行卡号': 'Bank card number',
    '手机号': 'Phone number',
    '邮箱': 'Email',
    '内网 URL': 'Intranet URL',
    '内网 IP': 'Intranet IP',
    '示例手机号': 'Sample phone number',
    '示例邮箱': 'Sample email',
    '必填校验': 'required validation',
    '成功/失败反馈': 'success/failure feedback',
    '缺少图片地址': 'missing image URL',
    '图片不可用': 'image unavailable',
    '未命名': 'unnamed',
    '占位链接 #': 'placeholder link #',
    'javascript: 伪链接': 'javascript: pseudo-link',
    '本机地址（localhost/127.0.0.1）': 'local address (localhost/127.0.0.1)',
    '示例域名 example.com/example.org': 'example domain example.com/example.org',
    '缺少协议（http/https）': 'missing protocol (http/https)',
    'URL 缺少协议且不是相对路径': 'URL has no protocol and is not a relative path',
    'URL 非法（无法解析）': 'invalid URL (cannot be parsed)',
    // 规范属性标签
    '正文字号': 'Body font size', '标题字号': 'Heading font size', '主色': 'Primary color',
    '成功色': 'Success color', '错误色': 'Error color', '警告色': 'Warning color', '链接色': 'Link color',
    '背景色': 'Background color', '边框色': 'Border color', '文字色': 'Text color',
    '宽度': 'Width', '高度': 'Height', '容器内边距': 'Container padding', '区块间距': 'Section gap', '页面边距': 'Page margin',
    '交互': 'Interaction', '内容': 'Content', '结构/布局': 'Structure/layout', '数据': 'Data',
    // 规范人工核对原因码
    'missing-data': 'missing data', 'parse-limited': 'source parsing limited', 'subjective-judgment': 'subjective aesthetics / UX judgment', 'conflict': 'conflicting spec clauses',
    // AI 语义检查（模型结论，待人工复核）
    '人工确认用字（模型结论，待人工复核）': 'Confirm the wording manually (model conclusion, pending manual review)',
    '统一两处术语（模型结论，待人工复核）': 'Unify both terms (model conclusion, pending manual review)',
    '为元件补充有业务含义的名称（模型结论，待人工复核）': 'Give the widget a meaningful business name (model conclusion, pending manual review)'
  };
  function rtExact(t) { return Object.prototype.hasOwnProperty.call(RT_EXACT, t) ? RT_EXACT[t] : null; }
  function rtList(s) {
    return String(s == null ? '' : s).replace(/（/g, ' (').replace(/）/g, ')').replace(/、/g, ', ');
  }
  // 列表：页面（id）、ID 列表等
  function rtPageList(s) {
    return String(s == null ? '' : s).split('、').map(function (x) { return rtList(x); }).join(', ');
  }
  function rtParts(s) {
    return String(s == null ? '' : s).split('；').map(function (x) { return rtPart(x); }).join('；');
  }
  // 原因 / 标签等被模板嵌入的中文片段（不碰用户数据）
  function rtPart(s) {
    if (s == null) return s;
    var t = String(s), m;
    var e = rtExact(t); if (e != null) return e;
    if ((m = t.match(/^字号 (\d+)px < 最小字号 (\d+)px$/))) return 'font size ' + m[1] + 'px < minimum ' + m[2] + 'px';
    if ((m = t.match(/^正文字号 (\d+)px < 建议的 14px$/))) return 'body font size ' + m[1] + 'px < recommended 14px';
    if ((m = t.match(/^图片文件不存在（(.+)）$/))) return 'image file does not exist (' + m[1] + ')';
    if (t === '图片加载失败（naturalWidth=0）') return 'image failed to load (naturalWidth=0)';
    if ((m = t.match(/^名称为「(.+)」为默认名\/序号名$/))) return 'name “' + m[1] + '” is a default/sequence name';
    if ((m = t.match(/^非常规协议 (.+)$/))) return 'uncommon protocol ' + m[1];
    if ((m = t.match(/^左越界 (\d+)px$/))) return 'left overflow ' + m[1] + 'px';
    if ((m = t.match(/^上越界 (\d+)px$/))) return 'top overflow ' + m[1] + 'px';
    if ((m = t.match(/^右越界 (\d+)px$/))) return 'right overflow ' + m[1] + 'px';
    if ((m = t.match(/^下越界 (\d+)px$/))) return 'bottom overflow ' + m[1] + 'px';
    if ((m = t.match(/^超出页面画布（(.+?)）(.*)$/))) return 'outside the page canvas (' + m[1] + ')' + (m[2] ? ' ' + String(m[2]).split('、').map(function (x) { return rtPart(x); }).join(', ') : '');
    if ((m = t.match(/^超出被裁剪父容器「(.+?)」(.*)$/))) return 'outside the clipped parent container “' + m[1] + '”' + (m[2] ? ' ' + String(m[2]).split('、').map(function (x) { return rtPart(x); }).join(', ') : '');
    if ((m = t.match(/^（opacity\/透明度 ([\d.]+)，按 alpha 合成后计算）$/))) return ' (opacity ' + m[1] + ', calculated after alpha compositing)';
    if ((m = t.match(/^实测文本溢出（overflowX=(true|false), overflowY=(true|false)）。$/))) return 'Measured text overflow (overflowX=' + m[1] + ', overflowY=' + m[2] + ').';
    if ((m = t.match(/^实测滚动尺寸超过可视尺寸：scrollWidth (\d+) vs clientWidth (\d+)，scrollHeight (\d+) vs clientHeight (\d+)。$/))) return 'Measured scroll size exceeds the visible size: scrollWidth ' + m[1] + ' vs clientWidth ' + m[2] + ', scrollHeight ' + m[3] + ' vs clientHeight ' + m[4] + '.';
    if ((m = t.match(/^实测滚动尺寸超过可视尺寸：scrollWidth (\d+) vs clientWidth (\d+)。$/))) return 'Measured scroll size exceeds the visible size: scrollWidth ' + m[1] + ' vs clientWidth ' + m[2] + '.';
    if ((m = t.match(/^按文本估算：需要约 (\d+)×(\d+)px，节点仅 (\d+)×(\d+)px(.*)。$/))) return 'Estimated from text: needs about ' + m[1] + '×' + m[2] + 'px, node is only ' + m[3] + '×' + m[4] + 'px' + rtPart(m[5]) + '.';
    if ((m = t.match(/^，宽度超出约 (\d+)px，高度超出约 (\d+)px$/))) return ', about ' + m[1] + 'px too wide and ' + m[2] + 'px too tall';
    if ((m = t.match(/^，宽度超出约 (\d+)px$/))) return ', about ' + m[1] + 'px too wide';
    if ((m = t.match(/^，高度超出约 (\d+)px$/))) return ', about ' + m[1] + 'px too tall';
    if ((m = t.match(/^该类条款（(.+?)类）暂不支持自动比对，需人工核对$/))) return 'This category of clause (' + rtPart(m[1]) + ') is not auto-compared yet and needs manual review';
    if ((m = t.match(/^规范中同属性「(.+?)」存在不同取值：(.+?)，请确认以哪条为准$/))) return 'The same spec property “' + rtPart(m[1]) + '” has different values: ' + m[2] + '; confirm which one wins';
    if ((m = t.match(/^（按文本估算，可能偏差）(.*)$/))) return ' (estimated from text; may be off) ' + m[1];
    return t;
  }
  // 规范比对的 reason 串（code 或 code；note）
  function rtReason(s) {
    return String(s == null ? '' : s).split('；').map(function (x) {
      var e = rtExact(x); if (e != null) return e;
      return rtPart(x);
    }).join('; ');
  }
  var RT_RULES = [
    // ---- 标题（特殊结构） ----
    [/^内容被浮层遮挡：(.+) 被 (.+) 遮住$/, function (m) { return 'Content occluded by an overlay: ' + m[1] + ' covered by ' + m[2]; }],
    [/^疑似意外重叠：「(.+)」压住「(.+)」$/, function (m) { return 'Possible unintended overlap: “' + m[1] + '” covers “' + m[2] + '”'; }],
    [/^敏感\/隐私信息（(.+?)）：(.+)$/, function (m) { return 'Sensitive/private information (' + rtPart(m[1]) + '): ' + m[2]; }],
    [/^页面重名：(.+)（(\d+) 个）$/, function (m) { return 'Duplicate page name: ' + m[1] + ' (' + m[2] + ')'; }],
    [/^重复元件名称：(.+)（(\d+) 个）$/, function (m) { return 'Duplicate widget name: ' + m[1] + ' (' + m[2] + ')'; }],
    [/^重复元件 ID：(.+)（(\d+) 个）$/, function (m) { return 'Duplicate widget ID: ' + m[1] + ' (' + m[2] + ')'; }],
    [/^文案重复出现 (\d+) 次：(.+)$/, function (m) { return 'Copy appears ' + m[1] + ' times: ' + m[2]; }],
    [/^解析完整性告警：(.+?)（(.+?)）$/, function (m) { return 'Parse integrity warning: ' + m[1] + ' (' + m[2] + ')'; }],
    // ---- 细节 ----
    [/^「(.+?)」文字色 (#[0-9a-fA-F]+) 在背景 (#[0-9a-fA-F]+) 上对比度 ([\d.]+):1，低于 (大字号|普通文本)下限 ([\d.]+):1(（opacity\/透明度 ([\d.]+)，按 alpha 合成后计算）)?。?$/, function (m) {
      return '“' + m[1] + '” text color ' + m[2] + ' on background ' + m[3] + ' has contrast ' + m[4] + ':1, below the ' + (m[5] === '大字号' ? 'large-text' : 'normal-text') + ' minimum of ' + m[6] + ':1' + (m[7] ? ' (opacity ' + m[7] + ', calculated after alpha compositing)' : '') + '.';
    }],
    [/^把文字颜色加深\/背景调亮，使对比度 ≥ ([\d.]+):1（当前 ([\d.]+):1）$/, function (m) { return 'Darken the text color or lighten the background so contrast is ≥ ' + m[1] + ':1 (currently ' + m[2] + ':1).'; }],
    [/^节点「(.+)」（type=([^）]+)）(.+)。$/, function (m) { return 'Node “' + m[1] + '” (type=' + m[2] + ') ' + rtPart(m[3]) + '.'; }],
    [/^节点「(.+)」（([^）]+)）((?:实测|按文本估算).*)$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ') ' + rtPart(m[3]); }],
    [/^内容节点「(.+)」（(.+?)，order (\d+)）被上层不透明节点「(.+)」（(.+?)，order (\d+)）遮挡 (\d+)%（阈值 (\d+)%）。$/, function (m) {
      return 'Content node “' + m[1] + '” (' + m[2] + ', order ' + m[3] + ') is covered by the opaque layer on top “' + m[4] + '” (' + m[5] + ', order ' + m[6] + ') by ' + m[7] + '% (threshold ' + m[8] + '%).';
    }],
    [/^页面「(.+)」可见非背景节点 (\d+) 个，其中带文本内容的节点 0 个（仅有底板\/形状，无文本）。$/, function (m) { return 'Page “' + m[1] + '” has ' + m[2] + ' visible non-background nodes, none with text (only a background plate/shapes).'; }],
    [/^页面「(.+)」可见非背景节点 (\d+) 个，其中带文本内容的节点 0 个。$/, function (m) { return 'Page “' + m[1] + '” has ' + m[2] + ' visible non-background nodes, none with text.'; }],
    [/^页面「(.+)」（(.+?)）名称为默认名\/占位名，无法体现业务含义。$/, function (m) { return 'Page “' + m[1] + '” (' + m[2] + ') has a default/placeholder name that does not reflect its business purpose.'; }],
    [/^页面（(.+?)）标题为空。$/, function (m) { return 'Page (' + m[1] + ') has an empty title.'; }],
    [/^以下页面名称归一后相同：「(.+?)」→ (.+)。$/, function (m) { return 'These pages normalize to the same name: “' + m[1] + '” → ' + rtPageList(m[2]) + '.'; }],
    [/^从首页「(.+?)」出发沿页面跳转（flows 共 (\d+) 条）无法到达页面「(.+?)」，且它不是首页；该页面没有入口。$/, function (m) { return 'Starting from the home page “' + m[1] + '” and following page links (' + m[2] + ' flows), page “' + m[3] + '” cannot be reached and is not the home page; it has no entry point.'; }],
    [/^节点「(.+?)」的 openLink 目标「(.+?)」不在页面集合中。$/, function (m) { return 'The openLink target “' + m[2] + '” of node “' + m[1] + '” is not in the page set.'; }],
    [/^节点「(.+?)」的 openLink 目标为空。$/, function (m) { return 'The openLink target of node “' + m[1] + '” is empty.'; }],
    [/^节点「(.+?)」的 openUrl 值为「(.+?)」（# \/ javascript: \/ about:blank 视为空链接）。$/, function (m) { return 'The openUrl value of node “' + m[1] + '” is “' + m[2] + '” (# / javascript: / about:blank count as empty links).'; }],
    [/^节点「(.+?)」的 openUrl 指向「(.+?)」，按页面 url\/name 均匹配不到页面。$/, function (m) { return 'The openUrl of node “' + m[1] + '” points to “' + m[2] + '”, which matches no page by url or name.'; }],
    [/^页面「(.+?)」（(.+?)）不在任何导航项目标中（已扫描导航项 (\d+) 个链接，覆盖 (\d+) 个页面）。$/, function (m) { return 'Page “' + m[1] + '” (' + m[2] + ') is not targeted by any navigation item (' + m[3] + ' links scanned, covering ' + m[4] + ' pages).'; }],
    [/^解析告警 (.+?) 出现 (\d+) 次（页面 (.+?)）：(.+)。$/, function (m) { return 'Parse warning ' + m[1] + ' appeared ' + m[2] + ' times (page ' + m[3] + '): ' + m[4] + '.'; }],
    [/^解析告警 (.+?) 出现 (\d+) 次（页面 (.+?)）。$/, function (m) { return 'Parse warning ' + m[1] + ' appeared ' + m[2] + ' times (page ' + m[3] + ').'; }],
    [/^解析告警 (.+?) 出现 (\d+) 次：(.+)。$/, function (m) { return 'Parse warning ' + m[1] + ' appeared ' + m[2] + ' times: ' + m[3] + '.'; }],
    [/^解析告警 (.+?) 出现 (\d+) 次。$/, function (m) { return 'Parse warning ' + m[1] + ' appeared ' + m[2] + ' times.'; }],
    [/^节点「(.+)」（(.+?)）位置 \((-?\d+),(-?\d+)\) 尺寸 (\d+)×(\d+)：(.+)。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ') at (' + m[3] + ',' + m[4] + '), size ' + m[5] + '×' + m[6] + ': ' + rtParts(m[7]) + '.'; }],
    [/^节点「(.+?)」（order (\d+)）与「(.+?)」（order (\d+)）重叠面积 (\d+)px²，占较小节点面积 (\d+)%（阈值 (\d+)%），上层节点不透明或为文字，可能遮挡文字。$/, function (m) {
      return 'Nodes “' + m[1] + '” (order ' + m[2] + ') and “' + m[3] + '” (order ' + m[4] + ') overlap by ' + m[5] + 'px², which is ' + m[6] + '% of the smaller node (threshold ' + m[7] + '%); the upper node is opaque or text, so it may cover text.';
    }],
    [/^节点「(.+?)」（(.+?)，type=(.+?)）可点击\/可交互，但文本为空，且没有图标、ariaLabel、tooltip 等替代语义。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ', type=' + m[3] + ') is clickable/interactive but has empty text and no icon, ariaLabel, tooltip or other alternative semantics.'; }],
    [/^图片节点「(.+?)」（(.+?)）(.+)。$/, function (m) { return 'Image node “' + m[1] + '” (' + m[2] + ') ' + rtPart(m[3]) + '.'; }],
    [/^节点「(.+?)」（(.+?)，type=(.+?)）(.+?)，后续定位\/维护困难。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ', type=' + m[3] + ') ' + rtPart(m[4]) + '; locating/maintaining it later is difficult.'; }],
    [/^控件「(.+?)」（(.+?)，type=(.+?)）没有 label\/placeholder\/ariaLabel，且在控件上方 (\d+)px 或左方 (\d+)px 内未找到可关联的标签文本。$/, function (m) { return 'Control “' + m[1] + '” (' + m[2] + ', type=' + m[3] + ') has no label/placeholder/ariaLabel, and no associated label text was found within ' + m[4] + 'px above or ' + m[5] + 'px to the left.'; }],
    [/^页面「(.+?)」中 (\d+) 个 (.+?) 类型元件同名「(.+?)」：(.+)。$/, function (m) { return 'On page “' + m[1] + '”, ' + m[2] + ' widgets of type ' + m[3] + ' share the name “' + m[4] + '”: ' + rtPageList(m[5]) + '.'; }],
    [/^页面「(.+?)」中有 (\d+) 个节点的 id 都是「(.+?)」，交互\/证据定位会指向错误元件。$/, function (m) { return 'On page “' + m[1] + '”, ' + m[2] + ' nodes share the id “' + m[3] + '”; interactions and evidence will point to the wrong widget.'; }],
    [/^节点「(.+)」（(.+?)，type=(.+?)）可见且未禁用、无交互祖先，但未绑定任何交互动作。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ', type=' + m[3] + ') is visible, not disabled and has no interactive ancestor, but has no interaction bound.'; }],
    [/^节点「(.+?)」的 show 动作目标是「(.+?)」，但其祖先「(.+?)」初始隐藏且未在同序列显示，运行时目标仍不可见。$/, function (m) { return 'The show action of node “' + m[1] + '” targets “' + m[2] + '”, but its ancestor “' + m[3] + '” is initially hidden and not shown in the same sequence, so the target stays invisible at runtime.'; }],
    [/^节点「(.+?)」（(.+?)）的事件 (.+?) 分支 (.+?) 条件「(.+?)」可静态判定为(真|假)，该分支将(总是|永远不会)执行。$/, function (m) {
      return 'The condition “' + m[5] + '” in event ' + m[3] + ', branch ' + m[4] + ' of node “' + m[1] + '” (' + m[2] + ') statically evaluates to ' + (m[6] === '真' ? 'true' : 'false') + ', so this branch will ' + (m[7] === '总是' ? 'always' : 'never') + ' run.';
    }],
    [/^节点「(.+?)」（(.+?)）初始隐藏，已扫描全工程 (\d+) 个动作，没有任何 show\/toggle\/setPanelState 指向它或其祖先\/所在状态。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ') is initially hidden; across ' + m[3] + ' actions in the project, no show/toggle/setPanelState targets it, its ancestors or its state.'; }],
    [/^层「(.+?)」（(.+?)，type=(.+?)）会被「(.+?)」打开，但层内没有任何 hide\/closePanel 指向它，也没有取消按钮、遮罩点击关闭或页面跳转可离开。$/, function (m) { return 'Layer “' + m[1] + '” (' + m[2] + ', type=' + m[3] + ') is opened by “' + rtPageList(m[4]) + '”, but no hide/closePanel inside points to it, and there is no cancel button, mask-click close or page navigation to leave.'; }],
    [/^表单「(.+?)」的提交按钮「(.+?)」（(.+?)）缺少：(.+?)。表单内输入 (\d+) 个，提交按钮 (\d+) 个。$/, function (m) {
      var miss = String(m[4]).split('、').map(function (x) { return rtPart(x); }).join(', ');
      return 'The submit button “' + m[2] + '” (' + m[3] + ') of form “' + m[1] + '” lacks: ' + miss + '. Inputs in form: ' + m[5] + ', submit buttons: ' + m[6] + '.';
    }],
    [/^节点「(.+?)」（(.+?)）的事件 (.+?) 上 case「(.+?)」绑定了 (\d+) 次。$/, function (m) { return 'Event ' + m[3] + ' of node “' + m[1] + '” (' + m[2] + ') binds case “' + m[4] + '” ' + m[5] + ' times.'; }],
    [/^节点「(.+?)」（(.+?)）的事件 (.+?) 有 (\d+) 个无条件分支，后执行的分支会覆盖\/重复前一个。$/, function (m) { return 'Event ' + m[3] + ' of node “' + m[1] + '” (' + m[2] + ') has ' + m[4] + ' unconditional branches; later ones override/repeat earlier ones.'; }],
    [/^页面「(.+?)」出现占位文案「(.+?)」(\d+) 次（规则 #(\d+)）。$/, function (m) { return 'Page “' + m[1] + '” contains placeholder copy “' + m[2] + '” ' + m[3] + ' times (rule #' + m[4] + ').'; }],
    [/^页面「(.+?)」的(值\(meta\.value\)|文本)「(.+?)」命中(.+?)（出现 (\d+) 次）。$/, function (m) { return 'On page “' + m[1] + '”, the ' + (m[2] === '文本' ? 'text' : 'value (meta.value)') + ' “' + m[3] + '” matches ' + rtPart(m[4]) + ' (' + m[5] + ' occurrences).'; }],
    [/^同组术语出现多种写法：(.+?)；「(.+?)」与「(.+?)」不一致。$/, function (m) {
      var forms = String(m[1]).split('、').map(function (x) {
        var mm = x.match(/^(.+)\((\d+) 次\)$/); return mm ? (mm[1] + ' (×' + mm[2] + ')') : x;
      }).join(', ');
      return 'Terms in the same group appear in several forms: ' + forms + '; “' + m[2] + '” and “' + m[3] + '” are inconsistent.';
    }],
    [/^统一为「(.+?)」（规范术语）$/, function (m) { return 'Unify to “' + m[1] + '” (preferred term)'; }],
    [/^节点「(.+?)」（(.+?)，type=(.+?)）属于标题\/空态类但文本为空，且无 ariaLabel\/tooltip\/图标语义。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + ', type=' + m[3] + ') is a title/empty-state type but has empty text and no ariaLabel/tooltip/icon semantics.'; }],
    [/^节点「(.+?)」（(.+?)）的(.+?)中存在(.+?)（原文已打码）：(.+)。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + '): ' + m[3] + ' contains ' + rtPart(m[4]) + ' (masked): ' + m[5] + '.'; }],
    [/^节点「(.+?)」（(.+?)）的(.+?)「(.+?)」(.+?)，用户点击后无法打开有效目标。$/, function (m) { return 'Node “' + m[1] + '” (' + m[2] + '): ' + m[3] + ' “' + m[4] + '” ${rtPart(m[5])}; clicking it cannot open a valid target.'.replace('${rtPart(m[5])}', rtPart(m[5])); }],
    [/^人工核对：([\s\S]+)$/, function (m) { return 'Manual review: ' + locRuleText(m[1]); }],
    [/^规范中同属性「(.+?)」存在不同取值：(.+?)，请确认以哪条为准$/, function (m) { return 'The same spec property “' + rtPart(m[1]) + '” has different values: ' + m[2] + '; confirm which one wins'; }],
    [/^全项目「(.+?)」出现 (\d+) 次（(.+?)），疑似模板\/占位文本未替换。$/, function (m) { return 'Across the project, “' + m[1] + '” appears ' + m[2] + ' times (' + rtList(m[3]) + '), possibly template/placeholder copy not replaced.'; }],
    [/^「(.+?)」的 (.+?) 颜色 (.+?) 不在规范色板（(.+?)）内，最接近 (.+?)(?:（ΔE ([\d.]+)）)?$/, function (m) { return 'The ' + m[2] + ' color ' + m[3] + ' of “' + m[1] + '” is not in the spec palette (' + m[4] + '); closest is ' + m[5] + (m[6] ? ' (ΔE ' + m[6] + ')' : '') + '.'; }],
    [/^「(.+?)」文字色 (.+?) 与背景 (.+?) 对比度 (.+?)，低于规范阈值 (.+?)$/, function (m) { return 'The contrast between text color ' + m[2] + ' and background ' + m[3] + ' of “' + m[1] + '” is ' + m[4] + ', below the spec threshold of ' + m[5] + '.'; }],
    [/^把该颜色改为规范色板中的 (.+)$/, function (m) { return 'Change the color to ' + m[1] + ' from the spec palette'; }],
    [/^调整文字色或背景色，使对比度达到 (.+?) 以上$/, function (m) { return 'Adjust the text or background color so contrast reaches ' + m[1] + ' or more'; }],
    [/^([\s\S]+)（无法自动判定，原因：([\s\S]+)）$/, function (m) { return m[1] + ' (cannot be determined automatically; reason: ' + rtReason(m[2]) + ')'; }],
    // ---- AI 语义检查（模型结论，待人工复核）：固定模板英文化，引文/建议/理由等模型数据原样保留 ----
    [/^语义（待复核）疑似错别字：「([\s\S]+?)」→([\s\S]+)$/, function (m) { return 'Semantic (pending review) possible typo: “' + m[1] + '” → ' + (m[2] === '（未给出建议）' ? '(no suggestion provided)' : m[2]); }],
    [/^语义（待复核）术语不一致：「([\s\S]+?)」与「([\s\S]+?)」$/, function (m) { return 'Semantic (pending review) inconsistent terminology: “' + m[1] + '” vs “' + m[2] + '”'; }],
    [/^语义（待复核）命名含义不明确：「([\s\S]+?)」$/, function (m) { return 'Semantic (pending review) ambiguous naming: “' + m[1] + '”'; }],
    [/^模型判断「([\s\S]+?)」疑似错别字(?:，建议改为「([\s\S]+?)」)?(?:；理由：([\s\S]+?))?。模型结论，待人工复核。$/, function (m) { return 'The model thinks “' + m[1] + '” may be a typo' + (m[2] ? ', suggesting “' + m[2] + '”' : '') + (m[3] ? '; reason: ' + m[3] : '') + '. Model conclusion, pending manual review.'; }],
    [/^模型判断「([\s\S]+?)」与「([\s\S]+?)」表达同一概念但用词不一致(?:，建议统一为「([\s\S]+?)」)?(?:；理由：([\s\S]+?))?。模型结论，待人工复核。$/, function (m) { return 'The model thinks “' + m[1] + '” and “' + m[2] + '” express the same concept with inconsistent wording' + (m[3] ? ', suggesting unifying them as “' + m[3] + '”' : '') + (m[4] ? '; reason: ' + m[4] : '') + '. Model conclusion, pending manual review.'; }],
    [/^模型判断元件命名「([\s\S]+?)」缺少业务含义(?:，建议改为「([\s\S]+?)」)?(?:；理由：([\s\S]+?))?。模型结论，待人工复核。$/, function (m) { return 'The model thinks the widget name “' + m[1] + '” lacks business meaning' + (m[2] ? ', suggesting “' + m[2] + '”' : '') + (m[3] ? '; reason: ' + m[3] : '') + '. Model conclusion, pending manual review.'; }],
    [/^改为「([\s\S]+?)」（模型结论，待人工复核）$/, function (m) { return 'Change to “' + m[1] + '” (model conclusion, pending manual review)'; }],
    [/^统一术语为「([\s\S]+?)」（模型结论，待人工复核）$/, function (m) { return 'Unify the term as “' + m[1] + '” (model conclusion, pending manual review)'; }],
    [/^将命名改为「([\s\S]+?)」（模型结论，待人工复核）$/, function (m) { return 'Rename it to “' + m[1] + '” (model conclusion, pending manual review)'; }]
  ];
  function locRuleText(s) {
    if (s == null || !EN()) return s;
    var t = String(s), i, m;
    if (Object.prototype.hasOwnProperty.call(RT_NAMES, t)) return RT_NAMES[t];
    var e = rtExact(t); if (e != null) return e;
    for (i = 0; i < RT_RULES.length; i++) {
      m = t.match(RT_RULES[i][0]);
      if (m) return RT_RULES[i][1](m);
    }
    i = t.indexOf('：');
    if (i > 0) {
      var head = t.slice(0, i), tail = t.slice(i + 1);
      if (Object.prototype.hasOwnProperty.call(RT_PREFIX, head)) return RT_PREFIX[head] + ': ' + (head === '语义建议' ? locRuleText(tail) : tail);
    }
    return t;
  }
  var CS = {
    mode: 'checkup',
    step: 'prepare',
    proto: null,
    spec: null,
    protoSeq: 0,
    specSeq: 0,
    opts: { aiSemantic: false, aiSpecEnhance: false, formats: ['html'] },
    preview: null,
    aiScope: null,
    aiModels: null,
    aiNotice: null,
    hasModel: null,
    jobId: null,
    dirName: '',
    running: null,
    result: null,
    view: null,
    files: [],
    activeIssueId: null,
    detailTab: 'issue',
    docTab: 'specdoc',
    filters: { q: '', severity: '', category: '', page: '', status: '', sort: 'sev' },
    grouped: false,
    collapsedGroups: {},
    specAllOpen: false,
    history: { open: false, items: [], total: 0, page: 1, pages: 1, size: 20, q: '', mode: '', loading: false, err: null, timer: null },
    exportUi: null,
    ruleMap: null,
    rulesLoaded: false,
    tokens: null,
    tokensLoading: false,
    tokensErr: null,
    pollTimer: null,
    pollStopped: true,
    pollErrors: 0,
    cancelRequested: false,
    busy: false,
    error: null,
    prevOverflow: ''
  };

  var toastTimer = null;

  // ---------- 基础工具 ----------
  function $(sel, root) { return (root || document).querySelector(sel); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function numOr(v, d) { if (v == null || v === '') return d; var n = Number(v); return isFinite(n) ? n : d; }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function errObj(code, message, hint, detail) { return { failed: true, code: code || 'E_UNKNOWN', message: message || L('操作失败', 'Operation failed'), hint: hint || '', detail: detail || null }; }
  // 统一人话兜底：绝不把 EACCES / TypeError / Failed to fetch 原文丢给用户
  function friendlyErr(e, fallback) {
    var msg = String((e && (e.message || e.detail)) || e || '');
    var code = (e && e.code) || '';
    if (/EACCES|EPERM|EROFS|permission denied|read-only file system/i.test(msg + ' ' + code)) {
      return errObj('E_WRITE', L('无法写入输出目录（体检报告和临时文件写不进去）', 'Cannot write to the output folder (checkup reports and temp files cannot be written)'), L('请检查输出目录/数据目录的写入权限，或到设置里换一个可写目录后重试。', 'Check write permissions for the output/data folder, or choose a writable folder in Settings and try again.'));
    }
    if (/Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|connect ECONNREFUSED/i.test(msg + ' ' + code)) {
      return errObj('E_NET', L('连不上本地服务（可能刚断开或正在重启）', 'Cannot reach the local service (it may have just disconnected or be restarting)'), L('确认应用主窗口还开着，等两秒后点「重试」。', 'Make sure the main window is still open, wait a moment, then click “Retry”.'));
    }
    if (e && (e.message || e.hint) && !/^(TypeError|Error|node:internal)/.test(msg)) {
      var out = errObj(code || 'E_UNKNOWN', e.message || fallback || L('操作失败', 'Operation failed'), e.hint || '', e.detail || null);
      if (e.status) out.status = e.status;
      return out;
    }
    var clean = msg.replace(/\s+at\s+[\s\S]*$/, '').replace(/^(TypeError|Error|RangeError):\s*/, '').trim();
    return errObj(code || 'E_UNKNOWN', fallback || clean || L('操作失败', 'Operation failed'), L('请重试一次；如果还不行，返回准备步骤重新选择文件。', 'Try again; if it still fails, go back to the prepare step and choose the file again.'));
  }
  // ---------- 运行期错误/提示英文化（errors.mjs / run-job.mjs / uploads.mjs / http.mjs / spec / zip 等固定文案） ----------
  // 英文界面时：整句精确 → 词典 patterns（宽松版：捕获段里允许保留中文数据，见下）→ 原样。
  // 与 i18n.js / i18n-server.mjs 的严格翻译不同：这里专给「错误框/toast」用，模板固定部分翻成英文后，
  // 用户数据（中文文件名、页面名、中文内部 message 等）原样保留，不再因「结果仍含 CJK」整句回退成中文。
  var RT_MSG_PATS = null;
  var RT_MSG_DICT = null;
  function rtNormPunct(x) {
    return String(x).replace(/：/g, ': ').replace(/，/g, ', ').replace(/。/g, '. ')
      .replace(/（/g, ' (').replace(/）/g, ')').replace(/、/g, ', ')
      .replace(/；/g, '; ').replace(/！/g, '! ').replace(/？/g, '? ')
      .replace(/「/g, '“').replace(/」/g, '”').replace(/[ \t]{2,}/g, ' ').trim();
  }
  function rtMsgPatterns() {
    var I = window.__I18N__ || null;
    if (!I || !Array.isArray(I.patterns)) return [];
    if (RT_MSG_PATS && RT_MSG_DICT === I) return RT_MSG_PATS;
    RT_MSG_DICT = I;
    RT_MSG_PATS = [];
    for (var i = 0; i < I.patterns.length; i++) {
      try { RT_MSG_PATS.push({ re: new RegExp('^(?:' + I.patterns[i].re + ')$'), en: String(I.patterns[i].en) }); } catch (e) {}
    }
    return RT_MSG_PATS;
  }
  function locRuntimeMsg(s, depth) {
    if (s == null || !EN() || (depth || 0) > 4) return s;
    var t = String(s), m;
    if (t === '页面没有可提取内容') return 'No extractable content on the page';
    if (t === '请确认 HTML 里有可见文字或元件，或换一个网页') return 'Make sure the HTML has visible text or widgets, or try another webpage.';
    m = t.match(/^页面没有可提取内容：([\s\S]+)$/);
    if (m) { var inner = locRuntimeMsg(m[1], (depth || 0) + 1); return inner !== m[1] ? inner : 'No extractable content: ' + inner; }
    var I = window.__I18N__ || null;
    var S = (I && I.strings) || {};
    if (Object.prototype.hasOwnProperty.call(S, t)) return S[t];
    var pats = rtMsgPatterns(), out = null;
    for (var i = 0; i < pats.length; i++) {
      var mm = pats[i].re.exec(t);
      if (!mm) continue;
      out = pats[i].en.replace(/\$(\d+)/g, function (all, idx) {
        var g = mm[Number(idx)];
        if (g == null) return '';
        // 捕获段本身是一个完整的固定句（B 型 detail.message、fsErrorText 的 action 等）时一并英文化；
        // 捕获段是「前缀 + 动态数据」的小模板（如 无法读取 HTML 文件：EACCES）时递归翻固定部分；
        // 否则视为用户数据（中文文件名、页面名等），原样保留。
        if (Object.prototype.hasOwnProperty.call(S, g)) return S[g];
        if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(g)) {
          var gg = locRuntimeMsg(g, (depth || 0) + 1);
          if (gg !== g) return gg;
        }
        return g;
      });
      break;
    }
    if (out == null) return t;
    // 结果全是英文时把残留的全角标点归一；仍含中文说明带了数据，保留数据及原标点。
    if (!/[\u3400-\u9FFF\uF900-\uFAFF]/.test(out)) out = rtNormPunct(out);
    return out;
  }
  function errText(e) {
    if (!e) return L('未知错误', 'Unknown error');
    if (typeof e === 'string') return locRuntimeMsg(e);
    var s = locRuntimeMsg(String(e.message || L('操作失败', 'Operation failed')).replace(/^资源不存在：/, '').replace(/^任务不存在或已被清理$/, L('产物文件不存在或已被清理', 'The output file does not exist or was cleaned up')));
    if (e.hint) { var _h = locRuntimeMsg(String(e.hint)); s += /[。.!！?？]$/.test(s) ? ' ' + _h : L('：', ': ') + _h; }
    if (e.detail && Array.isArray(e.detail.missing) && e.detail.missing.length) s += L('（缺少：', ' (missing: ') + e.detail.missing.join(L('、', ', ')) + L('）', ')');
    return s;
  }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function fmtTime(v) {
    if (v == null || v === '') return '';
    var d = new Date(v);
    if (isNaN(d.getTime())) return String(v);
    function p2(x) { return x < 10 ? '0' + x : '' + x; }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function fmtElapsed(ms) {
    var s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (s < 60) return s + 's';
    return Math.floor(s / 60) + 'm' + (s % 60) + 's';
  }
  function randHex(n) {
    var bytes = new Uint8Array(n), out = '';
    try { (window.crypto || window.msCrypto).getRandomValues(bytes); } catch (e) { for (var i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256); }
    for (var j = 0; j < n; j++) out += (bytes[j] < 16 ? '0' : '') + bytes[j].toString(16);
    return out;
  }
  function extOf(name) { var m = /\.([a-z0-9]+)$/i.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; }
  function isJunkPath(p) {
    var parts = String(p || '').replace(/\\/g, '/').split('/');
    var base = parts[parts.length - 1] || '';
    if (parts.indexOf('__MACOSX') >= 0 || parts.indexOf('.git') >= 0) return true;
    return base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini' || base.indexOf('._') === 0;
  }
  function catLabel(k) { return CAT[k] ? CAT[k] + ' ' + k : String(k || '其他'); }
  function reasonLabel(r) { var v = REASON[r]; return v ? L(v[0], v[1]) : String(r || L('其他原因', 'Other reason')); }
  function warnText(w) {
    if (w == null) return '';
    if (typeof w === 'string') {
      var _en = EN(), _m = /^docx 内嵌图片中的色值未解析（共 (\d+) 张图片）；/.exec(w);
      if (_en && _m) return 'Colors inside images embedded in the .docx were not parsed (' + _m[1] + ' image(s)); clauses relying on image color values need manual review or a text version (hex values / tables).';
      return locRuntimeMsg(T(w));
    }
    if (typeof w === 'object') {
      if (w.detail) return locRuntimeMsg(T(w.code ? w.detail + '（' + w.code + '）' : w.detail));
      if (w.message) return locRuntimeMsg(T(w.message));
      if (w.code) return w.code;
      try { return JSON.stringify(w); } catch (e) { return String(w); }
    }
    return String(w);
  }
  function chipForStatus(st) { return st === 'confirmed' ? 'ok' : (st === 'false-positive' || st === 'ignored') ? 'warn' : ''; }
  function ruleModeLabel(m) { return m === 'rule' ? '离线规则' : m === 'rule+llm' ? '规则 + AI 语义' : m === 'llm' ? 'AI 语义' : String(m || ''); }
  function kindLabel(kind, detected, axureVersion) {
    var en = EN();
    if (kind === 'rp') return en ? ('Axure' + (axureVersion ? ' ' + axureVersion : '') + ' .rp file') : ('Axure ' + (axureVersion ? axureVersion + ' ' : '') + '.rp 文件');
    if (kind === 'html-zip') return (detected === 'axure' ? L('Axure HTML 包', 'Axure HTML package') : detected === 'generic-html' ? L('通用 HTML 包', 'Generic HTML package') : L('HTML 包', 'HTML package')) + '（.zip）';
    if (kind === 'html-single') return L('单页 HTML（.html）', 'Single-page HTML (.html)');
    if (detected === 'axure') return L('Axure 原型', 'Axure prototype') + (axureVersion ? (en ? ' (' + axureVersion + ')' : '（' + axureVersion + '）') : '');
    return kind || detected || L('未知类型', 'Unknown type');
  }
  function fileBadge(name) {
    var e = extOf(name);
    if (e === 'html' || e === 'htm') return 'HTML';
    if (e === 'rp') return 'RP';
    if (e === 'zip') return 'ZIP';
    return e ? e.slice(0, 4).toUpperCase() : 'FILE';
  }

  // ---------- API ----------
  function authHeaders(extra) {
    var h = { 'Accept': 'application/json' };
    if (extra) for (var k in extra) h[k] = extra[k];
    if (window.__CAIYE_TOKEN) h['X-Caiye-Token'] = window.__CAIYE_TOKEN;
    return h;
  }
  async function capi(path, opt) {
    opt = opt || {};
    var init = { method: opt.method || 'GET', headers: authHeaders(), credentials: 'same-origin' };
    if (opt.body !== undefined) { init.body = JSON.stringify(opt.body); init.headers['Content-Type'] = 'application/json'; }
    var res;
    try { res = await fetch(path, init); } catch (e) { throw errObj('E_NET', L('连不上本地服务（可能刚断开或正在重启）', 'Cannot reach the local service (it may have just disconnected or be restarting)'), L('确认应用主窗口还开着，稍等几秒再点「重试」', 'Make sure the main window is still open; wait a moment and click “Retry”')); }
    var text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    var data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    if (!res.ok || (data && data.ok === false)) {
      var err = errObj((data && data.code) || ('HTTP_' + res.status), (data && data.error) || L('请求失败（HTTP ' + res.status + '）', 'Request failed (HTTP ' + res.status + ')'), data && data.hint, data && data.detail);
      err.status = res.status; throw err;
    }
    if (data === null) throw errObj('E_BAD_JSON', L('服务返回了无法解析的内容（HTTP ' + res.status + '）', 'The service returned an unparseable response (HTTP ' + res.status + ')'));
    return data;
  }
  function uploadBytes(blob, kind, name, shape, onProgress, onXhr) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var url = '/api/checkup/upload?kind=' + encodeURIComponent(kind) + '&name=' + encodeURIComponent(name) + '&shape=' + encodeURIComponent(shape || 'file');
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      if (window.__CAIYE_TOKEN) xhr.setRequestHeader('X-Caiye-Token', window.__CAIYE_TOKEN);
      xhr.withCredentials = true;
      xhr.upload.onprogress = function (ev) { if (ev.lengthComputable && onProgress) onProgress(ev.loaded, ev.total); };
      xhr.onerror = function () { reject(errObj('E_NET', L('上传失败：无法连接本地服务', 'Upload failed: cannot reach the local service'))); };
      xhr.onabort = function () { reject(errObj('E_ABORT', L('上传已取消', 'Upload cancelled'))); };
      xhr.onload = function () {
        var data = null;
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = null; }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.ok !== false) resolve(data);
        else reject(errObj((data && data.code) || ('HTTP_' + xhr.status), (data && data.error) || L('上传失败（HTTP ' + xhr.status + '）', 'Upload failed (HTTP ' + xhr.status + ')'), data && data.hint, data && data.detail));
      };
      if (onXhr) onXhr(xhr);
      xhr.send(blob);
    });
  }

  // ---------- Toast ----------
  function toast(msg, isErr) {
    // 全站只保留一条 toast（#toast，role=status/aria-live）：设计检查也走它
    if (window.__M0__ && typeof window.__M0__.toast === 'function') {
      try { window.__M0__.toast(msg || '', isErr ? 3800 : 2400); return; } catch (e) { /* 回落 */ }
    }
    var t = document.getElementById('ckToast');
    if (!t) { t = document.createElement('div'); t.id = 'ckToast'; t.className = 'ck-toast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); document.body.appendChild(t); }
    t.textContent = msg || '';
    t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, isErr ? 3800 : 2400);
  }

  // ---------- 根节点与事件 ----------
  function ensureRoot() {
    var root = document.getElementById('checkupView');
    if (!root) {
      root = document.createElement('div');
      root.id = 'checkupView';
      root.className = 'ck-root';
      root.hidden = true;
      var host = document.getElementById('main') || document.body;
      host.appendChild(root);
    }
    return root;
  }

  function openPanel() {
    if (window.__openWorkspace) { window.__openWorkspace(CS.mode); return; }
    var root = ensureRoot();
    root.hidden = false;
    if (CS.step === 'running' && CS.running && !CS.running.failed && !CS.running.canceled && CS.pollStopped) startPolling();
    render();
    checkModelInfo();
  }
  function closePanel() {
    var root = ensureRoot();
    if (CS.exportUi && CS.exportUi.busy) return;
    CS.exportUi = null;
    if (CS.history.timer) { clearTimeout(CS.history.timer); CS.history.timer = null; }
    CS.history.open = false;
    root.hidden = true;
    if (window.__openWorkspace) { try { window.__openWorkspace('file'); } catch (e) {} }
  }

  function enter(mode) {
    mode = mode === 'spec' ? 'spec' : 'checkup';
    if (mode !== CS.mode) {
      if (CS.step === 'running') { toast('体检运行中，完成后可切换模式。', true); return false; }
      switchMode(mode);
      if (CS.mode !== mode) return false;
    }
    var root = ensureRoot();
    root.hidden = false;
    if (CS.step === 'running' && CS.running && !CS.running.failed && !CS.running.canceled && CS.pollStopped) startPolling();
    render();
    checkModelInfo();
    return true;
  }
  function leave() {
    if (CS.exportUi && CS.exportUi.busy) return;
    var root = ensureRoot();
    if (CS.history.timer) { clearTimeout(CS.history.timer); CS.history.timer = null; }
    CS.history.open = false;
    root.hidden = true;
  }
  function isRunning() {
    return CS.step === 'running' && !!CS.running && !CS.running.failed && !CS.running.canceled;
  }
  function notifyHistoryChanged() {
    try { if (window.refreshCheckupTasks) window.refreshCheckupTasks(); } catch (e) {}
  }

  function onKeydown(ev) {
    if (ev.key !== 'Escape' && ev.key !== 'Esc') return;
    // 其它更高优先级的层打开时（设置页 / 原生对话框 / 帮助层）不处理 Esc
    if (document.body.classList.contains('set-open')) return;
    if (document.querySelector('dialog[open]')) return;
    var _hm = document.getElementById('m0ModeHelpMask'); if (_hm && !_hm.hidden) return;
    var root = document.getElementById('checkupView');
    if (!root || root.hidden) return;
    if (CS.exportUi) { if (!CS.exportUi.busy) { ev.preventDefault(); ev.stopPropagation(); closeExport(); } return; }
    if (CS.history.open) { ev.preventDefault(); ev.stopPropagation(); closeHistory(); return; }
    ev.preventDefault(); ev.stopPropagation();
    closePanel();
  }

  // ---------- 面板渲染 ----------
  function render() {
    var root = ensureRoot();
    root.dataset.step = CS.step;
    root.innerHTML = '<div class="ck-top">' + topHtml() + '</div>'
      + '<div class="ck-body">' + bodyHtml() + '</div>'
      + '<div id="ckHistRoot">' + historyHtml() + '</div>'
      + '<div id="ckModalRoot">' + modalHtml() + '</div>';
    bindEvidence();
  }
  function topHtml() {
    var running = CS.step === 'running';
    return '<span class="ck-grow"></span>'
      + '<button class="ck-btn sm" data-act="open-history">历史记录</button>';
  }
  function bodyHtml() {
    if (CS.step === 'preview') return previewHtml();
    if (CS.step === 'running') return runningHtml();
    if (CS.step === 'result') return resultHtml();
    return prepareHtml();
  }
  function errorAlertHtml(err) {
    var e = err || CS.error;
    if (!e) return '';
    var extra = '';
    if (e.detail && Array.isArray(e.detail.missing) && e.detail.missing.length) extra = '<br>' + esc(L('缺少产物：', 'Missing outputs: ') + e.detail.missing.join(L('、', ', ')));
    var sysBtn = (e.code === 'E_WRITE' || /EACCES|EPERM|EROFS|permission|只读/.test(String(e.message || ''))) ? ' <button class="ck-btn xs" data-act="open-sysset">' + esc(L('打开系统设置', 'Open System Settings')) + '</button>' : '';
    return '<div class="ck-alert err"><div><b>' + esc(locRuntimeMsg(e.message || L('操作失败', 'Operation failed'))) + '</b>' + (e.hint ? '<br>' + esc(locRuntimeMsg(e.hint)) : '') + extra + sysBtn + '</div></div>';
  }

  // ---------- 准备步骤 ----------
  function prepareHtml() {
    var isSpec = CS.mode === 'spec';
    var html = '<div class="ck-wrap ck-prep">';
    html += '<div class="ck-card ck-card-prem">';
    if (!isSpec) {
      html += '<div class="ck-section"><div class="ck-sec-label">' + L('原型', 'Prototype') + ' <span>' + L('必选', 'Required') + '</span></div>' + protoSectionHtml() + '</div>';
      html += '<div class="ck-section"><div class="ck-sec-label">' + L('规范', 'Spec') + ' <span>' + L('可选', 'Optional') + '</span></div>' + specSectionHtml(false) + '</div>';
    } else {
      html += '<div class="ck-section"><div class="ck-sec-label">' + L('规范文件', 'Spec file') + '</div>' + specSectionHtml(true) + '</div>';
    }
    html += '<div class="ck-section ck-sec-opts">' + optionsHtml() + '</div>';
    var disabled = !canStart();
    var startWhy = startDisabledTitle();
    // 主操作属于这张工作台：放进卡片底部一条脚栏，而不是孤零零漂在卡片下面的灰底上
    html += '<div class="ck-row end ck-foot">' + (CS.busy ? '<span class="ck-muted">正在校验…</span>' : '')
      + '<button class="ck-btn pri ck-start" data-act="start-check" ' + (disabled ? 'disabled aria-disabled="true"' : '')
      + ' title="' + esc(startWhy || '') + '" aria-label="' + esc(startWhy || (isSpec ? '开始提炼' : '开始检查')) + '">' + (isSpec ? '开始提炼' : '开始检查') + '</button></div>';
    html += '</div>';
    html += errorAlertHtml();
    return html;
  }
  function dropHtml(zone, title, sub, tip) {
    var ico = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 16V4M7.5 8.5L12 4l4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 15v3.5A1.5 1.5 0 005.5 20h13a1.5 1.5 0 001.5-1.5V15" stroke-linecap="round"/></svg>';
    var acts;
    if (zone === 'spec') acts = '<button class="ck-btn sm" data-act="pick-spec-file" type="button">' + L('选择文件', 'Choose file') + '</button>';
    else acts = '<button class="ck-btn sm pri" data-act="pick-proto-file" type="button">' + L('选择文件', 'Choose file') + '</button><button class="ck-btn sm" data-act="pick-proto-folder" type="button">' + L('选择文件夹', 'Choose folder') + '</button>';
    return '<div class="ck-drop ck-drop-min" data-drop="' + zone + '" data-no-i18n' + (tip ? ' title="' + esc(tip) + '"' : '') + '><div class="ck-drop-ico">' + ico + '</div><div class="ck-drop-main"><b>' + esc(title) + '</b><span>' + esc(sub) + '</span></div><div class="ck-drop-side">' + acts + '</div></div>';
  }
  function protoSectionHtml() {
    var p = CS.proto, html = '';
    if (!p) {
      html += dropHtml('proto', L('拖入原型文件或文件夹', 'Drop a prototype file or folder here'), L('Axure .rp · HTML · .zip', 'Axure .rp · HTML · .zip'), L('单文件上限：.rp 100MB · .zip 200MB · .html/.htm 50MB；文件夹合计 ≤ 500MB、文件数 ≤ 20000；文件夹在本机按原目录打包 zip 后上传', 'Limits: .rp 100MB · .zip 200MB · .html/.htm 50MB; folder total ≤ 500MB, ≤ 20000 files; folders are zipped locally by original directory before upload'));
      html += '<input type="file" id="ckProtoFile" accept=".rp,.zip,.html,.htm" hidden><input type="file" id="ckProtoDir" webkitdirectory hidden>';
      return html;
    }
    html += '<div class="ck-file" data-drop="proto"><div class="ck-file-ico">' + esc(p.shape === 'folder-zip' ? 'ZIP' : fileBadge(p.name)) + '</div>'
      + '<div class="ck-file-main"><b title="' + esc(p.name) + '">' + esc(p.name) + '</b><span id="ckProtoProg">' + esc(progText('proto')) + '</span></div>'
      + '<div class="ck-file-side">'
      + (p.uploading || p.zipping ? '' : ((p.error || !p.uploadId) ? '<button class="ck-btn xs" data-act="retry-proto">重新上传</button>' : ''))
      + '<button class="ck-btn xs" data-act="pick-proto-file">换文件</button><button class="ck-btn xs" data-act="pick-proto-folder">换文件夹</button><button class="ck-btn xs ghost" data-act="remove-proto">移除</button>'
      + '</div></div>';
    if (p.error) html += '<div class="ck-mt8">' + errorAlertHtml(p.error) + '</div>';
    html += '<input type="file" id="ckProtoFile" accept=".rp,.zip,.html,.htm" hidden><input type="file" id="ckProtoDir" webkitdirectory hidden>';
    return html;
  }
  function specSectionHtml(main) {
    var s = CS.spec, html = '';
    if (!s) {
      html += dropHtml('spec', L('拖入规范文件', 'Drop a spec document here'), L('HTML / Axure / Word / PDF / 文本', 'HTML / Axure / Word / PDF / text'), main ? L('用于提炼颜色、字体、间距、组件、布局约定；支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json', 'Used to extract color, font, spacing, component and layout conventions; supports .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json') : L('可选；支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json；用于规范符合性比对', 'Optional; supports .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json; used for spec compliance comparison'));
      html += '<input type="file" id="ckSpecFile" accept=".html,.htm,.rp,.zip,.docx,.pdf,.md,.txt,.json" hidden>';
      return html;
    }
    html += '<div class="ck-file" data-drop="spec"><div class="ck-file-ico">' + esc(fileBadge(s.name)) + '</div>'
      + '<div class="ck-file-main"><b title="' + esc(s.name) + '">' + esc(s.name) + '</b><span id="ckSpecProg">' + esc(progText('spec')) + '</span></div>'
      + '<div class="ck-file-side">'
      + (s.uploading || s.parsing ? '' : ((s.error || !s.uploadId) ? '<button class="ck-btn xs" data-act="retry-spec">重新上传</button>' : ''))
      + ((!s.uploading && !s.parsing && s.uploadId && s.parse && s.parse.error) ? '<button class="ck-btn xs" data-act="retry-spec-parse">' + T('重试解析') + '</button>' : '')
      + '<button class="ck-btn xs" data-act="pick-spec-file">更换</button><button class="ck-btn xs ghost" data-act="remove-spec">移除</button>'
      + '</div></div>';
    if (s.error) html += '<div class="ck-mt8">' + errorAlertHtml(s.error) + '</div>';
    if (s.parse && s.parse.error) html += '<div class="ck-mt8">' + errorAlertHtml(s.parse.error) + '</div>';
    if ((s.parsing || (s.parse && s.parse.loading)) && !s.error) html += '<div class="ck-mt8 ck-muted" style="font-size:12px">' + esc(L('正在解析规范文件…', 'Parsing the spec document…')) + '</div>';
    if (s.parsed && typeof s.parsed === 'object' && !(s.parse && s.parse.error) && !s.parsing) {
      var _pw = [];
      var _arr = s.parsed.parseWarnings || s.parsed.limits || [];
      if (Array.isArray(_arr)) for (var _i = 0; _i < _arr.length && _i < 5; _i++) {
        var _w = _arr[_i];
        _pw.push(typeof _w === 'string' ? _w : ((_w && (_w.detail || _w.message || _w.code)) || String(_w)));
      }
      var _cnt = Number(s.parsed.clauseCount || 0);
      if (!_cnt) _pw.push('没有从这份规范里解析出任何条款（可能是扫描件/加密 PDF 或文档里没有规范内容）；仍可开始，但规范比对会缺少依据。建议换一份可复制文字的文件重试。');
      if (_pw.length) html += '<div class="ck-alert warn" style="margin-top:8px"><div>' + _pw.map(function (x) { return '· ' + esc(warnText(x)); }).join('<br>') + '</div></div>';
    }
    html += '<input type="file" id="ckSpecFile" accept=".html,.htm,.rp,.zip,.docx,.pdf,.md,.txt,.json" hidden>';
    return html;
  }
  function aiApplies(which) {
    if (which === 'semantic') return CS.mode === 'checkup';
    if (which === 'specEnhance') return CS.mode === 'spec' || (CS.mode === 'checkup' && !!(CS.spec && (CS.spec.uploadId || CS.spec.uploading)));
    return false;
  }
  function aiBlocked(which) {
    if (CS.aiModels && CS.aiModels[which] === 'ready') return false;
    if (CS.aiModels && CS.aiModels[which] === 'no-model') return true;
    return CS.hasModel === false;
  }
  function optHtml(id, title, desc, checked, disabled, note) {
    return '<label class="ck-opt' + (disabled ? ' disabled' : '') + '"' + (disabled ? ' title="' + esc(note || '') + '"' : '') + '>'
      + '<input type="checkbox" id="' + id + '"' + (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + '>'
      + '<span class="ck-opt-t"><b>' + esc(title) + '</b><span>' + esc(desc) + (note ? '<br>' + esc(note) : '') + '</span></span></label>';
  }
  function aiScopeText() {
    var sc = CS.aiScope && CS.aiScope.semantic;
    if (!sc) return '开启后将发送：页面名、元件名 / 候选命名、文案片段与动作摘要（不发送原文件、截图与图片）。';
    var parts = [];
    if (sc.candidates != null) parts.push('候选 ' + num(sc.candidates) + ' 个');
    if (sc.chars != null) parts.push(num(sc.chars) + ' 字符');
    if (sc.entries != null) parts.push(num(sc.entries) + ' 条');
    return '开启后将发送：页面名、元件名 / 候选命名、文案片段与动作摘要' + (parts.length ? '（约 ' + parts.join(' / ') + '）' : '') + '；不发送原文件、截图与图片。';
  }
  function optionsHtml() {
    var html = '<div class="ck-opts-inline">';
    if (CS.mode === 'checkup') {
      var b = aiBlocked('semantic'), on = CS.opts.aiSemantic && !b;
      html += '<label class="ck-check' + (b ? ' disabled' : '') + '"' + (b ? ' title="' + esc('未配置模型：请先在「设置」里配置模型，或保持关闭使用离线规则模式。') + '"' : '') + '><input type="checkbox" id="ckAiSemantic"' + (on ? ' checked' : '') + (b ? ' disabled' : '') + '>' + L('AI 语义检查', 'AI semantic check') + '</label>';
    }
    if (aiApplies('specEnhance')) {
      var b2 = aiBlocked('specEnhance'), on2 = CS.opts.aiSpecEnhance && !b2;
      html += '<label class="ck-check' + (b2 ? ' disabled' : '') + '"' + (b2 ? ' title="' + esc('未配置模型：请先在「设置」里配置模型，或保持关闭使用离线模式。') + '"' : '') + '><input type="checkbox" id="ckAiSpec"' + (on2 ? ' checked' : '') + (b2 ? ' disabled' : '') + '>' + L('AI 规范增强', 'AI spec enhance') + '</label>';
    }
    var hasDocx = CS.opts.formats.indexOf('docx') >= 0, hasPdf = CS.opts.formats.indexOf('pdf') >= 0;
    html += '<span class="ck-opts-sep"></span>';
    html += '<span class="ck-fmt-label">' + L('导出', 'Export') + '</span>';
    html += '<div class="ck-checks">'
      + '<label class="ck-check disabled" title="' + esc(L('HTML 固定生成', 'HTML always included')) + '"><input type="checkbox" checked disabled>HTML</label>'
      + '<label class="ck-check"><input type="checkbox" id="ckFmtDocx"' + (hasDocx ? ' checked' : '') + '>Word</label>'
      + '<label class="ck-check"><input type="checkbox" id="ckFmtPdf"' + (hasPdf ? ' checked' : '') + '>PDF</label>'
      + '</div>';
    html += '</div>';
    if (CS.aiNotice) html += '<div class="ck-alert warn ck-mt8"><div>' + esc(CS.aiNotice) + '</div></div>';
    return html;
  }
  function formatsList() {
    var f = ['html'];
    if (CS.opts.formats.indexOf('docx') >= 0) f.push('docx');
    if (CS.opts.formats.indexOf('pdf') >= 0) f.push('pdf');
    return f;
  }
  function canStart() {
    if (CS.busy) return false;
    if (CS.mode === 'spec') {
      var s = CS.spec;
      return !!(s && s.uploadId && !s.uploading && !s.error && !s.parsing && !(s.parse && (s.parse.loading || s.parse.error)));
    }
    var p = CS.proto;
    if (!(p && p.uploadId && !p.uploading && !p.zipping && !p.error)) return false;
    if (CS.spec) {
      if (CS.spec.uploading || CS.spec.error || CS.spec.parsing) return false;
      if (CS.spec.parse && (CS.spec.parse.loading || CS.spec.parse.error)) return false;
    }
    return true;
  }
  function startDisabledTitle() {
    if (CS.busy) return '正在校验…';
    if (CS.mode === 'spec') {
      var s = CS.spec;
      if (!s) return '请先选择规范文件';
      if (s.uploading) return '规范文件上传中…';
      if (s.error) return '规范文件上传失败，请重试或更换';
      if (s.parsing) return '规范条款解析中…';
      if (s.parse && s.parse.error) return '规范解析失败，请更换文件或重试';
      return '';
    }
    var p = CS.proto;
    if (!p) return '请先选择原型文件或文件夹';
    if (p.zipping) return '正在打包文件夹…';
    if (p.uploading) return '原型文件上传中…';
    if (p.error || !p.uploadId) return '原型文件尚未上传成功，请重试或更换';
    if (CS.spec && CS.spec.uploading) return '规范文件上传中…';
    if (CS.spec && CS.spec.error) return '规范文件上传失败，请重试或移除';
    if (CS.spec && CS.spec.parsing) return '规范条款解析中…';
    if (CS.spec && CS.spec.parse && CS.spec.parse.loading) return '规范条款解析中…';
    if (CS.spec && CS.spec.parse && CS.spec.parse.error) return '规范解析失败，请更换或移除';
    return '';
  }
  function progText(kind) {
    var p = kind === 'proto' ? CS.proto : CS.spec;
    if (!p) return '';
    var base = p.meta || fmtSize(p.size);
    if (p.zipping) return base + ' · 打包文件夹 ' + (p.zipDone || 0) + '/' + (p.zipTotal || 0) + '（已读 ' + fmtSize(p.zipBytes || 0) + '）';
    if (p.uploading) return base + ' · 上传中 ' + Math.round((p.progress || 0) * 100) + '%';
    if (kind === 'spec' && p.parsing) return base + ' · 解析条款中…';
    if (p.error) return base + ' · 上传失败';
    if (kind === 'spec' && p.parse && p.parse.error) return base + ' · 解析失败';
    if (kind === 'spec' && p.parsed) return base + ' · ' + specParsedText(p.parsed);
    if (!p.uploadId) return base + ' · 需重新上传';
    return base + ' · 已上传';
  }
  function updateProgEl(kind) {
    var el = document.getElementById(kind === 'proto' ? 'ckProtoProg' : 'ckSpecProg');
    if (el) el.textContent = progText(kind);
  }
  function specParsedText(pr) {
    var c = (pr && pr.counts) || {};
    var total = numOr(c.total, arr(pr && pr.clauses).length);
    var q = c.quantifiable, m = c.manual;
    var hasQM = q != null || m != null;
    var aiUsed = pr && pr.ai && pr.ai.used;
    if (EN()) {
      return (aiUsed ? 'AI extraction' : 'Rule extraction') + ' ' + total + ' clause' + (Number(total) === 1 ? '' : 's')
        + (hasQM ? ' (quantifiable ' + numOr(q, '—') + ' / manual review ' + numOr(m, '—') + ')' : '');
    }
    var extra = hasQM ? '（可量化 ' + numOr(q, '—') + ' / 人工核对 ' + numOr(m, '—') + '）' : '';
    return (aiUsed ? 'AI 抽取' : '规则抽取') + ' ' + total + ' 条' + extra;
  }

  // ---------- 选择 / 上传 ----------
  var _pickLock = 0;
  function openPicker(sel) {
    var now = Date.now();
    if (now - _pickLock < 800) return;
    _pickLock = now;
    window.__pickKind = sel === '#ckProtoDir' ? 'proto-dir' : (sel === '#ckSpecFile' ? 'spec' : 'proto');
    var inp = $(sel); if (inp) inp.click();
  }
  function pickProtoFile(f) {
    if (!f || CS.busy) return;
    var ext = extOf(f.name);
    if (['rp', 'zip', 'html', 'htm'].indexOf(ext) < 0) { CS.error = errObj('E_BAD_TYPE', '原型文件仅支持 .rp / .zip / .html / .htm', L('当前选择：', 'Selected: ') + f.name); render(); return; }
    var limit = ext === 'rp' ? LIMITS.rp : ext === 'zip' ? LIMITS.zip : LIMITS.html;
    if (f.size > limit) { CS.error = errObj('E_TOO_LARGE', L('文件超过大小上限：' + fmtSize(f.size), 'File exceeds the size limit: ' + fmtSize(f.size)), L('上限 ' + fmtSize(limit) + '（.rp 100MB / .zip 200MB / .html 50MB），请压缩或拆分后重试。', 'Limit ' + fmtSize(limit) + ' (.rp 100MB / .zip 200MB / .html 50MB). Compress or split the file and try again.')); render(); return; }
    CS.error = null; CS.aiNotice = null; CS.preview = null;
    startProtoUpload({ blob: f, name: f.name, shape: 'file', meta: kindLabel(ext === 'rp' ? 'rp' : ext === 'zip' ? 'html-zip' : 'html-single') + ' · ' + fmtSize(f.size) });
  }
  function pickProtoDir(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (CS.busy) return;
    if (!files.length) { CS.error = errObj('E_EMPTY_FOLDER', L('这个文件夹是空的，或者只有系统忽略文件（如 .DS_Store）', 'This folder is empty or contains only system files (such as .DS_Store)'), L('请换一个有 .rp / .html / .htm 文件的文件夹重试。', 'Choose a folder containing .rp / .html / .htm files and try again.')); render(); return; }
    var folderName = '', entries = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var rel = String(f.webkitRelativePath || f.name || '').replace(/\\/g, '/');
      var parts = rel.split('/').filter(Boolean);
      if (parts.length > 1) { if (!folderName) folderName = parts[0]; parts.shift(); }
      var p = parts.join('/');
      if (!p || isJunkPath(p)) continue;
      entries.push({ path: p, file: f });
    }
    if (!entries.length) { CS.error = errObj('E_EMPTY_FOLDER', L('这个文件夹里没有可用文件（只包含系统忽略文件或空目录）', 'This folder has no usable files (it contains only system files or empty directories)'), L('请换一个有 .rp / .html / .htm 文件的文件夹重试。', 'Choose a folder containing .rp / .html / .htm files and try again.')); render(); return; }
    if (!folderName) folderName = '原型文件夹';
    startFolderZip(entries, folderName);
  }
  function checkFolderEntries(entries) {
    if (!entries.length) return errObj('E_EMPTY_FOLDER', '文件夹是空的，或只包含被忽略的系统文件（如 .DS_Store）');
    if (entries.length > LIMITS.maxFiles) return errObj('E_ZIP_TOO_MANY', L('文件夹内文件过多（' + entries.length + ' 个，上限 ' + LIMITS.maxFiles + '）', 'Too many files in the folder (' + entries.length + '; limit ' + LIMITS.maxFiles + ')'), '请排除无关目录后重试');
    var total = 0;
    for (var i = 0; i < entries.length; i++) {
      total += (entries[i].file && entries[i].file.size) || 0;
      if (total > LIMITS.folder) return errObj('E_ZIP_TOO_BIG', L('文件夹合计大小超过上限 ' + fmtSize(LIMITS.folder), 'Folder total size exceeds the limit of ' + fmtSize(LIMITS.folder)), '请排除无关文件后重试');
    }
    return null;
  }
  function safeZipName(folderName) {
    var s = String(folderName || '原型文件夹').replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 100) || '原型文件夹';
    return /\.zip$/i.test(s) ? s : s + '.zip';
  }
  function startProtoUpload(src) {
    if (CS.proto && CS.proto.xhr) { try { CS.proto.xhr.abort(); } catch (e) {} }
    var seq = ++CS.protoSeq;
    var p = CS.proto = { seq: seq, blob: src.blob, name: src.name, shape: src.shape || 'file', meta: src.meta || fmtSize(src.blob.size), size: src.blob.size, uploadId: null, uploading: true, zipping: false, progress: 0, error: null, xhr: null };
    CS.preview = null;
    render();
    uploadProtoBlob(p);
  }
  async function uploadProtoBlob(p) {
    p.uploading = true; p.progress = 0; p.error = null;
    updateProgEl('proto');
    try {
      var r = await uploadBytes(p.blob, 'prototype', p.name, p.shape,
        function (loaded, total) { if (p.seq !== CS.protoSeq || CS.proto !== p) return; p.progress = total ? loaded / total : 0; updateProgEl('proto'); },
        function (xhr) { p.xhr = xhr; });
      if (p.seq !== CS.protoSeq || CS.proto !== p) return;
      p.uploadId = r.uploadId; p.uploading = false; p.progress = 1; p.xhr = null;
      if (CS.step === 'prepare') render();
    } catch (e) {
      if (p.seq !== CS.protoSeq || CS.proto !== p) return;
      p.uploading = false; p.xhr = null; p.error = e;
      if (CS.step === 'prepare') render();
    }
  }
  function retryProto() {
    var p = CS.proto;
    if (!p || !p.blob || p.uploading || p.zipping) return;
    CS.error = null; p.error = null; p.uploadId = null;
    uploadProtoBlob(p);
    render();
  }
  function clearProto() {
    if (CS.proto && CS.proto.xhr) { try { CS.proto.xhr.abort(); } catch (e) {} }
    CS.protoSeq++; CS.proto = null; CS.preview = null; CS.error = null; CS.aiNotice = null; render();
  }
  function startFolderZip(entries, folderName) {
    CS.error = null; CS.aiNotice = null; CS.preview = null;
    var bad = checkFolderEntries(entries);
    if (bad) { CS.error = bad; render(); return; }
    if (!window.CKZip) { CS.error = errObj('E_ZIP', '缺少 checkup-zip.js，无法打包文件夹'); render(); return; }
    if (CS.proto && CS.proto.xhr) { try { CS.proto.xhr.abort(); } catch (e) {} }
    var total = 0;
    entries.forEach(function (en) { total += (en.file && en.file.size) || 0; });
    var seq = ++CS.protoSeq;
    var p = CS.proto = {
      seq: seq, blob: null, name: safeZipName(folderName), shape: 'folder-zip', meta: '文件夹 · ' + entries.length + ' 个文件',
      size: total, uploadId: null, uploading: true, zipping: true, progress: 0, zipDone: 0, zipTotal: entries.length, zipBytes: 0, error: null, xhr: null
    };
    render();
    window.CKZip.build(entries, function (pr) {
      if (p.seq !== CS.protoSeq || CS.proto !== p) return;
      p.zipDone = pr.done; p.zipTotal = pr.total; p.zipBytes = pr.bytes;
      updateProgEl('proto');
    }).then(function (blob) {
      if (p.seq !== CS.protoSeq || CS.proto !== p) return;
      p.zipping = false; p.blob = blob; p.size = blob.size;
      uploadProtoBlob(p);
    }).catch(function (e) {
      if (p.seq !== CS.protoSeq || CS.proto !== p) return;
      p.zipping = false; p.uploading = false;
      p.error = errObj('E_ZIP', L('文件夹打包失败：' + ((e && e.message) || e), 'Failed to package the folder: ' + ((e && e.message) || e)), '');
      if (CS.step === 'prepare') render();
    });
  }
  function pickSpecFile(f) {
    if (!f || CS.busy) return;
    var ext = extOf(f.name);
    if (['html','htm','rp','zip','docx','pdf','md','txt','json'].indexOf(ext) < 0) { CS.error = errObj('E_BAD_TYPE', '规范文件仅支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json', L('当前选择：', 'Selected: ') + f.name); render(); return; }
    var sl = specLimitFor(f.name);
    if (f.size > sl) { CS.error = errObj('E_TOO_LARGE', L('规范文件超过大小上限：' + fmtSize(f.size), 'Spec file exceeds the size limit: ' + fmtSize(f.size)), L('该类型上限 ' + fmtSize(sl) + '（.md/.txt/.json 10MB · .docx 50MB · .pdf 100MB · .html/.htm 50MB · .rp 100MB · .zip 200MB）', 'Limit for this type: ' + fmtSize(sl) + ' (.md/.txt/.json 10MB · .docx 50MB · .pdf 100MB · .html/.htm 50MB · .rp 100MB · .zip 200MB)')); render(); return; }
    CS.error = null; CS.aiNotice = null; CS.preview = null;
    startSpecUpload(f);
  }
  function startSpecUpload(file) {
    if (CS.spec && CS.spec.xhr) { try { CS.spec.xhr.abort(); } catch (e) {} }
    var seq = ++CS.specSeq;
    var s = CS.spec = { seq: seq, name: file.name, blob: file, meta: fmtSize(file.size), size: file.size, uploadId: null, uploading: true, parsing: false, progress: 0, parsed: null, parse: { loading: false, error: null }, error: null, xhr: null };
    CS.preview = null;
    render();
    uploadSpecBlob(s);
  }
  async function uploadSpecBlob(s) {
    s.uploading = true; s.progress = 0; s.error = null; s.parsed = null; s.parse = { loading: false, error: null }; s.uploadId = null;
    updateProgEl('spec');
    try {
      var r = await uploadBytes(s.blob, 'spec', s.name, 'file',
        function (loaded, total) { if (s.seq !== CS.specSeq || CS.spec !== s) return; s.progress = total ? loaded / total : 0; updateProgEl('spec'); },
        function (xhr) { s.xhr = xhr; });
      if (s.seq !== CS.specSeq || CS.spec !== s) return;
      s.uploadId = r.uploadId; s.uploading = false; s.progress = 1; s.xhr = null;
      s.parsing = true;
      if (CS.step === 'prepare') render();
      try {
        var pr = await capi('/api/checkup/spec/parse', { method: 'POST', body: { uploadId: s.uploadId, ai: { specEnhance: false } } });
        if (s.seq !== CS.specSeq || CS.spec !== s) return;
        s.parsed = pr; s.parsing = false; s.parse = { loading: false, error: null };
      } catch (e2) {
        if (s.seq !== CS.specSeq || CS.spec !== s) return;
        s.parsing = false; s.parse = { loading: false, error: friendlyErr(e2, L('规范解析失败，可点「重试解析」', 'Failed to parse the spec; click “Retry parsing”')) };
        if (e2.code === 'E_NOT_FOUND' || e2.status === 404) s.uploadId = null;
      }
      if (CS.step === 'prepare') render();
    } catch (e) {
      if (s.seq !== CS.specSeq || CS.spec !== s) return;
      s.uploading = false; s.xhr = null; s.error = friendlyErr(e, L('规范文件上传失败', 'Spec file upload failed'));
      if (CS.step === 'prepare') render();
    }
  }
  function retrySpec() {
    var s = CS.spec;
    if (!s || !s.blob || s.uploading) return;
    CS.error = null;
    uploadSpecBlob(s);
    render();
  }
  function retrySpecParse() {
    var s = CS.spec;
    if (!s || !s.uploadId || s.uploading || s.parsing) return;
    s.parsing = true; s.parse = { loading: false, error: null };
    if (CS.step === 'prepare') render();
    (async function () {
      try {
        var pr = await capi('/api/checkup/spec/parse', { method: 'POST', body: { uploadId: s.uploadId, ai: { specEnhance: false } } });
        if (CS.spec !== s) return;
        s.parsed = pr; s.parsing = false; s.parse = { loading: false, error: null };
      } catch (e2) {
        if (CS.spec !== s) return;
        s.parsing = false; s.parse = { loading: false, error: friendlyErr(e2, L('规范解析失败', 'Failed to parse the spec')) };
        if (e2 && (e2.code === 'E_NOT_FOUND' || e2.status === 404)) s.uploadId = null;
      }
      if (CS.step === 'prepare') render();
    })();
  }
  function clearSpec() {
    if (CS.spec && CS.spec.xhr) { try { CS.spec.xhr.abort(); } catch (e) {} }
    CS.specSeq++; CS.spec = null; CS.preview = null; CS.error = null; CS.aiNotice = null; render();
  }
  function ensureUploads() {
    if (CS.mode === 'spec') {
      if (CS.spec && CS.spec.blob && !CS.spec.uploadId && !CS.spec.uploading) retrySpec();
    } else {
      if (CS.proto && CS.proto.blob && !CS.proto.uploadId && !CS.proto.uploading && !CS.proto.zipping) retryProto();
      if (CS.spec && CS.spec.blob && !CS.spec.uploadId && !CS.spec.uploading) retrySpec();
    }
  }

  // ---------- 文件夹拖入 ----------
  function entryFile(ent) {
    return new Promise(function (resolve) {
      try { ent.file(function (f) { resolve(f); }, function () { resolve(null); }); } catch (e) { resolve(null); }
    });
  }
  function readAllEntries(dirEntry) {
    return new Promise(function (resolve) {
      var out = [], reader;
      try { reader = dirEntry.createReader(); } catch (e) { resolve(out); return; }
      (function next() {
        try {
          reader.readEntries(function (batch) {
            if (!batch || !batch.length) { resolve(out); return; }
            for (var i = 0; i < batch.length; i++) out.push(batch[i]);
            if (out.length > LIMITS.maxFiles + 200) { resolve(out); return; }
            next();
          }, function () { resolve(out); });
        } catch (e) { resolve(out); }
      })();
    });
  }
  async function walkDir(dirEntry, out, basePath, depth) {
    if (depth > LIMITS.maxDepth || out.length > LIMITS.maxFiles + 100) return;
    var ents = await readAllEntries(dirEntry);
    for (var i = 0; i < ents.length; i++) {
      var ent = ents[i];
      var p = basePath ? basePath + '/' + ent.name : ent.name;
      if (ent.isDirectory) {
        if (ent.name === '__MACOSX' || ent.name === '.git') continue;
        await walkDir(ent, out, p, depth + 1);
      } else if (ent.isFile) {
        if (isJunkPath(p)) continue;
        var f = await entryFile(ent);
        if (f) out.push({ path: p, file: f });
      }
      if (out.length > LIMITS.maxFiles + 100) return;
    }
  }
  async function handleDropData(dt, zone) {
    if (!dt || CS.busy) return;
    var items = dt.items ? Array.prototype.slice.call(dt.items) : [];
    var entries = [];
    for (var i = 0; i < items.length; i++) {
      var ent = null;
      try { ent = items[i].webkitGetAsEntry ? items[i].webkitGetAsEntry() : null; } catch (e) { ent = null; }
      if (ent) entries.push(ent);
    }
    var plain = dt.files ? Array.prototype.slice.call(dt.files) : [];
    if (zone === 'spec') {
      if (entries.length === 1 && entries[0].isFile) { var f = await entryFile(entries[0]); if (f) pickSpecFile(f); return; }
      if (!entries.length && plain.length) { pickSpecFile(plain[0]); return; }
      if (plain.length === 1) { pickSpecFile(plain[0]); return; }
      CS.error = errObj('E_BAD_TYPE', L('规范文件一次只能拖入一个文件', 'Drop only one spec file at a time'), '支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json'); render(); return;
    }
    if (!entries.length) {
      if (plain.length === 1) { pickProtoFile(plain[0]); return; }
      if (plain.length > 1) {
        var list = [];
        plain.forEach(function (ff) { var p = String(ff.webkitRelativePath || ff.name || '').replace(/\\/g, '/'); if (!isJunkPath(p)) list.push({ path: p, file: ff }); });
        startFolderZip(list, '原型文件夹');
        return;
      }
      return;
    }
    if (entries.length === 1 && entries[0].isFile) { var f2 = await entryFile(entries[0]); if (f2) pickProtoFile(f2); return; }
    var out = [], dirCount = 0, baseFolder = '';
    var singleDir = entries.length === 1 && entries[0].isDirectory;
    for (var j = 0; j < entries.length; j++) {
      var en = entries[j];
      if (en.isDirectory) {
        dirCount++;
        if (singleDir) { baseFolder = en.name; await walkDir(en, out, '', 0); }
        else await walkDir(en, out, en.name, 0);
      } else if (en.isFile) {
        var ff2 = await entryFile(en);
        if (ff2 && !isJunkPath(ff2.name)) out.push({ path: ff2.name, file: ff2 });
      }
      if (out.length > LIMITS.maxFiles + 100) break;
    }
    var zname = singleDir ? baseFolder : '原型文件夹';
    if (!out.length) { CS.error = errObj('E_EMPTY_FOLDER', '文件夹是空的，或只包含被忽略的系统文件（如 .DS_Store）'); render(); return; }
    startFolderZip(out, zname);
  }
  function onDragOver(ev) {
    var root = document.getElementById('checkupView');
    if (!root || root.hidden) return;
    ev.preventDefault();
    if (CS.step !== 'prepare') return;
    var z = ev.target && ev.target.closest ? ev.target.closest('.ck-drop, .ck-file[data-drop]') : null;
    if (z) { try { ev.dataTransfer.dropEffect = 'copy'; } catch (e) {} z.classList.add('drag'); }
  }
  function onDragLeave(ev) {
    var z = ev.target && ev.target.closest ? ev.target.closest('.ck-drop, .ck-file[data-drop]') : null;
    if (z && !(ev.relatedTarget && z.contains(ev.relatedTarget))) z.classList.remove('drag');
  }
  function onDrop(ev) {
    var root = document.getElementById('checkupView');
    if (!root || root.hidden) return;
    ev.preventDefault();
    var rootEls = root.querySelectorAll('.ck-drop.drag, .ck-file.drag');
    for (var i = 0; i < rootEls.length; i++) rootEls[i].classList.remove('drag');
    if (CS.step !== 'prepare' || CS.busy) return;
    var z = ev.target && ev.target.closest ? ev.target.closest('.ck-drop, .ck-file[data-drop]') : null;
    if (!z) return;
    handleDropData(ev.dataTransfer, z.dataset.drop);
  }

  // ---------- 校验与启动 ----------
  function markUploadsExpired() {
    if (CS.proto && !CS.proto.uploading) { CS.proto.uploadId = null; }
    if (CS.spec && !CS.spec.uploading) { CS.spec.uploadId = null; }
  }
  function applyAiPreview(ai) {
    if (!ai || typeof ai !== 'object') return;
    var changed = [];
    if (ai.semantic === 'ready' || ai.semantic === 'no-model') {
      if (ai.semantic === 'no-model' && CS.opts.aiSemantic && CS.mode === 'checkup') { CS.opts.aiSemantic = false; changed.push('AI 语义检查'); }
      CS.aiModels = CS.aiModels || {}; CS.aiModels.semantic = ai.semantic;
    }
    if (ai.specEnhance === 'ready' || ai.specEnhance === 'no-model') {
      if (ai.specEnhance === 'no-model' && CS.opts.aiSpecEnhance) { CS.opts.aiSpecEnhance = false; changed.push('AI 规范增强'); }
      CS.aiModels = CS.aiModels || {}; CS.aiModels.specEnhance = ai.specEnhance;
    }
    if (changed.length) CS.aiNotice = '未配置模型，已自动关闭：' + changed.join('、') + '（改用离线规则模式）。';
  }
  async function validateAndPreview() {
    if (!canStart()) return;
    CS.busy = true; CS.error = null; CS.aiNotice = null; render();
    try {
      var body = CS.mode === 'checkup'
        ? { prototypeUploadId: CS.proto.uploadId, specUploadId: (CS.spec && CS.spec.uploadId) || undefined, mode: 'checkup' }
        : { prototypeUploadId: CS.spec.uploadId, mode: 'spec' };
      var r = await capi('/api/checkup/validate', { method: 'POST', body: body });
      CS.preview = r.preview || {};
      CS.aiScope = r.aiScope || (r.preview && r.preview.aiScope) || null;
      applyAiPreview(CS.preview.ai);
      CS.step = 'preview';
    } catch (e) {
      if (e.code === 'E_NOT_FOUND' || e.status === 404) { markUploadsExpired(); e = errObj(e.code || 'E_NOT_FOUND', '上传已过期，请重新上传文件后再开始', e.hint || '服务可能重启过，临时上传已失效。'); }
      if (e.code === 'E_NO_MODEL') {
        CS.aiModels = { semantic: 'no-model', specEnhance: 'no-model' };
        var turned = [];
        if (CS.opts.aiSemantic) { CS.opts.aiSemantic = false; turned.push('AI 语义检查'); }
        if (CS.opts.aiSpecEnhance) { CS.opts.aiSpecEnhance = false; turned.push('AI 规范增强'); }
        e = errObj('E_NO_MODEL', e.message || '未配置模型', (e.hint ? e.hint + '；' : '') + (turned.length ? '已自动关闭：' + turned.join('、') + '，可重新点击开始。' : '请先在设置里配置模型，或保持 AI 开关关闭。'));
      }
      CS.error = e;
    }
    CS.busy = false;
    render();
  }
  function aiPreviewText() {
    var out = [];
    var sem = CS.aiModels && CS.aiModels.semantic, spe = CS.aiModels && CS.aiModels.specEnhance;
    var yes = L('将开启', 'on'), off = L('不开启', 'off'), nomodel = L('未配置模型，已关闭', 'no model configured, off'), none = L('不调用模型', 'No model calls');
    if (CS.mode === 'checkup') out.push(L('AI 语义检查：', 'AI semantic check: ') + (CS.opts.aiSemantic && !aiBlocked('semantic') ? yes : (sem === 'no-model' ? nomodel : off)));
    if (aiApplies('specEnhance')) out.push(L('AI 规范增强：', 'AI spec enhancement: ') + (CS.opts.aiSpecEnhance && !aiBlocked('specEnhance') ? yes : (spe === 'no-model' ? nomodel : off)));
    return out.length ? out.join(L('；', '; ')) : none;
  }
  function previewHtml() {
    var pv = CS.preview || {};
    var isSpec = CS.mode === 'spec';
    var rows = [];
    var proto = pv.prototype || {};
    var spec = pv.spec || {};
    if (isSpec) {
      var src = (spec.format || spec.clauseCount != null || spec.fileName) ? spec : proto;
      rows.push([L('文件', 'File'), esc(src.fileName || src.name || (CS.spec && CS.spec.name) || '—')]);
      var fmt = String(src.format || extOf((CS.spec && CS.spec.name) || '') || '').toUpperCase();
      if (fmt) rows.push([L('格式', 'Format'), esc(fmt)]);
      var cTotal = src.clauseCount != null ? num(src.clauseCount) : (src.counts && src.counts.total);
      if (cTotal != null) rows.push([L('规范条款', 'Spec clauses'), esc(cTotal + L(' 条', ' clauses') + (src.quantifiable != null || src.manual != null ? L('（可量化 ', ' (quantifiable ') + numOr(src.quantifiable, '—') + L(' / 人工核对 ', ' / manual ') + numOr(src.manual, '—') + L('）', ')') : ''))]);
    } else {
      rows.push([L('原型文件', 'Prototype file'), esc(proto.fileName || (CS.proto && CS.proto.name) || '—')]);
      rows.push([L('输入类型', 'Input type'), esc(kindLabel(proto.kind, proto.detected, proto.axureVersion))]);
      if (proto.pageCount != null || proto.widgetCount != null) rows.push([L('规模', 'Scale'), esc(numOr(proto.pageCount, '—') + L(' 个页面 · ', ' pages · ') + numOr(proto.widgetCount, '—') + L(' 个元件', ' widgets'))]);
      if (spec && (spec.fileName || spec.clauseCount != null)) {
        rows.push([L('规范文件', 'Spec file'), esc((spec.fileName || '') + (spec.format ? ' · ' + String(spec.format).toUpperCase() : '') + (spec.clauseCount != null ? ' · ' + num(spec.clauseCount) + L(' 条', ' clauses') + (spec.quantifiable != null ? L('（可量化 ', ' (quantifiable ') + num(spec.quantifiable) + L(' / 人工 ', ' / manual ') + numOr(spec.manual, '—') + L('）', ')') : '') : ''))]);
      } else {
        rows.push([L('规范文件', 'Spec file'), '<span class="ck-muted">' + L('未上传（不做规范比对）', 'Not uploaded (no spec comparison)') + '</span>']);
      }
    }
    rows.push([L('AI 选项', 'AI options'), esc(aiPreviewText())]);
    var html = '<div class="ck-wrap" data-no-i18n><div class="ck-card"><div class="ck-title">' + (isSpec ? L('确认提炼内容', 'Confirm extraction') : L('确认检查内容', 'Confirm check')) + '</div><div class="ck-kv">'
      + rows.map(function (r) { return '<div class="k">' + esc(r[0]) + '</div><div class="v">' + r[1] + '</div>'; }).join('') + '</div>';
    var warns = isSpec ? arr(spec.parseWarnings) : [].concat(arr(proto.parseWarnings), arr(spec.parseWarnings));
    if (warns.length) html += '<div class="ck-subtitle">' + L('解析告警', 'Parse warnings') + '</div><div class="ck-alert warn"><div><ul>' + warns.map(function (w) { return '<li>' + esc(warnText(w)) + '</li>'; }).join('') + '</ul></div></div>';
    var lims = isSpec ? arr(spec.limits) : [].concat(arr(proto.limits), arr(spec.limits));
    if (lims.length) html += '<div class="ck-subtitle">' + L('解析限制', 'Parse limits') + '</div><div class="ck-alert warn"><div><ul>' + lims.map(function (w) { return '<li>' + esc(warnText(w)) + '</li>'; }).join('') + '</ul></div></div>';
    var skips = isSpec ? [].concat(arr(spec.willSkipRules), arr(pv.willSkipRules)) : [].concat(arr(proto.willSkipRules), arr(pv.willSkipRules), arr(spec.willSkipRules));
    if (skips.length) html += '<div class="ck-subtitle">' + L('将不执行的规则', 'Rules that will be skipped') + '</div><div class="ck-alert info"><div>' + skips.map(function (w) {
      if (typeof w === 'string') return esc(w);
      return esc((w.ruleId || w.id || w.rule || '') + L('（', ' (') + reasonLabel(w.reason || w.code) + L('）', ')'));
    }).join(L('、', ', ')) + '</div></div>';
    html += '</div>';
    if (CS.aiNotice) html += '<div class="ck-alert warn"><div>' + esc(CS.aiNotice) + '</div></div>';
    html += errorAlertHtml();
    html += '<div class="ck-row end"><button class="ck-btn" data-act="back-prepare">' + L('返回修改', 'Back to edit') + '</button><button class="ck-btn pri" data-act="confirm-start"' + (CS.busy ? ' disabled' : '') + '>' + (CS.busy ? L('正在启动…', 'Starting…') : (isSpec ? L('确认并开始提炼', 'Confirm and extract') : L('确认并开始检查', 'Confirm and start'))) + '</button></div></div>';
    return html;
  }
  async function doStart() {
    if (CS.busy) return;
    var inProtoId = CS.mode === 'checkup' ? (CS.proto && CS.proto.uploadId) : (CS.spec && CS.spec.uploadId);
    if (!inProtoId) { CS.error = errObj('E_UPLOAD', '上传已过期，请重新选择文件后再开始'); CS.step = 'prepare'; render(); return; }
    if (CS.mode === 'checkup' && CS.opts.aiSemantic && aiBlocked('semantic')) { CS.error = errObj('E_NO_MODEL', '未配置模型：请先在设置里配置模型，或关闭 AI 语义检查使用离线规则模式'); render(); return; }
    if (aiApplies('specEnhance') && CS.opts.aiSpecEnhance && aiBlocked('specEnhance')) { CS.error = errObj('E_NO_MODEL', '未配置模型：请先在设置里配置模型，或关闭 AI 规范增强使用离线模式'); render(); return; }
    var jobId = 'chk_' + randHex(10);
    var fmts = formatsList();
    var body = {
      jobId: jobId, mode: CS.mode,
      prototypeUploadId: CS.mode === 'checkup' ? CS.proto.uploadId : CS.spec.uploadId,
      specUploadId: (CS.mode === 'checkup' && CS.spec && CS.spec.uploadId) || null,
      ai: { semantic: CS.mode === 'checkup' && !!CS.opts.aiSemantic && !aiBlocked('semantic'), specEnhance: aiApplies('specEnhance') && !!CS.opts.aiSpecEnhance && !aiBlocked('specEnhance') },
      formats: fmts,
      specDoc: CS.mode === 'spec' && fmts.some(function (f) { return f === 'docx' || f === 'pdf'; })
    };
    CS.busy = true; CS.error = null; render();
    try {
      var r = await capi('/api/checkup/start', { method: 'POST', body: body });
      CS.jobId = r.id || jobId;
      CS.dirName = r.dirName || '';
      var stages = arr(r.stages).filter(Boolean).map(function (s) {
        if (typeof s === 'string') return { key: s, label: s, status: 'pending' };
        return { key: s.key || s.label || '', label: s.label || s.key || '', status: s.status || 'pending' };
      });
      if (!stages.length) stages = defaultStages();
      CS.running = { stages: stages, detail: '', elapsedMs: 0, canceled: false, failed: false, error: '', canceling: false };
      CS.step = 'running'; CS.cancelRequested = false; CS.pollErrors = 0;
      if (CS.proto) CS.proto.uploadId = null;
      if (CS.spec) CS.spec.uploadId = null;
      CS.busy = false;
      render();
      startPolling();
    } catch (e) {
      CS.busy = false;
      if (e.code === 'E_NO_MODEL') {
        CS.aiModels = { semantic: 'no-model', specEnhance: 'no-model' };
        var turned = [];
        if (CS.opts.aiSemantic) { CS.opts.aiSemantic = false; turned.push(L('AI 语义检查', 'AI semantic check')); }
        if (CS.opts.aiSpecEnhance) { CS.opts.aiSpecEnhance = false; turned.push(L('AI 规范增强', 'AI spec enhance')); }
        e = errObj('E_NO_MODEL', e.message || L('未配置模型', 'No model configured'), (e.hint ? e.hint + L('；', '; ') : '') + (turned.length ? L('已自动关闭 ', 'Turned off automatically: ') + turned.join(L('、', ', ')) + L('；请返回修改后重新开始。', '; go back and adjust, then start again.') : L('请先配置模型或关闭 AI 选项。', 'Configure a model first or turn the AI options off.')));
      }
      CS.error = friendlyErr(e, L('开始检查失败', 'Failed to start the checkup'));
      render();
    }
  }
  function defaultStages() {
    var defs = CS.mode === 'spec'
      ? [['read', '读取规范文件'], ['parse', '解析规范'], ['tokens', '统计设计 Token'], ['draft', '生成规范文档'], ['report', '生成产物']]
      : [['read', '读取原型文件'], ['parse', '解析原型'], ['spec', '解析规范条款'], ['rules', '执行通用体检规则'], ['ai', 'AI 语义检查'], ['compare', '规范符合性比对'], ['report', '生成报告']];
    return defs.map(function (d) { return { key: d[0], label: d[1], status: 'pending' }; });
  }

  // ---------- 运行与轮询 ----------
  function stopPolling() {
    CS.pollStopped = true;
    if (CS.pollTimer) { clearTimeout(CS.pollTimer); CS.pollTimer = null; }
  }
  function startPolling() {
    stopPolling();
    CS.pollStopped = false;
    pollOnce();
  }
  function schedulePoll() {
    if (CS.pollStopped) return;
    CS.pollTimer = setTimeout(pollOnce, document.hidden ? 2000 : 1000);
  }
  function skipReason(key, label) {
    var k = String(key || '') + ' ' + String(label || '');
    if (/spec|规范|compare/i.test(k)) return '未上传规范';
    if (/ai|semantic|语义/i.test(k)) return '未开启 AI 语义检查';
    return '';
  }
  function stagesHtml() {
    var r = CS.running || {};
    var list = arr(r.stages);
    if (!list.length) return '<li class="current"><span class="ck-st-ico"></span><span class="ck-st-label">等待进度…</span><span class="ck-st-state">进行中</span></li>';
    var icons = { done: '✓', failed: '✕', skipped: '–', current: '', pending: '' };
    var texts = { done: '完成', failed: '失败', skipped: '已跳过', current: '进行中', pending: '等待' };
    return list.map(function (s) {
      var st = s.status || 'pending';
      var note = st === 'skipped' ? (skipReason(s.key, s.label) || '已跳过') : (texts[st] || st);
      return '<li class="' + esc(st) + '"><span class="ck-st-ico">' + (icons[st] || '') + '</span><span class="ck-st-label">' + esc(T(s.label || s.key || '')) + '</span><span class="ck-st-state">' + esc(note) + '</span></li>';
    }).join('');
  }
  function detailText() {
    var r = CS.running || {};
    if (r.canceled) return '已取消';
    if (r.failed) return T(r.error || '任务失败');
    if (r.detail) return T(r.detail);
    var cur = arr(r.stages).filter(function (s) { return s.status === 'current'; })[0];
    return cur ? T('正在' + (cur.label || cur.key || '处理') + '…') : T('等待进度…');
  }
  function runNote() {
    var r = CS.running || {};
    if (r.failed || r.canceled) return '';
    var notes = [];
    if (CS.mode === 'checkup' && !(CS.opts.aiSemantic && !aiBlocked('semantic'))) notes.push('AI 语义检查未开启（仅执行离线规则）');
    if (CS.mode === 'spec' || (CS.spec && CS.spec.uploadId)) { if (!(CS.opts.aiSpecEnhance && !aiBlocked('specEnhance'))) notes.push('AI 规范增强未开启（条款按规则抽取，正文按模板生成）'); }
    notes.push(L('检查在后台继续，可以切到其他页面；完成后可在左侧任务列表或「历史记录」打开结果', 'The check keeps running in the background; you can switch to other pages. When done, open the result from the task list on the left or “History”.'));
    return notes.join(' · ');
  }
  function runFootHtml() {
    var r = CS.running || {};
    if (r.failed || r.canceled) return '<button class="ck-btn" data-act="go-prepare">返回准备</button>';
    return '<button class="ck-btn danger" data-act="cancel-run"' + (r.canceling ? ' disabled' : '') + '>' + (r.canceling ? '正在取消…' : '取消检查') + '</button>';
  }
  function runningHtml() {
    var r = CS.running || { stages: [], detail: '', elapsedMs: 0 };
    var isSpec = CS.mode === 'spec';
    var title = r.failed ? '检查未完成' : r.canceled ? '已取消' : (isSpec ? '正在提炼设计规范' : '正在检查原型');
    return '<div class="ck-run">'
      + '<div class="ck-run-head"><h2>' + esc(title) + '</h2><div class="ck-el" id="ckRunEl">已用 ' + esc(fmtElapsed(r.elapsedMs)) + '</div></div>'
      + (r.failed ? '<div class="ck-alert err"><div>' + esc(r.error || '任务失败') + '</div></div>' : '')
      + (r.canceled ? '<div class="ck-alert info"><div>已取消：本次没有生成结果。返回准备步骤可重新开始（保留当前选项与已选文件）。</div></div>' : '')
      + '<div class="ck-card"><ul class="ck-stages" id="ckRunStages">' + stagesHtml() + '</ul></div>'
      + '<div class="ck-run-detail" id="ckRunDetail">' + esc(detailText()) + '</div>'
      + '<div class="ck-row between"><div class="ck-run-note">' + esc(runNote()) + '</div><div class="ck-row" id="ckRunFoot">' + runFootHtml() + '</div></div>'
      + '</div>';
  }
  function renderRunningParts() {
    if (CS.step !== 'running' || !CS.running) return;
    var ul = document.getElementById('ckRunStages'); if (ul) ul.innerHTML = stagesHtml();
    var el = document.getElementById('ckRunEl'); if (el) el.textContent = '已用 ' + fmtElapsed(CS.running.elapsedMs);
    var det = document.getElementById('ckRunDetail'); if (det) det.textContent = detailText();
    var foot = document.getElementById('ckRunFoot'); if (foot) foot.innerHTML = runFootHtml();
  }
  function applyProgress(p) {
    var r = CS.running; if (!r) return;
    if (Array.isArray(p.stages) && p.stages.length) {
      r.stages = p.stages.map(function (s) { return { key: s.key || '', label: s.label || s.key || '', status: s.status || 'pending' }; });
    } else if (p.step) {
      var idx = -1;
      for (var i = 0; i < r.stages.length; i++) { if (r.stages[i].key === p.step) { idx = i; break; } }
      if (idx >= 0) r.stages.forEach(function (s, j) { s.status = j < idx ? 'done' : j === idx ? 'current' : 'pending'; });
    }
    if (typeof p.detail === 'string') r.detail = p.detail;
    if (p.elapsedMs != null) r.elapsedMs = num(p.elapsedMs);
  }
  async function pollOnce() {
    if (CS.pollStopped || !CS.jobId || CS.step !== 'running') return;
    var id = CS.jobId;
    try {
      var p = await capi('/api/checkup/progress?id=' + encodeURIComponent(id));
      if (CS.pollStopped || id !== CS.jobId || CS.step !== 'running') return;
      CS.pollErrors = 0;
      applyProgress(p);
      var status = p.status || '';
      if (status === 'failed') { failRun(p.error || '任务失败'); return; }
      if (status === 'canceled' || p.canceled === true) { canceledRun(); return; }
      if (p.done === true || status === 'done') { finishRun(); return; }
      if (CS.running && CS.running.canceling) CS.running.detail = '';
      renderRunningParts();
      schedulePoll();
    } catch (e) {
      if (CS.pollStopped || id !== CS.jobId || CS.step !== 'running') return;
      if (e.status === 404 || e.code === 'E_NOT_FOUND') {
        stopPolling();
        if (CS.cancelRequested) { canceledRun(); return; }
        CS.running = null; CS.jobId = null; CS.preview = null;
        CS.error = errObj('E_NOT_FOUND', '任务已结束或服务重启，请重新检查', '当前任务已不在运行中，请返回准备步骤重新开始（保留已选文件）。');
        CS.step = 'prepare';
        render(); ensureUploads();
        return;
      }
      CS.pollErrors++;
      if (CS.pollErrors > 8) { failRun('无法获取任务进度：' + errText(e)); return; }
      schedulePoll();
    }
  }
  function failRun(msg) {
    stopPolling();
    var raw = String(msg || L('任务失败', 'Task failed'));
    var fe = friendlyErr({ message: raw }, L('检查没跑完', 'Checkup did not finish'));
    var out = errText(fe);
    if (EN() ? !/try|retry|again|next|go back/i.test(out) : !/请|下一步|重试|重新/.test(out)) out += L('。下一步：返回准备步骤，确认文件与输出目录后重新开始。', ' Next: go back to the prepare step, confirm the file and output folder, then start again.');
    if (CS.running) { CS.running.failed = true; CS.running.error = out; CS.running.canceling = false; }
    try { if (window.refreshCheckupTasks) window.refreshCheckupTasks(); } catch (e0) {}
    render();
    toast(L('检查没跑完：' + out + '。调整文件或选项后可点「重新检查」再试一次。', 'Checkup did not finish: ' + out + ' After adjusting the file or options, click “Run check again” to retry.'), true);
  }
  function canceledRun() {
    stopPolling();
    if (CS.running) { CS.running.canceled = true; CS.running.canceling = false; }
    try { if (window.refreshCheckupTasks) window.refreshCheckupTasks(); } catch (e0) {}
    render();
    toast(L('已取消这次检查；改好文件或选项后点「开始检查」重试。', 'The checkup was cancelled; adjust the file or options and click “Start checkup” to retry.'), false);
  }
  async function finishRun() {
    stopPolling();
    var id = CS.jobId, r = null, lastErr = null;
    for (var i = 0; i < 3; i++) {
      try { r = await capi('/api/checkup/result?id=' + encodeURIComponent(id)); break; }
      catch (e) {
        lastErr = e;
        if (e.status === 404 || e.code === 'E_NOT_FOUND') break;
        await sleep(450);
      }
    }
    if (id !== CS.jobId) return;
    if (!r) {
      CS.running = null; CS.jobId = null; CS.preview = null;
      CS.error = lastErr && (lastErr.status === 404 || lastErr.code === 'E_NOT_FOUND')
        ? errObj('E_NOT_FOUND', L('任务产物已不在，可能被清理', 'The task outputs are gone (possibly cleaned up)'), L('请返回准备步骤重新检查。', 'Go back to the prepare step and run the checkup again.'))
        : errObj((lastErr && lastErr.code) || 'E_RESULT', L('结果读取失败：' + errText(lastErr), 'Failed to read the result: ' + errText(lastErr)), '');
      CS.step = 'prepare';
      render(); ensureUploads();
      return;
    }
    applyResult(r, CS.mode);
  }
  async function cancelRun() {
    if (!CS.jobId || !CS.running || CS.running.canceled || CS.running.failed) return;
    CS.cancelRequested = true;
    CS.running.canceling = true;
    renderRunningParts();
    try { await capi('/api/checkup/cancel', { method: 'POST', body: { id: CS.jobId } }); }
    catch (e) {
      if (e.status === 404 || e.code === 'E_NOT_FOUND') { canceledRun(); return; }
      var fe = friendlyErr(e, L('取消没成功', 'Cancelling failed')); toast(L('取消没成功：' + errText(fe) + '。稍等两秒再点「取消」，或等它跑完自动出结果。', 'Cancelling failed: ' + errText(fe) + '. Wait a moment and click “Cancel” again, or let it finish and show the result automatically.'), true);
      if (CS.running) CS.running.canceling = false;
      renderRunningParts();
    }
  }
  function goPrepare(autoReupload) {
    stopPolling();
    CS.step = 'prepare'; CS.preview = null; CS.error = null; CS.busy = false; CS.aiNotice = null;
    CS.result = null; CS.view = null; CS.files = []; CS.activeIssueId = null; CS.running = null;
    CS.cancelRequested = false;
    try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
    try { if (window.refreshCheckupTasks) window.refreshCheckupTasks(); } catch (e0) {}
    render();
    if (autoReupload) ensureUploads();
  }
  function recheck() {
    CS.jobId = null; CS.dirName = ''; CS.running = null; CS.result = null; CS.view = null; CS.files = [];
    CS.activeIssueId = null; CS.detailTab = 'issue'; CS.docTab = 'specdoc'; CS.tokens = null; CS.tokensErr = null; CS.tokensLoading = false;
    // 重新检查：清空已选文件卡，未重新选择前开始按钮禁用；保留模式/AI/格式选项
    if (CS.proto && CS.proto.xhr) { try { CS.proto.xhr.abort(); } catch (e) {} }
    if (CS.spec && CS.spec.xhr) { try { CS.spec.xhr.abort(); } catch (e) {} }
    CS.protoSeq++; CS.proto = null;
    CS.specSeq++; CS.spec = null;
    goPrepare(false);
  }

  // ---------- 结果应用 ----------
  function applyResult(r, mode) {
    CS.result = r.checkup || null;
    CS.view = r.view || {};
    CS.files = Array.isArray(r.files) ? r.files : arr(CS.view.files);
    CS.dirName = r.dirName || CS.dirName || '';
    if (mode) CS.mode = mode;
    CS.step = 'result';
    // 刷新后能恢复到这次体检/规范的结果页，而不是落回普通任务/准备页
    try { if (CS.jobId) localStorage.setItem('cyrh.ckcur.v1', JSON.stringify({ id: CS.jobId, mode: CS.mode })); } catch (e) {}
    CS.detailTab = CS.mode === 'spec' ? 'specdoc' : 'issue';
    CS.docTab = 'specdoc';
    CS.filters = { q: '', severity: '', category: '', page: '', status: '', sort: 'sev' };
    CS.grouped = false; CS.collapsedGroups = {}; CS.specAllOpen = false;
    CS.tokens = null; CS.tokensErr = null; CS.tokensLoading = false;
    CS.running = null; CS.error = null; CS.preview = null; CS.busy = false; CS.aiNotice = null;
    CS.activeIssueId = firstIssueId();
    render();
    loadRules();
    notifyHistoryChanged();
    try { if (window.refreshCheckupTasks) window.refreshCheckupTasks(); } catch (e0) {}
  }
  function firstIssueId() {
    var list = arr(CS.view && CS.view.issues);
    if (!list.length) return null;
    var first = list[0]; return first.id || null;
  }
  function issueStatus(it) { return (it && it.status) || 'open'; }
  function pageKey(it) { var p = it && it.page; return p ? (p.id || p.name || '') : ''; }
  function pageLabel(it) { var p = it && it.page; return p ? (p.name || p.id || '') : (it && it.scope === 'project' ? '全局 / 项目' : '未分页'); }
  function countBy(list, key) {
    var out = {};
    list.forEach(function (it) { var k = (it && it[key] != null) ? String(it[key]) : 'unknown'; out[k] = (out[k] || 0) + 1; });
    return out;
  }
  function specItemIsManual(it) { var mm = it && it.meta && it.meta.manualReason; return !!it && (it.status === 'manual' || it.manualReason != null || mm != null || it.resolved === true || it.manual === true); }
  function specItemIsConflict(it) { return !!(it && (it.conflict === true || it.manualReason === 'conflict' || (it.meta && it.meta.manualReason === 'conflict'))); }
  function conflictNoteOf(it) { return (it && ((it.meta && it.meta.conflict) || it.conflictNote)) || ''; }
  function specMark(it) { var s = it && (it.issueStatus || it.status); return (s === 'confirmed' || s === 'false-positive' || s === 'ignored') ? s : 'open'; }
  function specManualResolved(it) { return !!(it && (it.resolved === true || specMark(it) !== 'open')); }
  function hasSpecCompare() { return !!(CS.view && CS.view.specCompare); }
  function fileExists(name) {
    if (!CS.files.length) return false;
    return CS.files.some(function (f) { var n = typeof f === 'string' ? f : (f && f.name); var ok = typeof f === 'string' ? true : (f && f.exists !== false); return n === name && ok; });
  }
  function artifactUrl(file) { return '/api/checkup/artifact?id=' + encodeURIComponent(CS.jobId || '') + '&file=' + encodeURIComponent(file); }
  function assetUrl(path, legacy) { return (legacy ? '/api/checkup/assets?id=' : '/api/checkup/asset?id=') + encodeURIComponent(CS.jobId || '') + '&path=' + encodeURIComponent(path); }

  async function loadRules() {
    if (CS.ruleMap || CS.rulesLoaded) return;
    try {
      var r = await capi('/api/checkup/rules');
      var m = {};
      arr(r.rules).forEach(function (x) { if (x && x.id) m[x.id] = x; });
      CS.ruleMap = m; CS.rulesLoaded = true;
      if (CS.step === 'result' && CS.mode === 'checkup') renderRight();
    } catch (e) { CS.rulesLoaded = true; }
  }

  // ---------- 结果页 ----------
  function resultHtml() {
    var top = resultTopHtml();
    if (CS.mode === 'spec') {
      return top + '<div class="ck-res-main"><section class="ck-col-right" id="ckRight">' + specRightHtml() + '</section></div>';
    }
    var _note = EN() ? '<div class="ck-res-lang-note" style="margin:0 18px 10px;padding:8px 12px;border-radius:8px;background:rgba(127,127,127,.10);font-size:12px;line-height:1.6;color:var(--mute,#6b7280)">Note: rule titles, descriptions, and suggestions are shown in English in this interface; the exported report files and spec documents are still generated in Simplified Chinese and are not machine-translated. AI-generated findings may remain in the source language.</div>' : '';
    return top + _note + '<div class="ck-res-main"><aside class="ck-col-left" id="ckLeft">' + leftHtml() + '</aside><section class="ck-col-right" id="ckRight">' + checkupRightHtml() + '</section></div>';
  }
  function resultTopHtml() {
    var ck = CS.result || {}, v = CS.view || {}, s = v.summary || {};
    var name = (ck.input && ck.input.fileName) || (CS.mode === 'spec' ? (CS.spec && CS.spec.name) : (CS.proto && CS.proto.name)) || CS.dirName || '体检结果';
    var total = numOr(s.total, arr(v.issues).length);
    var bySev = (s.bySeverity && typeof s.bySeverity === 'object') ? s.bySeverity : countBy(arr(v.issues), 'severity');
    var sc = v.specCompare;
    var chips = '';
    if (CS.mode === 'checkup') {
      chips += '<span class="ck-chip danger" data-no-i18n>' + L('高 ', 'High ') + num(bySev.high) + '</span><span class="ck-chip warn" data-no-i18n>' + L('中 ', 'Medium ') + num(bySev.medium) + '</span><span class="ck-chip" data-no-i18n>' + L('低 ', 'Low ') + num(bySev.low) + '</span><span class="ck-chip brand" data-no-i18n>' + L('问题 ', 'Issues ') + total + '</span>';
      if (sc) { var sst = specRate(sc); chips += '<span class="ck-chip ' + (sst.fail > 0 ? 'danger' : 'ok') + '">规范比对：不符合 ' + sst.fail + ' · 人工核对 ' + sst.manual + (sst.conflict ? ' · 冲突 ' + sst.conflict : '') + '</span>'; }
    } else {
      chips += '<span class="ck-chip brand">提炼设计规范</span>';
    }
    var isSpec = CS.mode === 'spec';
    return '<div class="ck-res-top"><div class="ck-res-title"><b title="' + esc(name) + '">' + esc(name) + '</b>' + chips + '</div><span class="ck-grow"></span>'
      + '<button class="ck-btn sm" data-act="open-external" data-target="dir" title="打开产物所在目录">打开目录</button>'
      + '<button class="ck-btn sm pri" data-act="open-external" data-target="' + (isSpec ? 'spec' : 'report') + '">' + (isSpec ? '打开规范文档' : '打开报告') + '</button>'
      + '<button class="ck-btn sm" data-act="open-export">重新导出</button>'
      + '<button class="ck-btn sm" data-act="recheck" title="用当前已选文件与选项重新执行一次">重新检查</button>'
      + '<button class="ck-btn sm danger" data-act="delete-current">删除</button></div>';
  }
  function leftHtml() {
    return summaryCardHtml()
      + '<div class="ck-card pad-sm"><div class="ck-title" style="font-size:13px;margin-bottom:8px">问题列表 <span class="ck-sub" id="ckListCount">' + esc(listCountText()) + '</span></div>'
      + filtersHtml() + '<div class="ck-list" id="ckList">' + listHtml() + '</div></div>'
      + specMiniCardHtml() + limitsCardHtml() + runInfoCardHtml();
  }
  function limitsOfResult() {
    var ck = CS.result || {}, out = [], seen = {};
    function push(list) {
      (Array.isArray(list) ? list : []).forEach(function (x) {
        var s = typeof x === 'string' ? x : (x && (x.message || x.detail || x.text || x.error)) || '';
        s = String(s || '').trim();
        if (s && !seen[s]) { seen[s] = 1; out.push(s); }
      });
    }
    push(ck.irSummary && ck.irSummary.limits);
    push(ck.spec && ck.spec.limits);
    push(ck.warnings);
    push(CS.view && CS.view.parseWarnings);
    if (CS.tokens && Array.isArray(CS.tokens.limits)) push(CS.tokens.limits);
    return out;
  }
  function limitsCardHtml() {
    var limits = limitsOfResult();
    if (!limits.length) return '';
    return '<div class="ck-card pad-sm ck-limits-card"><div class="ck-subtitle">检查范围限制</div><ul class="ck-limits">'
      + limits.map(function (s) { return '<li>' + esc(warnText(s)) + '</li>'; }).join('') + '</ul></div>';
  }
  function summaryCardHtml() {
    var v = CS.view || {}, s = v.summary || {}, all = arr(v.issues);
    var total = numOr(s.total, all.length);
    var bySev = (s.bySeverity && typeof s.bySeverity === 'object') ? s.bySeverity : countBy(all, 'severity');
    var byCat = (s.byCategory && typeof s.byCategory === 'object') ? s.byCategory : countBy(all, 'category');
    var html = '<div class="ck-card pad-sm"><div class="ck-stats">'
      + '<div class="ck-stat"><b>' + total + '</b><span>问题总数</span></div>'
      + '<div class="ck-stat high"><b>' + num(bySev.high) + '</b><span>' + L('高', 'High') + '</span></div>'
      + '<div class="ck-stat medium"><b>' + num(bySev.medium) + '</b><span>' + L('中', 'Medium') + '</span></div>'
      + '<div class="ck-stat low"><b>' + num(bySev.low) + '</b><span>' + L('低', 'Low') + '</span></div></div>';
    var cats = Object.keys(byCat).filter(function (k) { return num(byCat[k]) > 0; }).sort(function (a, b) { return num(byCat[b]) - num(byCat[a]); });
    if (cats.length) {
      var max = Math.max.apply(null, cats.map(function (k) { return num(byCat[k]); }));
      html += '<div class="ck-subtitle">' + T('类别分布') + '</div><div class="ck-bars">';
      cats.forEach(function (k) {
        var n = num(byCat[k]); var pct = max ? Math.max(2, Math.round(n / max * 100)) : 0;
        html += '<div class="ck-bar-row" data-act="filter-cat" data-cat="' + esc(k) + '" title="点击筛选「' + esc(catLabel(k)) + '」"><span class="ck-bar-name">' + esc(catLabel(k)) + '</span><span class="ck-bar"><i style="width:' + pct + '%"></i></span><span class="ck-bar-n">' + n + '</span></div>';
      });
      html += '</div>';
    }
    html += '</div>';
    return html;
  }
  function specRate(sc) {
    sc = sc || {};
    var items = arr(sc.items);
    var pass, fail, manual, clauses, auto, total, conflict;
    // 以后端 specCompare 的统一汇总为准（pass/fail/manual/clauses/auto/autoRate/total/conflictCount）：
    // 前端不再从 items 重算，避免 items 少了 pass 项或冲突项被算进人工导致三处数字不一致（CK-063/139/150）
    var backendHasCounts = sc.pass != null || sc.fail != null || sc.manual != null || sc.clauses != null || sc.autoRate != null;
    if (backendHasCounts) {
      pass = num(sc.pass); fail = num(sc.fail); manual = num(sc.manual);
      auto = numOr(sc.auto, pass + fail);
      clauses = numOr(sc.clauses, pass + fail + manual);
      total = numOr(sc.total, clauses);
      conflict = numOr(sc.conflictCount, arr(sc.conflicts).length);
      if (clauses < auto + manual) clauses = auto + manual;
    } else if (items.length) {
      pass = 0; fail = 0; manual = 0;
      items.forEach(function (it) {
        if (!it) return;
        if (specItemIsManual(it)) { manual++; return; }
        if (it.status === 'pass') pass++; else fail++;
      });
      clauses = pass + fail + manual;
      auto = pass + fail;
      total = clauses;
      conflict = 0;
    } else {
      pass = fail = manual = clauses = auto = total = conflict = 0;
    }
    var rate = typeof sc.autoRate === 'number' ? sc.autoRate * 100 : (clauses ? auto / clauses * 100 : 0);
    return { pass: pass, fail: fail, manual: manual, clauses: clauses, auto: auto, rate: rate, total: total, conflict: conflict };
  }
  function manualReasonParts(mbr) {
    var agg = {}, parts = [];
    Object.keys(mbr || {}).forEach(function (k) { var n = num(mbr[k]); if (n > 0) { var kk = manualReasonKey(k); agg[kk] = (agg[kk] || 0) + n; } });
    ['subjective', 'missingData', 'parseLimited', 'conflict'].forEach(function (k) { if (agg[k] > 0) parts.push((MANUAL_REASON[k] || k) + ' ' + agg[k]); });
    Object.keys(agg).forEach(function (k) { if (['subjective', 'missingData', 'parseLimited', 'conflict'].indexOf(k) < 0 && agg[k] > 0) parts.push(k + ' ' + agg[k]); });
    return parts;
  }
  function specMiniCardHtml() {
    var sc = CS.view && CS.view.specCompare;
    if (!sc) return '<div class="ck-card pad-sm"><div class="ck-subtitle">' + L('规范比对', 'Spec comparison') + '</div><div class="ck-muted">' + L('本次未上传规范，未做规范比对。', 'No spec file was uploaded, so no spec comparison was run.') + '</div></div>';
    var st = specRate(sc);
    var clausesTxt = L(st.clauses + ' 条' + (st.conflict > 0 ? '（另冲突 ' + st.conflict + ' 条单列）' : ''),
      st.clauses + ' clause' + (st.clauses === 1 ? '' : 's') + (st.conflict > 0 ? ' (plus ' + st.conflict + ' conflicting clause' + (st.conflict === 1 ? '' : 's') + ' listed separately)' : ''));
    var rateTxt = L(st.rate.toFixed(1) + '%（自动判定 ' + st.auto + ' / 共 ' + st.clauses + '）', st.rate.toFixed(1) + '% (auto-judged ' + st.auto + ' / total ' + st.clauses + ')');
    var html = '<div class="ck-card pad-sm"><div class="ck-subtitle">' + L('规范比对', 'Spec comparison') + ' <span class="ck-grow"></span><button class="ck-link" data-act="tab-spec">' + L('查看明细 ›', 'View details ›') + '</button></div>'
      + '<div class="ck-spec-tri"><div class="t pass"><b>' + st.pass + '</b><span>' + L('符合', 'Pass') + '</span></div><div class="t fail"><b>' + st.fail + '</b><span>' + L('不符合', 'Fail') + '</span></div><div class="t manual"><b>' + st.manual + '</b><span>' + L('人工核对', 'Manual review') + '</span></div></div>'
      + '<div class="ck-kv-mini"><span class="k">' + L('规范条款', 'Spec clauses') + '</span><span class="v">' + esc(clausesTxt) + '</span><span class="k">' + L('自动判定率', 'Auto-judgment rate') + '</span><span class="v">' + esc(rateTxt) + '</span></div>';
    var parts = manualReasonParts(sc.manualByReason);
    if (parts.length) html += '<div class="ck-muted ck-mt6">' + L('人工核对原因：', 'Manual review reasons: ') + esc(parts.join(' · ')) + '</div>';
    if (st.conflict > 0) html += '<div class="ck-muted ck-mt6">' + L('冲突 ' + st.conflict + ' 条单列，不计入三态；条款总数 ' + st.total + ' = 可判定 ' + st.clauses + ' + 冲突 ' + st.conflict,
      st.conflict + ' conflicting clause' + (st.conflict === 1 ? '' : 's') + ' listed separately and excluded from the three states; total clauses ' + st.total + ' = decidable ' + st.clauses + ' + conflicting ' + st.conflict) + '</div>';
    if (st.manual > 0) html += '<div class="ck-muted ck-mt6">' + L('人工判断项不参与自动判定率', 'Manual items do not count toward the auto-judgment rate') + '</div>';
    html += '</div>';
    return html;
  }
  function aiLines() {
    var v = CS.view || {}, s = v.summary || {}, ck = CS.result || {};
    var st = v.aiStatus || s.aiStatus || ck.aiStatus || {};
    var am = ck.aiMeta || {};
    var lines = [];
    if (CS.mode === 'checkup') {
      var sem = st.semantic;
      lines.push(['AI 语义检查', sem === 'executed' ? '已执行' : sem === 'failed' ? '语义检查失败，已输出规则结果' : sem === 'disabled' ? '未开启（离线规则模式）' : (sem || '未记录')]);
    }
    var spTxt;
    if (st.specDraft === 'ai' || st.specParse === 'ai') spTxt = 'AI 增强';
    else if ((st.specDraft === 'template' || st.specParse === 'rule') && am.spec && am.spec.draftFallbackReason) spTxt = 'AI 增强失败，已回退模板';
    else if (st.specDraft === 'template' || st.specParse === 'rule') spTxt = '规则抽取 / 模板（未开启 AI 增强）';
    else if (st.specDraft === 'disabled' || st.specParse === 'disabled') spTxt = '未涉及（未上传规范）';
    else spTxt = '—';
    if (CS.mode === 'spec' || st.specDraft || st.specParse || hasSpecCompare()) lines.push(['AI 规范增强', spTxt]);
    return lines;
  }
  function runInfoCardHtml() {
    var v = CS.view || {}, s = v.summary || {}, ck = CS.result || {};
    var lines = aiLines();
    var unexec = arr(v.unexecutedRules || s.unexecutedRules || ck.unexecutedRules);
    var warns = arr(v.parseWarnings || s.parseWarnings || (ck.irSummary && ck.irSummary.parseWarnings));
    var limits = arr(s.limits || v.limits || (ck.irSummary && ck.irSummary.limits));
    if (!lines.length && !unexec.length && !warns.length && !limits.length) return '';
    var html = '<div class="ck-card pad-sm">';
    if (lines.length) {
      html += '<div class="ck-subtitle">运行说明</div><div class="ck-kv-mini">';
      lines.forEach(function (l) { html += '<span class="k">' + esc(l[0]) + '</span><span class="v">' + esc(l[1]) + '</span>'; });
      html += '</div>';
    }
    if (unexec.length) {
      html += '<div class="ck-subtitle">未执行规则</div><div class="ck-muted">' + unexec.map(function (x) {
        if (typeof x === 'string') return esc(x);
        return esc((x.ruleId || x.id || x.rule || '') + (x.reason || x.code ? '（' + reasonLabel(x.reason || x.code) + '）' : ''));
      }).join('、') + '</div>';
    }
    if (warns.length) html += '<div class="ck-subtitle">解析告警</div><div class="ck-muted">' + warns.map(function (x) { return esc(warnText(x)); }).join('<br>') + '</div>';
    if (limits.length) html += '<div class="ck-subtitle">解析限制</div><div class="ck-muted">' + limits.map(function (x) { return esc(warnText(x)); }).join('<br>') + '</div>';
    html += '</div>';
    return html;
  }

  // ---------- 筛选 / 列表 ----------
  function filteredIssues() {
    var v = CS.view || {}, list = arr(v.issues), f = CS.filters;
    var q = String(f.q || '').trim().toLowerCase();
    var out = list.filter(function (it) {
      if (!it) return false;
      if (f.severity && it.severity !== f.severity) return false;
      if (f.category && it.category !== f.category) return false;
      if (f.status && issueStatus(it) !== f.status) return false;
      if (f.page && pageKey(it) !== f.page) return false;
      if (q) {
        var hay = [it.title, it.detail, it.suggestion, it.ruleId, pageLabel(it)].join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    var sort = f.sort || 'sev';
    out.sort(function (a, b) {
      if (sort === 'page') return String(pageLabel(a)).localeCompare(String(pageLabel(b))) || ((SEV_ORDER[a.severity] != null ? SEV_ORDER[a.severity] : 9) - (SEV_ORDER[b.severity] != null ? SEV_ORDER[b.severity] : 9));
      if (sort === 'category') return String(a.category || '').localeCompare(String(b.category || '')) || ((SEV_ORDER[a.severity] != null ? SEV_ORDER[a.severity] : 9) - (SEV_ORDER[b.severity] != null ? SEV_ORDER[b.severity] : 9));
      if (sort === 'rule') return String(a.ruleId || '').localeCompare(String(b.ruleId || ''));
      return ((SEV_ORDER[a.severity] != null ? SEV_ORDER[a.severity] : 9) - (SEV_ORDER[b.severity] != null ? SEV_ORDER[b.severity] : 9))
        || String(pageLabel(a)).localeCompare(String(pageLabel(b)))
        || String(a.ruleId || '').localeCompare(String(b.ruleId || ''));
    });
    return out;
  }
  function ensureActiveInList() {
    var list = filteredIssues();
    if (!list.length) return;
    var found = false;
    for (var i = 0; i < list.length; i++) { if (list[i].id === CS.activeIssueId) { found = true; break; } }
    if (!found) CS.activeIssueId = list[0].id;
  }
  function listCountText() {
    var all = arr(CS.view && CS.view.issues).length;
    var list = filteredIssues().length;
    if (EN()) return list === all ? (all + (all === 1 ? ' item' : ' items')) : (list + ' / ' + all + ' items');
    return list === all ? (all + ' 条') : (list + ' / ' + all + ' 条');
  }
  function filtersHtml() {
    var v = CS.view || {}, list = arr(v.issues), f = CS.filters;
    var cats = {}, pages = {};
    list.forEach(function (it) {
      if (!it) return;
      if (it.category) cats[it.category] = 1;
      if (it.page) { var k = it.page.id || it.page.name; if (k) pages[k] = it.page.name || it.page.id; }
    });
    function options(map, selected, allLabel) {
      var h = '<option value="">' + allLabel + '</option>';
      Object.keys(map).forEach(function (k) { h += '<option value="' + esc(k) + '"' + (selected === k ? ' selected' : '') + '>' + esc(map[k]) + '</option>'; });
      return h;
    }
    var sevMap = { high: L('高', 'High'), medium: L('中', 'Medium'), low: L('低', 'Low') };
    var statusMap = { 'open': '待处理', 'confirmed': '已确认', 'false-positive': '误报', 'ignored': '忽略' };
    var catMap = {}; Object.keys(cats).forEach(function (k) { catMap[k] = catLabel(k); });
    var sortMap = { sev: '按严重度', page: '按页面', category: '按类别', rule: '按规则编号' };
    return '<div class="ck-filters" id="ckFilters">'
      + '<div class="ck-f-row"><input type="search" id="ckFilterQ" placeholder="搜索标题 / 规则 / 页面 / 修复建议" value="' + esc(f.q) + '" spellcheck="false"><select id="ckFilterSort" title="排序">' + options(sortMap, f.sort, '排序') + '</select></div>'
      + '<div class="ck-f-row"><select id="ckFilterSev">' + options(sevMap, f.severity, '全部严重度') + '</select>'
      + '<select id="ckFilterCat">' + options(catMap, f.category, '全部类别') + '</select>'
      + '<select id="ckFilterPage">' + options(pages, f.page, '全部页面') + '</select>'
      + '<select id="ckFilterStatus">' + options(statusMap, f.status, '全部状态') + '</select></div>'
      + '<div class="ck-f-row"><label class="ck-switch"><input type="checkbox" id="ckFilterGroup"' + (CS.grouped ? ' checked' : '') + '>按规则聚合</label><span class="ck-grow"></span>'
      + '<button class="ck-link" data-act="clear-filters">清除筛选</button></div>'
      + '</div>';
  }
  function issueRowHtml(it) {
    var st = issueStatus(it), sev = it.severity || 'medium';
    return '<div class="ck-issue' + (it.id === CS.activeIssueId ? ' on' : '') + (st === 'ignored' || st === 'false-positive' ? ' ignored' : '') + '" data-issue="' + esc(it.id || '') + '">'
      + '<span class="ck-badge ' + esc(sev) + '">' + sevChip(sev) + '</span>'
      + '<div class="ck-issue-main"><div class="ck-issue-title" data-no-i18n>' + esc(locRuleText(it.title || it.ruleId || '未命名问题')) + '</div>'
      + '<div class="ck-issue-meta"><span>' + esc(pageLabel(it)) + '</span><span class="ck-rule-id">' + esc(it.ruleId || '') + '</span>'
      + (st !== 'open' ? '<span class="ck-chip ' + chipForStatus(st) + '">' + esc(STATUS[st] || st) + '</span>' : '')
      + '</div></div><span class="ck-dot ' + esc(st) + '" title="' + esc(STATUS[st] || st) + '"></span></div>';
  }
  function emptyIssuesHtml() {
    var sc = CS.view && CS.view.specCompare;
    var html = '<div class="ck-empty"><b>没有发现通用体检可判定的问题</b>';
    if (sc) {
      var fail = num(sc.fail), manual = num(sc.manual);
      if (fail > 0) html += '规范比对不符合 ' + fail + ' 条' + (manual ? '，另有 ' + manual + ' 条需人工核对' : '') + '。';
      else if (manual > 0) html += '规范比对未发现不符合项，另有 ' + manual + ' 条需人工核对。';
      else html += '规范比对全部符合（自动判定 ' + numOr(sc.auto, num(sc.pass) + fail) + ' 条，人工核对 ' + manual + ' 条）。';
    } else html += '可以查看右侧报告，或换一份原型再试。';
    if (hasSpecCompare()) html += '<br><button class="ck-btn sm" data-act="tab-spec">查看规范符合性</button>';
    html += '</div>';
    return html;
  }
  function listHtml() {
    var all = arr(CS.view && CS.view.issues);
    if (!all.length) return emptyIssuesHtml();
    var list = filteredIssues();
    if (!list.length) return '<div class="ck-empty">没有符合筛选条件的问题<br><button class="ck-btn sm" data-act="clear-filters">清除筛选</button></div>';
    if (!CS.grouped) return list.map(issueRowHtml).join('');
    var groups = [], map = {};
    list.forEach(function (it) {
      var key = (it.ruleId || '') + '|' + pageKey(it) + '|' + (it.severity || '');
      if (!map[key]) { map[key] = { key: key, items: [], first: it }; groups.push(map[key]); }
      map[key].items.push(it);
    });
    return groups.map(function (g) {
      var collapsed = !!CS.collapsedGroups[g.key], it0 = g.first;
      return '<div class="ck-group"><div class="ck-group-hd" data-act="toggle-group" data-key="' + esc(g.key) + '"><span class="ck-g-arrow">' + (collapsed ? '▸' : '▾') + '</span>'
        + '<span class="ck-badge ' + esc(it0.severity || 'medium') + '">' + esc(sevLabel(it0.severity) || it0.severity || L('中', 'Medium')) + '</span>'
        + '<span class="ck-g-title">' + esc(locRuleText(it0.title || it0.ruleId || '')) + ' · ' + esc(pageLabel(it0)) + '</span><span class="ck-g-n">×' + g.items.length + '</span></div>'
        + (collapsed ? '' : '<div class="ck-group-items">' + g.items.map(issueRowHtml).join('') + '</div>') + '</div>';
    }).join('');
  }

  // ---------- 证据 / 详情 ----------
  function missingReasonLabel(m) { return MISSING_LABEL[m] || String(m || ''); }
  function evidenceBlockHtml(it) {
    var ev = (it && it.evidence) || {};
    var bbox = (ev.bbox && typeof ev.bbox === 'object') ? ev.bbox : null;
    var crop = typeof ev.crop === 'string' ? ev.crop : '';
    var shot = typeof ev.screenshot === 'string' ? ev.screenshot : '';
    var snippet = typeof ev.snippet === 'string' ? ev.snippet : '';
    if (snippet && EN()) snippet = snippet.replace(/（该页出现 (\d+) 次）\s*$/, ' ($1 on this page)');
    var html = '<div class="ck-ev">';
    if (it.evidenceMissing) html += '<div class="ck-ev-missing">' + esc(L('未生成截图证据（' + missingReasonLabel(it.evidenceMissing) + '），坐标与文本证据仍然有效。', 'No screenshot evidence was generated (' + T(missingReasonLabel(it.evidenceMissing)) + '); coordinate and text evidence are still valid.')) + '</div>';
    if (crop) html += '<div><img class="ck-ev-crop" data-asset="' + esc(crop) + '" alt="问题区域截图"><div class="ck-ev-cap">问题区域截图（裁剪）</div></div>';
    if (shot) html += '<div><div class="ck-ev-shot"><img data-asset="' + esc(shot) + '" data-bbox="' + (bbox ? esc(JSON.stringify(bbox)) : '') + '" data-scale="' + (ev.scale != null ? esc(ev.scale) : '') + '" alt="页面截图"><div class="ck-bbox" hidden></div></div><div class="ck-ev-cap ck-shot-cap">' + (bbox ? '页面截图（红框为问题位置）' : '页面截图') + '</div></div>';
    if (!crop && !shot && !it.evidenceMissing) html += '<div class="ck-ev-missing">没有附带截图。</div>';
    if (snippet) html += '<div><div class="ck-ev-cap ck-mt6">原文摘录</div><div class="ck-quote" data-no-i18n>' + esc(snippet) + '</div></div>';
    html += '</div>';
    return html;
  }
  function bindEvidence() {
    var root = document.getElementById('checkupView');
    if (!root) return;
    var imgs = root.querySelectorAll('img[data-asset]');
    for (var i = 0; i < imgs.length; i++) {
      (function (img) {
        if (img.dataset.ckBound) return;
        img.dataset.ckBound = '1';
        img.addEventListener('error', function () {
          if (!img.dataset.tried) { img.dataset.tried = '1'; img.src = assetUrl(img.dataset.asset, true); return; }
          img.style.display = 'none';
          var msg = document.createElement('div');
          msg.className = 'ck-ev-missing';
          msg.textContent = '截图加载失败（' + img.dataset.asset + '）';
          if (img.parentNode) img.parentNode.insertBefore(msg, img.nextSibling);
        });
        img.src = assetUrl(img.dataset.asset);
      })(imgs[i]);
    }
    var shots = root.querySelectorAll('.ck-ev-shot');
    for (var j = 0; j < shots.length; j++) {
      (function (wrap) {
        var img = wrap.querySelector('img'), box = wrap.querySelector('.ck-bbox');
        if (!img || !box || !img.dataset.bbox) return;
        var bbox = null;
        try { bbox = JSON.parse(img.dataset.bbox); } catch (e) { bbox = null; }
        if (!bbox) return;
        function fail(msg) {
          box.hidden = true;
          var cap = wrap.nextElementSibling;
          if (cap && !cap.dataset.ckNote) { cap.dataset.ckNote = '1'; cap.textContent = (cap.textContent || '') + (msg ? '（' + msg + '）' : ''); }
        }
        function place() {
          var nw = img.naturalWidth, nh = img.naturalHeight;
          if (!nw || !nh) return;
          var x = Number(bbox.x), y = Number(bbox.y), w = Number(bbox.w), h = Number(bbox.h);
          if (!isFinite(x + y + w + h) || w <= 0 || h <= 0) { fail('坐标无效，未叠加红框'); return; }
          var sc = Number(img.dataset.scale) || 1;
          if (sc <= 0) sc = 1;
          if (x + w > nw / sc + 1 || y + h > nh / sc + 1) {
            if (x + w <= nw && y + h <= nh) sc = 1;
            else { fail('坐标 x=' + x + ', y=' + y + ', 宽 ' + w + ' × 高 ' + h + '，与截图尺寸不匹配，未叠加红框'); return; }
          }
          var left = Math.max(0, x * sc), top = Math.max(0, y * sc);
          var rw = Math.min(nw, (x + w) * sc) - left, rh = Math.min(nh, (y + h) * sc) - top;
          if (rw <= 1 || rh <= 1) { fail('问题位置超出截图，未叠加红框'); return; }
          box.style.left = (left / nw * 100) + '%';
          box.style.top = (top / nh * 100) + '%';
          box.style.width = (rw / nw * 100) + '%';
          box.style.height = (rh / nh * 100) + '%';
          box.hidden = false;
        }
        if (img.complete && img.naturalWidth) place();
        else img.addEventListener('load', place);
      })(shots[j]);
    }
  }
  function markButtons(it, target, mode) {
    if (!it) return '';
    var id = it.id || '';
    if (mode === 'spec-manual') {
      if (it.resolved) return '<div class="ck-mark-bar"><span class="ck-mark-label">人工核对</span><span class="ck-chip ok">已人工核对</span><button class="ck-btn xs" data-act="mark" data-target="spec" data-id="' + esc(id) + '" data-status="open">撤销</button></div>';
      return '<div class="ck-mark-bar"><span class="ck-mark-label">人工核对</span><button class="ck-btn xs" data-act="mark" data-target="spec" data-id="' + esc(id) + '" data-status="confirmed">标记已核对</button><span class="ck-mark-cur">人工判断项不参与自动判定率</span></div>';
    }
    var st = target === 'issue' ? issueStatus(it) : specMark(it);
    var defs = [['confirmed', '确认', 'on-ok'], ['false-positive', '误报', 'on-fp'], ['ignored', '忽略', 'on-ig']];
    var btns = defs.map(function (d) {
      var next = st === d[0] ? 'open' : d[0];
      return '<button class="ck-btn xs' + (st === d[0] ? ' ' + d[2] : '') + '" data-act="mark" data-target="' + target + '" data-id="' + esc(id) + '" data-status="' + next + '" title="' + (st === d[0] ? esc(L('再次点击恢复为待处理', 'Click again to reset to open')) : '') + '">' + d[1] + '</button>';
    }).join('');
    return '<div class="ck-mark-bar"><span class="ck-mark-label">标注</span>' + btns + '<span class="ck-mark-cur">' + esc(L('当前：' + (STATUS[st] || st), 'Current: ' + T(STATUS[st] || st))) + '</span></div>';
  }
  function specRefLocation(ref) {
    var loc = (ref && ref.location) || {}, parts = [];
    if (ref && ref.file) parts.push(String(ref.file));
    if (loc.section) parts.push(String(loc.section));
    if (loc.page != null && loc.page !== '') parts.push(/^\d+$/.test(String(loc.page)) ? '第 ' + loc.page + ' 页' : String(loc.page));
    if (loc.paragraph != null && loc.paragraph !== '') parts.push(/^\d+$/.test(String(loc.paragraph)) ? '第 ' + loc.paragraph + ' 段' : String(loc.paragraph));
    return parts.join(' · ');
  }
  function specRefBlockHtml(ref) {
    if (!ref || typeof ref !== 'object') return '';
    var src = specRefLocation(ref);
    var html = '<div class="ck-quote">' + (ref.quote ? esc(ref.quote) : '<span class="ck-muted">（规范未提供原文摘录）</span>')
      + (src ? '<span class="ck-q-src">来源：' + esc(src) + '</span>' : '') + '</div>';
    var kv = '';
    if (ref.expected) kv += '<div class="k">规范要求</div><div class="v">' + esc(ref.expected) + '</div>';
    if (ref.actual != null && ref.actual !== '') kv += '<div class="k">实际情况</div><div class="v">' + esc(ref.actual) + '</div>';
    if (kv) html += '<div class="ck-kv2 ck-mt6">' + kv + '</div>';
    return html;
  }
  function metaKvHtml(meta) {
    var html = '<div class="ck-kv2">';
    Object.keys(meta).forEach(function (k) {
      var v = meta[k];
      if (v == null) return;
      var txt = typeof v === 'object' ? JSON.stringify(v) : String(v);
      html += '<div class="k">' + esc(META_LABEL[k] || k) + '</div><div class="v">' + esc(txt) + '</div>';
    });
    html += '</div>';
    return html;
  }
  function locationKvHtml(it) {
    var ev = it.evidence || {};
    var rows = [];
    if (it.page) rows.push(['页面', (it.page.name || it.page.id || '') + (it.page.id && it.page.name ? '（' + it.page.id + '）' : '')]);
    else if (it.scope === 'project') rows.push(['范围', '整个项目（项目级）']);
    if (arr(it.nodeIds).length) rows.push(['元件', arr(it.nodeIds).join('、')]);
    var bbox = ev.bbox && typeof ev.bbox === 'object' ? ev.bbox : null;
    if (bbox) rows.push(['坐标', 'x=' + num(bbox.x) + ', y=' + num(bbox.y) + ', 宽 ' + num(bbox.w) + ' × 高 ' + num(bbox.h)]);
    if (ev.verify) rows.push(['判定方式', ev.verify === 'llm' ? 'AI 语义判定' : ev.verify === 'rule' ? '规则判定' : String(ev.verify)]);
    if (it.confidence) rows.push([L('置信度', 'Confidence'), sevLabel(it.confidence) || String(it.confidence)]);
    if (!rows.length) return '';
    return '<div class="ck-kv2">' + rows.map(function (r) { return '<div class="k">' + esc(r[0]) + '</div><div class="v">' + esc(r[1]) + '</div>'; }).join('') + '</div>';
  }
  function ruleInfoHtml(it) {
    var rm = CS.ruleMap && CS.ruleMap[it.ruleId];
    if (!rm) return '<div class="ck-muted">' + esc(L('规则 ' + (it.ruleId || '') + '：' + (CS.rulesLoaded ? '规则库中没有该规则。' : '正在读取规则说明…'), 'Rule ' + (it.ruleId || '') + ': ' + (CS.rulesLoaded ? 'This rule is not in the rule library.' : 'Loading the rule description…'))) + '</div>';
    var rows = [['名称', locRuleText(rm.name || it.ruleId)]];
    if (rm.mode) rows.push(['检查方式', ruleModeLabel(rm.mode)]);
    if (rm.category) rows.push(['类别', catLabel(rm.category)]);
    if (rm.severity) rows.push(['默认严重度', sevLabel(rm.severity) || rm.severity]);
    if (rm.source) rows.push(['来源', rm.source]);
    if (rm.version) rows.push(['版本', 'v' + rm.version]);
    var ex = rm.exemptions;
    if (ex && ((Array.isArray(ex) && ex.length) || (typeof ex === 'string' && ex))) rows.push(['豁免', Array.isArray(ex) ? ex.join('；') : String(ex)]);
    return '<div class="ck-kv2">' + rows.map(function (r) { return '<div class="k">' + esc(r[0]) + '</div><div class="v">' + esc(r[1]) + '</div>'; }).join('') + '</div>';
  }
  function selectedIssue() {
    var list = filteredIssues();
    if (!list.length) return null;
    for (var i = 0; i < list.length; i++) { if (list[i].id === CS.activeIssueId) return list[i]; }
    return list[0];
  }
  function issueDetailHtml(it) {
    if (!it) {
      var all = arr(CS.view && CS.view.issues).length;
      if (!all) return emptyIssuesHtml();
      return '<div class="ck-empty">没有符合筛选条件的问题<br><button class="ck-btn sm" data-act="clear-filters">清除筛选</button></div>';
    }
    var st = issueStatus(it), sev = it.severity || 'medium';
    var scopeTxt = it.scope === 'project' ? '项目级' : it.scope === 'page' ? '页面级' : it.scope === 'node' ? '元件级' : '';
    var html = '<div class="ck-detail">'
      + '<div class="ck-d-head"><span class="ck-badge ' + esc(sev) + '">' + sevChip(sev) + '</span><span class="ck-d-rule">' + esc(it.ruleId || '') + '</span>'
      + '<span class="ck-chip ' + chipForStatus(st) + '">' + esc(STATUS[st] || st) + '</span><span class="ck-grow"></span><span class="ck-muted">' + esc(scopeTxt) + '</span></div>'
      + '<h2>' + esc(locRuleText(it.title || '未命名问题')) + '</h2>'
      + (it.detail ? '<div class="ck-d-desc">' + esc(locRuleText(it.detail)) + '</div>' : '')
      + markButtons(it, 'issue', 'issue')
      + '<div class="ck-sec"><h4>证据</h4>' + evidenceBlockHtml(it) + '</div>';
    var loc = locationKvHtml(it);
    if (loc) html += '<div class="ck-sec"><h4>定位</h4>' + loc + '</div>';
    if (it.meta && typeof it.meta === 'object' && Object.keys(it.meta).length) html += '<div class="ck-sec"><h4>实际值</h4>' + metaKvHtml(it.meta) + '</div>';
    if (it.suggestion) html += '<div class="ck-sec"><h4>修复建议</h4><div class="ck-suggest">' + esc(locRuleText(it.suggestion)) + '</div></div>';
    if (it.specRef) html += '<div class="ck-sec"><h4>规范引用</h4>' + specRefBlockHtml(it.specRef) + '</div>';
    html += '<div class="ck-sec"><h4>规则说明</h4>' + ruleInfoHtml(it) + '</div>';
    html += '</div>';
    return html;
  }
  function tabsHtml(tabs, active) {
    return '<div class="ck-tabs">' + tabs.map(function (t) {
      return '<button class="ck-tab' + (t[0] === active ? ' on' : '') + '" data-act="tab" data-tab="' + esc(t[0]) + '">' + esc(t[1]) + (t[2] ? '<span class="ck-tab-n">' + esc(t[2]) + '</span>' : '') + '</button>';
    }).join('') + '</div>';
  }
  function checkupRightHtml() {
    var tab = CS.detailTab || 'issue';
    var tabs = [['issue', '问题详情', '']];
    if (hasSpecCompare()) { var sc = CS.view.specCompare; var sst = specRate(sc); tabs.push(['spec', '规范符合性', String(sst.fail + sst.manual)]); }
    tabs.push(['report', '报告预览', '']);
    if (tab === 'spec' && !hasSpecCompare()) tab = 'issue';
    var html = tabsHtml(tabs, tab);
    if (tab === 'spec') html += specCompareRightHtml();
    else if (tab === 'report') html += reportTabHtml();
    else html += issueDetailHtml(selectedIssue());
    return html;
  }
  function reportTabHtml() {
    if (!fileExists('report.html')) {
      return '<div class="ck-empty"><b>报告文件未生成</b>当前任务没有可预览的 report.html（可能产物被清理）。<br><button class="ck-btn sm" data-act="open-export">重新导出</button></div>';
    }
    return '<div class="ck-frame-wrap">' + (EN() ? '<div class="ck-muted" style="margin:4px 0 8px">The report file is generated in Simplified Chinese (the source language) and is not machine-translated; the rule titles and descriptions shown in this interface are in English.</div>' : '') + '<div class="ck-frame-bar"><button class="ck-btn sm" data-act="open-external" data-target="report">打开报告</button><button class="ck-btn sm" data-act="open-external" data-target="dir">打开目录</button><span class="ck-muted">report.html' + (CS.dirName ? ' · ' + esc(CS.dirName) : '') + '</span></div>'
      + '<iframe class="ck-frame" sandbox="" src="' + esc(artifactUrl('report.html')) + '" title="检查报告预览"></iframe></div>';
  }
  function specItemHtml(it, isManual) {
    var mres = isManual && specManualResolved(it);
    var st = isManual ? (mres ? 'confirmed' : 'open') : specMark(it);
    var sev = it.severity || 'medium';
    var html = '<details class="ck-spec-item"' + (CS.specAllOpen ? ' open' : '') + '>'
      + '<summary>' + (specItemIsConflict(it) ? '<span class="ck-chip danger">冲突</span>' : (isManual ? '<span class="ck-badge medium">人工</span>' : '<span class="ck-badge ' + esc(sev) + '">' + sevChip(sev) + '</span>'))
      + '<span class="ck-si-title">' + esc(locRuleText(it.title || it.ruleId || '需人工核对')) + '</span>'
      + (mres ? '<span class="ck-chip ok">已人工核对</span>' : (st !== 'open' ? '<span class="ck-chip ' + chipForStatus(st) + '">' + esc(STATUS[st] || st) + '</span>' : ''))
      + '</summary><div class="ck-spec-body">';
    if (isManual) html += '<div class="ck-spec-block ck-muted">人工判断项不参与自动判定率；这里的标记只记录你的核对结果。</div>';
    if (it.detail) html += '<div class="ck-spec-block">' + esc(locRuleText(it.detail)) + '</div>';
    if (isManual && it.manualReason) html += '<div class="ck-spec-block"><h5>需人工核对原因</h5>' + esc(manualReasonLabel(it.manualReason)) + '</div>';
    if (it.specRef) html += '<div class="ck-spec-block"><h5>规范依据</h5>' + specRefBlockHtml(it.specRef) + '</div>';
    html += '<div class="ck-spec-block"><h5>证据</h5>' + evidenceBlockHtml(it) + '</div>';
    if (it.suggestion) html += '<div class="ck-spec-block"><h5>修复建议</h5>' + esc(locRuleText(it.suggestion)) + '</div>';
    html += markButtons(it, 'spec', isManual ? 'spec-manual' : 'spec-fail');
    html += '</div></details>';
    return html;
  }
  function manualListText(items) {
    return items.map(function (it, i) {
      var src = specRefLocation(it.specRef || {});
      return (i + 1) + '. ' + locRuleText(it.title || it.id || '') + '\n   ' + locRuleText(it.detail || '') + '\n   ' + L('原因：', 'Reason: ') + manualReasonLabel(it.manualReason)
        + (it.specRef && it.specRef.quote ? '\n   规范原文：' + it.specRef.quote : '') + (src ? '\n   位置：' + src : '');
    }).join('\n\n');
  }
  function specCompareRightHtml() {
    var sc = CS.view && CS.view.specCompare;
    if (!sc) return '<div class="ck-empty"><b>未做规范比对</b>本次没有上传规范文件。</div>';
    var items = arr(sc.items);
    var fails = items.filter(function (it) { return it && !specItemIsManual(it) && it.status !== 'pass'; });
    var conflicts = items.filter(specItemIsConflict);
    var manuals = items.filter(function (it) { return it && specItemIsManual(it) && !specItemIsConflict(it); });
    var st = specRate(sc);
    var clausesTxt = L(st.clauses + ' 条' + (st.conflict > 0 ? '（另冲突 ' + st.conflict + ' 条单列）' : ''),
      st.clauses + ' clause' + (st.clauses === 1 ? '' : 's') + (st.conflict > 0 ? ' (plus ' + st.conflict + ' conflicting clause' + (st.conflict === 1 ? '' : 's') + ' listed separately)' : ''));
    var rateTxt = L(st.rate.toFixed(1) + '%（自动判定 ' + st.auto + ' / 共 ' + st.clauses + '）', st.rate.toFixed(1) + '% (auto-judged ' + st.auto + ' / total ' + st.clauses + ')');
    var html = '<div class="ck-detail"><div class="ck-spec-tri"><div class="t pass"><b>' + st.pass + '</b><span>' + L('符合', 'Pass') + '</span></div><div class="t fail"><b>' + st.fail + '</b><span>' + L('不符合', 'Fail') + '</span></div><div class="t manual"><b>' + st.manual + '</b><span>' + L('人工核对', 'Manual review') + '</span></div></div>'
      + '<div class="ck-kv2"><div class="k">' + L('规范条款', 'Spec clauses') + '</div><div class="v">' + esc(clausesTxt) + '</div><div class="k">' + L('自动判定率', 'Auto-judgment rate') + '</div><div class="v">' + esc(rateTxt) + '</div></div>';
    if (st.conflict > 0) html += '<div class="ck-muted ck-mt6">' + L('条款总数 ' + st.total + ' = 可判定 ' + st.clauses + ' + 冲突 ' + st.conflict + '（冲突条款单列，不计入三态与自动判定率，请人工确认以哪条规范为准）',
      'Total clauses ' + st.total + ' = decidable ' + st.clauses + ' + conflicting ' + st.conflict + ' (conflicting clauses are listed separately and excluded from the three states and the auto-judgment rate; confirm which spec value wins)') + '</div>';
    var parts = manualReasonParts(sc.manualByReason);
    if (parts.length) html += '<div class="ck-muted ck-mt6">' + L('人工核对原因：', 'Manual review reasons: ') + esc(parts.join(' · ')) + '</div>';
    if (manuals.length || st.manual > 0) html += '<div class="ck-muted ck-mt6">' + L('人工判断项不参与自动判定率', 'Manual items do not count toward the auto-judgment rate') + '</div>';
    html += '<div class="ck-sec"><h4>不符合明细 <span class="ck-h4-n">' + fails.length + ' 条</span><span class="ck-grow"></span>' + (fails.length ? '<button class="ck-btn xs" data-act="toggle-spec-open">' + (CS.specAllOpen ? '全部收起' : '全部展开') + '</button>' : '') + '</h4>';
    if (!fails.length) html += '<div class="ck-empty">' + (st.pass > 0 ? '自动判定 ' + st.pass + ' 条全部符合。' : '没有不符合项。') + '</div>';
    else html += fails.map(function (it) { return specItemHtml(it, false); }).join('');
    html += '</div>';
    if (conflicts.length) {
      html += '<div class="ck-sec"><h4>' + L('冲突条款（待人工确认）', 'Conflicting clauses (manual confirmation)') + ' <span class="ck-h4-n">' + conflicts.length + L(' 条', ' items') + '</span></h4>';
      html += '<div class="ck-alert warn ck-mb12"><div>' + L('规范中同一属性出现不同取值：冲突条款单列，不计入三态，请确认以哪条规范为准后点「确认已核对」（可随时撤销）。', 'The same property has different values in the spec. Conflicting clauses are listed separately and excluded from the three states. Confirm which spec value wins and click “Confirm reviewed” (you can undo at any time).') + '</div></div>';
      html += '<div class="ck-manual-list">' + conflicts.map(function (it) {
        var note = conflictNoteOf(it);
        return '<div class="ck-manual-item"><div class="ck-mi-top"><span class="ck-chip danger">' + L('冲突', 'Conflict') + '</span><span class="ck-mi-title" data-no-i18n>' + esc(locRuleText(it.title || it.id || '')) + '</span>'
          + '<button class="ck-btn xs" data-act="copy-manual" data-id="' + esc(it.id || '') + '">' + L('复制', 'Copy') + '</button>'
          + (specManualResolved(it) ? '<span class="ck-chip ok">' + L('已确认核对', 'Confirmed') + '</span><button class="ck-btn xs" data-act="mark" data-target="spec" data-id="' + esc(it.id || '') + '" data-status="open">' + L('撤销', 'Undo') + '</button>' : '<button class="ck-btn xs" data-act="mark" data-target="spec" data-id="' + esc(it.id || '') + '" data-status="confirmed">' + L('确认已核对', 'Confirm reviewed') + '</button>')
          + '</div>'
          + (note ? '<div class="ck-mi-body ck-conflict-note" data-no-i18n>' + esc(note) + '</div>' : '')
          + (it.detail ? '<div class="ck-mi-body" data-no-i18n>' + esc(locRuleText(it.detail)) + '</div>' : '')
          + (it.specRef && it.specRef.quote ? '<div class="ck-mi-body"><div class="ck-quote" data-no-i18n>' + esc(it.specRef.quote) + (specRefLocation(it.specRef) ? '<span class="ck-q-src">' + L('来源：', 'Source: ') + esc(specRefLocation(it.specRef)) + '</span>' : '') + '</div></div>' : '')
          + '</div>';
      }).join('') + '</div></div>';
    }
    html += '<div class="ck-sec"><h4>' + L('人工核对清单', 'Manual review list') + ' <span class="ck-h4-n">' + manuals.length + L(' 条', ' items') + '</span><span class="ck-grow"></span>' + (manuals.length ? '<button class="ck-btn xs" data-act="copy-manual-all">' + L('复制全部', 'Copy all') + '</button>' : '') + '</h4>';
    if (manuals.length) html += '<div class="ck-muted ck-mt6">人工判断项不参与自动判定率；核对后点「标记已核对」会记住你的判断，可随时撤销。</div>';
    if (!manuals.length) html += '<div class="ck-muted">没有需要人工核对的条款。</div>';
    else html += '<div class="ck-manual-list">' + manuals.map(function (it) {
      return '<div class="ck-manual-item"><div class="ck-mi-top"><span class="ck-badge medium">人工</span><span class="ck-mi-title">' + esc(locRuleText(it.title || it.id || '')) + '</span>'
        + (it.manualReason ? '<span class="ck-chip warn">' + esc(manualReasonLabel(it.manualReason)) + '</span>' : '')
        + '<button class="ck-btn xs" data-act="copy-manual" data-id="' + esc(it.id || '') + '">复制</button>'
        + (specManualResolved(it) ? '<span class="ck-chip ok">已人工核对</span><button class="ck-btn xs" data-act="mark" data-target="spec" data-id="' + esc(it.id || '') + '" data-status="open">撤销</button>' : '<button class="ck-btn xs" data-act="mark" data-target="spec" data-id="' + esc(it.id || '') + '" data-status="confirmed">标记已核对</button>')
        + '</div>'
        + (it.detail ? '<div class="ck-mi-body">' + esc(locRuleText(it.detail)) + '</div>' : '')
        + (it.specRef ? '<div class="ck-mi-body"><div class="ck-quote">' + (it.specRef.quote ? esc(it.specRef.quote) : '<span class="ck-muted">（无原文摘录）</span>')
          + (specRefLocation(it.specRef) ? '<span class="ck-q-src">来源：' + esc(specRefLocation(it.specRef)) + '</span>' : '') + '</div>'
          + (it.specRef.expected ? '<div class="ck-mt6"><b>规范要求：</b>' + esc(it.specRef.expected) + '</div>' : '') + '</div>' : '')
        + '</div>';
    }).join('') + '</div>';
    html += '</div></div>';
    return html;
  }

  // ---------- 设计规范（spec 模式） ----------
  function specRightHtml() {
    var tab = CS.docTab || 'specdoc';
    var tabs = [['specdoc', '规范文档', ''], ['tokens', 'Token 表', ''], ['raw', 'JSON 数据', '']];
    var html = tabsHtml(tabs, tab);
    if (tab === 'tokens') html += tokensHtml();
    else if (tab === 'raw') html += rawTokensHtml();
    else html += specDocTabHtml();
    return html;
  }
  function specDocTabHtml() {
    if (!fileExists('design-spec.html')) {
      return '<div class="ck-empty"><b>规范文档尚未生成</b>当前任务没有可预览的 design-spec.html。<br><button class="ck-btn sm" data-act="open-export">重新导出</button></div>';
    }
    return '<div class="ck-frame-wrap"><div class="ck-frame-bar"><button class="ck-btn sm" data-act="open-external" data-target="spec">打开规范文档</button><button class="ck-btn sm" data-act="open-external" data-target="dir">打开目录</button><span class="ck-muted">design-spec.html' + (CS.dirName ? ' · ' + esc(CS.dirName) : '') + '</span></div>'
      + '<iframe class="ck-frame" sandbox="" src="' + esc(artifactUrl('design-spec.html')) + '" title="设计规范文档预览"></iframe></div>';
  }
  function tokensMissingHtml() {
    if (CS.tokensLoading) return '<div class="ck-empty" data-no-i18n>' + L('正在读取 design-tokens.json…', 'Loading design-tokens.json…') + '</div>';
    if (CS.tokensErr) return '<div class="ck-empty" data-no-i18n><b>' + L('Token 读取失败', 'Failed to load tokens') + '</b>' + esc(errText(CS.tokensErr)) + '<br><button class="ck-btn sm" data-act="tokens-reload">' + L('重试', 'Retry') + '</button><div class="ck-muted ck-mt6">' + L('可从结果页点「重新导出」重新生成 design-tokens.json，或检查产物是否被清理。', 'You can click “Export again” on the result page to regenerate design-tokens.json, or check whether the output files were cleaned up.') + '</div></div>';
    return '<div class="ck-empty"><b>' + L('暂无设计 Token', 'No design tokens yet') + '</b>' + L('当前结果没有 design-tokens.json 产物。可重新导出或重新提炼。', 'This result has no design-tokens.json output. Export again or re-run the extraction.') + '</div>';
  }
  async function loadTokens() {
    if (CS.tokens || CS.tokensLoading) return;
    CS.tokensLoading = true; CS.tokensErr = null;
    if (CS.step === 'result') renderRight();
    try {
      var t = await capi('/api/checkup/artifact?id=' + encodeURIComponent(CS.jobId || '') + '&file=design-tokens.json&_=' + Date.now());
      if (t && typeof t === 'object') {
        if (typeof t.content === 'string') { try { t = JSON.parse(t.content); } catch (e) {} }
        else if (t.tokens && typeof t.tokens === 'object') t = t.tokens;
        CS.tokens = t;
      } else throw errObj('E_BAD_JSON', 'design-tokens.json 无法解析');
    } catch (e) { CS.tokensErr = e; }
    CS.tokensLoading = false;
    if (CS.step === 'result') renderRight();
  }
  function swatch(color) { return '<span class="ck-swatch" style="background:' + esc(color || 'transparent') + '" title="' + esc(color || '') + '"></span>'; }
  function colorChip(color, label) { return '<span class="ck-color-chip">' + swatch(color) + '<span class="ck-mono">' + esc(color || '—') + '</span>' + (label ? ' <span class="ck-muted">' + esc(label) + '</span>' : '') + '</span>'; }
  function tokensHtml() {
    var t = CS.tokens;
    if (!t) return tokensMissingHtml();
    var html = '', hasSection = false;
    var gen = t.generation || {}, src = t.source || {}, conf = t.confidence || {};
    var chips = [];
    if (gen.draftMethod) chips.push('<span class="ck-chip brand">' + (gen.draftMethod === 'ai' ? L('AI 归纳', 'AI summary') : L('模板归纳', 'Template summary')) + '</span>');
    if (gen.aiEnabled !== undefined) chips.push('<span class="ck-chip">' + (gen.aiEnabled ? L('AI 增强已开启', 'AI enhancement on') : L('AI 增强未开启', 'AI enhancement off')) + '</span>');
    if (t.generatedAt) chips.push('<span class="ck-chip">' + esc(fmtTime(t.generatedAt)) + '</span>');
    if (src.name) chips.push('<span class="ck-chip" title="' + L('来源文件', 'Source file') + '">' + esc(src.name) + '</span>');
    if (src.pageCount != null) chips.push('<span class="ck-chip">' + (EN() ? num(src.pageCount) + ' pages · ' + num(src.widgetCount) + ' widgets' : num(src.pageCount) + ' 页 · ' + num(src.widgetCount) + ' 元件') + '</span>');
    if (conf.overall) chips.push('<span class="ck-chip ' + (conf.overall === 'low' ? 'warn' : conf.overall === 'high' ? 'ok' : '') + '">' + L('置信度：', 'Confidence: ') + esc(EN() ? ({ high: 'high', medium: 'medium', low: 'low' }[conf.overall] || conf.overall) : ({ high: '高', medium: '中', low: '低' }[conf.overall] || conf.overall)) + '</span>');
    html += '<div class="ck-token-meta">' + chips.join('') + '<span class="ck-grow"></span><button class="ck-btn xs" data-act="copy-tokens">' + L('复制 design-tokens.json', 'Copy design-tokens.json') + '</button></div>';
    var _mrs = (EN() && arr(t.manualReviewEn).length) ? arr(t.manualReviewEn) : arr(t.manualReview);
    if (_mrs.length) {
      var locReview = function (x) {
        var s0 = typeof x === 'string' ? x : JSON.stringify(x);
        if (!EN()) return s0;
        return s0.replace(/^样本不足，请人工确认：/, 'Insufficient samples — manual confirmation needed: ');
      };
      html += '<div class="ck-alert info ck-mb12"><div><b>' + L('待人工确认：', 'Needs manual confirmation:') + '</b><ul>' + _mrs.map(function (x) { return '<li>' + esc(EN() ? String(x) : locReview(x)) + '</li>'; }).join('') + '</ul></div></div>';
    }
    // 颜色
    var color = t.color || {}, pal = arr(color.palette), ch = '';
    if (pal.length) {
      ch += '<table class="ck-tbl"><thead><tr><th>' + L('色值', 'Color') + '</th><th>' + L('角色', 'Role') + '</th><th class="ck-num">' + L('使用次数', 'Usage count') + '</th><th class="ck-num">' + L('页面数', 'Pages') + '</th><th>' + L('备注', 'Notes') + '</th></tr></thead><tbody>';
      pal.forEach(function (p) {
        var pagesN = Array.isArray(p.pages) ? p.pages.length : (p.pages != null ? p.pages : '');
        ch += '<tr><td>' + swatch(p.value) + '<span class="ck-mono">' + esc(p.value || '') + '</span></td><td>' + esc(p.role || '—') + '</td><td class="ck-num">' + (p.count != null ? num(p.count) : '—') + '</td><td class="ck-num">' + (pagesN !== '' ? esc(pagesN) : '—') + '</td><td>' + (p.lowSample ? '<span class="ck-chip warn">' + L('样本偏少', 'Small sample') + '</span>' : '') + '</td></tr>';
      });
      ch += '</tbody></table>';
    }
    var sem = color.semantic || {};
    var semKeys = Object.keys(sem);
    if (semKeys.length) ch += '<div class="ck-subtitle">' + L('语义色', 'Semantic colors') + '</div><div class="ck-color-row">' + semKeys.map(function (k) { return colorChip(sem[k], EN() ? k : ({ success: '成功', warning: '警告', danger: '危险' }[k] || k)); }).join('') + '</div>';
    [['background', '背景色', 'Background'], ['text', '文字色', 'Text color'], ['border', '边框色', 'Border color']].forEach(function (pair) {
      var list = arr(color[pair[0]]);
      if (!list.length) return;
      ch += '<div class="ck-subtitle">' + L(pair[1] + '（' + list.length + '）', pair[2] + ' (' + list.length + ')') + '</div><div class="ck-color-row">' + list.slice(0, 40).map(function (c) { return colorChip(c); }).join('') + (list.length > 40 ? '<span class="ck-muted">' + L('… 共 ' + list.length + ' 个', '… ' + list.length + ' total') + '</span>' : '') + '</div>';
    });
    if (ch) { hasSection = true; html += '<div class="ck-token-sec"><h4>' + L('颜色', 'Color') + '</h4>' + ch + '</div>'; }
    // 字体
    var typo = t.typography || {};
    var famRaw = typo.fontFamily || t.fontFamily || t.fonts;
    if (famRaw && !Array.isArray(famRaw)) famRaw = [famRaw];
    var fams = arr(famRaw).map(function (f) { return typeof f === 'string' ? f : (f && (f.family || f.name || f.fontFamily)) || ''; }).filter(Boolean);
    var scale = arr(typo.scale), th = '';
    if (fams.length) th += '<div class="ck-color-row">' + fams.map(function (f) { return '<span class="ck-chip">' + esc(f) + '</span>'; }).join('') + '</div>';
    if (scale.length) th += '<table class="ck-tbl ck-mt6"><thead><tr><th>' + L('角色', 'Role') + '</th><th class="ck-num">' + L('字号', 'Size') + '</th><th class="ck-num">' + L('字重', 'Weight') + '</th><th class="ck-num">' + L('次数', 'Count') + '</th></tr></thead><tbody>' + scale.map(function (x) {
      return '<tr><td>' + esc(x.role || '—') + '</td><td class="ck-num">' + (x.fontSize != null ? esc(x.fontSize) + 'px' : '—') + '</td><td class="ck-num">' + (x.fontWeight != null ? esc(x.fontWeight) : '—') + '</td><td class="ck-num">' + (x.count != null ? num(x.count) : '—') + '</td></tr>';
    }).join('') + '</tbody></table>';
    if (typo.lineHeight != null || typo.minFontSize != null) th += '<div class="ck-muted ck-mt6">' + (typo.lineHeight != null ? L('行高 ', 'Line height ') + esc(typo.lineHeight) + '　' : '') + (typo.minFontSize != null ? L('最小字号 ', 'Min font size ') + esc(typo.minFontSize) + 'px' : '') + '</div>';
    if (th) { hasSection = true; html += '<div class="ck-token-sec"><h4>' + L('字体', 'Fonts') + '</h4>' + th + '</div>'; }
    // 间距 / 圆角 / 阴影
    var sp = t.spacing || {}, sh = '';
    if (sp.base != null) sh += '<span class="ck-chip">' + L('基准 ', 'Base ') + esc(sp.base) + '</span>';
    if (sp.pageMargin != null) sh += '<span class="ck-chip">' + L('页边距 ', 'Page margin ') + esc(typeof sp.pageMargin === 'object' ? JSON.stringify(sp.pageMargin) : sp.pageMargin) + '</span>';
    arr(sp.scale).forEach(function (v) { sh += '<span class="ck-chip ck-mono">' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</span>'; });
    if (sh) { hasSection = true; html += '<div class="ck-token-sec"><h4>' + L('间距', 'Spacing') + '</h4><div class="ck-color-row">' + sh + '</div></div>'; }
    var rad = t.radius || {}, rh = '';
    if (rad.default != null) rh += '<span class="ck-chip">' + L('默认 ', 'Default ') + esc(rad.default) + '</span>';
    arr(rad.scale).forEach(function (v) { rh += '<span class="ck-chip ck-mono">' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</span>'; });
    if (rh) { hasSection = true; html += '<div class="ck-token-sec"><h4>' + L('圆角', 'Corner radius') + '</h4><div class="ck-color-row">' + rh + '</div></div>'; }
    var shd = arr((t.shadow || {}).levels);
    if (shd.length) { hasSection = true; html += '<div class="ck-token-sec"><h4>' + L('阴影', 'Shadows') + '</h4><div class="ck-color-row">' + shd.map(function (v) { return '<span class="ck-chip ck-mono">' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</span>'; }).join('') + '</div></div>'; }
    // 组件
    var comps = arr(t.components);
    if (comps.length) {
      hasSection = true;
      html += '<div class="ck-token-sec"><h4>' + L('组件', 'Components') + '</h4><table class="ck-tbl"><thead><tr><th>' + L('组件', 'Component') + '</th><th>' + L('尺寸', 'Size') + '</th><th>' + L('样式', 'Style') + '</th><th class="ck-num">' + L('样本', 'Samples') + '</th></tr></thead><tbody>';
      comps.forEach(function (c) {
        var sz = c.size || {}, stl = c.style || {};
        var szTxt = [sz.h != null ? L('高 ', 'H ') + sz.h : '', sz.paddingX != null ? L('内边距 ', 'Padding ') + sz.paddingX : ''].filter(Boolean).join(' · ') || '—';
        var stTxt = Object.keys(stl).filter(function (k) { return stl[k] != null && stl[k] !== ''; }).map(function (k) { return k + ': ' + stl[k]; }).join(' · ') || '—';
        var samples = Array.isArray(c.samples) ? c.samples.length : (c.samples != null ? c.samples : '');
        html += '<tr><td>' + esc(c.type || '—') + (c.lowSample ? ' <span class="ck-chip warn">' + L('样本少', 'Small sample') + '</span>' : '') + '</td><td>' + esc(szTxt) + '</td><td class="ck-mono">' + esc(stTxt) + '</td><td class="ck-num">' + esc(samples) + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    // 布局 / 模式 / 可访问性
    function kvBlock(titleZh, titleEn, obj, labels) {
      if (!obj || typeof obj !== 'object') return '';
      var h = '';
      Object.keys(obj).forEach(function (k) {
        var v = obj[k];
        if (v == null || v === '') return;
        h += '<div class="k">' + esc(labels[k] || k) + '</div><div class="v">' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</div>';
      });
      if (!h) return '';
      hasSection = true;
      return '<div class="ck-token-sec"><h4>' + esc(L(titleZh, titleEn)) + '</h4><div class="ck-kv2">' + h + '</div></div>';
    }
    html += kvBlock('布局', 'Layout', t.layout, { pageWidth: L('页面宽', 'Page width'), pageHeight: L('页面高', 'Page height'), nav: L('导航位置', 'Navigation position'), sidebarWidth: L('侧栏宽', 'Sidebar width'), topbarHeight: L('顶栏高', 'Top bar height'), sidebarBg: L('侧栏底色', 'Sidebar background'), density: L('密度', 'Density'), cardCols: L('卡片列数', 'Card columns') });
    html += kvBlock('模式', 'Patterns', t.patterns, { modal: L('弹窗', 'Modal'), tabs: L('标签页', 'Tabs'), collapse: L('折叠面板', 'Collapsible panels') });
    html += kvBlock('可访问性', 'Accessibility', t.accessibility, { minContrast: L('最小对比度', 'Min contrast'), minTargetSize: L('最小点击区域', 'Min target size') });
    if (arr(conf.lowSampleSections).length) { hasSection = true; html += '<div class="ck-muted">' + L('样本偏少的章节：', 'Sections with small samples: ') + esc(arr(conf.lowSampleSections).join(L('、', ', '))) + '</div>'; }
    if (!hasSection) html += '<pre class="ck-pre">' + esc(JSON.stringify(t, null, 2)) + '</pre>';
    if (EN()) html += '<div class="ck-muted ck-mt6" style="margin-top:10px">Token values, role names and notes above are content generated from the source prototype and stay in Simplified Chinese.</div>';
    return '<div class="ck-tokens" data-no-i18n>' + html + '</div>';
  }
  function rawTokensHtml() {
    var t = CS.tokens;
    if (!t) return tokensMissingHtml();
    return '<div class="ck-frame-wrap" data-no-i18n><div class="ck-frame-bar"><button class="ck-btn sm" data-act="copy-tokens">' + L('复制 JSON', 'Copy JSON') + '</button><span class="ck-muted">design-tokens.json</span></div><pre class="ck-pre">' + esc(JSON.stringify(t, null, 2)) + '</pre></div>';
  }

  // ---------- 交互操作 ----------
  function refreshListRight() {
    if (CS.step !== 'result') return;
    ensureActiveInList();
    var l = document.getElementById('ckList'); if (l) l.innerHTML = listHtml();
    var c = document.getElementById('ckListCount'); if (c) c.textContent = listCountText();
    renderRight();
  }
  function renderRight() {
    if (CS.step !== 'result') return;
    var r = document.getElementById('ckRight');
    var htmlFn = CS.mode === 'spec' ? specRightHtml : checkupRightHtml;
    if (r) { r.innerHTML = htmlFn(); bindEvidence(); }
    if ((CS.docTab === 'tokens' || CS.docTab === 'raw') && !CS.tokens && !CS.tokensLoading && !CS.tokensErr) setTimeout(loadTokens, 0);
  }
  function selectIssue(id) {
    if (!id) return;
    CS.activeIssueId = id; CS.detailTab = 'issue';
    var l = document.getElementById('ckList'); if (l) l.innerHTML = listHtml();
    renderRight();
    var r = document.getElementById('ckRight'); if (r) r.scrollTop = 0;
  }
  function setTab(tab) {
    if (CS.mode === 'spec') CS.docTab = tab; else CS.detailTab = tab;
    renderRight();
    var r = document.getElementById('ckRight'); if (r) r.scrollTop = 0;
  }
  async function markItem(target, itemId, status) {
    if (!CS.jobId || CS.busy || !itemId) return;
    CS.busy = true;
    try {
      await capi('/api/checkup/issue-status', { method: 'POST', body: { id: CS.jobId, target: target, itemId: itemId, status: status } });
      var r = await capi('/api/checkup/result?id=' + encodeURIComponent(CS.jobId));
      if (r && r.view) { CS.view = r.view; CS.result = r.checkup || CS.result; if (Array.isArray(r.files)) CS.files = r.files; }
      ensureActiveInList();
      var l = document.getElementById('ckList'); if (l) l.innerHTML = listHtml();
      var c = document.getElementById('ckListCount'); if (c) c.textContent = listCountText();
      renderRight();
      toast(L('标注已保存：' + (STATUS[status] || status) + '。可随时再点一次取消标注。', 'Annotation saved: ' + T(STATUS[status] || status) + '. Click again anytime to clear the mark.'));
    } catch (e) { toast(L('标注失败：' + errText(e) + '。请稍后重试。', 'Failed to annotate: ' + errText(e) + '. Try again later.'), true); }
    CS.busy = false;
  }
  function copyText(text, okMsg) {
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        toast(ok ? (okMsg || L('已复制。', 'Copied.')) : L('复制失败，请手动选择文本复制。', 'Copy failed; select the text and copy it manually.'), !ok);
      } catch (e) { toast(L('复制失败：' + ((e && e.message) || e) + '。请手动选择文本复制。', 'Copy failed: ' + ((e && e.message) || e) + '. Select the text and copy it manually.'), true); }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { toast(okMsg || L('已复制。', 'Copied.')); }, fallback);
    else fallback();
  }
  function copyTokens() {
    var t = CS.tokens;
    if (!t) { toast(L('Token 数据尚未加载，请稍等或点「重试」。', 'Tokens are not loaded yet. Please wait or click “Retry”.'), true); loadTokens(); return; }
    copyText(JSON.stringify(t, null, 2), L('已复制 design-tokens.json。', 'Copied design-tokens.json.'));
  }
  async function openExternal(target, file, id) {
    var jid = id || CS.jobId;
    if (!jid) return;
    var body = { id: jid, target: target };
    if (file) body.file = file;
    try { await capi('/api/checkup/open', { method: 'POST', body: body }); }
    catch (e) {
      var who = target === 'dir' ? L('目录', 'folder') : (target === 'spec' ? L('规范文档', 'spec document') : L('报告', 'report'));
      toast(L('打不开' + who + '：', 'Cannot open the ' + who + ': ') + errText(e), true);
    }
  }
  async function deleteCurrent() {
    if (!CS.jobId) return;
    if (!window.confirm(L('删除当前体检记录及其产物文件？此操作不可恢复。', 'Delete this checkup record and its output files? This cannot be undone.'))) return;
    try {
      await capi('/api/checkup/history/delete', { method: 'POST', body: { id: CS.jobId } });
      toast(L('已删除。', 'Deleted.'));
      CS.jobId = null; CS.result = null; CS.view = null; CS.files = []; CS.dirName = ''; CS.activeIssueId = null;
      try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
      CS.step = 'prepare'; CS.preview = null; CS.error = null; CS.aiNotice = null; CS.tokens = null; CS.tokensErr = null; CS.tokensLoading = false;
      render();
      if (CS.history.open) loadHistory(CS.history.page || 1);
      notifyHistoryChanged();
    } catch (e) { toast(L('删除失败：' + errText(e) + '。请稍后重试。', 'Delete failed: ' + errText(e) + '. Try again later.'), true); }
  }
  function switchMode(mode) {
    if ((mode !== 'checkup' && mode !== 'spec') || mode === CS.mode || CS.step === 'running') return;
    if (CS.step === 'result' && CS.jobId) {
      if (!window.confirm(L('切换模式将返回准备步骤；当前结果仍保存在历史记录中，可从历史打开。', 'Switching modes returns to the prepare step; the current result is still saved in History and can be opened from there.'))) return;
    }
    stopPolling();
    try { localStorage.setItem('cyrh.ckmode.v1', mode); localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
    CS.mode = mode; CS.step = 'prepare'; CS.preview = null; CS.error = null; CS.aiNotice = null; CS.busy = false;
    CS.jobId = null; CS.result = null; CS.view = null; CS.files = []; CS.dirName = ''; CS.activeIssueId = null; CS.running = null;
    CS.tokens = null; CS.tokensErr = null; CS.tokensLoading = false; CS.exportUi = null; CS.cancelRequested = false;
    CS.opts.aiSemantic = false; CS.opts.aiSpecEnhance = false;
    CS.detailTab = 'issue'; CS.docTab = 'specdoc'; CS.running = null;
    if (CS.spec) { CS.spec.parsed = null; CS.spec.parse = { loading: false, error: null }; }
    render();
    ensureUploads();
  }
  async function checkModelInfo() {
    try {
      var c = await capi('/api/config');
      var list = Array.isArray(c.models) ? c.models : [];
      var has = !!(c.hasKey || list.some(function (m) { return m && m.hasKey; }));
      CS.hasModel = has;
      if (!has) {
        CS.aiModels = { semantic: 'no-model', specEnhance: 'no-model' };
        if (CS.opts.aiSemantic || CS.opts.aiSpecEnhance) {
          CS.opts.aiSemantic = false; CS.opts.aiSpecEnhance = false;
          CS.aiNotice = '未检测到已配置的模型，AI 开关已自动关闭（使用离线规则模式）。';
        }
      } else if (CS.aiModels) {
        if (CS.aiModels.semantic === 'no-model') CS.aiModels.semantic = null;
        if (CS.aiModels.specEnhance === 'no-model') CS.aiModels.specEnhance = null;
      }
    } catch (e) { /* 未知：不置灰 */ }
    if (CS.step === 'prepare') render();
  }

  // ---------- 历史抽屉 ----------
  function historyHtml() {
    var h = CS.history;
    if (!h.open) return '';
    return '<div class="ck-hist-mask" data-act="close-history"></div><aside class="ck-hist" role="dialog" aria-label="体检历史">'
      + '<div class="ck-hist-hd"><b>体检历史</b><span class="ck-count" id="ckHistCount">共 ' + (h.total || 0) + ' 条</span><span class="ck-grow"></span><button class="ck-btn sm ghost" data-act="close-history">关闭</button></div>'
      + '<div class="ck-hist-tools"><input type="search" id="ckHistQ" placeholder="搜索项目名 / 文件名" value="' + esc(h.q) + '" spellcheck="false">'
      + '<select id="ckHistMode"><option value="">全部模式</option><option value="checkup"' + (h.mode === 'checkup' ? ' selected' : '') + '>原型体检</option><option value="spec"' + (h.mode === 'spec' ? ' selected' : '') + '>提炼设计规范</option></select>'
      + '<button class="ck-btn sm" data-act="history-refresh">刷新</button></div>'
      + '<div class="ck-hist-list" id="ckHistList">' + histListHtml() + '</div>'
      + '<div class="ck-hist-ft" id="ckHistFt">' + histFootHtml() + '</div></aside>';
  }
  function histItemHtml(it) {
    var id = it.id || it.jobId || '';
    var name = it.title || it.name || it.fileName || it.projectName || it.dirName || '未命名项目';
    var mode = it.mode || (it.inputKind === 'spec' ? 'spec' : 'checkup');
    var time = it.generatedAt || it.createdAt || it.finishedAt || it.time || '';
    var kind = it.inputKind || it.kind || (it.input && it.input.kind) || '';
    var stats = it.stats || it.summary || {};
    var total = stats && stats.total != null ? num(stats.total) : (it.total != null ? num(it.total) : null);
    var sc = it.specCompare || it.spec || null;
    var failN = sc && sc.fail != null ? num(sc.fail) : (it.specFail != null ? num(it.specFail) : null);
    var manualN = sc && sc.manual != null ? num(sc.manual) : (it.specManual != null ? num(it.specManual) : null);
    var meta = [];
    meta.push('<span class="ck-chip ' + (mode === 'spec' ? '' : 'brand') + '">' + (mode === 'spec' ? '提炼设计规范' : '原型体检') + '</span>');
    if (kind) meta.push('<span>' + esc(INPUT_KIND[kind] || String(kind)) + '</span>');
    if (time) meta.push('<span>' + esc(fmtTime(time)) + '</span>');
    if (mode !== 'spec' && total != null) meta.push('<span>问题 ' + total + '</span>');
    if (failN != null) meta.push('<span' + (failN > 0 ? ' style="color:var(--danger)"' : '') + '>规范不符合 ' + failN + (manualN != null ? ' · 人工核对 ' + manualN : '') + '</span>');
    if (it.status && it.status !== 'done' && it.status !== 'ok') meta.push('<span class="ck-chip warn">' + esc(it.status) + '</span>');
    return '<div class="ck-hist-item"><div class="ck-hi-top"><span class="ck-hi-name" title="' + esc(name) + '">' + esc(name) + '</span></div>'
      + '<div class="ck-hi-meta">' + meta.join('') + '</div>'
      + '<div class="ck-hi-acts"><button class="ck-btn xs pri" data-act="hist-open" data-id="' + esc(id) + '" data-mode="' + esc(mode) + '">打开</button>'
      + '<button class="ck-btn xs" data-act="hist-dir" data-id="' + esc(id) + '">目录</button>'
      + '<button class="ck-btn xs danger" data-act="hist-delete" data-id="' + esc(id) + '">删除</button></div></div>';
  }
  function histListHtml() {
    var h = CS.history;
    if (h.err) return '<div class="ck-empty"><b>加载失败</b>' + esc(errText(h.err)) + '<br><button class="ck-btn sm" data-act="history-refresh">重试</button></div>';
    if (h.loading && !h.items.length) return '<div class="ck-empty">正在加载…</div>';
    if (!h.items.length) return '<div class="ck-empty"><b>还没有体检记录</b>' + ((h.q || h.mode) ? '换个关键词或清空筛选试试' : '完成一次体检或规范提炼后，结果会出现在这里') + '</div>';
    return h.items.map(histItemHtml).join('');
  }
  function histFootHtml() {
    var h = CS.history;
    var page = h.page || 1, pages = Math.max(1, h.pages || 1);
    return '<span>' + (h.loading ? '加载中…' : ('第 ' + page + ' / ' + pages + ' 页')) + '</span><span class="ck-grow"></span>'
      + '<button class="ck-btn sm" data-act="hist-prev"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>'
      + '<button class="ck-btn sm" data-act="hist-next"' + (page >= pages ? ' disabled' : '') + '>下一页</button>';
  }
  function refreshHistResults() {
    var l = document.getElementById('ckHistList'); if (l) l.innerHTML = histListHtml();
    var f = document.getElementById('ckHistFt'); if (f) f.innerHTML = histFootHtml();
    var c = document.getElementById('ckHistCount'); if (c) c.textContent = '共 ' + (CS.history.total || 0) + ' 条';
  }
  async function loadHistory(page) {
    var h = CS.history;
    h.loading = true; h.err = null;
    if (page) h.page = page;
    refreshHistResults();
    var qs = 'page=' + encodeURIComponent(h.page || 1) + '&size=' + encodeURIComponent(h.size || 20);
    if (h.q && h.q.trim()) qs += '&q=' + encodeURIComponent(h.q.trim());
    if (h.mode) qs += '&mode=' + encodeURIComponent(h.mode);
    try {
      var r = await capi('/api/checkup/history?' + qs);
      h.items = arr(r.items);
      h.total = numOr(r.total, h.items.length);
      h.page = numOr(r.page, h.page) || 1;
      h.size = numOr(r.size, h.size) || 20;
      h.pages = numOr(r.pages, Math.max(1, Math.ceil(h.total / h.size))) || 1;
    } catch (e) { h.err = e; h.items = []; h.total = 0; }
    h.loading = false;
    if (CS.history.open) refreshHistResults();
  }
  function openHistory() {
    var h = CS.history;
    h.open = true; h.err = null;
    var hr = document.getElementById('ckHistRoot');
    if (hr) hr.innerHTML = historyHtml();
    loadHistory(h.page || 1);
  }
  function closeHistory() {
    var h = CS.history;
    h.open = false; h.err = null;
    if (h.timer) { clearTimeout(h.timer); h.timer = null; }
    var hr = document.getElementById('ckHistRoot');
    if (hr) hr.innerHTML = '';
  }
  async function openHistoryItem(id, mode) {
    if (!id) return false;
    if (CS.busy) { toast('正在处理，请稍后再试。'); return false; }
    if (CS.step === 'running') { toast('体检正在运行，等完成后再打开其他记录。', true); return false; }
    CS.busy = true;
    try {
      var r = await capi('/api/checkup/result?id=' + encodeURIComponent(id));
      closeHistory();
      CS.jobId = id;
      CS.mode = mode === 'spec' ? 'spec' : 'checkup';
      applyResult(r, CS.mode);
      CS.busy = false;
      return true;
    } catch (e) {
      if (e.status === 404 || e.code === 'E_NOT_FOUND') toast(L('任务产物已不在，可能被清理。可重新体检一次。', 'The task outputs are gone (possibly cleaned up). Run the checkup again.'), true);
      else toast(L('打开失败：' + errText(e) + '。请稍后重试。', 'Failed to open: ' + errText(e) + '. Try again later.'), true);
      CS.busy = false;
      return false;
    }
  }
  async function deleteHistory(id) {
    if (!id) return;
    if (!window.confirm(L('删除这条体检记录及其产物文件？此操作不可恢复。', 'Delete this checkup record and its output files? This cannot be undone.'))) return;
    try {
      await capi('/api/checkup/history/delete', { method: 'POST', body: { id: id } });
      toast(L('已删除。', 'Deleted.'));
      if (CS.jobId === id) {
        CS.jobId = null; CS.result = null; CS.view = null; CS.files = []; CS.dirName = ''; CS.activeIssueId = null;
        CS.step = 'prepare'; CS.preview = null; CS.error = null; CS.aiNotice = null; CS.tokens = null; CS.tokensErr = null; CS.tokensLoading = false;
        render();
        if (CS.history.open) { var hr = document.getElementById('ckHistRoot'); if (hr) hr.innerHTML = historyHtml(); }
      }
      loadHistory(CS.history.page || 1);
      notifyHistoryChanged();
    } catch (e) { toast(L('删除失败：' + errText(e) + '。请稍后重试。', 'Delete failed: ' + errText(e) + '. Try again later.'), true); }
  }

  // ---------- 导出弹层 ----------
  function openExport() {
    if (!CS.jobId) return;
    CS.exportUi = {
      busy: false,
      formats: { html: true, docx: true, pdf: true },
      specDoc: CS.mode === 'spec',
      result: null, error: null
    };
    renderModal();
  }
  function closeExport() {
    if (CS.exportUi && CS.exportUi.busy) return;
    CS.exportUi = null;
    renderModal();
  }
  function renderModal() {
    var el = document.getElementById('ckModalRoot');
    if (el) el.innerHTML = modalHtml();
  }
  function exportWarnText(w) {
    if (!w) return '';
    if (typeof w === 'string') return w;
    var s = w.detail || w.message || '';
    if (w.code) s = s ? s + '（' + w.code + '）' : w.code;
    return s || JSON.stringify(w);
  }
  function modalHtml() {
    var e = CS.exportUi;
    if (!e) return '';
    var isSpec = CS.mode === 'spec';
    var title = L('重新导出', 'Export again'), body = '';
    if (e.busy) {
      var labels = ['HTML']; if (e.formats.docx) labels.push('Word'); if (e.formats.pdf) labels.push('PDF');
      body = '<div class="ck-modal-p">' + L('正在生成所选格式（', 'Generating the selected formats (') + esc(labels.join(' / ')) + ((isSpec && e.specDoc) ? L('，并重新生成规范文档 Word / PDF', ', and regenerating the spec document in Word / PDF') : '') + L('）…', ')…')
        + '<br><span class="ck-muted">' + L('PDF 可能需要十几秒；生成过程中请保持应用运行。', 'PDF may take a dozen seconds; keep the app running while generating.') + '</span></div>'
        + '<div class="ck-modal-ft"><button class="ck-btn" data-act="close-export" disabled>' + L('关闭', 'Close') + '</button></div>';
    } else if (e.result) {
      var r = e.result, files = r.files || {};
      var names = { html: L('HTML 报告', 'HTML report'), docx: L('Word 报告', 'Word report'), pdf: L('PDF 报告', 'PDF report'), specHtml: L('规范文档 HTML', 'Spec document HTML'), specDocx: L('规范文档 Word', 'Spec document Word'), specPdf: L('规范文档 PDF', 'Spec document PDF') };
      var done = Object.keys(files).filter(function (k) { return files[k]; });
      body = '<div class="ck-alert ok"><div>' + L('导出完成', 'Export complete') + (r.durationMs != null ? L('（用时 ', ' (took ') + esc(fmtElapsed(r.durationMs)) + L('）', ')') : '') + '</div></div>';
      if (done.length) body += '<div class="ck-kv2">' + done.map(function (k) { return '<div class="k">' + esc(names[k] || k) + '</div><div class="v ck-mono">' + esc(files[k]) + '</div>'; }).join('') + '</div>';
      if (arr(r.warnings).length) body += '<div class="ck-alert warn"><div><b>' + L('部分格式未生成：', 'Some formats were not generated:') + '</b><ul>' + arr(r.warnings).map(function (w) { return '<li>' + esc(exportWarnText(w)) + '</li>'; }).join('') + '</ul></div></div>';
      body += '<div class="ck-modal-ft"><button class="ck-btn" data-act="open-external" data-target="dir">' + L('打开目录', 'Open folder') + '</button>'
        + '<button class="ck-btn" data-act="open-external" data-target="' + (isSpec ? 'spec' : 'report') + '">' + L('打开', 'Open ') + L(isSpec ? '规范文档' : '报告', isSpec ? 'spec document' : 'report') + '</button>'
        + '<button class="ck-btn pri" data-act="close-export">' + L('完成', 'Done') + '</button></div>';
    } else if (e.error) {
      body = errorAlertHtml(e.error) + '<div class="ck-modal-ft"><button class="ck-btn" data-act="close-export">' + L('关闭', 'Close') + '</button><button class="ck-btn pri" data-act="do-export">' + L('重试', 'Retry') + '</button></div>';
    } else {
      var outLabel = L(isSpec ? '文档' : '报告', isSpec ? 'document' : 'report');
      body = '<div class="ck-modal-p">' + L('不重跑检查，按当前标注状态重新生成' + (isSpec ? '产物' : '报告') + '。HTML ' + outLabel + '始终生成。', 'Does not re-run the check; regenerates the ' + outLabel + ' using the current annotation status. The HTML ' + outLabel + ' is always generated.') + '</div>'
        + '<div class="ck-checks">'
        + '<label class="ck-check disabled" title="' + L('固定生成', 'Always generated') + '"><input type="checkbox" checked disabled>' + L('HTML ' + outLabel + '（固定）', 'HTML ' + outLabel + ' (always generated)') + '</label>'
        + '<label class="ck-check"><input type="checkbox" id="ckExDocx"' + (e.formats.docx ? ' checked' : '') + '>' + L('Word ' + outLabel, 'Word ' + outLabel) + '</label>'
        + '<label class="ck-check"><input type="checkbox" id="ckExPdf"' + (e.formats.pdf ? ' checked' : '') + '>PDF ' + outLabel + '</label></div>'
        + (isSpec ? '<label class="ck-check" style="align-self:flex-start"><input type="checkbox" id="ckExSpecDoc"' + (e.specDoc ? ' checked' : '') + '>' + L('同时重新生成规范文档 Word / PDF', 'Also regenerate the spec document in Word / PDF') + '</label>' : '')
        + '<div class="ck-modal-ft"><button class="ck-btn" data-act="close-export">' + L('取消', 'Cancel') + '</button><button class="ck-btn pri" data-act="do-export">' + L('开始导出', 'Start export') + '</button></div>';
    }
    return '<div class="ck-modal-mask" data-act="export-mask"><div class="ck-modal" role="dialog" aria-label="' + esc(title) + '" data-no-i18n><h3>' + esc(title) + '</h3>' + body + '</div></div>';
  }
  function exportDoneText(r) {
    var files = (r && r.files) || {}, out = [];
    if (files.html) out.push('HTML');
    if (files.docx) out.push('Word');
    if (files.pdf) out.push('PDF');
    if (files.specHtml || files.specDocx || files.specPdf) out.push(L('规范文档', 'spec document'));
    var s = L('已生成 ', 'Generated ') + (out.join(L('、', ', ')) || L('文件', 'files')) + L('。可点「打开目录」查看或发送。', '. Click “Open folder” to view or share them.');
    if (arr(r && r.warnings).length) s += L('部分格式未完成，原因见弹窗说明。', ' Some formats were not generated; see the dialog for details.');
    return s;
  }
  async function doExport() {
    var e = CS.exportUi;
    if (!e || e.busy) return;
    if (!CS.jobId) return;
    e.busy = true; e.error = null; e.result = null;
    renderModal();
    var fmts = ['html']; if (e.formats.docx) fmts.push('docx'); if (e.formats.pdf) fmts.push('pdf');
    var body = { id: CS.jobId, formats: fmts };
    if (CS.mode === 'spec') body.specDoc = !!e.specDoc;
    try {
      var r = await capi('/api/checkup/export', { method: 'POST', body: body });
      e.busy = false; e.result = r || {};
      try {
        var rr = await capi('/api/checkup/result?id=' + encodeURIComponent(CS.jobId));
        if (rr && CS.jobId) { CS.files = Array.isArray(rr.files) ? rr.files : CS.files; if (rr.view) CS.view = rr.view; if (rr.checkup) CS.result = rr.checkup; }
      } catch (e2) { /* 忽略刷新失败 */ }
      toast(exportDoneText(r));
      renderModal();
      if (CS.step === 'result') renderRight();
    } catch (err) {
      e.busy = false; e.error = err;
      renderModal();
    }
  }

  // ---------- 事件委托 ----------
  function onClick(ev) {
    var root = document.getElementById('checkupView');
    if (!root || ev.target === root) return;
    var actEl = ev.target.closest ? ev.target.closest('[data-act]') : null;
    var act = actEl ? actEl.dataset.act : '';
    if (!act) {
      var row = ev.target.closest ? ev.target.closest('.ck-issue[data-issue]') : null;
      if (row && CS.step === 'result' && CS.mode === 'checkup') { selectIssue(row.dataset.issue); return; }
      var z = ev.target.closest ? ev.target.closest('.ck-drop, .ck-file[data-drop]') : null;
      if (z && CS.step === 'prepare' && !CS.busy) pickForZone(z.dataset.drop);
      return;
    }
    if (act === 'export-mask') { if (ev.target === actEl) closeExport(); return; }
    switch (act) {
      case 'close-checkup': closePanel(); break;
      case 'open-history': openHistory(); break;
      case 'close-history': closeHistory(); break;
      case 'history-refresh': loadHistory(CS.history.page || 1); break;
      case 'hist-prev': if ((CS.history.page || 1) > 1) loadHistory(CS.history.page - 1); break;
      case 'hist-next': if ((CS.history.page || 1) < (CS.history.pages || 1)) loadHistory(CS.history.page + 1); break;
      case 'hist-open': openHistoryItem(actEl.dataset.id, actEl.dataset.mode); break;
      case 'hist-dir': openExternal('dir', null, actEl.dataset.id); break;
      case 'hist-delete': deleteHistory(actEl.dataset.id); break;
      case 'mode': switchMode(actEl.dataset.mode); break;
      case 'pick-proto-file': openPicker('#ckProtoFile'); break;
      case 'pick-proto-folder': openPicker('#ckProtoDir'); break;
      case 'pick-spec-file': openPicker('#ckSpecFile'); break;
      case 'retry-proto': retryProto(); break;
      case 'retry-spec': retrySpec(); break;
      case 'retry-spec-parse': retrySpecParse(); break;
      case 'remove-proto': clearProto(); break;
      case 'remove-spec': clearSpec(); break;
      case 'start-check': validateAndPreview(); break;
      case 'back-prepare': CS.step = 'prepare'; CS.error = null; CS.preview = null; render(); break;
      case 'confirm-start': doStart(); break;
      case 'cancel-run': cancelRun(); break;
      case 'go-prepare': goPrepare(true); break;
      case 'recheck': recheck(); break;
      case 'delete-current': deleteCurrent(); break;
      case 'open-export': openExport(); break;
      case 'close-export': closeExport(); break;
      case 'do-export': doExport(); break;
      case 'open-external': openExternal(actEl.dataset.target, actEl.dataset.file || null, actEl.dataset.id || null); break;
      case 'tab': setTab(actEl.dataset.tab); break;
      case 'tab-spec': if (CS.mode === 'checkup' && hasSpecCompare()) setTab('spec'); else if (hasSpecCompare()) { CS.mode = 'checkup'; render(); setTab('spec'); } else toast(L('本次未上传规范，没有规范比对结果。', 'No spec was uploaded, so there are no spec comparison results.'), false); break;
      case 'toggle-group': CS.collapsedGroups[actEl.dataset.key] = !CS.collapsedGroups[actEl.dataset.key]; var gl = document.getElementById('ckList'); if (gl) gl.innerHTML = listHtml(); break;
      case 'filter-cat': var cat = actEl.dataset.cat || ''; CS.filters.category = CS.filters.category === cat ? '' : cat; var fc = document.getElementById('ckFilterCat'); if (fc) fc.value = CS.filters.category; refreshListRight(); break;
      case 'clear-filters':
        CS.filters = { q: '', severity: '', category: '', page: '', status: '', sort: 'sev' };
        CS.collapsedGroups = {}; ensureActiveInList(); render(); break;
      case 'toggle-spec-open': CS.specAllOpen = !CS.specAllOpen; renderRight(); break;
      case 'mark': markItem(actEl.dataset.target, actEl.dataset.id, actEl.dataset.status); break;
      case 'copy-manual-all': var msAll = arr(CS.view && CS.view.specCompare && CS.view.specCompare.items).filter(specItemIsManual); copyText(manualListText(msAll), '已复制人工核对清单'); break;
      case 'copy-manual': var mi = null; arr(CS.view && CS.view.specCompare && CS.view.specCompare.items).forEach(function (x) { if (x && x.id === actEl.dataset.id) mi = x; }); if (mi) copyText(manualListText([mi]), '已复制该条款'); break;
      case 'tokens-reload': CS.tokens = null; CS.tokensErr = null; CS.tokensLoading = false; loadTokens(); break;
      case 'open-sysset':
        if (typeof window.openSystemSettings === 'function') { window.openSystemSettings(); break; }
        fetch('/api/open-system-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          .then(function (r) { return r.json(); })
          .then(function (j) { toast((j && j.ok === false) ? L((j.error || '打不开系统设置') + '，请手动打开 macOS「系统设置 → 隐私与安全性 → 文件和文件夹」', 'Cannot open System Settings; open macOS “System Settings → Privacy & Security → Files and Folders” manually') : L('已打开系统设置。', 'System Settings opened.'), !!(j && j.ok === false)); })
          .catch(function () { toast(L('打不开系统设置，请手动打开 macOS「系统设置 → 隐私与安全性 → 文件和文件夹」', 'Cannot open System Settings; open macOS “System Settings → Privacy & Security → Files and Folders” manually'), true); });
        break;
      case 'copy-tokens': copyTokens(); break;
    }
  }
  function pickForZone(zone) {
    if (zone === 'spec') openPicker('#ckSpecFile');
    else openPicker('#ckProtoFile');
  }
  function onInput(ev) {
    var t = ev.target; if (!t || !t.id) return;
    if (t.id === 'ckFilterQ') { CS.filters.q = t.value || ''; refreshListRight(); }
    else if (t.id === 'ckHistQ') {
      var h = CS.history; h.q = t.value || '';
      if (h.timer) clearTimeout(h.timer);
      h.timer = setTimeout(function () { loadHistory(1); }, 280);
    }
  }
  function onChange(ev) {
    var t = ev.target; if (!t || !t.id) return;
    var id = t.id;
    if (id === 'ckProtoFile') { var f = t.files && t.files[0]; if (f) pickProtoFile(f); }
    else if (id === 'ckProtoDir') { pickProtoDir(t.files); t.value = ''; }
    else if (id === 'ckSpecFile') { var sf = t.files && t.files[0]; if (sf) pickSpecFile(sf); t.value = ''; }
    else if (id === 'ckFilterSev') { CS.filters.severity = t.value; refreshListRight(); }
    else if (id === 'ckFilterCat') { CS.filters.category = t.value; refreshListRight(); }
    else if (id === 'ckFilterPage') { CS.filters.page = t.value; refreshListRight(); }
    else if (id === 'ckFilterStatus') { CS.filters.status = t.value; refreshListRight(); }
    else if (id === 'ckFilterSort') { CS.filters.sort = t.value; refreshListRight(); }
    else if (id === 'ckFilterGroup') { CS.grouped = !!t.checked; refreshListRight(); }
    else if (id === 'ckAiSemantic') { CS.opts.aiSemantic = !!t.checked; CS.aiNotice = null; render(); }
    else if (id === 'ckAiSpec') { CS.opts.aiSpecEnhance = !!t.checked; CS.aiNotice = null; render(); }
    else if (id === 'ckFmtDocx' || id === 'ckFmtPdf') {
      var fname = id === 'ckFmtDocx' ? 'docx' : 'pdf';
      var idx = CS.opts.formats.indexOf(fname);
      if (t.checked && idx < 0) CS.opts.formats.push(fname);
      if (!t.checked && idx >= 0) CS.opts.formats.splice(idx, 1);
      render();
    }
    else if (id === 'ckHistMode') { CS.history.mode = t.value || ''; loadHistory(1); }
    else if (id === 'ckExDocx' && CS.exportUi) { CS.exportUi.formats.docx = !!t.checked; }
    else if (id === 'ckExPdf' && CS.exportUi) { CS.exportUi.formats.pdf = !!t.checked; }
    else if (id === 'ckExSpecDoc' && CS.exportUi) { CS.exportUi.specDoc = !!t.checked; }
  }

  // ---------- 初始化 ----------
  function init() {
    var root = ensureRoot();
    if (!root || root.dataset.ckBound === '1') return;
    root.dataset.ckBound = '1';
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('input', onInput);
    root.addEventListener('dragover', onDragOver);
    root.addEventListener('dragleave', onDragLeave);
    root.addEventListener('drop', onDrop);
    document.addEventListener('keydown', onKeydown, true);
    root.hidden = true;
    render();
  }

  window.CheckupUI = {
    enter: enter,
    leave: leave,
    openPanel: openPanel,
    closePanel: closePanel,
    openItem: openHistoryItem,
    isRunning: isRunning,
    pollOnce: function () { if (CS.step === 'running') { try { if (!CS.pollStopped) return; startPolling(); } catch (e) {} } },
    forget: function (id) {
      if (!id) return;
      try {
        var h = CS.history;
        if (h && Array.isArray(h.items)) {
          h.items = h.items.filter(function (it) { return String(it.id) !== String(id); });
          if (h.total > 0) h.total = Math.max(0, h.total - 1);
        }
        if (CS.jobId === id) { CS.jobId = null; CS.result = null; CS.view = null; CS.files = []; }
      } catch (e) {}
    },
    getMode: function () { return CS.mode; }
    ,
    getRunning: function () {
      try {
        if (!isRunning()) return null;
        var r = CS.running || {};
        var list = arr(r.stages);
        var cur = list.filter(function (s) { return s.status === 'current'; })[0];
        var done = list.filter(function (s) { return s.status === 'done'; }).length;
        var title = (CS.mode === 'spec'
          ? ((CS.spec && CS.spec.fileName) || (CS.proto && CS.proto.fileName))
          : ((CS.proto && CS.proto.fileName) || (CS.spec && CS.spec.fileName))) || '';
        return {
          id: CS.jobId, mode: CS.mode,
          title: title || (CS.mode === 'spec' ? T('提炼设计规范') : T('原型文件')),
          stage: cur ? T(cur.label || cur.key || '') : '',
          detail: r.canceling ? T('正在取消…') : '',
          elapsedMs: r.elapsedMs || 0, done: done, total: list.length
        };
      } catch (e) { return null; }
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
