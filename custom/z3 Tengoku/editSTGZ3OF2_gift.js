/**
 * STGZ3OF2.SDAT 保存脚本（第一阶段：结构级重打包，不做压缩）
 *
 * 职责划分（拆分后）：
 *   - 本文件 = 底层（EDAT 解密 / CRILAYLA / UTF 表 / CPK 重打包）+「关卡奖励」业务
 *       序章第一话 / 第一话各自的 GIFT 奖励表（零件 99 个、机体 kind=2）
 *       与该章节 TOUROKU 表尾的「奖励机体」登记
 *   - 序章1 / 序章2 的「机体零件槽」业务在 editSTGZ3OF2_editPart.js 中独立处理，本文件不涉及
 *   - 底层 loadPlainCpk / repackCpkWith 一并导出，供零件模块独立运行时复用
 *
 * 【奖励机体是「替换」，不是「追加」】
 *   每个章节独立替换自己的奖励机体：GIFT 表整表重建（幂等），TOUROKU 表尾的
 *   旧奖励机体记录整块剥离后按表单值重建。清理不依赖「当前选了哪些机体 ID」，
 *   因此换列表 / 清空列表都不会在磁盘上留下旧机体。
 *   TOUROKU 里带机师的「过关加入机体」是剧情数据，本编辑器只读不写。
 *   写盘前有 verifyRewards() 自检，断言失败直接抛错、绝不落盘。
 *
 * 执行流程：
 *   1. 读取 ctx.filePath（关卡文件绝对路径）
 *   2. NPD/EDAT v4 → 解密出明文 CPK（若已经是明文 CPK 则直接使用）
 *   3. 按 ItocL / ItocH 的 ID 顺序依次取出每个文件
 *      - 以 CRILAYLA 开头的走解压，其余视为原始数据
 *   4. 在条目上应用「关卡奖励」修改（检查 / 创建奖励表与 StageClear 调用，
 *      零件按数量 99 写入并保留其他类型奖励）
 *   5. 按原文件的排版规则（ContentOffset 起、每条按 16 字节对齐）重新拼装内容区
 *   6. 回填 CpkHeader（ContentSize / EnabledPackedSize / EnabledDataSize）
 *      与 ItocL / ItocH 每条记录的 FileSize / ExtractSize（改为未压缩长度）
 *   7. 以明文 CPK 覆盖写回原路径
 *
 * 注意：本阶段不重新进行 CRILAYLA 压缩或 EDAT 加密，按已验证可读取的明文 CPK 写回。
 */
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
// 本模块只负责「关卡奖励」；机体零件由 editSTGZ3OF2_editPart.js 独立处理，此处不再引用。

// ---- RPCS3 key_vault.h 常量 ----
const SDAT_KEY = Buffer.from('0d655ef8e674a98ab8505cfa7d012933', 'hex');
const EDAT_KEY_1 = Buffer.from('4ca9c14b01c95309969bec68aa0bc081', 'hex');

const align16 = (n) => (n + 0x0f) & ~0x0f;
const be16 = (b, o) => b.readUInt16BE(o);
const be32 = (b, o) => b.readUInt32BE(o);
const be64 = (b, o) => Number(b.readBigUInt64BE(o));

// ---------------- AES ----------------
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

// ---------------- EDAT / NPD ----------------
function parseNpdHeader(d) {
	const h = {
		version: d.readInt32BE(0x04),
		digest: d.subarray(0x40, 0x50),
		devHash: d.subarray(0x60, 0x70)
	};
	h.flags = d.readInt32BE(0x80);
	h.blockSize = d.readUInt32BE(0x84);
	h.fileSize = be64(d, 0x88);
	return h;
}

