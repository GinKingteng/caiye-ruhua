import { importHtmlToRp1Spec } from './vendor/zee-rp/scripts/html-import.mjs';
const r = await importHtmlToRp1Spec('/tmp/bgdiv.html', { assetsDir: '/tmp/bg-assets3' });
const rp1 = r.rp1Text || '';
const lines = rp1.split('\n').filter(l => /box #|label #/.test(l));
lines.slice(0,6).forEach(l => console.log(l.trim().slice(0,120)));
