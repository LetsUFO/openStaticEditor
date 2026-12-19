#!/usr/bin/env node
'use strict';
/**
 * z3_stage_entry_probe.js — 关卡我方必出击配置探针（只读，绝不写盘）
 *
 * 用法（在 workspace 根目录）：
 *   SCRIPT="custom/z3 Tengoku/skills/z3-tengoku-stage-entry/scripts/z3_stage_entry_probe.js"
 *   SDAT="custom/z3 Tengoku/原始文件/STGZ3OF2.SDAT"
 *
 *   node $SCRIPT --file "$SDAT" --title "ラース・バビロン"        # 章节标题 → stage 编号
 *   node $SCRIPT --file "$SDAT" --stage 2029                      # stage → 条目组 + 首发机体坐标 + 空位
 *   node $SCRIPT --file "$SDAT" --entry 198                       # 直接指定 preset entry
 *   node $SCRIPT --file "$SDAT" --list-titles                     # 列出全部 117 条章节标题
 */

const path = require('node:path');
const lib = require(path.join(__dirname, 'stage_entry_lib.js'));

function parseArgs(argv) {
	const out = {};
	for (let i = 2; i < argv.length; i++) {
		const k = argv[i];
		if (!k.startsWith('--')) continue;
		// 无值 flag：下一个参数是另一个 --flag 或已到末尾
		if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
			out[k.slice(2)] = true;
		} else {
			out[k.slice(2)] = argv[++i];
		}
	}
	return out;
}

const H = (s) => console.log(`\n${s}\n${'-'.repeat(Math.min(s.length + 4, 64))}`);

function main() {
	const args = parseArgs(process.argv);
	if (!args.file) throw new Error('需要 --file <STGZ3OF2.SDAT 路径>');
	const entries = lib.loadEntries(args.file);
	console.log(`SDAT: ${args.file}`);
	console.log(`条目数：${Object.keys(entries).length}`);

	if (args['list-titles'] !== undefined) {
		H('章节标题索引（entry 0，共 117 条）');
		for (const r of lib.stageTitles(entries)) console.log(`  stage ${r.id}  →  ${r.title}`);
		return;
	}

	if (args.title) {
		H(`按章节标题查 stage 编号：「${args.title}」`);
		const rows = lib.findStageByTitle(entries, args.title);
		if (!rows.length) console.log('  无命中。可改用 --list-titles 找准确标题。');
		for (const r of rows) console.log(`  stage ${r.id}  →  ${r.title}`);
		console.log(`\n下一步：--stage ${rows[0] ? rows[0].id : '<编号>'}`);
		return;
	}

	let presetId = null, stageId = null, group = null;
	if (args.entry !== undefined) {
		presetId = Number(args.entry);
		group = [presetId, presetId + 1, presetId + 2, presetId + 3].filter((n) => entries[String(n)] !== undefined);
		stageId = group[1];
	} else if (args.stage) {
		const g = lib.stageGroup(entries, args.stage);
		group = g.group; presetId = g.presetId; stageId = g.stageId;
		H(`stage ${args.stage} 定位`);
		console.log(`  命中指纹：${g.hits.map((h) => `entry ${h.entry}←${h.why.join('/')}`).join('; ') || '无'}`);
		console.log(`  候选条目组：${group.join(' / ')}（preset / stage / SDemo / DlgEv）`);
	} else {
		throw new Error('需要 --title / --stage / --entry / --list-titles 之一');
	}

	const presetText = entries[String(presetId)] || '';
	const stageText = entries[String(stageId)] || '';

	H(`SCRAMBLE 我方必出击配置（preset entry ${presetId}）`);
	const scr = lib.parseScramble(presetText);
	if (!scr) {
		console.log('  未找到 SCRAMBLE_<NNN> 表。');
		return;
	}
	console.log(`  表名：${scr.name}（队伍数表内=${scr.count}，stageNo=${scr.stageNo}，实解 ${scr.rows.length} 条）`);
	for (const r of scr.rows) {
		console.log(`    #${String(r.idx).padStart(2)}  tid=${String(r.tid).padStart(3)}  坐标=(${r.x},${r.y})`);
	}

	const first = scr.rows[0];
	if (first) {
		H(`第一个我方机体与「旁边1格」空位`);
		console.log(`  第一个机体（SCRAMBLE 第 0 条）：tid=${first.tid} @ (${first.x},${first.y})`);
		const slot = lib.findAdjacentEmpty(scr, 1);
		if (slot) console.log(`  推荐追加坐标：(${slot.x},${slot.y})  [偏移 dx=${slot.dx},dy=${slot.dy}]`);
		else console.log('  首机 8 邻域全被占用，需指定其它偏移。');
	}

	H(`TOUROKU_000 队伍定义（rid/pid 绑定）`);
	const t0 = lib.parseTouroku(presetText, 'TOUROKU_000');
	if (t0.teams.length) {
		for (const t of t0.teams.slice(0, 20)) {
			console.log(`    tid=${String(t.tid).padStart(3)}  rid=${String(t.rid).padStart(4)}  pid=${String(t.pid).padStart(4)}  ${t.name}`);
		}
	} else console.log('  无 op=16 队伍定义。');

	H(`TOUROKU 机体登记（op=0/1/2/17；op=17 为简式无零件）`);
	const regs = t0.regs;
	const t1regs = lib.parseTouroku(presetText, 'TOUROKU_001').regs;
	console.log(`  TOUROKU_000 登记 ${regs.length} 条，TOUROKU_001 登记 ${t1regs.length} 条`);
	for (const r of regs.slice(0, 15)) {
		const detail = r.parts.length ? `零件=[${r.parts}] bool=[${r.bools}]` : '简式(无零件/bool)';
		console.log(`    op=${r.op} rid=${r.rid} pid=${r.pid} ${detail}`);
	}

	H(`过关保留调用（stage entry ${stageId}）`);
	const entryCalls = /SC_PLAYER_ENTRY\s*\(\s*(TOUROKU_\w+)\s*\)/g;
	let m;
	while ((m = entryCalls.exec(stageText))) console.log(`  ${m[0]}  ← 该表机体在过关后入库保留`);
	const scrambleCall = /SC_PLAYER_SCRAMBLE\s*\(\s*(SCRAMBLE_\w+)/.exec(stageText);
	if (scrambleCall) console.log(`  ${scrambleCall[0]}...  ← 开局必出击配置`);
}

try {
	main();
} catch (err) {
	console.error(`错误：${err.message}`);
	process.exit(1);
}