/** 解密出明文 CPK；已经是明文 CPK 时原样返回 */
function loadPlainCpk(filePath) {
	const raw = fs.readFileSync(filePath);
	const magic = raw.toString('latin1', 0, 4);
	if (magic === 'CPK ') return raw;
	if (magic !== 'NPD\0') {
		throw new Error(`文件格式不符：既不是 NPD/EDAT 也不是 CPK（${filePath}）`);
	}

	const npd = parseNpdHeader(raw);
	const totalBlocks = Math.ceil(npd.fileSize / npd.blockSize);
	const metaSecSize = npd.flags & 1 || npd.flags & 0x20 ? 0x20 : 0x10;
	const cryptKey = Buffer.alloc(16);
	for (let i = 0; i < 16; i++) cryptKey[i] = SDAT_KEY[i] ^ npd.devHash[i];

	const out = Buffer.alloc(npd.fileSize);
	let written = 0;
	for (let b = 0; b < totalBlocks; b++) {
		const metaOff = 0x100 + b * (metaSecSize + npd.blockSize);
		const plainLen = Math.min(npd.blockSize, npd.fileSize - b * npd.blockSize);
		const encLen = align16(plainLen);
		const dataOff = metaOff + 0x20;
		const enc = raw.subarray(dataOff, dataOff + encLen);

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

// ---------------- CRILAYLA ----------------
/**
 * CRILAYLA 解压（与 readRpwData.js 中实现一致）
 * @param {Buffer} file 已定位到 'CRILAYLA' 魔数的整个文件
 * @returns {Buffer} 解压后的数据（长度 = usize + 0x100）
 */
function decompressCrilayla(file) {
	const magic = file.indexOf('CRILAYLA');
	if (magic < 0) throw new Error('文件格式不符：找不到 CRILAYLA 压缩块');

	const block = file.subarray(magic);
	const usize = block.readUInt32LE(8);
	const hoff = block.readUInt32LE(12);
	if (!usize || usize > file.length * 64) throw new Error('文件格式不符：解压长度异常');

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

// ---------------- CPK / UTF 表 ----------------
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
	/** @param {Buffer} buf 整个明文 CPK @param {number} off 表在 buf 中的绝对偏移 */
	constructor(buf, off) {
		this.buf = buf;
		this.off = off;
		this.tableSize = be32(buf, off + 4);
		this.rowsOff = be32(buf, off + 8);
		this.strOff = be32(buf, off + 12);
		this.nameOff = be32(buf, off + 20);
		this.ncols = be16(buf, off + 24);
		this.stride = be16(buf, off + 26);
		this.nrows = be32(buf, off + 28);
		this.strBase = off + 8 + this.strOff;
		this.rowsBase = off + 8 + this.rowsOff;
		this.name = this.cstr(this.strBase + this.nameOff);
		this.cols = [];
		let p = off + 32;
		for (let i = 0; i < this.ncols; i++) {
			const flag = buf[p];
			const nameOff = be32(buf, p + 1);
			p += 5;
			this.cols.push([flag, this.cstr(this.strBase + nameOff)]);
		}
		// 行内列（flag & 0x40）在行中的偏移
		this.layout = [];
		let at = 0;
		for (const [flag, name] of this.cols) {
			if (!(flag & 0x40)) continue;
			const t = flag & 0x0f;
			let sz = t === 10 ? 4 : t === 11 ? 8 : TSZ[t];
			if (!sz) continue;
			this.layout.push({ name, t, sz, at });
			at += sz;
		}
	}
	cstr(o) {
		if (o >= this.buf.length) return '<oob>';
		let e = this.buf.indexOf(0, o);
		if (e < 0) e = this.buf.length;
		return this.buf.toString('utf8', o, e);
	}
	rows() {
		const out = [];
		for (let r = 0; r < this.nrows; r++) {
			const base = this.rowsBase + r * this.stride;
			const row = {};
			for (const c of this.layout) {
				const p = base + c.at;
				if (c.t === 10) {
					const so = be32(this.buf, p);
					row[c.name] = so ? this.cstr(this.strBase + so) : '';
				} else if (c.t === 11) {
					row[c.name] = [be32(this.buf, p), be32(this.buf, p + 4)];
				} else {
					const fn = TFM[c.t];
					if (!fn) continue;
					let v = this.buf[fn](p);
					if (typeof v === 'bigint') v = Number(v);
					row[c.name] = v;
				}
			}
			out.push(row);
		}
		return out;
	}
	/** 行内列的绝对写入位置 */
	fieldPos(rowIndex, name) {
		const c = this.layout.find((it) => it.name === name);
		if (!c) return -1;
		return this.rowsBase + rowIndex * this.stride + c.at;
	}
	setField(rowIndex, name, value) {
		const c = this.layout.find((it) => it.name === name);
		if (!c) throw new Error(`表 ${this.name} 缺少字段 ${name}`);
		const p = this.rowsBase + rowIndex * this.stride + c.at;
		if (c.sz === 8) {
			this.buf.writeBigUInt64BE(BigInt(value), p);
			return;
		}
		if (c.sz === 4) {
			this.buf.writeUInt32BE(value, p);
			return;
		}
		if (c.sz === 2) {
			if (value > 0xffff) throw new Error(`${this.name}.${name} 超出 u16 范围：${value}`);
			this.buf.writeUInt16BE(value, p);
			return;
		}
		this.buf.writeUInt8(value, p);
	}
}

function findAllUtfs(buf, limit) {
	const res = [];
	let i = 0;
	for (;;) {
		i = buf.indexOf('@UTF', i, 'latin1');
		if (i < 0) break;
		if (i + 32 <= buf.length) {
			const ts = be32(buf, i + 4);
			if (ts >= 32 && i + ts <= buf.length) res.push([i, ts]);
		}
		i += 4;
		if (limit && res.length >= limit) break;
	}
	return res;
}

function normalizeGiftPart(value) {
	if (!Array.isArray(value)) throw new Error('缺少 stage0.giftPart，数据格式应为零件 ID 数组');
	return value
		.filter((id) => id !== undefined && id !== null && id !== '')
		.map((id) => {
			const n = Number(id);
			if (!Number.isInteger(n) || n <= 0) throw new Error(`无效的机体零件 ID：${id}`);
			return n;
		});
}

function normalizeGiftUnit(value) {
	// giftUnit 允许为空数组（用户可以一个机体都不选），不存在时返回 []
	if (!Array.isArray(value)) return [];
	// 过滤掉表单中未选择的（null/undefined/''），得到紧凑的有效 ID 数组。
	// 去重：同一台机体在 GIFT 表和 TOUROKU 表都只应出现一次，
	// 否则两侧记录数不一致，写盘自检会直接失败。
	const ids = value
		.filter((id) => id !== undefined && id !== null && id !== '')
		.map((id) => {
			const n = Number(id);
			if (!Number.isInteger(n) || n <= 0) throw new Error(`无效的机体 ID：${id}`);
			return n;
		});
	return [...new Set(ids)];
}

function findStageClearGiftName(stageText) {
	const decl = /\bfunction\s+EventFunc_StageClear\s*\(\s*\)/.exec(stageText);
	if (!decl) throw new Error('序章关卡脚本缺少 EventFunc_StageClear');
	const bodyStart = decl.index + decl[0].length;
	const rest = stageText.slice(bodyStart);
	const next = /\bfunction\s+/.exec(rest);
	const body = next ? rest.slice(0, next.index) : rest;
	const call = /\bSC_GIFT_EXEC_B\s*\(\s*(GIFT_[A-Za-z0-9_]+)\s*\)/.exec(body);
	return call ? call[1] : '';
}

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

function splitLuaValues(body) {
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
			const value = body.slice(start, i).trim();
			if (value) values.push(value);
			start = i + 1;
		}
	}
	const tail = body.slice(start).trim();
	if (tail) values.push(tail);
	return values;
}

