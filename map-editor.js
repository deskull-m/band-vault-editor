// マップデータの保持・編集・描画を担当するスクリプト。
//
// 大きなマップでも軽く動かすための方針:
//  * セルは行ごとの Uint16Array（文字コード）で持つ。アンドゥ用の保存は行の参照だけを
//    コピーし、書き込み時に初めてその行を複製する（コピーオンライト）。
//  * 描画は表示中の範囲だけを、画面サイズの canvas に行う。
//  * テキスト出力は行単位でキャッシュし、変更された行だけを作り直す。

const VOID_TILE_COLOR = '#202020';
const NORMAL_TILE_COLOR = '#000000';
const MAP_MIN_SIZE = 3;     // 入力欄で指定できる最小サイズ
const MAP_MAX_SIZE = 1000;  // 幅・高さの上限
const TILE_MAX_SIZE = 100;
const MAX_UNDO_STEPS = 50;  // 最大アンドゥ回数
const GRID_LINE_MIN_TILE = 15; // このサイズ以上のタイルで枠線を表示
const GLYPH_MIN_PX = 6;     // これより小さいタイルは文字ではなく色で表示
const LIVE_TEXT_MAX_CELLS = 10000; // これ以下のマップは描画中もテキストを随時更新
const SPACE = 32;

const byId = id => document.getElementById(id);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

// ---------------------------------------------------------------------------
// マップデータ
// ---------------------------------------------------------------------------

let mapWidth = parseInt(byId('vault-width').value) || 14;
let mapHeight = parseInt(byId('vault-height').value) || 14;
let mapName = byId('vault-name').value || 'テストマップ';
let mapID = parseInt(byId('vault-id').value) || 0;
let mapType = parseInt(byId('vault-type').value) || 18;
let customTerrains = {}; // カスタム地形の保存用
let currentTerrain = byId('grid_type').value;

// rows[y][x] = 文字コード。縮小時に隠れたセルも保持するため mapWidth/mapHeight より大きいことがある。
let rows = [];
let ownedRows = new Set(); // アンドゥ履歴と共有しておらず、直接書き込める行の番号
let rowTexts = [];         // 行ごとの出力文字列のキャッシュ

function ensureCapacity() {
    for (let y = 0; y < mapHeight; y++) {
        const row = rows[y];
        if (row && row.length >= mapWidth) continue;
        const grown = new Uint16Array(mapWidth).fill(SPACE);
        if (row) grown.set(row);
        rows[y] = grown;
        ownedRows.add(y);
    }
}
ensureCapacity(); // 初期化の完了前に描画されても問題ないようにする

function writableRow(y) {
    if (!ownedRows.has(y)) {
        rows[y] = rows[y].slice();
        ownedRows.add(y);
    }
    rowTexts[y] = null;
    return rows[y];
}

function rowText(y) {
    if (rowTexts[y] == null) {
        rowTexts[y] = String.fromCharCode.apply(null, rows[y].subarray(0, mapWidth));
    }
    return rowTexts[y];
}

// y行目の x0～x1 を塗る（範囲外は切り捨て）
function fillSpan(y, x0, x1, code) {
    x0 = Math.max(0, x0);
    x1 = Math.min(mapWidth - 1, x1);
    if (y < 0 || y >= mapHeight || x0 > x1) return;
    writableRow(y).fill(code, x0, x1 + 1);
    invalidateSpan(y, x0, x1);
}

// マップ全体が変わったときの後始末
function mapReplaced() {
    ensureCapacity();
    rowTexts = [];
    byId('vault-width').value = mapWidth;
    byId('vault-height').value = mapHeight;
    layoutView();
    scheduleTextUpdate();
}

function resizeMap(width, height) {
    saveState();
    mapWidth = clamp(width || mapWidth, MAP_MIN_SIZE, MAP_MAX_SIZE);
    mapHeight = clamp(height || mapHeight, MAP_MIN_SIZE, MAP_MAX_SIZE);
    mapReplaced();
}

byId('vault-width').onchange = function () { resizeMap(parseInt(this.value), mapHeight); };
byId('vault-height').onchange = function () { resizeMap(mapWidth, parseInt(this.value)); };
byId('vault-id').onchange = function () { mapID = this.value; scheduleTextUpdate(); };
byId('vault-type').onchange = function () { mapType = this.value; scheduleTextUpdate(); };
byId('vault-name').onchange = function () { mapName = this.value; scheduleTextUpdate(); };
byId('grid_type').onchange = function () { currentTerrain = this.value; };

// ---------------------------------------------------------------------------
// アンドゥ/リドゥ
// ---------------------------------------------------------------------------

let undoStack = [];
let redoStack = [];

function captureState() {
    ownedRows.clear(); // 以後の書き込みでは行を複製させる
    return {
        rows: rows.slice(),
        mapWidth, mapHeight, mapName, mapID, mapType,
        customTerrains: JSON.parse(JSON.stringify(customTerrains))
    };
}

// 変更の直前に呼び、現在の状態を履歴に積む
function saveState() {
    flushTextInput();
    undoStack.push(captureState());
    if (undoStack.length > MAX_UNDO_STEPS) undoStack.shift();
    redoStack = [];
}

