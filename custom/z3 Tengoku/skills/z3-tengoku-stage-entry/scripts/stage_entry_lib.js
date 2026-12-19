#!/usr/bin/env node
'use strict';
/**
 * stage_entry_lib.js — Z3 天狱篇「关卡我方必出击配置追加机体/机师」共享库（只读解析 + Lua 文本工具）
 *
 * 只做两件事：
 *   1) 解析 STGZ3OF2.SDAT（明文 CPK 或 NPD/EDAT v4）→ 全条目 Lua 文本（Base 由 gift 引擎复用）
 *   2) 提供 SCRAMBLE / TOUROKU 表的解析与「追加一台必出击机体」所需的 Lua 文本编辑
 *
 * 底层加解密 / CRILAYLA / CPK 解析与重打包一律复用 ../editSTGZ3OF2_gift.js 导出的
 * loadPlainCpk / repackCpkWith，禁止在本文件复制这些实现（项目铁律：不另起炉灶）。
 *
 * 字段布局（序章1 entry1 实测，详见 ../references/stage-entry-layout.md）：
 *   SCRAMBLE_<NNN> = {队伍数, stageNo, <21值×N>}
 *     每条 21 值：[-1,-1,tid,?,x,y,...]  → tid@idx2, 坐标 (x,y)=idx4/5
 *   TOUROKU_000：<op=0/2 机体登记> + <op=16 队伍定义> 混排，每条变长
 *     op=0/2 登记：op, -1,-1,-1,-1, rid, pid, 改造×5, 零件×4, bool×4   (23 值)
 *     op=16 队伍：16, -1,-1,-1,-1, 0, tid, "队名", rid, pid, false,false (12 值)
 *   TOUROKU_001：op=0 机体登记（过关保留），pid=-1，尾部 bool×4
 */

const path = require('node:path');

// loadEntries 用 latin1 承载原始字节；日文文本显示/匹配需按 cp932 解码。
// TextDecoder('shift_jis') 的 WHATWG 定义即 Windows-31J / cp932。
const SJIS = new TextDecoder('shift_jis');
const decodeText = (latin1) => SJIS.decode(Buffer.from(latin1, 'latin1'));

// 复用主写入引擎的底层能力（同在 custom/z3 Tengoku/ 下）
const CORE = require(path.join(__dirname, '..', '..', '..', 'editSTGZ3OF2_gift.js'));

// ---------------- Lua 表文本工具（与 editSTGZ3OF2_editPart.js 一致） ----------------
function findLuaTable(text, tableName) {
	const assignment = new RegExp(`\\b${tableName}\\s*=\\s*\\{`).exec(text);
	if (!assignment) return null;
	const open = assignment.index + assignment[0].lastIndexOf('{');
	let depth = 0, quote = '', escaped = false;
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
		else if (ch === '}' && --depth === 0) {
			return { open, close: i, body: text.slice(open + 1, i) };
		}
	}
	return null;
}

/** 按顶层逗号切分，保留每个值在 body 中的 [start,end) 偏移，便于最小替换 */
function splitLuaValuesWithPos(body) {
	const out = [];
	let start = 0, depth = 0, quote = '', escaped = false;
	const push = (end) => {
		const raw = body.slice(start, end);
		const left = raw.length - raw.trimStart().length;
		const right = raw.trimEnd().length;
		if (raw.trim()) out.push({ value: raw.trim(), start: start + left, end: start + right });
	};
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
		else if (ch === ',' && depth === 0) { push(i); start = i + 1; }
	}
	push(body.length);
	return out;
}

const splitLuaValues = (body) => splitLuaValuesWithPos(body).map((t) => t.value);

// ---------------- 章节标题索引（entry 0） ----------------
/** entry 0 = 117 条「4 位 stage 编号 + 章节标题」，按关键词反查 stage 编号 */
function stageTitles(entries) {
	const text = entries['0'] || '';
	const re = /(\d{4})\x00{2,12}([^\x00]{2,60})/g;
	const out = [];
	let m;
	while ((m = re.exec(text))) out.push({ id: m[1], title: decodeText(m[2]) });
	return out;
}

function findStageByTitle(entries, keyword) {
	return stageTitles(entries).filter((r) => r.title.includes(keyword));
}

/**
 * 由 stage 编号定位 4 连号条目组（preset/stage/SDemo/DlgEv）。
 * 用 SDemo 文件头 Csz3_<stage>_ 与上一话 SET_NEXT_STAGE("<stage>") 内容指纹，
 * 不用裸编号字符串（20xx 到处都是，会误报 entry 0 索引表）。
 */
function stageGroup(entries, stageId) {
	const sdemo = `Csz3_${stageId}_`;
	const nextRe = new RegExp('SC_PROCESS_SET_NEXT_STAGE\\s*\\(\\s*"' + stageId + '"\\s*\\)');
	const hits = [];
	for (const [eid, text] of Object.entries(entries)) {
		const why = [];
		if (text.includes(sdemo)) why.push('SDemo/DlgEv 文件头');
		if (nextRe.test(text)) why.push('上一话 SET_NEXT_STAGE');
		if (why.length) hits.push({ entry: Number(eid), why });
	}
	const sd = hits.find((h) => h.why.includes('SDemo/DlgEv 文件头'));
	const group = sd
		? [sd.entry - 2, sd.entry - 1, sd.entry, sd.entry + 1]
		: hits.slice(0, 4).map((h) => h.entry);
	const valid = group.filter((n) => entries[String(n)] !== undefined);
	return { hits, group: valid, presetId: valid[0], stageId: valid[1] };
}