/**
 * 整表重建「本关卡」的 GIFT 奖励表 —— 这就是奖励机体的「替换」语义。
 * 只作用于调用方传入的这一对 preset/stage 条目，不会影响其它章节。
 * 保留资金 / 消息等非零件非机体记录，零件与机体按表单值完整重建，
 * 因此重复保存不会累积任何旧记录（天然幂等）。
 * @param {string} fallbackGift 关卡脚本原本没有 SC_GIFT_EXEC_B 时新建的表名
 */
function updateStageGift(presetRaw, stageRaw, giftPart, giftUnit, fallbackGift = 'GIFT_500') {
	let presetText = presetRaw.toString('latin1');
	let stageText = stageRaw.toString('latin1');
	let giftName = findStageClearGiftName(stageText);
	const hasGiftCall = Boolean(giftName);
	if (!giftName) giftName = fallbackGift;

	const table = findLuaTable(presetText, giftName);
	// 文件里本来没有奖励表、本次也没有配置奖励时不做任何改动，
	// 避免只改独角兽零件时给关卡脚本插入空的 GIFT 调用。
	if (!hasGiftCall && !table && !giftPart.length && !giftUnit.length) {
		return { preset: presetRaw, stage: stageRaw };
	}
	const values = table ? splitLuaValues(table.body) : ['0'];
	const oldCount = Number(values[0]);
	if (
		!values.length ||
		!Number.isInteger(oldCount) ||
		oldCount < 0 ||
		values.length !== 1 + oldCount * 8
	) {
		throw new Error(`${giftName} 奖励表结构异常`);
	}

	// 删除旧零件/旧机体记录，保留资金、消息等其他奖励，再按表单顺序写入数量 99 的零件和数量 0 的机体。
	const records = [];
	for (let i = 0; i < oldCount; i++) {
		const at = 1 + i * 8;
		const kind = Number(values[at + 3]);
		if (kind !== 1 && kind !== 2) records.push(values.slice(at, at + 8));
	}
	for (const id of giftPart) records.push(['-1', '-1', '0', '1', String(id), '""', '99', '0']);
	// 【实机验证 2026-11】kind=2 的 f4 = RPW_DATA robot 表 ID（unitList.json 的 value）。
	// 我方机体：正常入库、可改造；敌方机体：只出现在出击编成里、无法改造。
	// 官方样例 entry 133 GIFT_501 写 104（robot 表中 104 = 地上戦艦），
	// 但消息文本写「サーペント」，属官方样例文本与 ID 不一致，不影响 f4 结论。
	for (const id of giftUnit) records.push(['-1', '-1', '0', '2', String(id), '""', '0', '0']);
	const body = [String(records.length), ...records.flat()].join(',');
	const literal = `${giftName}={${body},}`;
	if (table) {
		presetText =
			presetText.slice(0, table.open) +
			literal.slice(literal.indexOf('{')) +
			presetText.slice(table.close + 1);
	} else {
		presetText = `${literal}\r\n${presetText}`;
	}

	if (!hasGiftCall) {
		const decl = /\bfunction\s+EventFunc_StageClear\s*\(\s*\)/.exec(stageText);
		const insertAt = decl.index + decl[0].length;
		const newline = /^(?:\r\n|\r|\n)/.exec(stageText.slice(insertAt))?.[0] || '\r\n';
		stageText =
			stageText.slice(0, insertAt) +
			`${newline}SC_GIFT_EXEC_B(${giftName});` +
			stageText.slice(insertAt);
	}

	return { preset: Buffer.from(presetText, 'latin1'), stage: Buffer.from(stageText, 'latin1') };
}

