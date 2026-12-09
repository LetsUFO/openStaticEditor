#!/usr/bin/env node
'use strict';
/**
 * z3_stage_probe.js — 第3次超级机器人大战Z 天狱篇 关卡探测器（只读）
 *
 * 用法：
 *   node z3_stage_probe.js --dir <游戏目录> --stage 2029 [--unit シュロウガ] [--entry 198]
 *   node z3_stage_probe.js --dir <游戏目录> --title "ラース・バビロン"   # 章节标题 → stage 编号
 *   node z3_stage_probe.js --dir <游戏目录> --find "決戦"
 *   node z3_stage_probe.js --dir <游戏目录> --unit シュロウガ
 *   node z3_stage_probe.js --dir <游戏目录>                    # 全库摘要
 *
 * 也可绕过目录查找，直接给两个文件：
 *   --sdat <STGZ3OF2.SDAT> --rpw <RPW_DATA.CPK>
 *
 * 可选：--no-cache 禁用解析缓存（缓存在系统临时目录 z3-stage-probe/ 下）。
 *       --entry <presetId> 在自动定位失败时手动指定条目组起点（组 = N..N+3）。
 *
 * 关键约定（详见 ../references/data-layout.md）：
 *   - stage 编号 20xx 只是资源编号，不等于话数；用 OPERATE_TBL / Csz3_* 反查
 *   - 关卡脚本无机体名，只有 rid；名称从 RPW_DATA 的 robot 表重建（ptr + 0x3C）
 *   - 文本编码 cp932；Node 用 TextDecoder('shift_jis')，其 WHATWG 定义即 Windows-31J
 *   - CRILAYLA 输出整体即完整数据，前 0x100 是未压缩前缀，不要裁掉
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

// ---------------------------------------------------------------- 常量

const SDAT_KEY = Buffer.from('0d655ef8e674a98ab8505cfa7d012933', 'hex');
const EDAT_KEY_1 = Buffer.from('4ca9c14b01c95309969bec68aa0bc081', 'hex');
const ROBOT_COUNT = 1049;
const ROBOT_RECORD_SIZE = 96;
const NAME_BASE = 0x3c; // j-string 数据区绝对偏移
const SJIS = new TextDecoder('shift_jis'); // == Windows-31J / cp932

const decodeSjis = (buf) => SJIS.decode(buf);
const align16 = (n) => (n + 0x0f) & ~0x0f;
const be16 = (b, o) => b.readUInt16BE(o);
const be32 = (b, o) => b.readUInt32BE(o);
const be64 = (b, o) => Number(b.readBigUInt64BE(o));

// ---------------------------------------------------------------- 参数与文件

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--no-cache') out.noCache = true;
    else if (k.startsWith('--')) out[k.slice(2)] = argv[++i];
  }
  return out;
}

function findIn(dir, name, depth = 5) {
  const hits = [];
  const walk = (p, d) => {
    if (d > depth) return;
    let items;
    try {
      items = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const full = path.join(p, it.name);
      if (it.isDirectory()) walk(full, d + 1);
      else if (it.name === name) hits.push(full);
    }
  };
  walk(dir, 0);
  return hits;
}

function resolveInputs(args) {
  if (args.sdat && args.rpw) return { sdat: args.sdat, rpw: args.rpw };
  const dir = args.dir || process.cwd();
  const pick = (name, flag) => {
    const hits = findIn(dir, name);
    if (hits.length === 1) return hits[0];
    throw new Error(
      `在 ${dir} 下找到 ${hits.length} 个 ${name}；请用 --dir 指定游戏目录，或用 ${flag} 直接给文件路径`
    );
  };
  return {
    sdat: pick('STGZ3OF2.SDAT', '--sdat'),
    rpw: pick('RPW_DATA.CPK', '--rpw')
  };
}

function cacheKey(file) {
  const st = fs.statSync(file);
  return crypto
    .createHash('md5')
    .update(`${path.resolve(file)}|${st.mtimeMs}|${st.size}`)
    .digest('hex')
    .slice(0, 16);
}

function cached(file, tag, loader, noCache) {
  const dir = path.join(os.tmpdir(), 'z3-stage-probe', cacheKey(file));
  const target = path.join(dir, `${tag}.json`);
  if (!noCache && fs.existsSync(target)) {
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
      /* 缓存损坏则重算 */
    }
  }
  const data = loader();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(target, JSON.stringify(data));
  return data;
}