function restoreState(state) {
    rows = state.rows.slice();
    ownedRows.clear();
    ({ mapWidth, mapHeight, mapName, mapID, mapType } = state);
    customTerrains = JSON.parse(JSON.stringify(state.customTerrains));

    byId('vault-name').value = mapName;
    byId('vault-id').value = mapID;
    byId('vault-type').value = mapType;
    rebuildCustomTerrainOptions();
    mapReplaced();
}

function undo() {
    cancelStroke();
    flushTextInput();
    if (undoStack.length === 0) {
        showToast('アンドゥできる操作がありません', 'info');
        return;
    }
    redoStack.push(captureState());
    restoreState(undoStack.pop());
}

function redo() {
    cancelStroke();
    flushTextInput();
    if (redoStack.length === 0) {
        showToast('リドゥできる操作がありません', 'info');
        return;
    }
    undoStack.push(captureState());
    restoreState(redoStack.pop());
}

// ---------------------------------------------------------------------------
// テキスト出力・入力
// ---------------------------------------------------------------------------

const textArea = byId('v_info');
let textUpdateTimer = null;
let textInputTimer = null;

function update_texts() {
    clearTimeout(textUpdateTimer);
    textUpdateTimer = null;

    const lines = [`N:${mapID}:${mapName}`, `X:${mapType}:8:${mapHeight}:${mapWidth}`];
    for (const symbol in customTerrains) {
        const terrain = customTerrains[symbol];
        const monster = terrain.monster ? `:MONSTER_${terrain.monster}` : '';
        lines.push(`F:${symbol}:${terrain.actual}:${terrain.visual}${monster}`);
    }
    for (let y = 0; y < mapHeight; y++) lines.push('D:' + rowText(y));
    lines.push('');
    textArea.value = lines.join('\n');
    showParseError(null);
}

// 連続した変更をまとめて反映する。大きなマップでは描画操作が終わるまで待つ。
function scheduleTextUpdate() {
    if (textUpdateTimer !== null) return;
    const large = mapWidth * mapHeight > LIVE_TEXT_MAX_CELLS;
    if (large && stroke) return; // endStroke() で改めてスケジュールされる
    textUpdateTimer = setTimeout(update_texts, large ? 150 : 30);
}

function flushTextUpdate() {
    if (textUpdateTimer !== null) update_texts();
}

function flushTextInput() {
    if (textInputTimer !== null) parseTextToGUI();
}

function copyToClipboard() {
    flushTextInput();
    flushTextUpdate();
    textArea.select();
    document.execCommand('copy');
}

function parseVaultText(text) {
    const lines = text.split(/\r?\n/);
    const n = (lines[0] || '').match(/^N:(\d+):(.*)$/);
    if (!n) throw 'N:ブロックの定義が不正です';
    const x = (lines[1] || '').match(/^X:(\d+):(\d+):(\d+):(\d+)$/);
    if (!x) throw 'X:ブロックの定義が不正です';
    const height = parseInt(x[3]);
    const width = parseInt(x[4]);
    if (width < 1 || height < 1 || width > MAP_MAX_SIZE || height > MAP_MAX_SIZE) {
        throw `マップサイズは1～${MAP_MAX_SIZE}で指定してください`;
    }

    const terrains = {};
    let top = 2;
    for (; top < lines.length && !lines[top].startsWith('D:'); top++) {
        if (!lines[top].startsWith('F:')) continue;
        const f = lines[top].match(/^F:(.):(\d+):(\d+)(?::MONSTER_(\d+))?$/);
        if (!f) throw `F:ブロック${top}行目が不正です`;
        terrains[f[1]] = { actual: f[2], visual: f[3], monster: f[4] || null };
    }

    const data = [];
    for (let y = 0; y < height; y++) {
        const line = lines[top + y];
        if (line === undefined || !line.startsWith('D:')) throw `D:ブロック${y}行目が不正です`;
        if (line.length - 2 !== width) throw `D:ブロック${y}行目の長さが幅と一致しません`;
        data.push(line.slice(2));
    }
    return { id: n[1], name: n[2], type: x[1], width, height, terrains, data };
}

// テキスト欄の内容をマップへ反映する
function parseTextToGUI() {
    clearTimeout(textInputTimer);
    textInputTimer = null;

    let v;
    try {
        v = parseVaultText(textArea.value);
    } catch (e) {
        if (typeof e !== 'string') throw e;
        showParseError(e);
        return;
    }
    showParseError(null);
    cancelStroke();
    saveState();

    // 変更のない行は使い回す
    const sameSize = v.width === mapWidth && v.height === mapHeight;
    const newRows = v.data.map((line, y) => {
        if (sameSize && line === rowText(y)) return rows[y];
        const row = new Uint16Array(v.width);
        for (let x = 0; x < v.width; x++) row[x] = line.charCodeAt(x);
        return row;
    });
    rows = newRows;
    ownedRows.clear();
    rowTexts = v.data;
    mapID = v.id;
    mapName = v.name;
    mapType = v.type;
    mapWidth = v.width;
    mapHeight = v.height;
    customTerrains = v.terrains;

    byId('vault-id').value = mapID;
    byId('vault-name').value = mapName;
    byId('vault-type').value = mapType;
    byId('vault-width').value = mapWidth;
    byId('vault-height').value = mapHeight;
    rebuildCustomTerrainOptions();
    layoutView();
}

