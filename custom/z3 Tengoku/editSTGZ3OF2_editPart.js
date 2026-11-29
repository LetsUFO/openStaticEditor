/**
 * STGZ3OF2.SDAT —— 序章1 / 序章2「机体零件」功能
 *
 * 作用：给独角兽（机体 ID 264）的「新規登録 / 所持」记录写入 4 个强化零件。
 *   - 序章1 → CPK 条目 ID 1（TOUROKU_000，264 是 op=0 新規登録）
 *   - 序章2 → CPK 条目 ID 7（TOUROKU_000，264 是 op=2 条件登记 / 合流）
 *
 * 【字段位置（本版修正点）】
 * TOUROKU 子记录 = 操作码 + flag 条件×4 + ScRid + ScPid + 改造/等级 + 4 个强化零件 + bool×4：
 *   0, -1,-1,-1,-1, 264,352, 0,0,10,0,20, 0,0,0,0, true,true,false,false
 *   └op  └flag 条件（绝不写）  └rid/pid      └改造等  └索引 12..15 = 4 个零件槽（0 = 空）
 * 依据：全包 569 条 op=0 记录里，仅 ID855 / ID866 的这 4 位非零，值为 49 / 50
 *      （= ScParts_CART / ScParts_REPAIR，零件 ID 1..78），其余全为 0。
 * 旧版把零件 ID 写进 flag 条件位（那 4 个 -1）→ 机体登记变成「需要 flag 41」，
 * 条件不满足 = 未出战；改成只写 TOUROKU_001（非所持表）后则完全不生效。
 *
 * 本版：只写 TOUROKU_000 的 op=0 / op=2 记录索引 12..15；顺带把旧版误写在
 * flag 条件位的零件 ID（1..78）还原为 -1；TOUROKU_001 / HDR 队列表一律不碰。
 * op=2 与 op=0 字段布局一致（op + flag×4 + rid/pid + 5 个改造值 + 4 个零件槽
 * + bool），只是尾部少一个 bool；序章2 用的就是 op=2，只认 op=0 会让该分组
 * 写入空转、读取恒空。
 *
 * 两种用法（本文件须与主脚本放在同一目录）：
 *   1) 纯逻辑模块：主脚本 require 后调用 applyToEntries(entries, parts1, parts2)
 *   2) 单独作为 openStaticEditor 功能脚本：module.exports(ctx) 完成
 *      「解密 → 只改零件 → 重打包写回」，不触碰 GIFT 奖励表与所持机体注入。
 *      ctx.filePath / ctx.data.fileSrc —— SDAT 路径
 *      ctx.data.stage0_1.unicornParts / ctx.data.stage0_2.unicornParts —— 各 4 个零件 ID 数组
 *
 * 底层（EDAT 解密 / CRILAYLA / UTF 表 / CPK 重打包）复用主脚本导出的
 * loadPlainCpk / repackCpkWith，本文件只保留零件业务所需的 Lua 文本工具。
 */
'use strict';

const fs = require('node:fs');

// 序章 UE 独角兽（机体 ID 264）的 4 个强化零件槽
const UNICORN_UNIT_ID = 264;
const PART_SLOT_COUNT = 4;
const PART_ID_MAX = 78;
const EMPTY_SLOT = 0;        // 官方数据里空零件槽 = 0（不是 -1）
const PART_SLOT_START = 12;  // op=0 记录内，从操作码算起第 12..15 个值是零件槽

// ---------------- Lua 表文本工具（自包含副本，与主脚本实现一致） ----------------
function findLuaTable(presetText, tableName) {
	const assignment = new RegExp(`\\b${tableName}\\s*=\\s*\\{`).exec(presetText);
	if (!assignment) return null;
	const open = assignment.index + assignment[0].lastIndexOf('{');
	let depth = 0;
	let quote = '';
	let escaped = false;
	for (let i = open; i < presetText.length; i++) {
		const ch = presetText[i];
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '{') depth++;
		else if (ch === '}' && --depth === 0) {
			return { open, close: i, body: presetText.slice(open + 1, i) };
		}
	}
	throw new Error(`${tableName} 表缺少结束括号`);
}

/** 按逗号切分 Lua 表体，同时保留每个值在原文中的 [start, end)，便于做最小替换 */
function splitLuaValuesWithPos(body) {
	const out = [];
	let start = 0;
	let depth = 0;
	let quote = '';
	let escaped = false;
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
		else if (ch === ',' && depth === 0) {
			push(i);
			start = i + 1;
		}
	}
	push(body.length);
	return out;
}

