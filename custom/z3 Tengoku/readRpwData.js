'use strict';
/**
 * 第3次超级机器人大战Z：天狱篇 —— RPW_DATA.CPK 读取脚本
 *
 * 由主进程 file:read 调用（config.json -> loadFiles.RPW_DATA.readScript）。
 *
 * 执行流程：
 *   1. 拿到 ctx.filePath（用户在加载页输入 / 选择的游戏目录）
 *   2. 在该目录里查找 ctx.fileName（config.json -> loadFiles[key].fileName，默认 RPW_DATA.CPK）
 *   3. 恰好找到唯一一个 → 把它的绝对路径赋值给 ctx.fileSrc
 *   4. 执行加载方法 loadFile(ctx)：CRILAYLA 解压 → 解析 <mt> 容器 → 提取零件参数表
 * 没找到或找到多个都抛错，提示重新选择游戏目录。
 *
 * 返回数据（由 App.vue 写入 store）：{ fileSrc, size, partList, partData, unitList, unitData, weaponList, weaponData }
 *   weaponList 直接来自同目录 weaponList.json：{ label, value, unitLabel }[]。
 *   partData 以零件 ID 为键：partData["12"].hp 等。
 *   unitData 以机体 ID 为键：unitData["271"].hp / workId / flag / isOur 等。
 *     每条还带 weaponList：该机体的武器下标数组（0-based，与 weaponList.json 的 value 对齐），
 *     例 unitData["271"].weaponList = [773,774,775,776,777]。
 *   weaponData 以武器 ID（即 weaponList.json 的 value）为键：weaponData["1"].attack 等。
 *     value 同时是 weapon 表的记录下标，0 号记录为「ダミー」占位，故 1..2811 与表内记录一一对应。
 *   unitList / unitData 都带 isOur（来自 robot +0x04 的 0x10 位），供 onlyOurUnit 下拉过滤使用。
 *
 * 注意：ctx.filePath 可能来自界面手动输入，斜杠方向不确定，统一用 path.normalize 归一。
 */

const fs = require('node:fs');
const path = require('node:path');
const findFile = require('./lib');

const DEFAULT_TARGET_NAME = 'RPW_DATA.CPK';
// 零件下拉选项表，与本脚本同目录
const PART_LIST_FILE = path.join(__dirname, 'partList.json');
// 机体下拉选项表，与本脚本同目录
const UNIT_LIST_FILE = path.join(__dirname, 'unitList.json');
// 武器下拉选项表，与本脚本同目录
const WEAPON_LIST_FILE = path.join(__dirname, 'weaponList.json');
// 未使用机体下拉选项表，与本脚本同目录
const UNUSED_UNIT_LIST_FILE = path.join(__dirname, 'unusedUnitList.json');

/* ------------------------------------------------------------------ */
/* 零件表定位与解析                                                    */
/* ------------------------------------------------------------------ */

// boost-p 零件表：79 条记录（0 号为占位），每条 84 字节，1..78 对应 partList
const PART_RECORD_SIZE = 84;
const PART_COUNT = 78;
// robot 机体表：1049 条记录（0 号为占位），每条 96 字节
const ROBOT_RECORD_SIZE = 96;
// weapon 武器表：2812 条记录（0 号为占位），每条 52 字节；记录起点 = chunk 数据区 + 4
const WEAPON_RECORD_SIZE = 52;

/**
 * CRILAYLA 解压。算法要点：
 *   - 头部 16 字节后是 bit 流，从流尾部向前、逐字节、字节内高位优先读取
 *   - 首字节头的后 0x100 字节是预置字典，整体输出从末尾向 0x100 倒序写入
 *   - 1 bit = 匹配（13bit 距离 + 3，长度按 [2,3,5,8] 变长扩展）；0 bit = 8bit 字面量
 * @param {Buffer} file 已定位到 'CRILAYLA' 魔数的整个文件
 * @returns {Buffer} 解压后的数据
 */
