/**
 * RPW_DATA.CPK 解包工具
 *
 * 当前实现：直接定位并解压 CRILAYLA 块，输出 00000.bin
 *
 * CPK 结构（本文件）：
 *   0x0000-0x0970: CPK 头（@UTF 表，包含 TOC 信息）
 *   0x0970-0x3037c: 单个 CRILAYLA 压缩块（解压后 569124 字节 = 00000.bin）
 *
 * 注意：本 CPK 只包含一个文件（00000.bin），所以无需完整解析 @UTF/TOC。
 * 如需支持多文件 CPK，需实现完整的 @UTF 解析器。
 */

const fs = require('fs');
const path = require('path');

/**
 * CRILAYLA 解压算法
 * 从 readRpwData.js 复用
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

// 主逻辑
const cpkPath = process.argv[2] || path.join(__dirname, '原始文件', 'RPW_DATA.CPK');

if (!fs.existsSync(cpkPath)) {
	console.error(`文件不存在: ${cpkPath}`);
	process.exit(1);
}

console.log(`解包: ${cpkPath}`);
const buf = fs.readFileSync(cpkPath);

// 验证 CPK 魔数
if (buf.toString('ascii', 0, 4) !== 'CPK ') {
	console.error('不是有效的 CPK 文件（魔数不匹配）');
	process.exit(1);
}

console.log(`CPK 文件大小: ${buf.length} 字节 (0x${buf.length.toString(16)})`);

// 查找 CRILAYLA 块
const crilaylaOffset = buf.indexOf('CRILAYLA');
if (crilaylaOffset < 0) {
	console.error('找不到 CRILAYLA 压缩块');
	process.exit(1);
}

console.log(`CRILAYLA 块位置: 0x${crilaylaOffset.toString(16)}`);

// 解压
console.log('解压中...');
const decompressed = decompressCrilayla(buf);
console.log(`解压后大小: ${decompressed.length} 字节 (0x${decompressed.length.toString(16)})`);

// 保存
const outputDir = path.join(path.dirname(cpkPath), 'unpacked');
if (!fs.existsSync(outputDir)) {
	fs.mkdirSync(outputDir, { recursive: true });
}

const outputPath = path.join(outputDir, '00000.bin');
fs.writeFileSync(outputPath, decompressed);

console.log(`\n✓ 解包完成: ${outputPath}`);

// 验证内容
console.log('\n=== 内容验证 ===');
const mtPos = decompressed.indexOf('<mt>');
if (mtPos >= 0) {
	console.log(`<mt> 容器位置: 0x${mtPos.toString(16)}`);
}

const robotPos = decompressed.indexOf('robot\0');
if (robotPos >= 0) {
	console.log(`robot 表位置: 0x${robotPos.toString(16)}`);
	console.log(`robot 数据区起始: 0x${(robotPos + 16).toString(16)}`);
}

const boostPos = decompressed.indexOf('boost-p\0');
if (boostPos >= 0) {
	console.log(`boost-p 零件表位置: 0x${boostPos.toString(16)}`);
}
