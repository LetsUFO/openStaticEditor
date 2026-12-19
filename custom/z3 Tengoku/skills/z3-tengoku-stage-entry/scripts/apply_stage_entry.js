#!/usr/bin/env node
'use strict';
/**
 * apply_stage_entry.js — 给关卡我方必出击配置追加一台机体+机师（含零件与过关保留）
 *
 * 写入的内容（全部在 preset entry 的 Lua 文本里做「最小插入」，底层解压/压缩/回填/写盘交给 gift 引擎）：
 *   1) SCRAMBLE_<NNN>：新增 1 条 21 值队伍记录，坐标 = 第一个机体旁边 1 格（默认 x+1）
 *   2) TOUROKU_000：新增 1 个 op=16 队伍头（新 tid，rid/pid=指定机师机体）+ 1 个 op=0 机体登记（带零件4槽+bool4）
 *   3) TOUROKU_001：新增 1 个 op=0 机体登记（pid=-1，过关保留入库）
 *
 * 用法：
 *   node apply_stage_entry.js --file <SDAT> --entry <presetId> \
 *        --rid <机体ID> --pid <机师ID> [--parts 12,41,0,0] [--dx 1] [--dy 0] \
 *        [--name "队伍名"] [--apply]
 *
 *   默认 dry-run：只打印将要插入的 Lua 片段与坐标，不写盘。
 *   --apply 才真正写盘。写盘前由 gift 引擎做 CRILAYLA 往返自检，失败即中止、原文件不动。
 *
 * 前置：先跑 z3_stage_entry_probe.js 确认 presetId / 首发机体坐标 / 空位。
 */

const fs = require('node:fs');
const path = require('node:path');
const lib = require(path.join(__dirname, 'stage_entry_lib.js'));

function parseArgs(argv) {
	const out = {};
	for (let i = 2; i < argv.length; i++) {
		const k = argv[i];
		if (k === '--apply') out.apply = true;
		else if (k.startsWith('--')) out[k.slice(2)] = argv[++i];
	}
	return out;
}

function intArg(v, name) {
	const n = Number(v);
	if (!Number.isInteger(n)) throw new Error(`${name} 必须是整数，收到 ${v}`);
	return n;
}

/** 组装一条 SCRAMBLE 21 值记录（默认值取自序章1实测模板，坐标/队伍号可覆盖） */
function buildScrambleRow(tid, x, y) {
	// 序章1模板：[-1,-1,65,0,20,21,0,131,-1,1,0,-1,0,-1,0,-1,0,-1,0,0,0]
	return [-1, -1, tid, 0, x, y, 0, 131, -1, 1, 0, -1, 0, -1, 0, -1, 0, -1, 0, 0, 0];
}

/** 组装 op=16 队伍头（12 值） */
function buildTeamHeader(tid, name, rid, pid) {
	return [16, -1, -1, -1, -1, 0, tid, `"${name}"`, rid, pid, false, false];
}

/** 组装 op=0 机体登记（23 值，带零件4槽 + bool4） */
function buildReg(rid, pid, parts, bools) {
	return [0, -1, -1, -1, -1, rid, pid, 0, 0, 10, 0, 20, ...parts, ...bools];
}

/** 在 Lua 表体末尾（结尾 } 前）插入若干值，保留原有尾随逗号风格 */
function appendToTable(text, tableName, values) {
	const table = lib.findLuaTable(text, tableName);
	if (!table) throw new Error(`找不到 ${tableName} 表`);
	const needComma = table.body.trimEnd().endsWith(',');
	const lead = needComma ? '' : ',';
	const addition = lead + values.join(',') + ',';
	return text.slice(0, table.close) + addition + text.slice(table.close);
}

/**
 * 把 SCRAMBLE 表头的队伍计数（第 0 值）加 1。
 * 序章1 实测：SCRAMBLE_200 第 0 值 = 11，实解正好 11 条 → 该值就是队伍数，
 * 追加一条队伍记录后必须同步 +1，否则游戏只读前 N 条、追加的机体不出场。
 * 注意：TOUROKU 表头前置值（序章1 `0,65,0`、序章2 `0,49,0`）语义未完全确定，
 * 且 65/49 与解析登记数对不上，故本脚本不动它们，仅把记录追加到表尾。
 * 追加机体是否能正确入库需实机「载入 → 保存 → 再读盘」验证。
 */
function bumpScrambleCount(text, tableName) {
	const table = lib.findLuaTable(text, tableName);
	if (!table) throw new Error(`找不到 ${tableName} 表`);
	const tokens = lib.splitLuaValuesWithPos(table.body);
	if (!tokens.length) throw new Error(`${tableName} 表为空`);
	const old = Number(tokens[0].value);
	if (!Number.isInteger(old)) throw new Error(`${tableName} 表头计数非整数：${tokens[0].value}`);
	const t = tokens[0];
	const newBody =
		table.body.slice(0, t.start) + String(old + 1) + table.body.slice(t.end);
	return { text: text.slice(0, table.open + 1) + newBody + text.slice(table.close), old, next: old + 1 };
}

