// Builds service/webos-icons.js: the app's icon table redrawn from Lucide (ISC), one stroke style on a 24 grid.
// Usage: node tools/build-icons.mjs        (needs devDependencies lucide-static and svgo)
// Brand marks (imdb, reddit, x, facebook, youtube, vlc, trakt, android, linux, windows, macos) and "symbol" stay as the app draws them.
import fs from 'node:fs';
import { optimize } from 'svgo';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const lucide = `${root}node_modules/lucide-static/icons/`;

// App icon name -> Lucide icon name
const MAP = {
    'in-cinema': 'clapperboard', remote: 'tv-minimal-play', link: 'link', 'magnet-link': 'magnet', help: 'circle-help',
    'search-outline': 'search', search: 'search', 'home-outline': 'house', home: 'house',
    'discover-outline': 'compass', discover: 'compass', 'library-outline': 'library', library: 'library',
    'addons-outline': 'puzzle', addons: 'puzzle', 'settings-outline': 'settings', settings: 'settings',
    'filters-outline': 'sliders-horizontal', filters: 'sliders-horizontal', 'calendar-outline': 'calendar', calendar: 'calendar', 'calendar-thin': 'calendar',
    trailer: 'clapperboard', 'add-to-library': 'bookmark-plus', 'remove-from-library': 'bookmark-check', details: 'info', memory: 'memory-stick',
    'play-outline': 'play', play: 'play', 'external-player': 'square-arrow-out-up-right',
    'series-outline': 'tv', series: 'tv', megaphone: 'megaphone', 'channels-outline': 'satellite-dish', channels: 'satellite-dish',
    actors: 'users', 'anime-outline': 'sparkles', anime: 'sparkles', 'tv-outline': 'tv', tv: 'tv',
    'star-rating-full': 'star', 'star-rating-half': 'star-half', download: 'download', language: 'languages',
    'movies-outline': 'film', movies: 'film', 'cloud-library': 'cloud', 'chevron-back': 'chevron-left', 'sort-up-down': 'arrow-up-down',
    'caret-down': 'chevron-down', 'caret-up': 'chevron-up', 'chevron-forward': 'chevron-right', 'chevron-down': 'chevron-down', 'chevron-up': 'chevron-up',
    'more-vertical': 'ellipsis-vertical', 'more-horizontal': 'ellipsis', 'open-in-browser': 'globe',
    'thumbs-up-outline': 'thumbs-up', 'thumbs-up': 'thumbs-up', 'heart-outline': 'heart', heart: 'heart',
    maximize: 'maximize', minimize: 'minimize', scale: 'scaling', 'notifications-outline': 'bell', notifications: 'bell',
    'person-outline': 'user', person: 'user', glasses: 'glasses', 'star-outline': 'star', star: 'star',
    close: 'x', checkmark: 'check', network: 'network', about: 'info', list: 'list', grid: 'layout-grid', share: 'share-2',
    warning: 'triangle-alert', 'cloud-sync': 'cloud-upload', hourglass: 'hourglass', pause: 'pause',
    next: 'skip-forward', 'skip-back': 'skip-back', 'skip-forward': 'skip-forward',
    'volume-off': 'volume-x', 'volume-low': 'volume', 'volume-medium': 'volume-1', 'volume-high': 'volume-2', 'volume-mute': 'volume-x',
    subtitles: 'captions', 'audio-tracks': 'audio-lines', chapters: 'list-ordered', 'skip-15-forward': 'redo-2', 'skip-15-back': 'undo-2',
    reset: 'rotate-ccw', rotate: 'rotate-cw', audio: 'audio-lines', speed: 'gauge', episodes: 'list-video', cast: 'cast', 'cast-connected': 'cast',
    add: 'plus', remove: 'minus', eye: 'eye', 'eye-off': 'eye-off', 'local-import': 'hard-drive-upload', 'drag-handle': 'grip-vertical', bin: 'trash-2', 'dot-arrow': 'arrow-right',
    // Names the app's own screens use that the upstream table does not have
    backspace: 'delete', edit: 'pencil', sources: 'layers', diagnostics: 'activity'
};
// Solid shapes read better filled; the rest keep the outline and only gain weight
const FILLED = new Set(['play', 'pause', 'next', 'skip-back', 'skip-forward', 'star-rating-full', 'star', 'heart', 'thumbs-up', 'home', 'notifications', 'person', 'volume-high', 'volume-medium', 'volume-low']);
// The stroke is a fixed number of screen pixels (non-scaling), so it stays on whole pixels at every icon size; --twk-icon-stroke sets it per place
const STROKE = { fill: 'none', stroke: 'currentcolor', 'stroke-width': 'var(--twk-icon-stroke, 3px)', 'vector-effect': 'non-scaling-stroke', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };

