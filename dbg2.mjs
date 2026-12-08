import { importHtmlToRp1Spec } from './vendor/zee-rp/scripts/html-import.mjs';
const r = await importHtmlToRp1Spec('/tmp/bgdiv.html', { assetsDir: '/tmp/bg-assets' });
console.log('keys:', Object.keys(r));
const root = r.spec.pages[0].root;
console.log('root:', root.kind, root.w+'x'+root.h, 'children', (root.children||[]).length);
(root.children||[]).forEach(c => console.log(' -', c.kind, c.alt || c.id || '', c.w+'x'+c.h, 'kids', (c.children||[]).length));
