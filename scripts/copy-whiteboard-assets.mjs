import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const root = 'public/excalidraw-assets';
mkdirSync(root, { recursive: true });
cpSync('node_modules/@excalidraw/excalidraw/dist/prod/fonts', join(root, 'fonts'), { recursive: true });
console.log('白板离线字体已复制：Excalidraw');