/* ------------------------------------------------------------------ */
/* TOUROKU 奖励机体登记                                                */
/*                                                                    */
/* 两类 op=0 记录必须严格区分（字段布局见 editSTGZ3OF2_editPart.js）：   */
/*   [op, flag×4, ScRid, ScPid, 改造×5, 零件×4, bool×4]，共 20 字段    */
/*   · 奖励机体     ScPid = -1，无机师、由玩家换乘 —— 本编辑器唯一管理对象 */
/*   · 过关加入机体 ScPid = 真实机师 ID，带机师剧情加入 —— 绝不触碰      */
/* 官方「サーペント入手」(entry 133 / TOUROKU_002 的 rid 200) 就是       */
/* ScPid=-1 的奖励机体记录，格式与本编辑器写入的完全一致。               */
/*                                                                    */
/* 本编辑器写入的记录恒在该章节 TOUROKU 表的表尾连续区块。因此          */
/* 「替换」= 从表尾整块剥离旧奖励机体 → 按表单值重建，                  */
/* 不依赖「当前选了哪些 ID」，换列表 / 清空列表都不会留下旧机体。       */
/* ------------------------------------------------------------------ */

const REWARD_UNIT_FIELDS = 20;

// 目标章节表内出现过的记录类型长度（用于写盘自检的整表解析）
const TOUROKU_RECORD_FIELDS = { 0: 20, 1: 10, 16: 12 };

/**
 * 记录尾部 4 个 bool。
 * 【实机验证 2026-11】当前 ['true','true','false','false'] 实机可用：
 * 我方奖励机体确实入库、可改造；敌方机体只进出击编成、无法改造。
 * 原始包中第三值 = 1 的结算表里 15 条无机师奖励机体记录首 bool 全为 false
 * （含官方 entry 133），与当前写法不同，但实机已证明当前写法生效。
 * 清理逻辑 isRewardUnitRecord 同时兼容两种尾部，历史数据照样能被剥离。
 */
const REWARD_UNIT_TAIL = ['true', 'true', 'false', 'false'];