function decompressCrilayla(file) {
	const magic = file.indexOf('CRILAYLA');
	if (magic < 0) throw new Error('文件格式不符：找不到 CRILAYLA 压缩块');

	const block = file.subarray(magic);
	const usize = block.readUInt32LE(8); // 解压后长度
	const hoff = block.readUInt32LE(12); // 字典头偏移
	if (!usize || usize > file.length * 64) throw new Error('文件格式不符：解压长度异常');

	const out = Buffer.alloc(usize + 0x100);
	block.copy(out, 0, hoff + 0x10, hoff + 0x10 + 0x100);

	let pos = block.length - 0x100 - 1; // 从 bit 流末尾往前读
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
			// 匹配：距离 + 变长长度；引用位置向低位递减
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

/** 从解压数据里定位 boost-p 零件表，返回其数据区起始下标与长度 */
function locatePartTable(data) {
	const nameAt = data.indexOf('boost-p\0');
	if (nameAt < 0) throw new Error('文件格式不符：找不到 boost-p 零件表');
	// 布局：<chunk-head>(12) + 名称(8) + 总长 u32 + 数据长 u32，数据区在名称后 16 字节
	const length = data.readUInt32LE(nameAt + 12);
	return { start: nameAt + 16, length };
}

/** 按 partParam.json 的顺序读取一条零件记录的 33 个参数 */
function readPartParams(rec, id, name) {
	return {
		id,
		name,
		damageRate: rec.readUInt16LE(40),
		reserved: rec.readUInt16LE(42),
		attack: rec.readUInt16LE(44),
		willReq: rec.readUInt16LE(46),
		hp: rec.readUInt16LE(48),
		en: rec.readUInt16LE(50),
		armor: rec.readUInt16LE(52),
		price: rec.readUInt16LE(54),
		category: rec[56],
		move: rec[57],
		mobility: rec[58],
		accuracy: rec[59],
		afterimageRate: rec[60],
		hpRecover: rec[61],
		enRecover: rec[62],
		ammoRecover: rec[63],
		moveType: rec[64],
		terrainAdapt: rec[65],
		barrier: rec[66],
		specialAbility: rec[67],
		crit: rec[68],
		range: rec[69],
		rangeApply: rec[70],
		sizeIgnore: rec[71],
		sortieWill: rec[72],
		sortieSpFull: rec[73],
		rewardRate: rec[74],
		passive: rec[75],
		itemEffect: rec[76],
		spRecover: rec[77],
		itemSpecial: rec[78],
		procRate: rec[79],
		effectGroup: rec[80]
	};
}

/**
 * 解析全部零件参数。
 * @param {Buffer} data 解压后的 <mt> 容器数据
 * @param {{label:string,value:number}[]} partList 零件下拉表
 * @returns {object[]} 与 partList 对应的零件参数数组
 */
function parseParts(data, partList) {
	const { start, length } = locatePartTable(data);
	if (length < (PART_COUNT + 1) * PART_RECORD_SIZE) {
		throw new Error('文件格式不符：boost-p 零件表长度异常');
	}
	const nameById = new Map(partList.map((li) => [li.value, li.label]));
	const parts = [];
	for (let r = 1; r <= PART_COUNT; r++) {
		const off = start + r * PART_RECORD_SIZE;
		const rec = data.subarray(off, off + PART_RECORD_SIZE);
		const id = rec.readUInt32LE(36);
		if (id < 1 || id > PART_COUNT) continue;
		parts.push(readPartParams(rec, id, nameById.get(id) ?? ''));
	}
	return parts;
}

/**
 * 精简零件参数：id/name 始终保留，其余只保留有效（非 0）字段。
 * @param {Record<string, any>} part
 */
function compactPart(part) {
	const out = { id: part.id };
	if (part.name) out.name = part.name;
	for (const [key, value] of Object.entries(part)) {
		if (key === 'id' || key === 'name') continue;
		if (value) out[key] = value;
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* robot 机体表定位与解析                                              */
/* ------------------------------------------------------------------ */

/** 从解压数据里定位 robot 机体表，返回其数据区起始下标与长度 */
function locateRobotTable(data) {
	const nameAt = data.indexOf('robot\0');
	if (nameAt < 0) throw new Error('文件格式不符：找不到 robot 机体表');
	// 与 boost-p 布局一致：<chunk-head>(12) + 名称(8) + 总长 u32 + 数据长 u32，数据区在名称后 16 字节
	const length = data.readUInt32LE(nameAt + 12);
	return { start: nameAt + 16, length };
}

/** 从解压数据里定位 wpn-1r 武器指针表，返回数据区起始下标与长度 */
function locateWpn1rTable(data) {
	const nameAt = data.indexOf('wpn-1r');
	if (nameAt < 0) throw new Error('文件格式不符：找不到 wpn-1r 武器指针表');
	// 1049 × 12 字节，按机体 ID 索引：+4 = 武器数、+8 = 武器起始下标（0-based）
	const length = data.readUInt32LE(nameAt + 12);
	return { start: nameAt + 16, length };
}

/**
 * 读取一条 robot 机体记录的字段。
 * 偏移通过多台机体交叉验证（unitList HP 与 robot 表 +0x1c 完全匹配 793/793，
 * 独角兽机体代码 +0x32=97 匹配 giftMap）：
 *   +0x04  敌我判定位（u8，位掩码：04=敌方识别 / 08=第三方 / 10=我方识别 / 02=主角机）
 *   +0x1c  HP（u16LE）
 *   +0x20  EN 当前值（u16LE）
 *   +0x22  EN 最大值（u16LE，同机体不同形态完全相同，值域 250-350）
 *   +0x26  运动性（u16LE）
 *   +0x28  装甲（u16LE，值域 1100-1900，スコープドッグ=1100，ザンボット3=1750）
 *   +0x32  机体代码（u16LE，独角兽=97）
 *   +0x44  移动力（u8，值域 5-8）
 *   +0x45  体积（u8，值域 1-5）
 *   +0x46  ？（u8，值域 0-3）
 *   +0x47  强化芯片数（u8，全表 1:8 / 2:968 / 3:73，多数为 2）
 *   +0x48  地形适应 1（u8，0-4；按空/陆/海/宇排列，0=S，1=A，2=B，3=C，4=D）
 *   +0x49  地形适应 2（u8，0-4）
 *   +0x4a  地形适应 3（u8，0-4）
 *   +0x4b  地形适应 4（u8，0-4）
 *   +0x58  作品 ID（u8，机体换乘归属判定的唯一数据字段）
 *   +0x59  敌我判定 2（u8，0=我方可入库配置 / 1=敌方配置，全表 540:509）
 *
 * isOur 判据（2026-12-09 修正）：(+0x59 === 0) && !(+0x04 & 0x04)
 *   - 只看 +0x04 & 0x10 会漏掉 flag=0x00 但 +0x59=0 的我方配置机体：全表 125 条，
 *     例：アスクレプス 844 / 847（我方版，HP6600）vs 845 / 846（敌版，+0x59=1）。
 *   - 排除 +0x04 的 0x04 位：579 Ｍ６ブッシュネル、784 エイクロス 两条敌方识别机体 +
 *     0x59=0 的例外，不能算我方。
 *   - +0x10 / 0x11 / 0x12 / 0x18 的我方条目 +0x59 全为 0，故新判据完整覆盖旧判据。
 * 实机验证：只有我方配置的机体能真正入库；敌方配置只在编成界面出现，改造/PP 无法保存。
 */
function readRobotParams(rec, unit) {
	const flag = rec[0x04];
	const enemyFlag = rec[0x59];
	return {
		id: unit.value,
		name: unit.label,
		isBoss: !!unit.isBoss,
		isOur: enemyFlag === 0 && !(flag & 0x04),
		hp: rec.readUInt16LE(0x1c),
		en: rec.readUInt16LE(0x20),
		enMax: rec.readUInt16LE(0x22),
		mobility: rec.readUInt16LE(0x26),
		armor: rec.readUInt16LE(0x28),
		code: rec.readUInt16LE(0x32),
		move: rec[0x44],
		terrain: [rec[0x48], rec[0x49], rec[0x4a], rec[0x4b]],
		chipSlots: rec[0x47],
		flag,
		workId: rec[0x58],
		enemyFlag
	};
}

/** 从机体名剥离形态后缀 " - N"，取基名（换乘判定用）。 */
function baseName(name) {
	return name.replace(/\s*-\s*\d+$/, '');
}

/**
 * 解析全部 robot 机体，并补充 workId 分组诊断信息。
 * ⚠️ 注意（旧结论已推翻）：
 *   之前认为 workId（+0x58 单字节）是"唯一换乘归属字段"，但实测一个机体可同时
 *   给多个作品机师换乘——真实换乘权限数据结构尚未定位。
 *   下方 transferGroup/transferable 仅作"workId 组内兄弟机密度"诊断参考，
 *   不等价于游戏内实际换乘池边界。
 * @param {Buffer} data 解压后的 <mt> 容器数据
 * @param {{label:string,value:number,isBoss:boolean}[]} unitList 机体下拉表
 * @returns {Record<string, any>} 以机体 ID（unitList.value）为 key 的字典
 */
function parseRobots(data, unitList) {
	const { start, length } = locateRobotTable(data);
	const wpn1r = locateWpn1rTable(data);
	const totalCount = Math.floor(length / ROBOT_RECORD_SIZE);
	const out = {};
	for (const unit of unitList) {
		const idx = unit.value;
		if (idx < 0 || idx >= totalCount) continue;
		const off = start + idx * ROBOT_RECORD_SIZE;
		const rec = data.subarray(off, off + ROBOT_RECORD_SIZE);
		const params = readRobotParams(rec, unit);
		// 从 wpn-1r 取该机体的武器下标列表：+4=数量、+8=起始下标（0-based），
		// 生成 [start, start+1, ..., start+count-1]，与 weaponList.json 的 value 对齐
		const wOff = wpn1r.start + idx * 12;
		if (wOff + 12 <= wpn1r.start + wpn1r.length) {
			const wCount = data.readUInt32LE(wOff + 4);
			const wStart = data.readUInt32LE(wOff + 8);
			params.weaponList = Array.from({ length: wCount }, (_, i) => wStart + i);
		} else {
			params.weaponList = [];
		}
		out[String(idx)] = params;
	}

	// 按 workId 分组，计算换乘相关元数据
	const groups = {};
	for (const [idStr, u] of Object.entries(out)) {
		if (!groups[u.workId]) groups[u.workId] = [];
		groups[u.workId].push(idStr);
	}
	for (const [idStr, u] of Object.entries(out)) {
		const group = groups[u.workId] || [];
		const baseNames = new Set(group.map((id2) => baseName(out[id2].name)));
		u.transferGroup = group.map(Number);
		u.transferGroupSize = group.length;
		u.transferBaseNames = [...baseNames];
		u.transferable = baseNames.size >= 3;
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* weapon 武器表定位与解析                                             */
/* ------------------------------------------------------------------ */

/** 从解压数据里定位 weapon 武器表，返回记录起点与长度 */
function locateWeaponTable(data) {
	const nameAt = data.indexOf('weapon\0');
	if (nameAt < 0) throw new Error('文件格式不符：找不到 weapon 武器表');
	// 与 boost-p / robot 布局一致：名称后 16 字节为数据区，且前 4 字节占位，记录起点再 +4
	const length = data.readUInt32LE(nameAt + 12);
	return { start: nameAt + 16 + 4, length };
}

/**
 * 读取一条 weapon 武器记录的字段（52 字节，偏移均经实测验证，见 data-layout.md §2.6）：
 *   +0x00 属性位域：bit2(0x04)=带专属范围(MAP/ALL) / bit3(0x08)=普通/全体攻击移动后不可用
 *         / bit5(0x20)=MAP 移动后可用 / bit6(0x40)=B 属性（未定死）
 *   +0x10 攻击力(u16LE) / +0x12 命中补正(i16LE) / +0x14 CT 必杀补正(i16LE)
 *   +0x18 必要特殊能力 / +0x19 必要特殊能力等级 / +0x1b 武器特殊效果位域
 *   +0x1c 机体内的武器槽位序号（**不是**武器种类，3DM 资料此处有误）
 *   +0x1d 武器类型 0=格斗 / 1=射击 / 2=歌曲
 *   +0x1e 射程1 / +0x1f 射程2（最远攻击距离） / +0x20 残弹 / +0x21 消费EN
 *   +0x22 必要气力 / +0x23 改造类型 / +0x24 地形适应(4)
 *   +0x28 武器大类 0=普通 / 1=MAP / 2=特殊MAP / 4=带专属范围的全体攻击
 *   +0x29 / +0x2c 范围形状 ID（两字节全表恒等；+0x28=0 时恒为 0），
 *         作为 mapRangeType 输出。已知取值：4=自我为中心 2～3（飞翼零 ローリングバスターライフル）、
 *         7=自我为中心 1～5（ストライクフリーダム スーパードラグーン）
 *   +0x2a MAP 武器的移动后可用辅助字节：0/1=可、2=不可（普通武器恒 0）
 *   +0x2b 独立属性（疑攻击后移动），不参与移动后可用判定
 * 命中 / CT 补正可为负（原值 0xFFF6 = -10），故按 i16 读取。
 *
 * MAP 武器敌我判断（+0x00 bit7，2026-12-14 实测两条官标样本标定）：
 *   616 スーパードラグーン 敵味方識別=有効 → bit7=0
 *   1195 ＭＤＥ弾        敵味方識別=無効 → bit7=1
 *   bit7 置位的 30 条 MAP 武器恰好是 7 种「周囲を殲滅」系超兵器
 *   （月光蝶 / 重力場異常 / ＭＤＥ弾 / ビッグバンパンチ / 空間断絶砲 /
 *     神来無限掌 / ギガドリルマキシマム），语义自洽。
 *   ⚠️ 该位在普通武器上另有含义，只在 +0x28≠0 时按敌我判断解释，故非 MAP 恒 false。
 */
function readWeaponParams(rec, li) {
	// 移动后可用：+0x00 bit5 = 可移动后使用（P 属性）
	//   射撃武器（+0x1d=1）另受 +0x00 bit3 否决：bit3=1 即不可移动后使用；
	//   格闘武器不看 bit3（トマホーク / ロケットパンチ 为 0x29，bit3=1 但可移动后使用）
	//   MAP / 特殊MAP（+0x28=1/2）只看 bit5；+0x2a 只是联动字节（0/1=可、2=不可），
	//   单独写它不生效。+0x2b 是独立属性，不进判据。
	// 2026-12-14/15 实机：616 スーパードラグーン 改 bit5 后生效；
	// 2026-12-20 实机：フィン・ファンネル（0xC2，bit5=0）不可移动后使用、
	//   ストライクフリーダム 一斉射撃（0x62，bit5=1）可移动后使用。
	const isMap = rec[0x28] !== 0;
	const mapCat = rec[0x28] === 1 || rec[0x28] === 2;
	const moveOk = mapCat
		? (rec[0] & 0x20) !== 0
		: (rec[0] & 0x20) !== 0 && !((rec[0] & 0x08) !== 0 && rec[0x1d] === 1);
	// 歌武器（+0x1d=2）是味方対象（回复 / 强化），不属于「识别敌我」，记 false
	const mapIdentify = isMap && rec[0x1d] !== 2 && (rec[0] & 0x80) === 0;
	return {
		id: li.value,
		name: li.label,
		unitLabel: li.unitLabel,
		attack: rec.readUInt16LE(0x10),
		hit: rec.readInt16LE(0x12),
		crit: rec.readInt16LE(0x14),
		kind: rec[0x1c],
		type: rec[0x1d],
		rangeMin: rec[0x1e],
		rangeMax: rec[0x1f],
		ammo: rec[0x20],
		enCost: rec[0x21],
		willReq: rec[0x22],
		upgrade: rec[0x23],
		wpnAbility: rec[0x1b],
		reqAbility: rec[0x18],
		reqLv: rec[0x19],
		terrain: [rec[0x24], rec[0x25], rec[0x26], rec[0x27]],
		isMap,
		mapRangeType: rec[0x29],
		mapIdentify,
		moveOk
	};
}

/**
 * 解析全部武器，以 weaponList.json 的 value 为 key 建索引。
 * value 即 weapon 表的记录下标（0 号记录为「ダミー」占位，1..2811 与表内记录一一对应），
 * 与 unitData[].weaponList / getUnitWeaponList 的取值口径一致。
 * @param {Buffer} data 解压后的 <mt> 容器数据
 * @param {{label:string,value:number,unitLabel:string}[]} weaponList 武器下拉表
 * @returns {Record<string, any>} 以武器 ID（weaponList.value）为 key 的字典
 */
function parseWeapons(data, weaponList) {
	const { start, length } = locateWeaponTable(data);
	const out = {};
	for (const li of weaponList) {
		const off = start + li.value * WEAPON_RECORD_SIZE;
		if (li.value < 0 || off + WEAPON_RECORD_SIZE > start + length) continue;
		out[String(li.value)] = readWeaponParams(data.subarray(off, off + WEAPON_RECORD_SIZE), li);
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* 加载                                                                */
/* ------------------------------------------------------------------ */

/**
 * 加载方法：用 ctx.fileSrc 读取并解析零件数据。
 * @param {{ fileSrc: string }} ctx
 */
function loadFile(ctx) {
	const buffer = fs.readFileSync(ctx.fileSrc);
	const partList = JSON.parse(fs.readFileSync(PART_LIST_FILE, 'utf8'));
	const unitList = JSON.parse(fs.readFileSync(UNIT_LIST_FILE, 'utf8'));
	const weaponList = JSON.parse(fs.readFileSync(WEAPON_LIST_FILE, 'utf8'));
	const unusedUnitList = JSON.parse(fs.readFileSync(UNUSED_UNIT_LIST_FILE, 'utf8'));
	const decoded = decompressCrilayla(buffer);
	const parts = parseParts(decoded, partList).map(compactPart);
	// 返回给表单的数据按零件 ID 建索引，便于 targetPart（ID）直接用 partData[targetPart] 取值
	const partData = Object.fromEntries(parts.map((part) => [String(part.id), part]));
	// 解析 robot 机体表，以 unitList.value 为 key 建索引，便于表单 targetUnit 直接取值
	const unitData = parseRobots(decoded, unitList);
	// 解析 weapon 武器表，以 weaponList.value（= targetWeapon）为 key 建索引
	const weaponData = parseWeapons(decoded, weaponList);
	// unitListFilter 依赖 li.isOur 做「只看我方」过滤：unitList.json 是静态表、不含该字段，
	// 这里用 robot 表的敌我位回填到内存对象（不改磁盘上的 unitList.json）。
	for (const li of unitList) {
		const u = unitData[String(li.value)];
		li.isOur = u ? u.isOur : false;
	}
	return {
		fileSrc: ctx.fileSrc,
		size: buffer.length,
		partList,
		partData,
		unitList,
		unitData,
		unusedUnitList,
		weaponList,
		weaponData,
		functionTextList: [
			{
				name: 'unitListFilter',
				function: `function (store) {
					if(store.onlyOurUnit){
						return store.unitList.filter(li=>li.isOur);
					}
					else{
						return store.unitList;
					}
				}`
			},
			{
				name: 'getUnitWeaponList',
				function: `function(store,weaponList){
					const unit = store.unitData && store.unitData[store.targetUnit];
						const ownedWeapons = unit && unit.weaponList;
						if(!Array.isArray(ownedWeapons) || !Array.isArray(weaponList)){
							return [];
						}
						return weaponList.filter(li=>ownedWeapons.includes(li.value));
				}`
			}
		]
	};
}

/**
 * @param {{ filePath?: string, fileName?: string, fileSrc?: string }} ctx 主进程注入的上下文
 */
module.exports = function (ctx = {}) {
	// 目标文件名来自 config.json -> loadFiles[key].fileName
	const targetName = ctx.fileName || DEFAULT_TARGET_NAME;
	let target;
	try {
		// 1) 拿到 filePath 后查找文件，确保只有唯一一个
		target = findFile(ctx.filePath, targetName);
	} catch {
		throw new Error(`请重新选择正确的游戏目录，里面应该只包含一个${targetName}文件`);
	}
	// 2) 把找到的文件地址赋值给 fileSrc
	ctx.fileSrc = target;
	// 3) 执行加载方法，传入 fileSrc 读取文件
	return loadFile(ctx);
};