textArea.addEventListener('input', () => {
    // 入力中の内容が古いマップで上書きされないようにする
    clearTimeout(textUpdateTimer);
    textUpdateTimer = null;
    clearTimeout(textInputTimer);
    textInputTimer = setTimeout(parseTextToGUI, 250);
});
textArea.addEventListener('focus', flushTextUpdate);
textArea.addEventListener('change', flushTextInput);

// ---------------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------------

const tilesBox = byId('tiles');            // スクロール領域
const tilesSpace = byId('tiles-space');    // マップ全体の大きさを持つ要素
const tilesView = byId('tiles-view');      // 常に表示範囲に張り付く要素
const baseCanvas = byId('tiles-base');     // マップ本体
const overlayCanvas = byId('tiles-overlay'); // 図形のプレビュー
const baseCtx = baseCanvas.getContext('2d', { alpha: false });
const overlayCtx = overlayCanvas.getContext('2d');

let gridSize = 24; // タイルサイズ (CSSピクセル)
let dpr = 1;
let cellPx = 24;   // タイルサイズ (デバイスピクセル)。整数にして隙間やにじみを防ぐ

let renderRequested = false;
let baseDirty = true;    // 表示範囲全体の再描画が必要
let dirtySpans = [];     // 部分的に再描画する範囲 [y, x0, x1]
let overlayDirty = false;

function requestRender() {
    if (renderRequested) return;
    renderRequested = true;
    requestAnimationFrame(render);
}

function invalidateAll() {
    baseDirty = true;
    dirtySpans = [];
    overlayDirty = true;
    requestRender();
}

function invalidateSpan(y, x0, x1) {
    if (!baseDirty) {
        dirtySpans.push([y, x0, x1]);
        if (dirtySpans.length > 2000) invalidateAll();
    }
    requestRender();
}

function invalidateOverlay() {
    overlayDirty = true;
    requestRender();
}

// マップサイズ・タイルサイズ・表示領域の変化を canvas に反映する
function layoutView() {
    dpr = window.devicePixelRatio || 1;
    cellPx = Math.max(1, Math.round(gridSize * dpr));
    tilesSpace.style.width = `${mapWidth * cellPx / dpr}px`;
    tilesSpace.style.height = `${mapHeight * cellPx / dpr}px`;

    const w = Math.max(1, Math.min(mapWidth * cellPx, Math.ceil(tilesBox.clientWidth * dpr)));
    const h = Math.max(1, Math.min(mapHeight * cellPx, Math.ceil(tilesBox.clientHeight * dpr)));
    for (const canvas of [baseCanvas, overlayCanvas]) {
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        canvas.style.width = `${w / dpr}px`;
        canvas.style.height = `${h / dpr}px`;
    }
    tilesView.style.width = `${w / dpr}px`;
    tilesView.style.height = `${h / dpr}px`;
    invalidateAll();
}

// 表示範囲（デバイスピクセルのオフセットとセル範囲）
function visibleRange() {
    const w = baseCanvas.width, h = baseCanvas.height;
    const left = clamp(Math.round(tilesBox.scrollLeft * dpr), 0, Math.max(0, mapWidth * cellPx - w));
    const top = clamp(Math.round(tilesBox.scrollTop * dpr), 0, Math.max(0, mapHeight * cellPx - h));
    return {
        left, top,
        x0: Math.floor(left / cellPx),
        y0: Math.floor(top / cellPx),
        x1: Math.min(mapWidth - 1, Math.floor((left + w - 1) / cellPx)),
        y1: Math.min(mapHeight - 1, Math.floor((top + h - 1) / cellPx))
    };
}

// 文字ごとのタイル画像を並べた canvas。文字の描画は初回だけで済む。
const ATLAS_COLS = 16;
const atlas = { canvas: null, ctx: null, cellPx: 0, lines: false, slots: new Map() };

function resetAtlas(rowCount) {
    atlas.canvas = document.createElement('canvas');
    atlas.canvas.width = ATLAS_COLS * cellPx;
    atlas.canvas.height = rowCount * cellPx;
    atlas.ctx = atlas.canvas.getContext('2d', { alpha: false });
    atlas.cellPx = cellPx;
    atlas.lines = gridSize >= GRID_LINE_MIN_TILE;
    atlas.slots = new Map();
}

function glyphSlot(code) {
    let slot = atlas.slots.get(code);
    if (slot !== undefined) return slot;

    const rowCount = atlas.canvas.height / cellPx;
    if (atlas.slots.size >= ATLAS_COLS * rowCount) {
        // 満杯なら広げて作り直す（極端に大きくなる場合は使い回す）
        resetAtlas(rowCount * 2 * cellPx <= 8192 ? rowCount * 2 : rowCount);
    }
    slot = atlas.slots.size;
    atlas.slots.set(code, slot);

    const ctx = atlas.ctx;
    const x = (slot % ATLAS_COLS) * cellPx;
    const y = Math.floor(slot / ATLAS_COLS) * cellPx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, cellPx, cellPx);
    ctx.clip();
    ctx.fillStyle = code === SPACE ? VOID_TILE_COLOR : NORMAL_TILE_COLOR;
    ctx.fillRect(x, y, cellPx, cellPx);
    if (code !== SPACE) {
        const ch = String.fromCharCode(code);
        ctx.font = `${cellPx}px Arial`;
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'white';
        ctx.strokeStyle = 'black';
        ctx.lineWidth = 0.5 * dpr;
        ctx.fillText(ch, x + dpr, y + dpr + cellPx / 2);
        ctx.strokeText(ch, x + dpr, y + dpr + cellPx / 2);
    }
    if (atlas.lines) {
        const line = Math.max(1, Math.round(dpr));
        ctx.fillStyle = 'white';
        ctx.fillRect(x, y, cellPx, line);
        ctx.fillRect(x, y, line, cellPx);
    }
    ctx.restore();
    return slot;
}