/** 一条奖励机体登记记录（ScPid = -1，无机师） */
function buildRewardUnitRecord(id) {
	return [
		'0', '-1', '-1', '-1', '-1', String(id), '-1',
		'0', '0', '0', '0', '0', '0', '0', '0', '0',
		...REWARD_UNIT_TAIL
	];
}

/**
 * 判断一条 20 字段记录是不是「奖励机体」。
 * 判据只看格式，绝不接收「当前表单 ID」—— 旧版按当前 ID 集合扫描全表剔除，
 * 正是「换列表后旧机体永久残留」的根因。
 * 兼容两种历史 bool 尾：新 true,true,false,false / 旧 false,true,false,false。
 */
function isRewardUnitRecord(record) {
	if (!record || record.length !== REWARD_UNIT_FIELDS) return false;
	if (record[0] !== '0') return false;
	// flag 条件 4 位 + 机师位必须全 -1；机师 != -1 的是过关加入机体
	for (const k of [1, 2, 3, 4, 6]) if (record[k] !== '-1') return false;
	if (!/^\d+$/.test(record[5])) return false;
	for (let k = 7; k <= 15; k++) if (record[k] !== '0') return false;
	const tail = `${record[16]},${record[17]},${record[18]},${record[19]}`;
	return tail === 'true,true,false,false' || tail === 'false,true,false,false';
}

/** 按已知类型长度把 TOUROKU 表拆成记录数组；遇到未知类型返回 null */
function parseTourokuRecords(values) {
	if (!values || values.length < 3) return null;
	const count = Number(values[1]);
	if (!Number.isInteger(count) || count < 0) return null;
	const records = [];
	let at = 3;
	for (let i = 0; i < count; i++) {
		const len = TOUROKU_RECORD_FIELDS[Number(values[at])];
		if (!len || at + len > values.length) return null;
		records.push(values.slice(at, at + len));
		at += len;
	}
	return at === values.length ? records : null;
}

/** 表尾连续区块里的奖励机体 ID（按表内顺序） */
function tailRewardUnitIds(values) {
	const ids = [];
	for (let at = values.length - REWARD_UNIT_FIELDS; at >= 3; at -= REWARD_UNIT_FIELDS) {
		if (!isRewardUnitRecord(values.slice(at, at + REWARD_UNIT_FIELDS))) break;
		ids.unshift(values[at + 5]);
	}
	return ids;
}

/** 从扁平值数组尾部整块剥离旧奖励机体记录；返回被剥离的 ID */
function stripRewardUnitTail(values) {
	const ids = tailRewardUnitIds(values);
	if (ids.length) values.length -= ids.length * REWARD_UNIT_FIELDS;
	return ids;
}

function readTableValues(presetText, tableName) {
	const table = findLuaTable(presetText, tableName);
	return table ? splitLuaValues(table.body) : null;
}

/** 读 GIFT 表里所有 kind=2 的机体 ID（写盘自检用） */
function giftUnitIdsOf(values) {
	if (!values) return null;
	const count = Number(values[0]);
	if (!Number.isInteger(count) || count < 0 || values.length !== 1 + count * 8) return null;
	const ids = [];
	for (let i = 0; i < count; i++) {
		const at = 1 + i * 8;
		if (values[at + 3] === '2') ids.push(values[at + 4]);
	}
	return ids;
}

/**
 * 替换「对应章节」TOUROKU 表尾的奖励机体：整块剥离旧记录 → 按表单值重建。
 * TOUROKU 表里混有大量官方剧情记录，只改表尾这一块，带机师的记录一律不碰。
 * @returns {{ text: string, kept: number, removed: number }} kept = 保留的原生记录数
 */
function replaceRewardUnits(presetText, giftUnit, tableName) {
	const table = findLuaTable(presetText, tableName);
	if (!table) {
		if (!giftUnit.length) return { text: presetText, kept: 0, removed: 0 };
		throw new Error(`预设脚本缺少 ${tableName}，无法写入奖励机体`);
	}
	const values = splitLuaValues(table.body);
	if (values.length < 3) throw new Error(`${tableName} 表结构异常`);
	const oldCount = Number(values[1]);
	if (!Number.isInteger(oldCount) || oldCount < 0) throw new Error(`${tableName} 记录数异常`);
	if (!parseTourokuRecords(values)) {
		throw new Error(`${tableName} 含未知记录类型，拒绝改动以避免破坏剧情数据`);
	}

	const removed = stripRewardUnitTail(values);
	const kept = oldCount - removed.length;
	const added = giftUnit.map((id) => buildRewardUnitRecord(id));
	if (removed.length === 0 && added.length === 0) {
		return { text: presetText, kept, removed: 0 };
	}

	const newCount = kept + added.length;
	const body =
		[values[0], String(newCount), values[2], ...values.slice(3), ...added.flat()].join(',') + ',';
	return {
		text: presetText.slice(0, table.open + 1) + body + presetText.slice(table.close),
		kept,
		removed: removed.length
	};
}

