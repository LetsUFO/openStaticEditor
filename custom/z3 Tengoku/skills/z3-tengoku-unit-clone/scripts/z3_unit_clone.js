'use strict';
/**
 * Z3 天狱篇 —— 按 ID 定位机体 / 敌机克隆到我方空槽
 *
 * 两种模式：
 *   ① 查询（--find）：按 rid 找到一台机体，打印正式名 / 调试名 / 敌我判据 / HP / 武器 / 是否空槽。
 *   ② 克隆（--src + --dst）：按 rid 找到源敌机与目标空槽，整块拷 robot + wpn-1r，回改敌我位。
 *
 * 底层解压 / 压缩 / 回填 / 写盘全部复用 ../../../editRPW_DATA.js 的 writeRpwData；
 * 本脚本只提供 mutate 回调（只读查询或业务字节改写），不复制任何底层压缩代码。
 * 查询 / dry-run 通过 mutate 抛中止信号实现：引擎在 mutate 抛错时不写盘，原文件保持不动。
 *
 * 用法（workspace 根目录执行，需 node --max-old-space-size=4096）：
 *   node <本脚本> --file <CPK> --find <rid>                         # 按 ID 查一台机体
 *   node <本脚本> --file <CPK> --list                                # 列出全部 72 空槽（带调试名）
 *   node <本脚本> --file <CPK> --src <敌机rid> --dst <空槽rid>        # 克隆 dry-run（先展示两台机）
 *   node <本脚本> --file <CPK> --src <敌机rid> --dst <空槽rid> --apply # 落盘
 */
const fs = require('node:fs');
const path = require('node:path');

// 主进程只清主脚本缓存；这里手动清依赖模块，保证 editRPW_DATA.js 改后立即生效（项目约定）。
const writerPath = require.resolve('../../../editRPW_DATA.js');
delete require.cache[writerPath];
const writeRpwData = require(writerPath);

const UNUSED_LIST_PATH = path.join(__dirname, '..', '..', '..', 'unusedUnitList.json');
const ROBOT_SIZE = 96;
const WPN1R_SIZE = 12;
const RDEBUG_SIZE = 8;
const RDEBUG_HEADER = 4; // r-debug 数据区前 4 字节 header，记录起点 = dataOffset + 4 + rid×8
const JSTRING_BASE = 0x3C; // 名称指针 +0x3C 才是 j-string 绝对偏移
const STOP_TOKEN = '__Z3_CLONE_STOP__'; // 查询 / dry-run 中止写盘的信号
let LAST_OUTPUT = '';

const sjis = new TextDecoder('shift_jis');

/** 解析 --key value / --flag 形式的命令行参数 */
function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith('--')) continue;
		const key = a.slice(2);
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith('--')) {
			out[key] = next;
			i++;
		} else {
			out[key] = true;
		}
	}
	return out;
}

/** j-string：把相对指针解成 cp932 名称 */
function nameAt(decoded, jsChunk, ptr) {
	if (!ptr) return '';
	const off = jsChunk.dataOffset + ptr;
	if (off >= decoded.length) return '<越界>';
	let end = decoded.indexOf(0, off);
	if (end < 0) end = decoded.length;
	try {
		return sjis.decode(decoded.subarray(off, end));
	} catch {
		return '<解码失败>';
	}
}

/** robot 记录（96B subarray 视图） */
function robotRecord(decoded, chunk, rid) {
	const off = chunk.dataOffset + rid * ROBOT_SIZE;
	if (rid < 0 || off + ROBOT_SIZE > chunk.dataOffset + chunk.length) {
		throw new Error(`rid 越界：${rid}（robot 表共 ${Math.floor(chunk.length / ROBOT_SIZE)} 条）`);
	}
	return decoded.subarray(off, off + ROBOT_SIZE);
}