function drawCells(range, y, x0, x1) {
    const row = rows[y];
    const dy = y * cellPx - range.top;
    for (let x = x0; x <= x1; x++) {
        const slot = glyphSlot(row[x]);
        baseCtx.drawImage(atlas.canvas,
            (slot % ATLAS_COLS) * cellPx, Math.floor(slot / ATLAS_COLS) * cellPx, cellPx, cellPx,
            x * cellPx - range.left, dy, cellPx, cellPx);
    }
}

// 縮小表示用の色（ABGR）。文字が読めないサイズでも地形の違いが分かるようにする。
const overviewColors = (() => {
    const abgr = hex => {
        const v = parseInt(hex, 16);
        return (0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | (v >> 16)) >>> 0;
    };
    const table = new Uint32Array(65536).fill(abgr('c060c0')); // カスタム地形など
    const groups = {
        '202020': ' ', '585040': '.', '806040': '%', '909090': '#', '80a0b0': '$-', 'e0e0e0': 'X', 'b0d0e0': 'Y',
        'e0c020': '*[', 'c08040': "+'", 'e08020': '^', 'e04040': '&@98,', '208020': ':',
        '4080e0': '~', '2040b0': '=', 'e06020': 'v', 'b03010': 'w', '80c020': 'f', '508010': 'F',
        '40a060': 'g', '206040': 'G', 'a0e0f0': 'h', '60b0e0': 'H', 'f0f080': 'i', 'd0d030': 'I'
    };
    for (const hex in groups) {
        for (const ch of groups[hex]) table[ch.charCodeAt(0)] = abgr(hex);
    }
    return table;
})();
const overviewCanvas = document.createElement('canvas');

function drawOverview(range) {
    const w = range.x1 - range.x0 + 1, h = range.y1 - range.y0 + 1;
    overviewCanvas.width = w;
    overviewCanvas.height = h;
    const ctx = overviewCanvas.getContext('2d');
    const image = ctx.createImageData(w, h);
    const pixels = new Uint32Array(image.data.buffer);
    let p = 0;
    for (let y = range.y0; y <= range.y1; y++) {
        const row = rows[y];
        for (let x = range.x0; x <= range.x1; x++) pixels[p++] = overviewColors[row[x]];
    }
    ctx.putImageData(image, 0, 0);
    baseCtx.imageSmoothingEnabled = false;
    baseCtx.drawImage(overviewCanvas,
        range.x0 * cellPx - range.left, range.y0 * cellPx - range.top, w * cellPx, h * cellPx);
}

function render() {
    renderRequested = false;
    const range = visibleRange();

    if (baseDirty || dirtySpans.length > 0) {
        if (cellPx < GLYPH_MIN_PX) {
            drawOverview(range);
        } else {
            if (atlas.cellPx !== cellPx || atlas.lines !== (gridSize >= GRID_LINE_MIN_TILE)) resetAtlas(4);
            if (baseDirty) {
                for (let y = range.y0; y <= range.y1; y++) drawCells(range, y, range.x0, range.x1);
            } else {
                for (const [y, x0, x1] of dirtySpans) {
                    if (y < range.y0 || y > range.y1) continue;
                    drawCells(range, y, Math.max(x0, range.x0), Math.min(x1, range.x1));
                }
            }
            if (atlas.lines) {
                // 右端と下端の枠線
                const line = Math.max(1, Math.round(dpr));
                baseCtx.fillStyle = 'white';
                baseCtx.fillRect(mapWidth * cellPx - range.left - line, 0, line, baseCanvas.height);
                baseCtx.fillRect(0, mapHeight * cellPx - range.top - line, baseCanvas.width, line);
            }
        }
        baseDirty = false;
        dirtySpans = [];
    }

    if (overlayDirty) {
        overlayDirty = false;
        overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
        if (stroke && stroke.shape) drawPreview(range);
    }
}

// 描画中の矩形・円形のプレビュー
function drawPreview(range) {
    const ctx = overlayCtx;
    const isRect = stroke.mode === 'rectangle' || stroke.mode === 'filledRectangle';
    const filled = stroke.mode === 'filledRectangle' || stroke.mode === 'filledCircle';
    const color = isRect ? (filled ? '#ff6600' : '#ff4444') : (filled ? '#00aa00' : '#4444ff');

    ctx.fillStyle = filled ? (isRect ? 'rgba(255,230,100,0.45)' : 'rgba(100,255,100,0.45)') : color + '99';
    forEachShapeSpan(stroke, (y, x0, x1) => {
        x0 = Math.max(x0, range.x0);
        x1 = Math.min(x1, range.x1);
        if (y < range.y0 || y > range.y1 || x0 > x1) return;
        ctx.fillRect(x0 * cellPx - range.left, y * cellPx - range.top, (x1 - x0 + 1) * cellPx, cellPx);
    });

    ctx.strokeStyle = color;
    ctx.lineWidth = 3 * dpr;
    ctx.setLineDash([8 * dpr, 4 * dpr]);
    ctx.beginPath();
    const { startX, startY, endX, endY } = stroke;
    if (isRect) {
        ctx.rect(Math.min(startX, endX) * cellPx - range.left, Math.min(startY, endY) * cellPx - range.top,
            (Math.abs(endX - startX) + 1) * cellPx, (Math.abs(endY - startY) + 1) * cellPx);
    } else {
        ctx.ellipse((startX + 0.5) * cellPx - range.left, (startY + 0.5) * cellPx - range.top,
            (Math.abs(endX - startX) + 0.5) * cellPx, (Math.abs(endY - startY) + 0.5) * cellPx, 0, 0, Math.PI * 2);
    }
    ctx.stroke();
}