/* ------------------------------------------------------------------ */
/* 章节定义与写盘前自检                                                */
/* ------------------------------------------------------------------ */

// 每个章节各自绑定「预设 / 关卡脚本 / GIFT 表 / TOUROKU 表」，互不串改。
const REWARD_STAGES = [
	{ label: '序章第一话', presetId: 1, stageId: 2, gift: 'GIFT_500', touroku: 'TOUROKU_001' },
	{ label: '第一话', presetId: 19, stageId: 20, gift: 'GIFT_501', touroku: 'TOUROKU_002' }
];

function assertSameIds(actual, expected, label) {
	const a = actual ? [...actual] : [];
	const e = expected.map(String);
	if (JSON.stringify(a) !== JSON.stringify(e)) {
		throw new Error(
			`写盘自检失败：${label} 实际 [${a.join(',')}]，期望 [${e.join(',')}]；` +
				'已中止保存，磁盘文件未被修改'
		);
	}
}

/**
 * 在内存条目上验证「奖励机体已按章节正确替换」。
 * 校验失败直接抛错，repackCpkWith 不会返回 buffer，主流程也就不会 writeFileSync。
 * @param {object} baselines 每个章节剥离后保留的原生记录数，用于证明剧情记录一条没少
 */
function verifyRewards(entries, expected, baselines) {
	for (const stage of REWARD_STAGES) {
		const preset = entries.find((e) => e.id === stage.presetId);
		const stageEntry = entries.find((e) => e.id === stage.stageId);
		if (!preset || !stageEntry) {
			throw new Error(`写盘自检失败：找不到${stage.label}的脚本条目`);
		}
		const text = preset.raw.toString('latin1');
		const want = expected[stage.presetId] || [];

		// 1) GIFT 表：kind=2 机体严格等于表单值、顺序一致、无重复
		const giftName = findStageClearGiftName(stageEntry.raw.toString('latin1')) || stage.gift;
		const giftIds = giftUnitIdsOf(readTableValues(text, giftName));
		if (giftIds === null && want.length) {
			throw new Error(`写盘自检失败：${stage.label} ${giftName} 奖励表缺失或结构异常`);
		}
		assertSameIds(giftIds, want, `${stage.label} ${giftName} 的 kind=2 奖励机体`);
		if (giftIds && new Set(giftIds).size !== giftIds.length) {
			throw new Error(`写盘自检失败：${stage.label} ${giftName} 存在重复机体`);
		}

		// 2) TOUROKU 表：整表可解析，且表头记录数 == 实际记录数
		const values = readTableValues(text, stage.touroku);
		const records = parseTourokuRecords(values);
		if (!records) {
			throw new Error(`写盘自检失败：${stage.label} ${stage.touroku} 结构无法解析`);
		}
		const declared = Number(values[1]);
		if (declared !== records.length) {
			throw new Error(
				`写盘自检失败：${stage.label} ${stage.touroku} 表头声明 ${declared} 条，` +
					`实际 ${records.length} 条`
			);
		}

		// 3) 所有奖励机体记录都在表尾连续区块（表里不许散落残留）
		const all = records.filter(isRewardUnitRecord).map((r) => r[5]);
		const tail = tailRewardUnitIds(values);
		if (JSON.stringify(all) !== JSON.stringify(tail)) {
			throw new Error(`写盘自检失败：${stage.label} ${stage.touroku} 存在散落的奖励机体记录`);
		}
		assertSameIds(tail, want, `${stage.label} ${stage.touroku} 表尾奖励机体`);

		// 4) 剧情记录一条没少：剥离 + 重建之外不应有任何增减
		const keptBase = baselines[stage.presetId];
		if (keptBase !== undefined && records.length - tail.length !== keptBase) {
			throw new Error(
				`写盘自检失败：${stage.label} ${stage.touroku} 原生记录数 ${keptBase} → ` +
					`${records.length - tail.length}，剧情数据被改动`
			);
		}
	}
}