// ---------------------------------------------------------------- AES / EDAT

function aesEcbEnc(key, data) {
  const c = crypto.createCipheriv('aes-128-ecb', key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}
function aesEcbDec(key, data) {
  const c = crypto.createDecipheriv('aes-128-ecb', key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}
function aesCbcDec(key, iv, data) {
  const c = crypto.createDecipheriv('aes-128-cbc', key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

function parseNpd(d) {
  if (d.toString('latin1', 0, 4) !== 'NPD\0') {
    throw new Error('不是 NPD/EDAT 文件（且不是明文 CPK）');
  }
  return {
    digest: d.subarray(0x40, 0x50),
    devHash: d.subarray(0x60, 0x70),
    flags: d.readInt32BE(0x80),
    blockSize: d.readUInt32BE(0x84),
    fileSize: be64(d, 0x88)
  };
}

function decryptEdat(d, npd) {
  const total = Math.ceil(npd.fileSize / npd.blockSize);
  const metaSecSize = npd.flags & 1 || npd.flags & 0x20 ? 0x20 : 0x10;
  const cryptKey = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) cryptKey[i] = SDAT_KEY[i] ^ npd.devHash[i];

  const out = Buffer.alloc(npd.fileSize);
  let written = 0;
  for (let b = 0; b < total; b++) {
    const metaOff = 0x100 + b * (metaSecSize + npd.blockSize);
    const plainLen = Math.min(npd.blockSize, npd.fileSize - b * npd.blockSize);
    const enc = d.subarray(metaOff + 0x20, metaOff + 0x20 + align16(plainLen));

    const bKey = Buffer.alloc(16);
    npd.devHash.copy(bKey, 0, 0, 12);
    bKey.writeInt32BE(b, 12);
    const keyFinal = aesEcbDec(EDAT_KEY_1, aesEcbEnc(cryptKey, bKey));
    const dec = aesCbcDec(keyFinal, npd.digest, enc);
    dec.copy(out, written, 0, plainLen);
    written += plainLen;
  }
  return out;
}

// ---------------------------------------------------------------- CRILAYLA

/** 返回完整解压数据（长度 usize + 0x100）；前 0x100 是未压缩前缀，属于正文。 */
function crilayla(file) {
  const magic = file.indexOf('CRILAYLA');
  if (magic < 0) throw new Error('找不到 CRILAYLA 压缩块');
  const block = file.subarray(magic);
  const usize = block.readUInt32LE(8);
  const hoff = block.readUInt32LE(12);
  if (!usize || usize > file.length * 64) throw new Error('解压长度异常');

  const out = Buffer.alloc(usize + 0x100);
  block.copy(out, 0, hoff + 0x10, hoff + 0x10 + 0x100);

  let pos = block.length - 0x100 - 1;
  let pool = 0;
  let left = 0;
  const bits = (k) => {
    let v = 0;
    let got = 0;
    while (got < k) {
      if (left === 0) {
        pool = pos >= 0 ? block[pos] : 0;
        left = 8;
        pos--;
      }
      const take = Math.min(left, k - got);
      v = (v << take) | ((pool >>> (left - take)) & ((1 << take) - 1));
      left -= take;
      got += take;
    }
    return v;
  };

  const end = 0x100 + usize - 1;
  let done = 0;
  while (done < usize) {
    if (bits(1)) {
      let ref = end - done + bits(13) + 3;
      let len = 3;
      let full = true;
      for (const w of [2, 3, 5, 8]) {
        const t = bits(w);
        len += t;
        if (t !== (1 << w) - 1) {
          full = false;
          break;
        }
      }
      if (full) {
        for (;;) {
          const t = bits(8);
          len += t;
          if (t !== 255) break;
        }
      }
      for (let i = 0; i < len && done < usize; i++) {
        out[end - done] = out[ref];
        ref--;
        done++;
      }
    } else {
      out[end - done] = bits(8);
      done++;
    }
  }
  return out;
}

// ---------------------------------------------------------------- CPK / @UTF

const TSZ = [1, 1, 2, 2, 4, 4, 8, 8, 4, 8, 4, 8];
const TFM = [
  'readUInt8',
  'readInt8',
  'readUInt16BE',
  'readInt16BE',
  'readUInt32BE',
  'readInt32BE',
  'readBigUInt64BE',
  'readBigInt64BE',
  'readFloatBE',
  'readDoubleBE'
];

class UTFTable {
  constructor(d, off) {
    this.d = d;
    this.off = off;
    this.tableSize = be32(d, off + 4);
    this.rowsOff = be32(d, off + 8);
    this.strOff = be32(d, off + 12);
    this.dataOff = be32(d, off + 16);
    this.nameOff = be32(d, off + 20);
    this.ncols = be16(d, off + 24);
    this.stride = be16(d, off + 26);
    this.nrows = be32(d, off + 28);
    this.strBase = off + 8 + this.strOff;
    this.dataBase = off + 8 + this.dataOff;
    this.rowsBase = off + 8 + this.rowsOff;
    this.name = this.cstr(this.strBase + this.nameOff);

    this.cols = [];
    let p = off + 32;
    for (let i = 0; i < this.ncols; i++) {
      const flag = d[p];
      const no = be32(d, p + 1);
      p += 5;
      this.cols.push({ flag, name: this.cstr(this.strBase + no) });
    }
    // CRI UTF：flag & 0x40 = 该列逐行存储；常量列不占行内空间。
    // 若整表都没有 0x40 位（部分 CPK 变体），退回「所有列顺序布局」。
    const stored = this.cols.filter((c) => c.flag & 0x40);
    const effective = stored.length ? stored : this.cols;
    this.layout = [];
    let at = 0;
    for (const c of effective) {
      const t = c.flag & 0x0f;
      const sz = t === 10 ? 4 : t === 11 ? 8 : TSZ[t] || 0;
      if (!sz) continue;
      this.layout.push({ name: c.name, t, sz, at });
      at += sz;
    }
  }
  cstr(o) {
    if (o >= this.d.length) return '';
    let e = this.d.indexOf(0, o);
    if (e < 0) e = this.d.length;
    return this.d.toString('utf8', o, e);
  }
  rows() {
    const out = [];
    for (let r = 0; r < this.nrows; r++) {
      const base = this.rowsBase + r * this.stride;
      const row = {};
      for (const c of this.layout) {
        const p = base + c.at;
        if (p + c.sz > base + this.stride) continue;
        if (c.t === 10) {
          const so = be32(this.d, p);
          row[c.name] = so ? this.cstr(this.strBase + so) : '';
        } else if (c.t === 11) {
          row[c.name] = [this.dataBase + be32(this.d, p), be32(this.d, p + 4)];
        } else {
          const fn = TFM[c.t];
          let v = this.d[fn](p);
          if (typeof v === 'bigint') v = Number(v);
          row[c.name] = v;
        }
      }
      out.push(row);
    }
    return out;
  }
}

function esizeOf(e) {
  for (const k of Object.keys(e)) {
    if (k.startsWith('Extract') || k === 'Extra') return e[k];
  }
  return 0;
}

function parseCpk(buf) {
  const tables = [];
  let i = 0;
  for (;;) {
    i = buf.indexOf('@UTF', i, 'latin1');
    if (i < 0) break;
    const ts = be32(buf, i + 4);
    if (ts >= 32 && i + ts <= buf.length) {
      try {
        tables.push({ off: i, utf: new UTFTable(buf, i), size: ts });
      } catch {
        /* 忽略坏表 */
      }
    }
    i += 4;
  }
  if (!tables.length) throw new Error('CPK 内没有找到 @UTF 表');

  const headerRow = tables[0].utf.nrows ? tables[0].utf.rows()[0] : {};
  const lastTableEnd = Math.max(...tables.map((t) => t.off + t.size));
  const L = [];
  const H = [];
  for (const { utf } of tables) {
    const names = utf.cols.map((c) => c.name);
    if (names.length < 2 || names[0] !== 'ID' || !names[1].startsWith('FileSize')) continue;
    (utf.stride === 6 ? L : H).push(...utf.rows());
  }
  const entries = L.concat(H).sort((a, b) => a.ID - b.ID);

  // 与 readSTGZ3OF2.SDAT.js 的 parseCpk 保持一致：取头行里位于所有表之后、
  // 且落在文件内的最小整数偏移作为内容区起点（实测 876/876 条目解压通过）。
  let contentStart = lastTableEnd;
  const cands = Object.values(headerRow).filter(
    (v) => typeof v === 'number' && v >= lastTableEnd && v < buf.length
  );
  if (cands.length) contentStart = Math.min(...cands);
  return { headerRow, entries, contentStart, align: headerRow.Align || 16 };
}

/** 解出全部条目，返回 { id(字符串) -> Lua 文本 } 与统计。 */
function extractEntries(plain) {
  const cpk = parseCpk(plain);
  const out = {};
  let cursor = cpk.contentStart;
  let ok = 0;
  let failed = 0;
  for (const e of cpk.entries) {
    cursor = Math.ceil(cursor / cpk.align) * cpk.align;
    const comp = plain.subarray(cursor, cursor + e.FileSize);
    let raw = null;
    try {
      raw = comp.toString('latin1', 0, 8) === 'CRILAYLA' ? crilayla(comp) : comp;
    } catch {
      /* 单条目失败不影响其它条目 */
    }
    const expect = esizeOf(e);
    if (raw && (!expect || raw.length === expect)) {
      out[String(e.ID)] = decodeSjis(raw);
      ok++;
    } else failed++;
    cursor += e.FileSize;
  }
  return { entries: out, total: cpk.entries.length, ok, failed };
}

function loadStageScripts(sdatPath) {
  const buf = fs.readFileSync(sdatPath);
  const plain = buf.toString('latin1', 0, 4) === 'CPK ' ? buf : decryptEdat(buf, parseNpd(buf));
  return extractEntries(plain);
}

// ---------------------------------------------------------------- RPW_DATA / robot

function loadMt(rpwPath) {
  const mt = crilayla(fs.readFileSync(rpwPath));
  if (mt.toString('latin1', 0, 4) !== '<mt>') {
    throw new Error('RPW_DATA 解压后不是 <mt> 容器');
  }
  return mt;
}

function readCstr(d, p) {
  if (p < 0 || p >= d.length) return '';
  let e = d.indexOf(0, p);
  if (e < 0) e = d.length;
  if (e - p > 120) return '';
  return decodeSjis(d.subarray(p, e));
}

function chunkInfo(mt, name) {
  const at = mt.indexOf(name);
  if (at < 0) return null;
  return {
    nameAt: at,
    start: at + 16,
    total: mt.readUInt32LE(at + 8),
    dataLen: mt.readUInt32LE(at + 12)
  };
}

function readRobots(mt) {
  const chunk = chunkInfo(mt, 'robot\0');
  if (!chunk) throw new Error('找不到 robot chunk');
  const out = [];
  for (let i = 0; i < ROBOT_COUNT; i++) {
    const o = chunk.start + i * ROBOT_RECORD_SIZE;
    if (o + ROBOT_RECORD_SIZE > mt.length) break;
    const ptr = mt.readUInt32LE(o + 8);
    out.push({ id: i, name: readCstr(mt, ptr + NAME_BASE), flag: mt[o + 4], enemyFlag: mt[o + 0x59], ptr });
  }
  return out;
}

/** 我方入库判据：+0x59===0 且 +0x04 不含敌方位 0x04。flag & 0x10 只是子集，会漏 125 条 0x00 我方机。 */
const isOurUnit = (r) => !!r && r.enemyFlag === 0 && !(r.flag & 0x04);

const FLAG_BITS = [
  [0x10, '我方识别'],
  [0x04, '敌方'],
  [0x08, '第三方'],
  [0x02, '主角机']
];
function flagLabel(r) {
  const flag = r.flag;
  const parts = FLAG_BITS.filter(([b]) => flag & b).map(([, n]) => n);
  return `0x${flag.toString(16).padStart(2, '0')}${parts.length ? ' (' + parts.join('+') + ')' : ' (无标记)'} +0x59=${r.enemyFlag} [${isOurUnit(r) ? '我方·可入库' : '非我方'}]`;
}

// ---------------------------------------------------------------- Lua 文本解析

function luaBodyAt(text, open) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  return '';
}

function tableBodies(text, pattern) {
  const re = new RegExp(pattern + '\\s*=\\s*\\{', 'g');
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    out.push({ name: m[0].replace(/\s*=\s*\{$/, ''), body: luaBodyAt(text, text.indexOf('{', m.index)) });
  }
  return out;
}

function splitValues(body) {
  const values = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      const v = body.slice(start, i).trim();
      if (v) values.push(v);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) values.push(tail);
  return values;
}

function quotedStrings(s) {
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'/g;
  const out = [];
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2]);
  return out;
}