// ---------------- 参数规范化 ----------------
function normalizeUnicornParts(value) {
	if (!Array.isArray(value)) return [];
	const slots = value.slice(0, PART_SLOT_COUNT).map((id) => {
		// 空槽写 0；读脚本把 0 回显成 null，这里兼容 null / 空串 / -1 / 0 四种空值写法
		if (id === undefined || id === null || id === '') return EMPTY_SLOT;
		const n = Number(id);
		if (!Number.isInteger(n) || n < -1 || n > PART_ID_MAX) {
			throw new Error(`无效的机体零件 ID：${id}`);
		}
		return n === -1 || n === 0 ? EMPTY_SLOT : n;
	});
	while (slots.length < PART_SLOT_COUNT) slots.push(EMPTY_SLOT);
	return slots;
}

/** 从 ctx.data 读取序章1 / 序章2 的零件配置 */
function readUnicornParts(ctx) {
	const data = (ctx && ctx.data) || {};
	return {
		parts1: normalizeUnicornParts(data.stage0_1 && data.stage0_1.unicornParts),
		parts2: normalizeUnicornParts(data.stage0_2 && data.stage0_2.unicornParts)
	};
}

// ---------------- 零件槽写入 ----------------
/**
 * 给独角兽（机体 ID 264）的 op=0 新規登録记录写入 4 个强化零件。
 *
 * 记录形态（索引从操作码算起）：
 *   0:op  1..4:flag 条件  5:rid  6:pid  7..11:改造/等级  12..15:4 个零件槽  16..19:bool
 * 只在 TOUROKU_000 的 op=0（序章1）/ op=2（序章2）记录上写 12..15；
 * flag 条件位（1..4）与 TOUROKU_001 一律不写，否则会把机体登记
 * 变成「需要某 flag」→ 未出战。
 * 另外做一次自愈：旧版误写进 flag 条件位的零件 ID（1..78）还原为 -1。
 * 用字符级最小替换，不重建整表，保留原有排版、注释与尾随逗号。
 */
function updateUnicornParts(presetRaw, parts) {
	// parts 为空时仍执行一次「清理旧版误写」的自愈，只是不写新零件
	const slots = parts.length ? parts : null;
	let text = presetRaw.toString('latin1');

	for (const tableName of ['TOUROKU_000', 'TOUROKU_001']) {
		const table = findLuaTable(text, tableName);
		if (!table) continue;
		const tokens = splitLuaValuesWithPos(table.body);
		const val = (k) => tokens[k] && tokens[k].value;
		const edits = [];

		for (let i = 0; i + 6 <= tokens.length; i++) {
			if (val(i + 5) !== String(UNICORN_UNIT_ID)) continue;
			if (!/^\d+$/.test(val(i) || '') || !/^-?\d+$/.test(val(i + 6) || '')) continue;
			if (![1, 2, 3, 4].every((k) => /^-?\d+$/.test(val(i + k) || ''))) continue;

			// 1) 自愈：清掉旧版误写进 flag 条件位的零件 ID
			for (let k = 1; k <= 4; k++) {
				const n = Number(val(i + k));
				if (Number.isInteger(n) && n >= 1 && n <= PART_ID_MAX) {
					edits.push({ token: tokens[i + k], next: '-1' });
				}
			}

			// 2) TOUROKU_000 的 op=0（新規登録）/ op=2（条件登记·合流）都带零件槽
			if (!slots || tableName !== 'TOUROKU_000' || (val(i) !== '0' && val(i) !== '2')) continue;
			if (![0, 1, 2, 3].every((k) => /^\d+$/.test(val(i + PART_SLOT_START + k) || ''))) {
				continue; // 目标位置不是纯数字（例如撞上 bool），宁可不改
			}
			for (let k = 0; k < PART_SLOT_COUNT; k++) {
				edits.push({ token: tokens[i + PART_SLOT_START + k], next: String(slots[k]) });
			}
		}

		if (!edits.length) continue;
		let body = table.body;
		// 从后往前替换，避免前面的长度变化影响后面的偏移
		edits.sort((a, b) => b.token.start - a.token.start);
		for (const e of edits) {
			if (e.token.value === e.next) continue;
			body = body.slice(0, e.token.start) + e.next + body.slice(e.token.end);
		}
		text = text.slice(0, table.open + 1) + body + text.slice(table.close);
	}
	return Buffer.from(text, 'latin1');
}

