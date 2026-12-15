'use strict';
/**
 * 第3次超级机器人大战Z：天狱篇 —— 机体（robot）+ 武器（weapon）保存脚本
 *
 * 由主进程 script:run 调用（config.json -> menu[机体].saveScript）。
 *
 * 职责划分（与 editRPW_DATA_part.js 一致）：
 *   - 本文件只保留「机体 / 武器」业务：字段写入表、robot / weapon 表定位、
 *     unitData / weaponData 遍历与校验。
 *   - 底层「读 CPK → CRILAYLA 解压 → 压缩 → 回填 CpkHeader / CpkItocH → 覆盖写盘」
 *     统一交给 editRPW_DATA.js。
 *
 * 执行流程：
 *   1. 从 ctx 取 filePath 与 unitData / weaponData（readRpwData.js 的解析结果）
 *   2. 调用 writeRpwData，在 mutate 回调里定位 robot / weapon 表
 *   3. 按 unitData 写回机体字段，按 weaponData 写回武器字段
 *   4. 其余压缩 / 回填 / 写盘由 editRPW_DATA.js 完成
 *
 * 字段来源（与 readRpwData.js 的 readRobotParams / readWeaponParams 一一对应）：
 *   robot 记录 96 字节，下标 = 机体 ID（unitList.value）：
 *     +0x1c HP(u32) / +0x20 EN(u16) / +0x26 运动性(u16) / +0x28 装甲(u16)
 *     +0x44 移动力(u8) / +0x47 强化芯片数(u8) / +0x58 作品ID(u8)
 *   weapon 记录 52 字节，下标 = 武器 ID（weaponList.value），
 *   记录起点 = weapon chunk 数据区 + 4（前 4 字节占位）：
 *     +0x10 攻击力(u16) / +0x12 命中补正(i16) / +0x14 必杀补正(i16)
 *     +0x1f 最远攻击距离(u8) / +0x20 弹药(u8) / +0x21 消耗EN(u8) / +0x22 必要气力(u8)
 *     移动后可用：普通/全体攻击（+0x28=0/4）写 +0x00 bit3；
 *                 MAP/特殊MAP（+0x28=1/2）写 +0x00 bit5，并同步 +0x2a 辅助字节
 *     地图炮敌我判断：MAP/全体攻击（+0x28≠0，歌武器除外）写 +0x00 bit7（反向：识别=0、不分=1）
 *     地图炮范围类型：MAP/全体攻击（+0x28≠0）写 +0x29，并同步恒等的 +0x2c
 *
 * 返回：{ fileSrc, size, info }，与 readRpwData.js 的返回结构对齐。
 */

// 主进程 loadScriptModule 只清「主脚本」的 require 缓存，被依赖的模块不会自动刷新。
// 这里手动清一次，保证 editRPW_DATA.js 改动后无需重启应用即可生效（项目约定）。
const writerPath = require.resolve('./editRPW_DATA.js');
delete require.cache[writerPath];
const writeRpwData = require(writerPath);

// 表布局常量（与 readRpwData.js 保持一致）
const ROBOT_RECORD_SIZE = 96;
const WEAPON_RECORD_SIZE = 52;
// weapon chunk 数据区前 4 字节为占位，记录起点再 +4
const WEAPON_DATA_PADDING = 4;

/* ------------------------------------------------------------------ */
/* 机体字段写入表：与 readRpwData.js 的 readRobotParams 一一对应        */
/* [store 键, 类型, 记录内偏移]                                        */
/* HP 单独处理（u32 + 截断保护），不放进本表                            */
/* ------------------------------------------------------------------ */
const UNIT_FIELDS = [
	['en', 'u16', 0x20],
	['mobility', 'u16', 0x26],
	['armor', 'u16', 0x28],
	['move', 'u8', 0x44],
	['chipSlots', 'u8', 0x47],
	['workId', 'u8', 0x58]
];

/* ------------------------------------------------------------------ */
/* 武器字段写入表：与 readRpwData.js 的 readWeaponParams 一一对应       */
/* 移动后可用（moveOk）单独处理，不放进本表                             */
/* ------------------------------------------------------------------ */
const WEAPON_FIELDS = [
	['attack', 'u16', 0x10],
	['hit', 'i16', 0x12],
	['crit', 'i16', 0x14],
	['rangeMax', 'u8', 0x1f],
	['ammo', 'u8', 0x20],
	['enCost', 'u8', 0x21],
	['willReq', 'u8', 0x22]
];