/** wpn-1r 记录（12B，无 padding） */
function wpn1rRecord(decoded, chunk, rid) {
	const off = chunk.dataOffset + rid * WPN1R_SIZE;
	if (rid < 0 || off + WPN1R_SIZE > chunk.dataOffset + chunk.length) return null;
	return decoded.subarray(off, off + WPN1R_SIZE);
}

/** r-debug 调试名（区分预留机 / 味方 / ゲスト变体） */
function debugName(decoded, rChunk, jsChunk, rid) {
	if (!rChunk) return '';
	const off = rChunk.dataOffset + RDEBUG_HEADER + rid * RDEBUG_SIZE;
	if (off + RDEBUG_SIZE > decoded.length) return '';
	const ptr = decoded.readUInt32LE(off);
	return nameAt(decoded, jsChunk, ptr);
}

/**
 * 按 rid 汇总一台机体信息（只读）。
 * 我方判据 = (+0x59===0) && !(+0x04 & 0x04)。
 */
function describeUnit(decoded, chunks, rid) {
	const rec = robotRecord(decoded, chunks.robot, rid);
	const flag = rec[0x04];
	const ef = rec[0x59];
	const isOur = ef === 0 && !(flag & 0x04);
	const wpn = wpn1rRecord(decoded, chunks.wpn1r, rid);
	return {
		rid,
		baseName: nameAt(decoded, chunks.jstring, rec.readUInt32LE(0x08)),
		formalName: nameAt(decoded, chunks.jstring, rec.readUInt32LE(0x0c)),
		debugName: debugName(decoded, chunks.rdebug, chunks.jstring, rid),
		flag: '0x' + flag.toString(16).padStart(2, '0'),
		ef,
		isOur,
		hp: rec.readUInt32LE(0x1c),
		en: rec.readUInt16LE(0x22),
		armor: rec.readUInt16LE(0x28),
		move: rec[0x44],
		chipSlots: rec[0x47],
		workId: rec[0x58],
		strength: rec[0x5c],
		weaponCount: wpn ? wpn.readUInt32LE(0x04) : 0,
		weaponStart: wpn ? wpn.readUInt32LE(0x08) : 0
	};
}

/** 把一台机体的信息格式化成多行文本 */
function formatUnit(u, unusedSet) {
	const kind = u.isOur
		? (unusedSet && unusedSet.has(u.rid) ? '我方空槽（可克隆目标）' : '我方可入库配置')
		: '敌方配置（可克隆源）';
	return [
		`ID ${u.rid}  [${kind}]`,
		`  正式名 : ${u.formalName}${u.formalName !== u.baseName ? '（基础名 ' + u.baseName + '）' : ''}`,
		`  调试名 : ${u.debugName || '(无)'}`,
		`  判据   : +0x04=${u.flag}  +0x59=${u.ef}  +0x5c=${u.strength}`,
		`  能力   : HP=${u.hp}  EN=${u.en}  装甲=${u.armor}  移动=${u.move}  芯片格=${u.chipSlots}  作品=${u.workId}`,
		`  武器   : ${u.weaponCount} 条，起始序号 ${u.weaponStart}`
	].join('\n');
}

/** 列出两条记录中不同的字节偏移 */
function diffOffsets(a, b) {
	const out = [];
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		if (a[i] !== b[i]) out.push('+0x' + i.toString(16).padStart(2, '0'));
	}
	return out;
}

/** 从 unusedUnitList.json 读空槽 ID 集合 */
function unusedSet() {
	try {
		const list = JSON.parse(fs.readFileSync(UNUSED_LIST_PATH, 'utf8'));
		return new Set(list.map((x) => Number(x.value)));
	} catch {
		return new Set();
	}
}

/**
 * 查询模式（--find / --list）：只读 decoded，打印结果后抛 STOP_TOKEN 中止写盘。
 * @returns {string} 要打印到 stdout 的文本
 */