/**
 * 重新打包明文 CPK（不压缩）—— 通用骨架，返回新的 Buffer
 * 解析表头 → 按 ID 取出全部条目 → 交给 mutate 修改 → 重排内容区 / 回填字段。
 * 具体业务（关卡奖励、序章机体零件）由 mutate 决定，零件模块独立运行时可复用本函数。
 * @param {Buffer} plain 明文 CPK
 * @param {(entries: object[]) => void} mutate 在已解出的条目上原地修改 raw
 */
function repackCpkWith(plain, mutate) {
	const tables = findAllUtfs(plain).map(([off]) => new UTFTable(plain, off));
	if (!tables.length) throw new Error('CPK 内没有找到 @UTF 表');

	const header = tables.find((t) => t.name === 'CpkHeader') || tables[0];
	if (!header.nrows) throw new Error('CpkHeader 为空');
	const hdr = header.rows()[0];
	const contentOffset = hdr.ContentOffset;
	const align = hdr.Align || 16;
	if (!contentOffset) throw new Error('CpkHeader 缺少 ContentOffset');

	// 收集 ItocL / ItocH 的文件条目（按 ID 升序，内容区按此顺序排列）
	const idTables = tables.filter((t) => t.cols.length && t.cols[0][1] === 'ID');
	const entries = [];
	for (const t of idTables) {
		t.rows().forEach((row, idx) => {
			const extractKey = ['ExtractSi', 'ExtractSize'].find((key) => row[key] !== undefined);
			if (!extractKey) throw new Error(`文件 ${row.ID} 缺少 ExtractSize 字段`);
			entries.push({
				table: t,
				idx,
				id: row.ID,
				fileSize: row.FileSize,
				extractKey,
				extractSize: row[extractKey]
			});
		});
	}
	entries.sort((a, b) => a.id - b.id);
	if (entries.length !== hdr.Files) {
		throw new Error(`条目数量异常：表内 ${entries.length}，头部 ${hdr.Files}`);
	}

	// 先按原偏移完整取出所有条目，再修改序章脚本，避免变长数据影响后续读取。
	let srcCursor = contentOffset;
	for (const e of entries) {
		srcCursor = Math.ceil(srcCursor / align) * align;
		const comp = plain.subarray(srcCursor, srcCursor + e.fileSize);
		const raw = comp.toString('latin1', 0, 8) === 'CRILAYLA' ? decompressCrilayla(comp) : comp;
		if (raw.length !== e.extractSize) {
			throw new Error(`文件 ${e.id} 长度不符：解出 ${raw.length}，表内 ${e.extractSize}`);
		}
		e.raw = raw;
		srcCursor += e.fileSize;
	}

	// 业务修改（奖励 / 零件）统一交给回调；条目已全部取出，变长数据不会影响后续读取。
	if (mutate) mutate(entries);

	// 所有修改完成后再计算新内容区布局。
	let pos = 0;
	let rawTotal = 0;
	for (const e of entries) {
		e.at = Math.ceil(pos / align) * align;
		pos = e.at + e.raw.length;
		rawTotal += e.raw.length;
	}

	// 拼内容区：每条按 align 对齐，末尾补零到 align
	const contentSize = Math.ceil(pos / align) * align;
	const content = Buffer.alloc(contentSize);
	for (const e of entries) e.raw.copy(content, e.at);

	// 回填头部字段
	header.setField(0, 'ContentSize', contentSize);
	header.setField(0, 'EnabledPackedSize', rawTotal);
	header.setField(0, 'EnabledDataSize', rawTotal);

	// 明文不重压缩，FileSize 与 ExtractSize 都必须改为未压缩长度。
	for (const e of entries) {
		e.table.setField(e.idx, 'FileSize', e.raw.length);
		e.table.setField(e.idx, e.extractKey, e.raw.length);
	}

	return Buffer.concat([plain.subarray(0, contentOffset), content]);
}