tilesBox.addEventListener('scroll', () => {
    if (stroke) moveStroke();
    invalidateAll();
});
new ResizeObserver(layoutView).observe(tilesBox);
window.addEventListener('resize', layoutView);

// ---------------------------------------------------------------------------
// 拡大縮小
// ---------------------------------------------------------------------------

// タイルサイズを変更する。(clientX, clientY) の位置にあるセルが動かないようにする。
function setTileSize(size, clientX, clientY) {
    size = clamp(Math.round(size) || gridSize, 1, TILE_MAX_SIZE);
    byId('tile_size').value = size;
    if (size === gridSize) return;

    const box = tilesBox.getBoundingClientRect();
    const px = clientX === undefined ? tilesBox.clientWidth / 2 : clientX - box.left - tilesBox.clientLeft;
    const py = clientY === undefined ? tilesBox.clientHeight / 2 : clientY - box.top - tilesBox.clientTop;
    const cellX = (tilesBox.scrollLeft + px) * dpr / cellPx;
    const cellY = (tilesBox.scrollTop + py) * dpr / cellPx;

    gridSize = size;
    layoutView();
    tilesBox.scrollLeft = cellX * cellPx / dpr - px;
    tilesBox.scrollTop = cellY * cellPx / dpr - py;
}

function updateTileSize() {
    setTileSize(parseInt(byId('tile_size').value));
}

function zoomBy(direction, clientX, clientY) {
    const step = Math.max(1, Math.round(gridSize * 0.15));
    setTileSize(gridSize + direction * step, clientX, clientY);
}

// マップ全体が収まるタイルサイズにする
function fitMapToView() {
    const maxHeight = parseFloat(getComputedStyle(tilesBox).maxHeight) || tilesBox.clientHeight;
    setTileSize(Math.floor(Math.min((tilesBox.clientWidth - 2) / mapWidth, (maxHeight - 4) / mapHeight)) || 1);
}

tilesBox.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    if (e.deltaY !== 0) zoomBy(e.deltaY < 0 ? 1 : -1, e.clientX, e.clientY);
}, { passive: false });

// ---------------------------------------------------------------------------
// 図形
// ---------------------------------------------------------------------------

// 2点間を結ぶセルを列挙する（素早く動かしても線が途切れないようにする）
function forEachLineCell(x0, y0, x1, y1, callback) {
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (; ;) {
        callback(x0, y0);
        if (x0 === x1 && y0 === y1) return;
        const e2 = 2 * err;
        if (e2 >= dy) { err += dy; x0 += sx; }
        if (e2 <= dx) { err += dx; y0 += sy; }
    }
}

// 図形を横方向の区間 (y, x0, x1) に分けて列挙する
function forEachShapeSpan({ mode, startX, startY, endX, endY }, callback) {
    if (mode === 'rectangle' || mode === 'filledRectangle') {
        const minX = Math.min(startX, endX), maxX = Math.max(startX, endX);
        const minY = Math.min(startY, endY), maxY = Math.max(startY, endY);
        for (let y = minY; y <= maxY; y++) {
            if (mode === 'filledRectangle' || y === minY || y === maxY) {
                callback(y, minX, maxX);
            } else {
                callback(y, minX, minX);
                if (maxX !== minX) callback(y, maxX, maxX);
            }
        }
        return;
    }

    const radiusX = Math.abs(endX - startX), radiusY = Math.abs(endY - startY);
    if (mode === 'circle') {
        for (const [x, y] of getEllipsePoints(startX, startY, radiusX, radiusY)) callback(y, x, x);
        return;
    }
    const inside = (x, y) => {
        if (radiusX === radiusY) return x * x + y * y <= radiusX * radiusX;
        if (radiusX === 0 || radiusY === 0) return true;
        return (x * x) / (radiusX * radiusX) + (y * y) / (radiusY * radiusY) <= 1;
    };
    let half = 0;
    for (let y = -radiusY; y <= radiusY; y++) {
        while (half < radiusX && inside(half + 1, y)) half++;
        while (half > 0 && !inside(half, y)) half--;
        callback(startY + y, startX - half, startX + half);
    }
}