function operateConditions(text) {
  const t = tableBodies(text, 'OPERATE_TBL')[0];
  if (!t) return [];
  const m = /str_tbl\s*=\s*\{([\s\S]*?)\}/.exec(t.body);
  return m ? quotedStrings(m[1]).filter((s) => s.length > 4) : [];
}

function stageClearBody(text) {
  const m = /function\s+EventFunc_StageClear\s*\(\s*\)/.exec(text);
  if (!m) return '';
  const rest = text.slice(m.index + m[0].length);
  const next = /\bfunction\s+/.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

function enemyUnits(text) {
  const out = [];
  for (const t of tableBodies(text, 'ENEMY_TBL_\\d+')) {
    const label = quotedStrings(t.body)[0] || '';
    const strict = /,true,(\d+),(\d+),(-?\d+),(-?\d+),(\d+),/g;
    const loose = /,true,(\d+),(\d+),/g;
    let m;
    let any = false;
    while ((m = strict.exec(t.body))) {
      any = true;
      out.push({ table: t.name, label, exec: +m[1], rid: +m[2], pid: +m[5] });
    }
    if (!any) {
      while ((m = loose.exec(t.body))) {
        out.push({ table: t.name, label, exec: +m[1], rid: +m[2], pid: null });
      }
    }
  }
  return out;
}

function tourokuRecords(text) {
  const out = [];
  for (const t of tableBodies(text, 'TOUROKU_\\d+')) {
    const v = splitValues(t.body);
    for (let i = 0; i + 6 < v.length; i++) {
      if (!/^\d+$/.test(v[i])) continue;
      const op = Number(v[i]);
      if (![0, 1, 2, 16].includes(op)) continue;
      if (![1, 2, 3, 4].every((k) => v[i + k] === '-1')) continue;
      if (!/^\d+$/.test(v[i + 5]) || !/^\d+$/.test(v[i + 6])) continue;
      out.push({ table: t.name, op, rid: +v[i + 5], pid: +v[i + 6] });
    }
  }
  return out;
}

function giftUnitIds(text) {
  const out = [];
  for (const t of tableBodies(text, 'GIFT_\\w+')) {
    const v = splitValues(t.body);
    const n = Number(v[0]);
    if (!Number.isInteger(n) || n < 0 || v.length < 1 + n * 8) continue;
    for (let i = 0; i < n; i++) {
      const at = 1 + i * 8;
      if (Number(v[at + 3]) === 2) out.push({ table: t.name, rid: Number(v[at + 4]) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 定位

function stageHits(entries, id) {
  // 只用内容指纹定位，不用裸编号字符串：20xx 到处都是，会把 index 表误报成关卡。
  const sdemo = `Csz3_${id}_`;
  const nextRe = new RegExp('SC_PROCESS_SET_NEXT_STAGE\\s*\\(\\s*"' + id + '"\\s*\\)');
  const hits = {};
  for (const [eid, text] of Object.entries(entries)) {
    const why = [];
    if (text.includes(sdemo)) why.push('SDemo/DlgEv 文件头');
    if (nextRe.test(text)) why.push('上一话 SET_NEXT_STAGE');
    if (why.length) hits[eid] = why;
  }
  return hits;
}

function stageGroup(entries, id, explicit) {
  const hits = stageHits(entries, id);
  const valid = (list) => list.filter((e) => entries[String(e)] !== undefined);
  if (explicit) {
    const n = Number(explicit);
    return { hits, group: valid([n, n + 1, n + 2, n + 3]), explicit: true };
  }
  const sdemo = Object.keys(hits)
    .map(Number)
    .filter((eid) => hits[String(eid)].includes('SDemo/DlgEv 文件头'))
    .sort((a, b) => a - b)[0];
  const group = sdemo
    ? [sdemo - 2, sdemo - 1, sdemo, sdemo + 1]
    : Object.keys(hits).map(Number).slice(0, 4);
  return { hits, group: valid(group), explicit: false };
}

// ---------------------------------------------------------------- 命令

const H = (s) => console.log(`\n${s}\n${'-'.repeat(Math.min(s.length + 4, 60))}`);

/** entry 0 是关卡资源索引表：4 位 stage 编号 + \0 填充 + 章节标题，共 117 条。 */
function stageTitles(entries) {
  const text = entries['0'] || '';
  const re = /(\d{4})\x00{2,12}([^\x00]{2,60})/g;
  const out = [];
  let m;
  while ((m = re.exec(text))) out.push({ id: m[1], title: m[2] });
  return out;
}

function cmdTitle(data, keyword) {
  H(`章节标题索引（entry 0）：「${keyword}」`);
  const rows = stageTitles(data.entries).filter((r) => r.title.includes(keyword));
  if (!rows.length) {
    console.log('无命中。可改用 --find 做全文反查。');
    return;
  }
  for (const r of rows) console.log(`  stage ${r.id}  →  ${r.title}`);
  console.log(`\n下一步：--stage ${rows[0].id} [--unit <机体名>]`);
}

function summarize(data, robots) {
  H(`全库摘要`);
  console.log(`关卡条目：解压成功 ${data.ok} / ${data.total}（失败 ${data.failed}）`);
  console.log(`robot 表：${robots.length} 条，其中我方（+0x59=0 且 +0x04 无敌方位）${robots.filter(isOurUnit).length} 条；带 0x10 位 ${robots.filter((r) => r.flag & 0x10).length} 条`);
  const withGift = Object.entries(data.entries)
    .filter(([, t]) => t.includes('SC_GIFT_EXEC'))
    .map(([id]) => Number(id));
  console.log(`含 SC_GIFT_EXEC 的条目：${withGift.length} 个 → ${withGift.slice(0, 20).join(', ')}${withGift.length > 20 ? ' …' : ''}`);
}

function cmdFind(data, keyword) {
  H(`按文本反查：「${keyword}」`);
  const hits = Object.entries(data.entries).filter(([, t]) => t.includes(keyword));
  if (!hits.length) {
    console.log('无命中。注意文本为 cp932，且机体名不写在脚本里（只有 rid）。');
    return;
  }
  for (const [eid, text] of hits) {
    const at = text.indexOf(keyword);
    const ctx = text.slice(Math.max(0, at - 70), at + 90).replace(/\r?\n/g, ' | ');
    console.log(`entry ${eid.padStart(5, '0')}  (${text.split(keyword).length - 1} 次)  …${ctx}…`);
  }
}

function cmdUnit(data, robots, name) {
  const matched = robots.filter((r) => r.name.includes(name));
  H(`机体检索：「${name}」`);
  if (!matched.length) {
    console.log('robot 表中无匹配名称。');
    return;
  }
  console.log('robot 表变体（[我方·可入库] 按 +0x59===0 && !(+0x04 & 0x04) 判定，非只看 0x10）：');
  for (const r of matched) console.log(`  rid ${String(r.id).padStart(4)}  ${r.name.padEnd(20)}  ${flagLabel(r)}`);

  const ids = new Set(matched.map((r) => r.id));
  H(`全库 TOUROKU 新規登録（op=0）命中`);
  const rows = [];
  for (const [eid, text] of Object.entries(data.entries)) {
    for (const rec of tourokuRecords(text)) {
      if (rec.op === 0 && ids.has(rec.rid)) rows.push({ entry: Number(eid), ...rec });
    }
  }
  if (!rows.length) console.log('无 op=0 新規登録记录（该机体未通过 TOUROKU 登记加入）。');
  for (const r of rows) {
    console.log(`  entry ${String(r.entry).padStart(5, '0')}  ${r.table}  rid=${r.rid}  pid=${r.pid}`);
  }

  H(`全库 ENEMY_TBL 出场命中`);
  const appear = [];
  for (const [eid, text] of Object.entries(data.entries)) {
    for (const u of enemyUnits(text)) {
      if (ids.has(u.rid)) appear.push({ entry: Number(eid), ...u });
    }
  }
  if (!appear.length) console.log('无 ENEMY_TBL 记录。');
  for (const u of appear.slice(0, 40)) {
    console.log(`  entry ${String(u.entry).padStart(5, '0')}  ${u.table} 「${u.label}」  rid=${u.rid}  pid=${u.pid ?? '?'}`);
  }
}

function cmdStage(data, robots, id, unitName, explicit) {
  const { hits, group, explicit: manual } = stageGroup(data.entries, id, explicit);
  H(`stage ${id} 定位`);
  const title = stageTitles(data.entries).find((r) => r.id === String(id));
  if (title) console.log(`章节标题：${title.title}`);
  for (const [eid, why] of Object.entries(hits)) {
    console.log(`  entry ${eid.padStart(5, '0')}  ← ${[...new Set(why)].join(' / ')}`);
  }
  console.log(`\n候选条目组：${group.join(' / ')}  （preset / stage / SDemo / DlgEv${manual ? '，手动指定' : '，需人工核对'}）`);

  const byId = (n) => data.entries[String(n)] || '';
  const presetId = group[0];
  const stageId = group[1];

  const conditions = group.map((e) => operateConditions(byId(e))).find((c) => c.length);
  H(`胜利 / 失败条件（OPERATE_TBL）`);
  if (conditions) conditions.forEach((c) => console.log(`  ${c}`));
  else console.log('  未找到 OPERATE_TBL.str_tbl');

  const roster = new Map();
  for (const [rid, r] of robots.map((x) => [x.id, x])) roster.set(rid, r);

  H(`出战机体（ENEMY_TBL, entry ${presetId}）`);
  const enemies = enemyUnits(byId(presetId));
  if (!enemies.length) console.log('  未解析到 ENEMY_TBL 记录');
  const seen = new Set();
  for (const u of enemies) {
    const key = `${u.table}:${u.rid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = roster.get(u.rid);
    const flag = r ? flagLabel(r) : '?';
    console.log(`  ${u.table.padEnd(14)} 「${u.label}」  rid=${String(u.rid).padStart(4)}  ${(r?.name || '?').padEnd(18)}  ${flag}  pid=${u.pid ?? '?'}`);
  }

  const clear = stageClearBody(byId(stageId));
  H(`过关奖励判定（entry ${stageId} 的 EventFunc_StageClear）`);
  if (!clear) console.log('  未找到 EventFunc_StageClear');
  else {
    const gifts = [...clear.matchAll(/SC_GIFT_EXEC\w*\s*\(\s*(GIFT_\w+)\s*\)/g)].map((m) => m[1]);
    console.log(`  SC_GIFT_EXEC 调用：${gifts.length ? gifts.join(', ') : '0（无机体/零件奖励）'}`);
    const entries = [...clear.matchAll(/SC_PLAYER_ENTRY\s*\(\s*(TOUROKU_\w+)\s*\)/g)].map((m) => m[1]);
    console.log(`  SC_PLAYER_ENTRY：${entries.join(', ') || '无'}（战后编成回写，不是奖励）`);
    const next = /SC_PROCESS_SET_NEXT_STAGE\s*\(\s*"(\d+)"\s*\)/.exec(clear);
    console.log(`  SET_NEXT_STAGE：${next ? next[1] : '无'}`);
  }

  const giftUnits = group.flatMap((e) => giftUnitIds(byId(e)));
  console.log(`  组内 GIFT kind=2 机体记录：${giftUnits.length ? giftUnits.map((g) => `${g.table}→rid ${g.rid}`).join(', ') : '无'}`);

  H(`TOUROKU 新規登録（op=0）`);
  const regs = group.flatMap((e) => tourokuRecords(byId(e)).filter((r) => r.op === 0));
  if (!regs.length) console.log('  无 op=0 新規登録');
  for (const r of regs.slice(0, 30)) {
    const nm = roster.get(r.rid)?.name || '?';
    console.log(`  ${r.table}  rid=${String(r.rid).padStart(4)}  ${nm}  pid=${r.pid}`);
  }

  if (unitName) {
    const ids = new Set(robots.filter((r) => r.name.includes(unitName)).map((r) => r.id));
    const appeared = enemies.filter((u) => ids.has(u.rid));
    const joined = giftUnits.some((g) => ids.has(g.rid)) || regs.some((r) => ids.has(r.rid));
    H(`结论（${unitName}）`);
    console.log(`  出场：${appeared.length ? '是' : '否'}${appeared.length ? `，rid ${[...new Set(appeared.map((u) => u.rid))].join('/')}` : ''}`);
    console.log(`  过关加入：${joined ? '是' : '否'}（依据 SC_GIFT_EXEC_B / op=0 新規登録；SC_PLAYER_ENTRY 与 op=1/2/16 不计）`);
  }
}

// ---------------------------------------------------------------- main

function main() {
  const args = parseArgs(process.argv);
  const { sdat, rpw } = resolveInputs(args);
  console.log(`SDAT: ${sdat}`);
  console.log(`RPW : ${rpw}`);

  const data = cached(sdat, 'stages', () => loadStageScripts(sdat), args.noCache);
  const robots = cached(rpw, 'robots', () => readRobots(loadMt(rpw)), args.noCache);
  console.log(`解析：${data.ok}/${data.total} 条目，robot ${robots.length} 条`);

  if (args.stage) cmdStage(data, robots, args.stage, args.unit, args.entry);
  else if (args.title) cmdTitle(data, args.title);
  else if (args.find) cmdFind(data, args.find);
  else if (args.unit) cmdUnit(data, robots, args.unit);
  else summarize(data, robots);
}

try {
  main();
} catch (err) {
  console.error(`错误：${err.message}`);
  process.exit(1);
}