// svgo leaves rounded rectangles alone, so they are drawn as a path with arcs first
function rectNumber(value, label, attrs) {
    if (value == null || value === '') throw new Error(`rect missing ${label}: ${attrs}`);
    if (!/^-?\d+(\.\d+)?$/.test(String(value).trim())) throw new Error(`rect ${label} is not a number: ${attrs}`);
    return Number(value);
}

function roundedRects(svg) {
    return svg.replace(/<rect\b([^>]*)\/>/g, (whole, attrs) => {
        const a = Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
        const x = a.x == null || a.x === '' ? 0 : rectNumber(a.x, 'x', attrs);
        const y = a.y == null || a.y === '' ? 0 : rectNumber(a.y, 'y', attrs);
        const w = rectNumber(a.width, 'width', attrs);
        const h = rectNumber(a.height, 'height', attrs);
        const rawRx = a.rx == null || a.rx === '' ? a.ry : a.rx;
        const rawRy = a.ry == null || a.ry === '' ? a.rx : a.ry;
        const rx = Math.min(rawRx == null || rawRx === '' ? 0 : rectNumber(rawRx, 'rx', attrs), w / 2);
        const ry = Math.min(rawRy == null || rawRy === '' ? 0 : rectNumber(rawRy, 'ry', attrs), h / 2);
        if (!rx && !ry) return whole;
        return `<path d="M${x + rx} ${y}h${w - 2 * rx}a${rx} ${ry} 0 0 1 ${rx} ${ry}v${h - 2 * ry}a${rx} ${ry} 0 0 1 ${-rx} ${ry}h${-(w - 2 * rx)}a${rx} ${ry} 0 0 1 ${-rx} ${-ry}v${-(h - 2 * ry)}a${rx} ${ry} 0 0 1 ${rx} ${-ry}z"/>`;
    });
}

const table = {};
for (const [name, icon] of Object.entries(MAP)) {
    const file = `${lucide}${icon}.svg`;
    if (!fs.existsSync(file)) throw new Error(`Lucide has no ${icon} (for ${name})`);
    const svg = optimize(roundedRects(fs.readFileSync(file, 'utf8')), { plugins: [{ name: 'convertShapeToPath', params: { convertArcs: true } }, { name: 'convertPathData', params: { floatPrecision: 2 } }] }).data;
    const paths = [...svg.matchAll(/<path[^>]* d="([^"]+)"/g)].map((m) => m[1]);
    if (!paths.length || /<(circle|rect|line|polyline|polygon|ellipse)\b/.test(svg)) throw new Error(`${icon}: shapes left after conversion`);
    const style = FILLED.has(name) ? { ...STROKE, fill: 'currentcolor' } : STROKE;
    table[name] = { viewBox: '0 0 24 24', paths: paths.map((d) => ({ d, style })) };
}
const out = `// Generated by tools/build-icons.mjs from Lucide (ISC license, https://lucide.dev). Do not edit by hand.\n`
    + `// The app's icon component reads this table first (patches/webos-icons.patch) and keeps its own drawing for brand marks.\n`
    + `window.__twkIcons = ${JSON.stringify(table)};\n`;
const outPath = `${root}service/webos-icons.js`;
const tmpPath = `${root}service/.webos-icons.js.tmp`;
fs.writeFileSync(tmpPath, out);
fs.renameSync(tmpPath, outPath);
console.log(`${Object.keys(table).length} icons, ${out.length} bytes`);