// 楕円周上の点を取得する関数（修正ミッドポイント楕円アルゴリズム）
function getEllipsePoints(centerX, centerY, radiusX, radiusY) {
    const points = [];

    // 円の場合は従来のアルゴリズムを使用
    if (radiusX === radiusY) {
        return getCirclePoints(centerX, centerY, radiusX);
    }

    // 楕円の場合
    if (radiusX === 0 && radiusY === 0) {
        points.push([centerX, centerY]);
        return points;
    }

    if (radiusX === 0) {
        // 垂直線
        for (let y = -radiusY; y <= radiusY; y++) {
            points.push([centerX, centerY + y]);
        }
        return points;
    }

    if (radiusY === 0) {
        // 水平線
        for (let x = -radiusX; x <= radiusX; x++) {
            points.push([centerX + x, centerY]);
        }
        return points;
    }

    // 楕円アルゴリズム（領域1）
    let x = 0;
    let y = radiusY;
    let dx = 2 * radiusY * radiusY * x;
    let dy = 2 * radiusX * radiusX * y;
    let err = radiusY * radiusY - radiusX * radiusX * radiusY + radiusX * radiusX / 4;

    while (dx < dy) {
        // 4象限の点を追加
        points.push([centerX + x, centerY + y]);
        points.push([centerX - x, centerY + y]);
        points.push([centerX + x, centerY - y]);
        points.push([centerX - x, centerY - y]);

        if (err < 0) {
            x++;
            dx += 2 * radiusY * radiusY;
            err += dx + radiusY * radiusY;
        } else {
            x++;
            y--;
            dx += 2 * radiusY * radiusY;
            dy -= 2 * radiusX * radiusX;
            err += dx - dy + radiusY * radiusY;
        }
    }

    // 楕円アルゴリズム（領域2）
    err = radiusY * radiusY * (x + 0.5) * (x + 0.5) + radiusX * radiusX * (y - 1) * (y - 1) - radiusX * radiusX * radiusY * radiusY;

    while (y >= 0) {
        // 4象限の点を追加
        points.push([centerX + x, centerY + y]);
        points.push([centerX - x, centerY + y]);
        points.push([centerX + x, centerY - y]);
        points.push([centerX - x, centerY - y]);

        if (err > 0) {
            y--;
            dy -= 2 * radiusX * radiusX;
            err += radiusX * radiusX - dy;
        } else {
            y--;
            x++;
            dx += 2 * radiusY * radiusY;
            dy -= 2 * radiusX * radiusX;
            err += dx - dy + radiusX * radiusX;
        }
    }

    // 重複を除去
    const uniquePoints = [];
    const pointSet = new Set();
    points.forEach(([x, y]) => {
        const key = x * 65536 + y;
        if (!pointSet.has(key)) {
            pointSet.add(key);
            uniquePoints.push([x, y]);
        }
    });

    return uniquePoints;
}

// 円周上の点を取得する関数（ブレゼンハムの円描画アルゴリズム）
function getCirclePoints(centerX, centerY, radius) {
    const points = [];
    if (radius === 0) {
        points.push([centerX, centerY]);
        return points;
    }

    let x = 0;
    let y = radius;
    let d = 3 - 2 * radius;

    while (x <= y) {
        // 8方向の対称点を追加
        points.push([centerX + x, centerY + y]);
        points.push([centerX - x, centerY + y]);
        points.push([centerX + x, centerY - y]);
        points.push([centerX - x, centerY - y]);
        points.push([centerX + y, centerY + x]);
        points.push([centerX - y, centerY + x]);
        points.push([centerX + y, centerY - x]);
        points.push([centerX - y, centerY - x]);

        if (d < 0) {
            d = d + 4 * x + 6;
        } else {
            d = d + 4 * (x - y) + 10;
            y--;
        }
        x++;
    }

    // 重複を除去
    const uniquePoints = [];
    const pointSet = new Set();
    points.forEach(([x, y]) => {
        const key = x * 65536 + y;
        if (!pointSet.has(key)) {
            pointSet.add(key);
            uniquePoints.push([x, y]);
        }
    });

    return uniquePoints;
}

// 同じ地形の連続領域を塗りつぶす
function floodFill(startX, startY, newTerrain) {
    const from = rows[startY][startX];
    const to = newTerrain.charCodeAt(0);
    if (from === to) return false;
    saveState();

    // 塗った時点で from ではなくなるので、各セルがスタックに積まれるのは一度だけ
    const width = mapWidth, height = mapHeight;
    const stack = new Int32Array(width * height);
    let size = 0;
    const visit = (x, y) => {
        if (rows[y][x] !== from) return;
        writableRow(y)[x] = to;
        stack[size++] = y * width + x;
    };
    visit(startX, startY);
    while (size > 0) {
        const cell = stack[--size];
        const x = cell % width, y = (cell - x) / width;
        if (x > 0) visit(x - 1, y);
        if (x < width - 1) visit(x + 1, y);
        if (y > 0) visit(x, y - 1);
        if (y < height - 1) visit(x, y + 1);
    }
    invalidateAll();
    scheduleTextUpdate();
    return true;
}

// ---------------------------------------------------------------------------
// マウス・タッチ操作
// ---------------------------------------------------------------------------

let drawingMode = 'normal';
let stroke = null; // 進行中の描画操作
let pan = null;    // 進行中のスクロール操作（中ボタンドラッグ・2本指）
const touches = new Map();

function setDrawingMode() {
    cancelStroke();
    drawingMode = document.querySelector('input[name="drawingMode"]:checked').value;
}

function cellFromClient(clientX, clientY) {
    const box = overlayCanvas.getBoundingClientRect();
    const range = visibleRange();
    return [
        Math.floor(((clientX - box.left) * dpr + range.left) / cellPx),
        Math.floor(((clientY - box.top) * dpr + range.top) / cellPx)
    ];
}