function main() {
	const a = parseArgs(process.argv);
	if (!a.file) throw new Error('需要 --file <STGZ3OF2.SDAT>');
	if (a.entry === undefined) throw new Error('需要 --entry <presetId>（先用探针定位）');
	if (a.rid === undefined || a.pid === undefined) throw new Error('需要 --rid <机体ID> 与 --pid <机师ID>');

	const entryId = intArg(a.entry, '--entry');
	const rid = intArg(a.rid, '--rid');
	const pid = intArg(a.pid, '--pid');
	const dx = a.dx !== undefined ? intArg(a.dx, '--dx') : 1;
	const dy = a.dy !== undefined ? intArg(a.dy, '--dy') : 0;
	const parts = a.parts ? a.parts.split(',').map((x) => intArg(x, '--parts')) : [0, 0, 0, 0];
	const bools = a.bools ? a.bools.split(',').map((x) => x) : ['true', 'true', 'false', 'false'];
	if (parts.length !== 4) throw new Error('--parts 必须是 4 个逗号分隔整数');
	const name = a.name || '追加機';

	// 读取并解析 preset entry
	const entries = lib.loadEntries(a.file);
	const presetText = entries[String(entryId)];
	if (!presetText) throw new Error(`CPK 内找不到 entry ${entryId}`);
	const scr = lib.parseScramble(presetText);
	if (!scr) throw new Error(`entry ${entryId} 找不到 SCRAMBLE 表`);

	const slot = lib.findAdjacentEmpty(scr, dx) || lib.findAdjacentEmpty(scr, 1);
	if (!slot) throw new Error('第一个机体 8 邻域全被占用，请显式指定 --dx/--dy');
	const first = scr.rows[0];

	// 新 tid = 现有最大 tid + 1
	const maxTid = scr.rows.reduce((m, r) => Math.max(m, r.tid), 0);
	const newTid = maxTid + 1;

	const scrambleRow = buildScrambleRow(newTid, slot.x, slot.y);
	const teamHeader = buildTeamHeader(newTid, name, rid, pid);
	const reg0 = buildReg(rid, pid, parts, bools);
	const reg1 = buildReg(rid, -1, [0, 0, 0, 0], bools); // 过关保留：pid=-1，无机师

	console.log(`目标：entry ${entryId}  ${scr.name}`);
	console.log(`第一个我方机体：tid=${first.tid} @ (${first.x},${first.y})`);
	console.log(`追加坐标：(${slot.x},${slot.y})  新队伍 tid=${newTid}`);
	console.log(`机体 rid=${rid}  机师 pid=${pid}  零件=[${parts}]  过关bool=[${bools}]`);
	console.log(`\n将插入：`);
	console.log(`  SCRAMBLE:  ${scrambleRow.join(',')}`);
	console.log(`  TOUROKU_000 队伍头:  ${teamHeader.join(',')}`);
	console.log(`  TOUROKU_000 机体登记:  ${reg0.join(',')}`);
	console.log(`  TOUROKU_001 过关保留:  ${reg1.join(',')}`);

	if (!a.apply) {
		console.log(`\n[dry-run] 未写盘。确认无误后加 --apply。`);
		return;
	}

	// 真正写盘：复用 gift 引擎，只在 mutate 里改这三个表的 Lua 文本
	const CORE = lib.CORE;
	const plain = CORE.loadPlainCpk(a.file);
	let report = null;
	const packed = CORE.repackCpkWith(plain, (cpkEntries) => {
		const e = cpkEntries.find((x) => x.id === entryId);
		if (!e) throw new Error(`CPK 内找不到 entry ${entryId}`);
		let text = e.raw.toString('latin1');
		// SCRAMBLE 表头队伍数 +1（否则追加的队伍被忽略）
		const bumped = bumpScrambleCount(text, scr.name);
		text = bumped.text;
		// 再在三个表的表尾插入新记录
		text = appendToTable(text, scr.name, scrambleRow);
		text = appendToTable(text, 'TOUROKU_000', [...teamHeader, ...reg0]);
		text = appendToTable(text, 'TOUROKU_001', reg1);
		report = { before: e.raw.length, after: Buffer.byteLength(text, 'latin1'), teams: `${bumped.old}→${bumped.next}` };
		e.raw = Buffer.from(text, 'latin1');
	});
	fs.writeFileSync(a.file, packed);
	console.log(`\n[apply] 已写回 ${a.file}：preset entry ${entryId} Lua 文本 ${report.before} → ${report.after} 字节；整包 ${plain.length} → ${packed.length} 字节（明文 CPK）`);
}

try {
	main();
} catch (err) {
	console.error(`错误：${err.message}`);
	process.exit(1);
}