/**
 * 从数据对象里取整数字段。
 * 缺失（undefined / null / 空串）返回 undefined，表示该字段不写；
 * 非整数直接抛错，避免把脏数据写进存档。
 * @param {Record<string, any>} obj 单条机体 / 武器数据
 * @param {string} key 字段名
 * @param {string} label 错误信息用的条目描述
 * @returns {number|undefined}
 */
function readInt(obj, key, label) {
	const raw = obj[key];
	if (raw === undefined || raw === null || raw === '') return undefined;
	const value = Number(raw);
	if (!Number.isFinite(value) || !Number.isInteger(value)) {
		throw new Error(`${label} 的 ${key} 不是整数：${raw}`);
	}
	return value;
}

/** 按类型写一个整数字段（u8 / u16 / i16），越界即抛错 */
function writeField(rec, key, type, offset, value, label) {
	if (type === 'u16') {
		if (value < 0 || value > 0xffff) throw new Error(`${label} 的 ${key} 超出 u16 范围：${value}`);
		rec.writeUInt16LE(value, offset);
		return;
	}
	if (type === 'i16') {
		if (value < -0x8000 || value > 0x7fff) throw new Error(`${label} 的 ${key} 超出 i16 范围：${value}`);
		rec.writeInt16LE(value, offset);
		return;
	}
	if (value < 0 || value > 0xff) throw new Error(`${label} 的 ${key} 超出 u8 范围：${value}`);
	rec.writeUInt8(value, offset);
}

/**
 * 把一条机体的字段写回 96 字节记录。
 * @param {Buffer} rec 96 字节记录（subarray 视图，写操作直接落到原 buffer）
 * @param {Record<string, any>} unit 单条机体数据
 * @param {number} id 机体 ID（仅用于错误信息）
 */
function writeUnitRecord(rec, unit, id) {
	const label = `机体 ${id}`;

	// HP：读脚本按 u16 读（>65535 的 78 条会被截断），这里按 u32 写。
	// 当前低 16 位与表单值一致说明该项未被编辑，跳过写入，避免把截断值写回原记录。
	const hp = readInt(unit, 'hp', label);
	if (hp !== undefined) {
		if (hp < 0 || hp > 0xffffffff) throw new Error(`${label} 的 hp 超出 u32 范围：${hp}`);
		const current = rec.readUInt32LE(0x1c);
		if (current !== hp && (current & 0xffff) !== hp) {
			rec.writeUInt32LE(hp >>> 0, 0x1c);
		}
	}

	for (const [key, type, offset] of UNIT_FIELDS) {
		const value = readInt(unit, key, label);
		if (value === undefined) continue;
		writeField(rec, key, type, offset, value, label);
	}
}

/**
 * 把一条武器的字段写回 52 字节记录。
 * @param {Buffer} rec 52 字节记录（subarray 视图）
 * @param {Record<string, any>} weapon 单条武器数据
 * @param {number} id 武器 ID（仅用于错误信息）
 */
function writeWeaponRecord(rec, weapon, id) {
	const label = `武器 ${id}`;

	for (const [key, type, offset] of WEAPON_FIELDS) {
		const value = readInt(weapon, key, label);
		if (value === undefined) continue;
		writeField(rec, key, type, offset, value, label);
	}

	// 移动后可用：与 readRpwData.js 的 readWeaponParams 判据保持一致
	//   +0x28=0/4（普通 / 全体攻击）→ +0x00 bit3：0=可、1=不可
	//   +0x28=1/2（MAP / 特殊MAP）  → +0x00 bit5：1=可、0=不可
	// 2026-12-14 实机修正：MAP 武器只改 +0x2a 不生效，真实判定位是 bit5。
	// 只在表单值与记录当前状态不一致时才写，未改动的武器不产生任何字节变化。
	const moveOk = weapon.moveOk;
	if (typeof moveOk === 'boolean') {
		const cat = rec[0x28];
		const mapCat = cat === 1 || cat === 2;
		const current = mapCat ? (rec[0] & 0x20) !== 0 : (rec[0] & 0x08) === 0;
		if (moveOk !== current) {
			if (mapCat) {
				if (moveOk) {
					rec[0] |= 0x20;
					// 同步 +0x2a 到实测可移动后的常态组合：MAP 写 0、特殊MAP 写 1
					rec[0x2a] = cat === 2 ? 1 : 0;
				} else {
					rec[0] &= ~0x20;
					// 实测不可移动的常态组合（スーパードラグーン / PLANET DANCE 等）都写 2
					rec[0x2a] = 2;
				}
			} else if (moveOk) {
				rec[0] &= ~0x08;
			} else {
				rec[0] |= 0x08;
			}
		}
	}

	// 地图炮敌我判断：与 readRpwData.js 的 mapIdentify 判据保持一致
	//   +0x00 bit7 反向存储：bit7=0 → 区分敌我；bit7=1 → 敌我不分
	//   仅对 MAP / 全体攻击（+0x28≠0）且非歌武器（+0x1d≠2）生效；
	//   普通武器上 bit7 另有含义，绝不能写。
	const mapIdentify = weapon.mapIdentify;
	if (typeof mapIdentify === 'boolean' && rec[0x28] !== 0 && rec[0x1d] !== 2) {
		const current = (rec[0] & 0x80) === 0;
		if (mapIdentify !== current) {
			if (mapIdentify) rec[0] &= ~0x80;
			else rec[0] |= 0x80;
		}
	}

	// 地图炮范围类型：+0x29 = 范围形状 ID，+0x2c 与之全表恒等，一起写保持一致
	//   只对 MAP / 全体攻击（+0x28≠0）生效；普通武器该字节恒 0，不写。
	//   已知取值：4=自我为中心 2～3（飞翼零）、7=自我为中心 1～5（ストライクフリーダム）
	const mapRangeType = readInt(weapon, 'mapRangeType', label);
	if (mapRangeType !== undefined && rec[0x28] !== 0) {
		if (mapRangeType < 0 || mapRangeType > 0xff) {
			throw new Error(`${label} 的 mapRangeType 超出 u8 范围：${mapRangeType}`);
		}
		if (rec[0x29] !== mapRangeType || rec[0x2c] !== mapRangeType) {
			rec[0x29] = mapRangeType;
			rec[0x2c] = mapRangeType;
		}
	}
}