function paintCell(x, y) {
    if (x < 0 || x >= mapWidth || y < 0 || y >= mapHeight) return;
    const code = currentTerrain.charCodeAt(0);
    if (rows[y][x] === code) return;
    if (!stroke.saved) {
        // 実際に変化があるときだけ履歴に積む
        saveState();
        stroke.saved = true;
    }
    fillSpan(y, x, x, code);
    scheduleTextUpdate();
}

function beginStroke(e) {
    flushTextInput();
    const x = clamp(cellFromClient(e.clientX, e.clientY)[0], 0, mapWidth - 1);
    const y = clamp(cellFromClient(e.clientX, e.clientY)[1], 0, mapHeight - 1);
    stroke = {
        mode: drawingMode,
        shape: drawingMode !== 'normal' && drawingMode !== 'floodFill',
        pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY,
        startX: x, startY: y, endX: x, endY: y, saved: false
    };
    if (stroke.shape) {
        invalidateOverlay();
        requestAnimationFrame(autoScroll);
    } else if (drawingMode === 'normal') {
        paintCell(x, y);
    }
    // 塗りつぶしは2本指操作と区別するため、ボタンを離したときに実行する
}

function moveStroke() {
    let [x, y] = cellFromClient(stroke.clientX, stroke.clientY);
    if (stroke.shape) {
        x = clamp(x, 0, mapWidth - 1);
        y = clamp(y, 0, mapHeight - 1);
    }
    if (x === stroke.endX && y === stroke.endY) return;
    if (stroke.mode === 'normal') {
        forEachLineCell(stroke.endX, stroke.endY, x, y, paintCell);
    }
    stroke.endX = x;
    stroke.endY = y;
    if (stroke.shape) invalidateOverlay();
}

function endStroke() {
    const done = stroke;
    stroke = null;
    if (done.shape) {
        saveState();
        const code = currentTerrain.charCodeAt(0);
        forEachShapeSpan(done, (y, x0, x1) => fillSpan(y, x0, x1, code));
        invalidateOverlay();
        scheduleTextUpdate();
    } else if (done.mode === 'floodFill') {
        floodFill(done.startX, done.startY, currentTerrain);
    } else if (done.saved) {
        scheduleTextUpdate();
    }
}

// 描画操作を取り消して元に戻す
function cancelStroke() {
    if (!stroke) return;
    const { saved } = stroke;
    stroke = null;
    if (saved) restoreState(undoStack.pop());
    invalidateOverlay();
}

// 図形の描画中にポインタが表示範囲の外へ出たら、その方向へスクロールする
function autoScroll() {
    if (!stroke || !stroke.shape) return;
    const box = tilesBox.getBoundingClientRect();
    const over = (v, min, max) => clamp(v < min ? v - min : v > max ? v - max : 0, -60, 60) / 2;
    const dx = over(stroke.clientX, box.left, box.left + tilesBox.clientWidth);
    const dy = over(stroke.clientY, box.top, box.top + tilesBox.clientHeight);
    if (dx || dy) tilesBox.scrollBy(dx, dy);
    requestAnimationFrame(autoScroll);
}

function beginPan(clientX, clientY) {
    pan = { clientX, clientY, left: tilesBox.scrollLeft, top: tilesBox.scrollTop };
}

function movePan(clientX, clientY) {
    tilesBox.scrollLeft = pan.left - (clientX - pan.clientX);
    tilesBox.scrollTop = pan.top - (clientY - pan.clientY);
}

function touchCenter() {
    const points = [...touches.values()];
    return [
        points.reduce((sum, p) => sum + p[0], 0) / points.length,
        points.reduce((sum, p) => sum + p[1], 0) / points.length
    ];
}

overlayCanvas.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch') {
        touches.set(e.pointerId, [e.clientX, e.clientY]);
        if (touches.size >= 2) {
            cancelStroke();
            beginPan(...touchCenter());
            return;
        }
    }
    if (stroke || pan) return;
    if (e.button === 1) beginPan(e.clientX, e.clientY);
    else if (e.button === 0) beginStroke(e);
    else return;
    overlayCanvas.setPointerCapture(e.pointerId);
});

overlayCanvas.addEventListener('pointermove', e => {
    if (touches.has(e.pointerId)) touches.set(e.pointerId, [e.clientX, e.clientY]);
    if (pan) {
        movePan(...(touches.size > 0 ? touchCenter() : [e.clientX, e.clientY]));
    } else if (stroke && stroke.pointerId === e.pointerId) {
        stroke.clientX = e.clientX;
        stroke.clientY = e.clientY;
        moveStroke();
    }
    const [x, y] = cellFromClient(e.clientX, e.clientY);
    const inside = x >= 0 && x < mapWidth && y >= 0 && y < mapHeight;
    byId('cursor-pos').textContent = inside ? `X:${x} Y:${y}` : '';
});

function pointerFinished(e) {
    touches.delete(e.pointerId);
    if (pan) {
        // 2本指のうち1本を離しても、全ての指が離れるまで描画は始めない
        if (touches.size === 0) pan = null;
        else beginPan(...touchCenter());
    } else if (stroke && stroke.pointerId === e.pointerId) {
        if (e.type === 'pointercancel') cancelStroke();
        else endStroke();
    }
}
overlayCanvas.addEventListener('pointerup', pointerFinished);
overlayCanvas.addEventListener('pointercancel', pointerFinished);
overlayCanvas.addEventListener('pointerleave', () => { byId('cursor-pos').textContent = ''; });
// 中ボタンでブラウザの自動スクロールが始まるのを防ぐ
overlayCanvas.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });

