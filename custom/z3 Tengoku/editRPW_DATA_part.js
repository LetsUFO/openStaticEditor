'use strict';
/**
 * 第3次超级机器人大战Z：天狱篇 —— 强化零件（boost-p）保存脚本
 *
 * 由主进程 script:run 调用（config.json -> menu[强化零件].saveScript）。
 *
 * 职责划分（拆分后）：
 *   - 本文件只保留「零件」业务：字段写入表、boost-p 表定位、partData 遍历与校验。
 *   - 底层「读 CPK → CRILAYLA 解压 → 压缩 → 回填 CpkHeader / CpkItocH → 覆盖写盘」
 *     统一交给 editRPW_DATA.js，别的业务数据直接复用该模块即可。
 *
 * 执行流程：
 *   1. 从 ctx 取 filePath 与 partData（表单完整数据中的零件参数，以 ID 为键）
 *   2. 调用 writeRpwData，在 mutate 回调里定位 boost-p 表、按 ID 建索引
 *   3. 按 partData 把每个零件的 31 个参数字段写回对应的 84 字节记录
 *      （partData 由 readRpwData.js 的 compactPart 精简而来：值为 0 的字段被省略，
 *        写回时缺失字段一律写 0，与原值一致）
 *   4. 其余压缩 / 回填 / 写盘由 editRPW_DATA.js 完成
 *
 * 返回：{ fileSrc, size, info }，与 readRpwData.js 的返回结构对齐。
 */

// 主进程 loadScriptModule 只清「主脚本」的 require 缓存，被依赖的模块不会自动刷新。
// 这里手动清一次，保证 editRPW_DATA.js 改动后无需重启应用即可生效（项目约定）。
const writerPath = require.resolve('./editRPW_DATA.js');
delete require.cache[writerPath];
const writeRpwData = require(writerPath);

// 零件表布局常量（与 readRpwData.js 保持一致）
const PART_RECORD_SIZE = 84;
const PART_COUNT = 78;

/* ------------------------------------------------------------------ */
/* 零件字段写入表：与 readRpwData.js 的 readPartParams 字段一一对应     */
/* [store 键, 类型, 记录内偏移]                                        */
/* ------------------------------------------------------------------ */
const PART_FIELDS = [
	['damageRate', 'u16', 40],
	['reserved', 'u16', 42],
	['attack', 'u16', 44],
	['willReq', 'u16', 46],
	['hp', 'u16', 48],
	['en', 'u16', 50],
	['armor', 'u16', 52],
	['price', 'u16', 54],
	['category', 'u8', 56],
	['move', 'u8', 57],
	['mobility', 'u8', 58],
	['accuracy', 'u8', 59],
	['afterimageRate', 'u8', 60],
	['hpRecover', 'u8', 61],
	['enRecover', 'u8', 62],
	['ammoRecover', 'u8', 63],
	['moveType', 'u8', 64],
	['terrainAdapt', 'u8', 65],
	['barrier', 'u8', 66],
	['specialAbility', 'u8', 67],
	['crit', 'u8', 68],
	['range', 'u8', 69],
	['rangeApply', 'u8', 70],
	['sizeIgnore', 'u8', 71],
	['sortieWill', 'u8', 72],
	['sortieSpFull', 'u8', 73],
	['rewardRate', 'u8', 74],
	['passive', 'u8', 75],
	['itemEffect', 'u8', 76],
	['spRecover', 'u8', 77],
	['itemSpecial', 'u8', 78],
	['procRate', 'u8', 79],
	['effectGroup', 'u8', 80]
];

/**
 * 把一个零件的所有字段按偏移写回 84 字节记录。
 * 缺失字段（compactPart 精简掉的 0 值字段）一律写 0，与原值一致。
 * @param {Buffer} rec 84 字节记录（subarray 视图，写操作直接落到原 buffer）
 * @param {Record<string, any>} part 单个零件数据
 * @param {number} id 零件 ID（仅用于错误信息）
 */
function writePartParams(rec, part, id) {
	for (const [key, type, offset] of PART_FIELDS) {
		const raw = part[key];
		const value = raw === undefined || raw === null || raw === '' ? 0 : Number(raw);
		if (!Number.isFinite(value) || !Number.isInteger(value)) {
			throw new Error(`零件 ${id} 的 ${key} 不是整数：${raw}`);
		}
		if (type === 'u16') {
			if (value < 0 || value > 0xffff) {
				throw new Error(`零件 ${id} 的 ${key} 超出 u16 范围：${value}`);
			}
			rec.writeUInt16LE(value, offset);
		} else {
			if (value < 0 || value > 0xff) {
				throw new Error(`零件 ${id} 的 ${key} 超出 u8 范围：${value}`);
			}
			rec.writeUInt8(value, offset);
		}
	}
}

/**
 * @param {{ filePath?: string, dataKey?: string, data?: any }} ctx 主进程注入的上下文
 *   ctx.filePath  RPW_DATA.CPK 的绝对路径（store.filePaths.RPW_DATA）
 *   ctx.data      表单完整数据（含 partData / partList / fileSrc 等）
 */
module.exports = function (ctx = {}) {
	const filePath = ctx.filePath || (ctx.data && ctx.data.fileSrc) || '';
	if (!filePath) throw new Error('缺少 RPW_DATA.CPK 路径（ctx.filePath 为空），请重新加载 RPW_DATA.CPK');

	const partData = ctx.data && ctx.data.partData;
	if (!partData || typeof partData !== 'object') {
		throw new Error('缺少 partData，表单数据格式异常');
	}

	return writeRpwData({
		filePath,
		label: 'editRPW_DATA_part',
		mutate: (decoded, { findChunk }) => {
			// 1) 定位 boost-p 零件表并按 ID 建索引
			const chunk = findChunk(decoded, 'boost-p');
			if (chunk.length < (PART_COUNT + 1) * PART_RECORD_SIZE) {
				throw new Error('文件格式不符：boost-p 零件表长度异常');
			}
			const tableStart = chunk.dataOffset;
			const recordById = new Map();
			for (let r = 1; r <= PART_COUNT; r++) {
				const off = tableStart + r * PART_RECORD_SIZE;
				const rec = decoded.subarray(off, off + PART_RECORD_SIZE);
				const id = rec.readUInt32LE(36);
				if (id < 1 || id > PART_COUNT) continue;
				recordById.set(id, rec);
			}

			// 2) 把 partData 中每个零件的字段写回记录
			let updated = 0;
			for (const [idStr, part] of Object.entries(partData)) {
				const id = Number(idStr);
				if (!Number.isInteger(id) || id < 1 || id > PART_COUNT) continue;
				const rec = recordById.get(id);
				if (!rec) continue;
				writePartParams(rec, part, id);
				updated++;
			}
			if (!updated) throw new Error('没有任何零件被写回，partData 可能为空');
			return `零件 ${updated} 个`;
		}
	});
};