/**
 * 写回全部机体。
 * @returns {number} 写回的机体数量
 */
function writeUnits(decoded, findChunk, unitData) {
	const chunk = findChunk(decoded, 'robot');
	const total = Math.floor(chunk.length / ROBOT_RECORD_SIZE);
	if (total < 1) throw new Error('文件格式不符：robot 机体表长度异常');

	let updated = 0;
	for (const [idStr, unit] of Object.entries(unitData)) {
		const id = Number(idStr);
		if (!Number.isInteger(id) || id < 0 || id >= total) continue;
		const off = chunk.dataOffset + id * ROBOT_RECORD_SIZE;
		writeUnitRecord(decoded.subarray(off, off + ROBOT_RECORD_SIZE), unit, id);
		updated++;
	}
	if (!updated) throw new Error('没有任何机体被写回，unitData 可能为空');
	return updated;
}

/**
 * 写回全部武器。
 * @returns {number} 写回的武器数量
 */
function writeWeapons(decoded, findChunk, weaponData) {
	const chunk = findChunk(decoded, 'weapon');
	const tableStart = chunk.dataOffset + WEAPON_DATA_PADDING;

	let updated = 0;
	for (const [idStr, weapon] of Object.entries(weaponData)) {
		const id = Number(idStr);
		if (!Number.isInteger(id) || id < 0) continue;
		const off = tableStart + id * WEAPON_RECORD_SIZE;
		if (off + WEAPON_RECORD_SIZE > tableStart + chunk.length) continue;
		writeWeaponRecord(decoded.subarray(off, off + WEAPON_RECORD_SIZE), weapon, id);
		updated++;
	}
	if (!updated) throw new Error('没有任何武器被写回，weaponData 可能为空');
	return updated;
}

/**
 * @param {{ filePath?: string, dataKey?: string, data?: any }} ctx 主进程注入的上下文
 *   ctx.filePath  RPW_DATA.CPK 的绝对路径（store.filePaths.RPW_DATA）
 *   ctx.data      表单完整数据（含 unitData / weaponData / fileSrc 等）
 */
module.exports = function (ctx = {}) {
	const filePath = ctx.filePath || (ctx.data && ctx.data.fileSrc) || '';
	if (!filePath) throw new Error('缺少 RPW_DATA.CPK 路径（ctx.filePath 为空），请重新加载 RPW_DATA.CPK');

	const data = ctx.data || {};
	const unitData = data.unitData && typeof data.unitData === 'object' ? data.unitData : null;
	const weaponData = data.weaponData && typeof data.weaponData === 'object' ? data.weaponData : null;
	if (!unitData && !weaponData) throw new Error('缺少 unitData / weaponData，表单数据格式异常');

	return writeRpwData({
		filePath,
		label: 'editRPW_DATA_unit',
		mutate: (decoded, { findChunk }) => {
			const parts = [];
			if (unitData) parts.push(`机体 ${writeUnits(decoded, findChunk, unitData)} 个`);
			if (weaponData) parts.push(`武器 ${writeWeapons(decoded, findChunk, weaponData)} 条`);
			return parts.join('、');
		}
	});
};