/**
 * 在已取出的 CPK 条目上应用序章1 / 序章2 的零件配置。
 * 无条件调用 updateUnicornParts，以便顺带清理旧版误写进 flag 条件位的残留值。
 * @param {{id: number, raw: Buffer}[]} entries repackCpkWith 解出的全部条目
 * @param {number[]} parts1 序章1 独角兽的 4 个零件槽（空数组 = 只清理、不写入）
 * @param {number[]} parts2 序章2 独角兽的 4 个零件槽（空数组 = 只清理、不写入）
 */
function applyToEntries(entries, parts1, parts2) {
	const preset1 = entries.find((e) => e.id === 1);
	if (!preset1) throw new Error('CPK 内找不到序章1预设脚本（ID 1）');
	const before1 = preset1.raw;
	preset1.raw = updateUnicornParts(preset1.raw, parts1);

	// 序章2（ID7）的 264 是 op=2 条件登记记录，同样带索引 12..15 的零件槽，
	// 与 op=0 走同一套写入逻辑；旧的「跳过 op=2」会让序章2 分组完全空转。
	const preset2 = entries.find((e) => e.id === 7);
	const before2 = preset2 && preset2.raw;
	if (preset2) preset2.raw = updateUnicornParts(preset2.raw, parts2);

	// 返回写入报告：防止「保存没报错、其实一个字节都没写」再次被当成成功。
	return {
		stage0_1: !before1.equals(preset1.raw),
		stage0_2: !!(preset2 && !before2.equals(preset2.raw))
	};
}

// ---------------- 独立入口（只改零件，不碰奖励） ----------------
/** 底层能力由主脚本导出；兼容两种命名，缺失时给出可执行的提示 */
function loadCore() {
	for (const name of ['./editSTGZ3OF2_gift.js', './editSTGZ3OF2.js']) {
		let m;
		try {
			m = require(name);
		} catch (e) {
			if (e.code === 'MODULE_NOT_FOUND') continue;
			throw e;
		}
		if (typeof m.loadPlainCpk === 'function' && typeof m.repackCpkWith === 'function') return m;
		throw new Error(`${name} 未导出 loadPlainCpk / repackCpkWith，请改用拆分后的主脚本`);
	}
	throw new Error(
		'找不到底层模块：请把 editSTGZ3OF2_gift.js（或 editSTGZ3OF2.js）与本文件放在同一目录，' +
			'且主脚本需导出 loadPlainCpk / repackCpkWith'
	);
}

/**
 * @param {{ filePath?: string, data?: any }} ctx 主进程注入的上下文
 */
function run(ctx = {}) {
	const filePath = ctx.filePath || (ctx.data && ctx.data.fileSrc) || '';
	if (!filePath)
		throw new Error('缺少关卡文件路径（ctx.filePath 为空），请重新加载 STGZ3OF2.SDAT');

	const { parts1, parts2 } = readUnicornParts(ctx);
	if (!parts1.length && !parts2.length) {
		console.log(`[unicornParts] 未配置序章机体零件，跳过写回：${filePath}`);
		return { fileSrc: filePath, size: fs.statSync(filePath).size, skipped: true };
	}

	// 延迟加载：避免与主脚本形成顶层循环依赖
	const core = loadCore();
	const plain = core.loadPlainCpk(filePath);
	let applied = null;
	const packed = core.repackCpkWith(plain, (entries) => {
		applied = applyToEntries(entries, parts1, parts2);
	});
	fs.writeFileSync(filePath, packed);

	console.log(
		`[unicornParts] ${filePath} 已写回：${plain.length} → ${packed.length} 字节（仅序章机体零件，明文 CPK）`
	);
	console.log(
		`[unicornParts] 实际写入：序章1(ID1) ${applied.stage0_1 ? '有改动' : '无改动'}` +
			` / 序章2(ID7) ${applied.stage0_2 ? '有改动' : '无改动'}`
	);
	return { fileSrc: filePath, size: packed.length, applied };
}

module.exports = run;
module.exports.normalizeUnicornParts = normalizeUnicornParts;
module.exports.updateUnicornParts = updateUnicornParts;
module.exports.applyToEntries = applyToEntries;
module.exports.readUnicornParts = readUnicornParts;