/**
 * 关卡奖励业务：按章节逐个「替换」奖励零件与奖励机体。
 * 每个章节各自绑定 preset / stage / GIFT / TOUROKU，序章与第一话互不串改。
 * 全部改完后立刻在内存条目上自检，不通过就不返回 buffer，磁盘文件不会被写。
 */
function applyRewards(entries, giftPart, giftUnit, stage1GiftPart, stage1GiftUnit) {
	const jobs = [
		{ stage: REWARD_STAGES[0], parts: giftPart, units: giftUnit },
		{ stage: REWARD_STAGES[1], parts: stage1GiftPart, units: stage1GiftUnit }
	];
	const baselines = {};
	for (const { stage, parts, units } of jobs) {
		const preset = entries.find((e) => e.id === stage.presetId);
		const stageEntry = entries.find((e) => e.id === stage.stageId);
		if (!preset || !stageEntry) {
			throw new Error(`CPK 内找不到${stage.label}的脚本条目（ID ${stage.presetId} / ${stage.stageId}）`);
		}
		// 1) 整表重建该章节 GIFT 奖励表（零件 + 机体）
		const updated = updateStageGift(preset.raw, stageEntry.raw, parts, units, stage.gift);
		// 2) 替换该章节 TOUROKU 表尾的奖励机体登记
		const replaced = replaceRewardUnits(
			updated.preset.toString('latin1'),
			units,
			stage.touroku
		);
		baselines[stage.presetId] = replaced.kept;
		preset.raw = Buffer.from(replaced.text, 'latin1');
		stageEntry.raw = updated.stage;
	}
	verifyRewards(entries, { 1: giftUnit, 19: stage1GiftUnit }, baselines);
}

/**
 * 一次全量写回：仅关卡奖励（机体零件由 editSTGZ3OF2_editPart.js 独立处理）
 * @param {Buffer} plain 明文 CPK
 * @param {number[]} giftPart 序章奖励零件 ID
 * @param {number[]} giftUnit 序章奖励机体 ID
 * @param {number[]} stage1GiftPart 第一话奖励零件 ID
 * @param {number[]} stage1GiftUnit 第一话奖励机体 ID
 */
function repackCpk(plain, giftPart, giftUnit, stage1GiftPart, stage1GiftUnit) {
	// repackCpkWith 会原地回填 UTF 表字段；这里传副本，保证纯内存调用无副作用。
	return repackCpkWith(Buffer.from(plain), (entries) => {
		applyRewards(entries, giftPart, giftUnit, stage1GiftPart, stage1GiftUnit);
	});
}

/**
 * @param {{ filePath?: string, dataKey?: string, data?: any }} ctx 主进程注入的上下文
 */
module.exports = function (ctx = {}) {
	const filePath = ctx.filePath || (ctx.data && ctx.data.fileSrc) || '';
	if (!filePath)
		throw new Error('缺少关卡文件路径（ctx.filePath 为空），请重新加载 STGZ3OF2.SDAT');

	const giftPart = normalizeGiftPart(ctx.data && ctx.data.stage0_1 && ctx.data.stage0_1.giftPart);
	const giftUnit = normalizeGiftUnit(ctx.data && ctx.data.stage0_1 && ctx.data.stage0_1.giftUnit);
	const stage1GiftPart = normalizeGiftPart(
		ctx.data && ctx.data.stage1 && ctx.data.stage1.giftPart
	);
	const stage1GiftUnit = normalizeGiftUnit(
		ctx.data && ctx.data.stage1 && ctx.data.stage1.giftUnit
	);
	const plain = loadPlainCpk(filePath);
	const packed = repackCpk(plain, giftPart, giftUnit, stage1GiftPart, stage1GiftUnit);
	fs.writeFileSync(filePath, packed);

	console.log(
		`[editSTGZ3OF2] ${filePath} 已写回：${plain.length} → ${packed.length} 字节（明文 CPK）；` +
			`写盘自检通过：序章 ${giftUnit.length} 台 / 第一话 ${stage1GiftUnit.length} 台奖励机体`
	);
	return { fileSrc: filePath, size: packed.length };
};

// 序章机体零件模块独立运行时复用底层能力（不重复实现解密 / 重打包）。
module.exports.loadPlainCpk = loadPlainCpk;
module.exports.repackCpkWith = repackCpkWith;
// 纯内存版本（不写盘）：供验证脚本做「保存 → 回读 → 再保存」的往返断言。
module.exports.repackCpk = repackCpk;
