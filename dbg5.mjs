import { importHtmlToRp1Spec } from './vendor/zee-rp/scripts/html-import.mjs';
const r = await importHtmlToRp1Spec('/tmp/bgdiv.html', { assetsDir: '/tmp/bg-assets4' });
const all=[]; (function w(n){if(!n)return;all.push(n);(n.children||[]).forEach(w);})(r.spec.pages[0].root);
console.log('nodes', all.length);
all.forEach(n=>console.log(' ', n.id, n.kind, n.w+'x'+n.h, 'src='+(n.src||''), 'fill='+(n.fill||'')));