// ---------------------------------------------------------------------------
// マップ全体の操作
// ---------------------------------------------------------------------------

function SlideUp() {
    saveState();
    for (let y = 0; y < mapHeight - 1; y++) rows[y] = rows[y + 1];
    mapReplaced();
}

function SlideDown() {
    saveState();
    for (let y = mapHeight - 1; y > 0; y--) rows[y] = rows[y - 1];
    mapReplaced();
}

function SlideLeft() {
    saveState();
    for (let y = 0; y < mapHeight; y++) writableRow(y).copyWithin(0, 1, mapWidth);
    mapReplaced();
}

function SlideRight() {
    saveState();
    for (let y = 0; y < mapHeight; y++) writableRow(y).copyWithin(1, 0, mapWidth - 1);
    mapReplaced();
}

// 各セルの値を source(x, y) で決めて、新しい大きさのマップに置き換える
function rebuildMap(width, height, source) {
    saveState();
    const newRows = [];
    for (let y = 0; y < height; y++) {
        const row = new Uint16Array(width);
        for (let x = 0; x < width; x++) row[x] = source(x, y);
        newRows.push(row);
    }
    rows = newRows;
    ownedRows.clear();
    mapWidth = width;
    mapHeight = height;
    mapReplaced();
}

function RotateLeft() {
    flushTextInput();
    const w = mapWidth;
    rebuildMap(mapHeight, mapWidth, (x, y) => rows[x][w - 1 - y]);
}

function RotateRight() {
    flushTextInput();
    const h = mapHeight;
    rebuildMap(mapHeight, mapWidth, (x, y) => rows[h - 1 - x][y]);
}

function ReverseGridLeftRight() {
    flushTextInput();
    const w = mapWidth;
    rebuildMap(mapWidth, mapHeight, (x, y) => rows[y][w - 1 - x]);
}

function ReverseGridUpDown() {
    flushTextInput();
    const h = mapHeight;
    rebuildMap(mapWidth, mapHeight, (x, y) => rows[h - 1 - y][x]);
}

function MirrorGridLeftToRight() {
    saveState();
    for (let y = 0; y < mapHeight; y++) {
        const row = writableRow(y);
        for (let x = 0; x < mapWidth >> 1; x++) row[mapWidth - 1 - x] = row[x];
    }
    mapReplaced();
}

function MirrorGridTopToBottom() {
    saveState();
    for (let y = 0; y < mapHeight >> 1; y++) {
        writableRow(mapHeight - 1 - y).set(rows[y].subarray(0, mapWidth));
    }
    mapReplaced();
}

// 左下側を右上側へ対角線でミラー
function MirrorGridDiagonal() {
    saveState();
    const size = Math.min(mapWidth, mapHeight);
    for (let y = 0; y < size; y++) {
        const row = writableRow(y);
        for (let x = y + 1; x < size; x++) row[x] = rows[x][y];
    }
    mapReplaced();
}

// 部屋の外周に接する空白を % で埋める
function CoatingOutsideVault() {
    saveState();
    const outside = '%'.charCodeAt(0);
    const solid = (x, y) => x >= 0 && x < mapWidth && y >= 0 && y < mapHeight &&
        rows[y][x] !== SPACE && rows[y][x] !== outside;
    for (let y = 0; y < mapHeight; y++) {
        for (let x = 0; x < mapWidth; x++) {
            if (rows[y][x] === SPACE &&
                (solid(x - 1, y) || solid(x + 1, y) || solid(x, y - 1) || solid(x, y + 1))) {
                writableRow(y)[x] = outside;
            }
        }
    }
    mapReplaced();
}

// 指定した地形をすべて別の地形に置き換える
function replaceTerrain(fromSymbol, toSymbol) {
    const from = fromSymbol.charCodeAt(0), to = toSymbol.charCodeAt(0);
    for (let y = 0; y < mapHeight; y++) {
        for (let x = 0; x < mapWidth; x++) {
            if (rows[y][x] === from) writableRow(y)[x] = to;
        }
    }
    mapReplaced();
}

// ---------------------------------------------------------------------------
// キーボードショートカット
// ---------------------------------------------------------------------------

const MODE_KEYS = {
    d: 'normalMode', f: 'floodFillMode',
    r: 'rectangleMode', R: 'filledRectangleMode',
    c: 'circleMode', C: 'filledCircleMode'
};

document.addEventListener('keydown', e => {
    const key = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
        if (key === 'z' && !e.shiftKey) {
            e.preventDefault();
            undo();
        } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
            e.preventDefault();
            redo();
        }
        return; // Ctrl+C などブラウザ標準の操作は妨げない
    }
    // 文字入力中はモード切り替えをしない
    if (e.altKey || e.isComposing || e.target.matches('textarea, input:not([type="radio"])')) return;
    const mode = MODE_KEYS[e.shiftKey ? key.toUpperCase() : key] || MODE_KEYS[key];
    if (mode) {
        e.preventDefault();
        byId(mode).checked = true;
        setDrawingMode();
    }
});