function queryMutate(decoded, { findChunk }, args, set) {
	const chunks = {
		robot: findChunk(decoded, 'robot'),
		jstring: findChunk(decoded, 'j-string'),
		wpn1r: findChunk(decoded, 'wpn-1r'),
		rdebug: findChunk(decoded, 'r-debug')
	};

	if (args.list !== undefined) {
		// 列出全部空槽（带调试名，解决 label 全是 ？？？ 的问题）
		const total = Math.floor(chunks.robot.length / ROBOT_SIZE);
		const lines = ['可克隆目标 —— 72 个我方空槽（ID / 正式名 / 调试名 / 武器）：'];
		for (const rid of [...set].sort((a, b) => a - b)) {
			if (rid >= total) continue;
			const u = describeUnit(decoded, chunks, rid);
			lines.push(`  ${String(rid).padStart(4)}  ${u.formalName.padEnd(8)}  ${u.debugName.padEnd(22)}  武器 ${u.weaponCount}`);
		}
		return lines.join('\n');
	}

	// --find <rid>
	const rid = Number(args.find);
	if (!Number.isInteger(rid)) throw new Error('--find 需要整数 rid');
	return formatUnit(describeUnit(decoded, chunks, rid), set);
}

/** 克隆模式：在 mutate 里校验 + 展示两台机 + 拷贝 + 回改 */
function cloneMutate(decoded, { findChunk }, args, set) {
	const chunks = {
		robot: findChunk(decoded, 'robot'),
		jstring: findChunk(decoded, 'j-string'),
		wpn1r: findChunk(decoded, 'wpn-1r'),
		rdebug: findChunk(decoded, 'r-debug')
	};
	const src = Number(args.src);
	const dst = Number(args.dst);
	const apply = args.apply === true || args.apply === 'true';

	if (!Number.isInteger(src) || !Number.isInteger(dst)) throw new Error('--src / --dst 必须是整数 robot ID');
	if (src === dst) throw new Error('源敌机与目标空槽不能是同一个 rid');

	const srcUnit = describeUnit(decoded, chunks, src);
	const dstUnit = describeUnit(decoded, chunks, dst);

	// 合法性校验：源必须是敌方配置，目标必须在空槽清单且仍是空槽
	if (srcUnit.isOur) throw new Error(`源 rid ${src}（${srcUnit.formalName}）是我方配置，不是敌机；克隆源必须是 +0x59=1 的敌机`);
	if (!set.has(dst)) throw new Error(`目标 rid ${dst} 不在 72 空槽清单（unusedUnitList.json）里，禁止覆盖具名有效机体`);
	if (!dstUnit.isOur || dstUnit.formalName !== '？？？') {
		throw new Error(`目标 rid ${dst}（${dstUnit.formalName} / ${dstUnit.debugName}）已不是空槽，拒绝覆盖`);
	}

	const srcRec = robotRecord(decoded, chunks.robot, src);
	const dstRec = robotRecord(decoded, chunks.robot, dst);
	const srcWpn = wpn1rRecord(decoded, chunks.wpn1r, src);
	const dstWpn = wpn1rRecord(decoded, chunks.wpn1r, dst);
	if (!srcWpn || !dstWpn) throw new Error('源或目标的 wpn-1r 记录缺失');

	const before = Buffer.from(dstRec);
	const beforeWpn = Buffer.from(dstWpn);

	// 整块拷贝：robot 96B + wpn-1r 12B
	srcRec.copy(decoded, chunks.robot.dataOffset + dst * ROBOT_SIZE);
	srcWpn.copy(decoded, chunks.wpn1r.dataOffset + dst * WPN1R_SIZE);

	// 回改 4 处（空槽原值恰好就是目标值，改完与空槽一致，所以 diff 里不出现这几处）
	// +0x3A 是记录的自引用 ID（全表 1049 条都等于自己的下标），不改会让游戏按自 ID 指向源机
	dstRec.writeUInt16LE(dst, 0x3a); // 自引用 ID = 目标空槽 ID
	dstRec[0x04] = 0x10; // 我方识别位，清敌方 0x04
	dstRec[0x59] = 0x00; // 我方可入库判据
	dstRec[0x5c] = 0x01; // 强度档位回我方

	// r-debug 第 1 个 u32 是按 ID 镜像 robot +0x10 的形态指针（原版 1049 条全部相等），
	// 拷了 robot 就必须同步这里；第 2 个 u32 是调试名指针，保留空槽原值。
	const dbgOff = chunks.rdebug.dataOffset + dst * RDEBUG_SIZE;
	if (dbgOff + RDEBUG_SIZE > chunks.rdebug.dataOffset + chunks.rdebug.length) {
		throw new Error(`r-debug 表缺少机体 ${dst} 的条目`);
	}
	decoded.writeUInt32LE(dstRec.readUInt32LE(0x10), dbgOff);

	// ridwpidx / ridividx：按机体 ID 索引的两张同源映射表（8B × 1049，互不重复），
	// 属于「除目标 ID 外的机体数据」，整条跟着源机走
	for (const name of ['ridwpidx', 'ridividx']) {
		const t = findChunk(decoded, name);
		const dOff = t.dataOffset + dst * 8;
		if (dOff + 8 > t.dataOffset + t.length) throw new Error(`${name} 表缺少机体 ${dst} 的条目`);
		decoded.copy(decoded, dOff, t.dataOffset + src * 8, t.dataOffset + src * 8 + 8);
	}

	const out = [
		'按 ID 找到的两台机：',
		'  源（敌机）: ' + formatUnit(srcUnit, set).replace(/\n/g, '\n              '),
		'  目标（空槽）: ' + formatUnit(dstUnit, set).replace(/\n/g, '\n                '),
		'',
		'克隆结果：',
		`  robot 改动字节 : ${diffOffsets(before, dstRec).join(' ') || '(无)'}`,
		`  wpn-1r 改动字节: ${diffOffsets(beforeWpn, dstWpn).join(' ') || '(无)'}`,
		`  回改           : +0x3A=${dst}, +0x04=0x10, +0x59=0, +0x5c=1`,
		`  目标新武器     : ${dstWpn.readUInt32LE(0x04)} 条，起始 ${dstWpn.readUInt32LE(0x08)}（共享源机 weapon 段）`
	].join('\n');

	if (!apply) throw new Error(STOP_TOKEN + '\n' + out);
	return `克隆 rid ${src} → rid ${dst}`;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const filePath = args.file;
	if (!filePath || !fs.existsSync(filePath)) throw new Error(`缺少 RPW_DATA.CPK：--file "${filePath || ''}" 不存在`);
	const set = unusedSet();
	const isQuery = args.find !== undefined || args.list !== undefined;

	LAST_OUTPUT = '';
	writeRpwData({
		filePath,
		label: isQuery ? 'z3_unit_find' : 'z3_unit_clone',
		mutate: (decoded, ctx) => {
			if (isQuery) throw new Error(STOP_TOKEN + '\n' + queryMutate(decoded, ctx, args, set));
			LAST_OUTPUT = cloneMutate(decoded, ctx, args, set);
			return LAST_OUTPUT;
		}
	});

	// 查询模式永远在 mutate 里抛 STOP_TOKEN 中止，走不到这里。
	if (LAST_OUTPUT) {
		console.log('[apply] 已写盘：' + LAST_OUTPUT);
		console.log('下一步：给 unitList.json 补一行，再重新加载验证。');
	}
}

try {
	main();
} catch (e) {
	const msg = e && e.message ? e.message : String(e);
	if (msg.startsWith(STOP_TOKEN)) {
		console.log(msg.slice(STOP_TOKEN.length));
		process.exit(0);
	}
	console.error('[z3_unit_clone] 失败：' + msg);
	process.exit(1);
}
