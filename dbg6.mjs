import { importHtmlToRp1Spec } from './vendor/zee-rp/scripts/html-import.mjs';
const r = await importHtmlToRp1Spec('/tmp/bgdiv.html', { assetsDir: '/tmp/bg-assets5' });
console.log(r.rp1Text.split('\n').slice(0,14).join('\n'));