// ---------------- SCRAMBLE 解析 ----------------
/** 找到 entry 文本里第一个 SCRAMBLE_<NNN> 表并解析为队伍数组 */
function parseScramble(text) {
	const m = /\b(SCRAMBLE_\d+)\s*=\s*\{/.exec(text);
	if (!m) return null;
	const table = findLuaTable(text, m[1]);
	if (!table) return null;
	const v = splitLuaValues(table.body);
	const count = Number(v[0]);
	const stageNo = v[1];
	const rest = v.slice(2);
	const rows = [];
	for (let k = 0; k + 21 <= rest.length; k += 21) {
		const r = rest.slice(k, k + 21);
		rows.push({
			idx: k / 21,
			tid: Number(r[2]),
			x: Number(r[4]),
			y: Number(r[5]),
			raw: r
		});
	}
	return { name: m[1], count, stageNo, rows, table };
}

// ---------------- TOUROKU 解析 ----------------
/** 解析 TOUROKU 表，返回 op=0/2 机体登记与 op=16 队伍定义 */
function parseTouroku(text, tableName) {
	const table = findLuaTable(text, tableName);
	if (!table) return { regs: [], teams: [], table: null };
	const v = splitLuaValues(table.body);
	const regs = [], teams = [];
	for (let i = 0; i + 6 < v.length; i++) {
		const op = v[i];
		// op=17 = 简式登记（全库 20 条，如光の魔神）：17,-1×4,rid,pid，无零件/bool
		if (![0, 1, 2, 16, 17].includes(Number(op))) continue;
		if (![1, 2, 3, 4].every((k) => v[i + k] === '-1')) continue;
		if (op === '16') {
			// 16,-1×4,0,tid,"name",rid,pid,false,false
			const tid = Number(v[i + 6]);
			const rid = Number(v[i + 8]);
			const pid = Number(v[i + 9]);
			// name 在 latin1 文本里是 cp932 字节，需解码，否则显示 _C... 乱码
			teams.push({ idx: i, tid, rid, pid, name: decodeText(v[i + 7]) });
			continue;
		}
		// op=0/1/2 机体登记：op,-1×4,rid,pid,...(23值带零件/bool)
		// op=17 简式：op,-1×4,rid,pid（7值，无零件/bool）
		const rid = Number(v[i + 5]);
		const pid = Number(v[i + 6]);
		if (!Number.isInteger(rid) || !Number.isInteger(pid)) continue;
		const short = op === '17';
		regs.push({
			idx: i,
			op: Number(op),
			rid,
			pid,
			parts: short ? [] : v.slice(i + 12, i + 16),
			bools: short ? [] : v.slice(i + 16, i + 20),
			len: short ? 7 : (op === '1' ? 10 : 23)
		});
	}
	return { regs, teams, table };
}

/** 列出被占用的坐标集合 */
function occupiedCoords(scramble) {
	const s = new Set();
	for (const r of scramble.rows) s.add(`${r.x},${r.y}`);
	return s;
}

/**
 * 找「第一个我方机体」= SCRAMBLE rows[0]（按脚本顺序，序章1即 tid65@(20,21)）。
 * 在其 8 邻域内找第一个空位作为追加坐标（默认优先右邻 x+1）。
 */
function findAdjacentEmpty(scramble, preferDx = 1) {
	if (!scramble.rows.length) return null;
	const first = scramble.rows[0];
	const occ = occupiedCoords(scramble);
	const offsets = [
		[preferDx, 0], [0, 1], [0, -1], [-preferDx, 0],
		[preferDx, 1], [preferDx, -1], [-preferDx, 1], [-preferDx, -1]
	];
	for (const [dx, dy] of offsets) {
		const x = first.x + dx, y = first.y + dy;
		if (!occ.has(`${x},${y}`)) return { x, y, first, dx, dy };
	}
	return null;
}

/** 全库载入所有条目 Lua 文本（复用 gift 引擎解密，返回 {id: latin1-text}） */
function loadEntries(filePath) {
	const plain = CORE.loadPlainCpk(filePath);
	let parsed;
	CORE.repackCpkWith(plain, (entries) => {
		parsed = {};
		for (const e of entries) parsed[String(e.id)] = e.raw.toString('latin1');
		// 不改任何 raw；repackCpkWith 仍会重打包，但我们只用它的取条目逻辑
	});
	return parsed;
}

module.exports = {
	CORE,
	findLuaTable,
	splitLuaValues,
	splitLuaValuesWithPos,
	stageTitles,
	findStageByTitle,
	stageGroup,
	parseScramble,
	parseTouroku,
	occupiedCoords,
	findAdjacentEmpty,
	loadEntries
};
