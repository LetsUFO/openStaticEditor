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
 *   4. 表单选了 cloneUnit（目标空白机体）时，把 targetUnit 整条克隆过去
 *   5. 其余压缩 / 回填 / 写盘由 editRPW_DATA.js 完成
 *
 * 机体克隆（与 skills/z3-tengoku-unit-clone 同规则）：
 *   源 = targetUnit（任意机体），目标 = cloneUnit（必须是 unusedUnitList.json 里的 72 个空白机体）。
 *   robot 96B + wpn-1r 12B 等长拷贝，再回改 +0x3A=目标 ID / +0x04=0x10 / +0x59=0 / +0x5c=1，
 *   并把 r-debug[目标].u32a 同步成新的 +0x10（r-debug 按 ID 镜像形态指针），
 *   ridwpidx / ridividx 两条按 ID 索引的映射表也整条跟着源机走；
 *   不扩容、不新增 ID、不单独改武器（副本与源机共享 weapon 段）。
 *   只改 CPK，不动 unitList.json 等界面静态表。
 *
 * 字段来源（与 readRpwData.js 的 readRobotParams / readWeaponParams 一一对应）：
 *   robot 记录 96 字节，下标 = 机体 ID（unitList.value）：
 *     +0x1c HP(u32) / +0x20 EN(u16) / +0x26 运动性(u16) / +0x28 装甲(u16)
 *     +0x44 移动力(u8) / +0x47 强化芯片数(u8) / +0x58 作品ID(u8)
 *   weapon 记录 52 字节，下标 = 武器 ID（weaponList.value），
 *   记录起点 = weapon chunk 数据区 + 4（前 4 字节占位）：
 *     +0x10 攻击力(u16) / +0x12 命中补正(i16) / +0x14 必杀补正(i16)
 *     +0x1f 最远攻击距离(u8) / +0x20 弹药(u8) / +0x21 消耗EN(u8) / +0x22 必要气力(u8)
 *     移动后可用：全部武器看 +0x00 bit5（1=可）；
 *                 射撃武器（+0x1d=1）bit3=1 时否决；格闘武器不看 bit3
 *                 MAP/特殊MAP（+0x28=1/2）只看 bit5，并同步 +0x2a 辅助字节
 *     地图炮敌我判断：MAP/全体攻击（+0x28≠0，歌武器除外）写 +0x00 bit7（反向：识别=0、不分=1）
 *     地图炮范围类型：MAP/全体攻击（+0x28≠0）写 +0x29，并同步恒等的 +0x2c
 *
 * 返回：{ fileSrc, size, info }，与 readRpwData.js 的返回结构对齐。
 */

const fs = require('node:fs');
const path = require('node:path');

// 主进程 loadScriptModule 只清「主脚本」的 require 缓存，被依赖的模块不会自动刷新。
// 这里手动清一次，保证 editRPW_DATA.js 改动后无需重启应用即可生效（项目约定）。
const writerPath = require.resolve('./editRPW_DATA.js');
delete require.cache[writerPath];
const writeRpwData = require(writerPath);

// 表布局常量（与 readRpwData.js 保持一致）
const ROBOT_RECORD_SIZE = 96;
const WEAPON_RECORD_SIZE = 52;
// wpn-1r：按机体 ID 索引的武器指针表，每条 12 字节（+4 武器数 / +8 武器起始下标）
const WPN1R_RECORD_SIZE = 12;
// r-debug：按机体 ID 索引的镜像表，每条 8 字节（+0 = robot.+0x10 形态指针 / +4 = 调试名指针）
const RDEBUG_RECORD_SIZE = 8;
// ridwpidx / ridividx：按机体 ID 索引的同源映射表，每条 8 字节
const UNIT_INDEX_RECORD_SIZE = 8;
// weapon chunk 数据区前 4 字节为占位，记录起点再 +4
const WEAPON_DATA_PADDING = 4;
// 空白机体清单（72 个预留我方容器），克隆目标必须在此清单内
const UNUSED_UNIT_LIST_FILE = path.join(__dirname, 'unusedUnitList.json');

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
	//   +0x00 bit5 = 可移动后使用（P 属性），1=可、0=不可；
	//   射撃武器（+0x1d=1）另受 bit3 否决：bit3=1 时即使 bit5=1 也不可（如 0x69 的ビームライフル）。
	//   MAP / 特殊MAP（+0x28=1/2）只看 bit5，并同步 +0x2a 联动字节。
	// 2026-12-20 实机：フィン・ファンネル（0xC2，bit5=0）不可移动后使用、
	//   ストライクフリーダム 一斉射撃（0x62，bit5=1）可移动后使用，二者均与 bit5 判据一致。
	// 只在表单值与记录当前状态不一致时才写，未改动的武器不产生任何字节变化。
	const moveOk = weapon.moveOk;
	if (typeof moveOk === 'boolean') {
		const mapCat = rec[0x28] === 1 || rec[0x28] === 2;
		const isShot = rec[0x1d] === 1;
		const current = mapCat
			? (rec[0] & 0x20) !== 0
			: (rec[0] & 0x20) !== 0 && !((rec[0] & 0x08) !== 0 && isShot);
		if (moveOk !== current) {
			if (moveOk) {
				rec[0] |= 0x20;
				// 射撃武器：bit3=1 会否决移动后可用，必须清掉
				if (isShot) rec[0] &= ~0x08;
				// 同步 +0x2a 到实测可移动后的常态组合：MAP 写 0、特殊MAP 写 1
				if (mapCat) rec[0x2a] = rec[0x28] === 2 ? 1 : 0;
			} else {
				rec[0] &= ~0x20;
				// 实测不可移动的常态组合（スーパードラグーン / PLANET DANCE 等）都写 2
				if (mapCat) rec[0x2a] = 2;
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

/* ------------------------------------------------------------------ */
/* 机体克隆                                                            */
/* 规则与 skills/z3-tengoku-unit-clone 一致：等长改写，不扩容、不动 weapon */
/*   robot[dst]  ← robot[src]  96B 整条                                 */
/*   wpn-1r[dst] ← wpn-1r[src] 12B 整条（武器与源机共享 weapon 段）      */
/*   回改 +0x3A=目标 ID / +0x04=0x10 / +0x59=0 / +0x5c=1                */
/* ------------------------------------------------------------------ */

/** 把下拉值解析成机体 ID；未选择（null / 空串）返回 null */
function selectedId(value) {
	if (value === undefined || value === null || value === '') return null;
	const id = Number(value);
	return Number.isInteger(id) ? id : null;
}

/** 读空白机体 ID 集合：目标只能是预留容器，绝不能覆盖具名机体 */
function unusedUnitIds() {
	const list = JSON.parse(fs.readFileSync(UNUSED_UNIT_LIST_FILE, 'utf8'));
	return new Set(list.map((li) => Number(li.value)));
}

/**
 * 按表单选择执行克隆；未选择「克隆并覆盖空白机体」时返回 null。
 * 必须在 writeUnits 之后调用，保证副本拿到的是本次编辑后的源机体参数。
 * @param {Buffer} decoded 解压后的 <mt> 容器
 * @param {Function} findChunk 写入引擎提供的 chunk 定位方法
 * @param {Record<string, any>} data 表单数据（targetUnit 源机体 / cloneUnit 目标空白机体）
 * @returns {number | null} 克隆目标机体 ID；未执行克隆时返回 null
 */
function cloneUnit(decoded, findChunk, data) {
	const src = selectedId(data.targetUnit);
	const dst = selectedId(data.cloneUnit);
	if (src === null || dst === null) return null;
	if (src === dst) throw new Error('机体克隆：源机体与目标空白机体不能相同');

	const robot = findChunk(decoded, 'robot');
	const total = Math.floor(robot.length / ROBOT_RECORD_SIZE);
	if (src >= total || dst >= total) {
		throw new Error(`机体克隆 ID 越界：源 ${src} / 目标 ${dst}（robot 表共 ${total} 条）`);
	}
	if (!unusedUnitIds().has(dst)) {
		throw new Error(`机体克隆目标 ${dst} 不在空白机体清单里，只能覆盖预留空白机体`);
	}

	// robot 96B 整条拷贝：属性、名称指针、地形、作品 ID 全部随源机走
	const srcOff = robot.dataOffset + src * ROBOT_RECORD_SIZE;
	const dstOff = robot.dataOffset + dst * ROBOT_RECORD_SIZE;
	decoded.copy(decoded, dstOff, srcOff, srcOff + ROBOT_RECORD_SIZE);

	// wpn-1r 12B 整条拷贝：武器数量 + 起始序号（副本与源机共用 weapon 段）
	const wpn1r = findChunk(decoded, 'wpn-1r');
	const maxId = Math.max(src, dst);
	if ((maxId + 1) * WPN1R_RECORD_SIZE > wpn1r.length) {
		throw new Error(`文件格式不符：wpn-1r 表缺少机体 ${maxId} 的武器指针`);
	}
	const srcWpnOff = wpn1r.dataOffset + src * WPN1R_RECORD_SIZE;
	const dstWpnOff = wpn1r.dataOffset + dst * WPN1R_RECORD_SIZE;
	decoded.copy(decoded, dstWpnOff, srcWpnOff, srcWpnOff + WPN1R_RECORD_SIZE);

	// 回改 4 处：自引用 ID / 我方识别位 / 我方可入库判据 / 强度档位（随后还要同步 r-debug 镜像）
	const rec = decoded.subarray(dstOff, dstOff + ROBOT_RECORD_SIZE);
	// +0x3A 是机体记录的自引用 ID（全表 1049 条都等于自己的记录下标）。
	// 不改成目标 ID，游戏按记录里的自 ID 找机体时会指向源机，奖励入库/出击时死机。
	rec.writeUInt16LE(dst, 0x3a);
	rec[0x04] = 0x10;
	rec[0x59] = 0x00;
	rec[0x5c] = 0x01;

	// r-debug 是按 ID 镜像每台机体的形态指针：原版 1049 条全部满足
	// r-debug[id] 的 u32@+0 == robot[id].+0x10（u32@+4 是调试名指针）。
	// 只改 robot 不改这里，镜像表会继续指向空槽的占位值，必须同步成新 +0x10；
	// +4 的调试名指针保留，槽位仍能以「予備」身份被识别。
	const rdebug = findChunk(decoded, 'r-debug');
	const dstDbgOff = rdebug.dataOffset + dst * RDEBUG_RECORD_SIZE;
	if (dstDbgOff + RDEBUG_RECORD_SIZE > rdebug.dataOffset + rdebug.length) {
		throw new Error(`文件格式不符：r-debug 表缺少机体 ${dst} 的条目`);
	}
	decoded.writeUInt32LE(rec.readUInt32LE(0x10), dstDbgOff);

	// ridwpidx / ridividx：按机体 ID 索引的两张同源映射表（每条 8 字节，1049 条互不重复），
	// 属于「除目标 ID 外的机体数据」，克隆时整条跟着源机走，才是完整克隆。
	for (const chunkName of ['ridwpidx', 'ridividx']) {
		const table = findChunk(decoded, chunkName);
		if ((Math.max(src, dst) + 1) * UNIT_INDEX_RECORD_SIZE > table.length) {
			throw new Error(`文件格式不符：${chunkName} 表缺少机体 ${Math.max(src, dst)} 的条目`);
		}
		const srcIdxOff = table.dataOffset + src * UNIT_INDEX_RECORD_SIZE;
		const dstIdxOff = table.dataOffset + dst * UNIT_INDEX_RECORD_SIZE;
		decoded.copy(decoded, dstIdxOff, srcIdxOff, srcIdxOff + UNIT_INDEX_RECORD_SIZE);
	}
	return dst;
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
			// 克隆放在机体写回之后：副本拿到的是本次编辑后的源机体参数
			const cloneDst = cloneUnit(decoded, findChunk, data);
			if (cloneDst !== null) parts.push(`克隆机体 ${data.targetUnit} → ${cloneDst}`);
			if (weaponData) parts.push(`武器 ${writeWeapons(decoded, findChunk, weaponData)} 条`);
			return parts.join('、');
		}
	});
};
