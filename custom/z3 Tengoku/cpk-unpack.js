const fs = require('fs');
const path = require('path');

// 读取整个 CPK 文件
const buf = fs.readFileSync('RPW_DATA.CPK');

// 1. 验证魔数
if (buf.readUInt32BE(0) !== 0x43504B20) { // 'CPK '
  throw new Error('Not a CPK file');
}

// 2. 读取外层头（小端序）
// 具体字段偏移需根据你的文件确认，示例：
const fileSize = buf.readUInt32LE(0x08); // 示例偏移，需核对

// 3. 定位 CpkHeader（@UTF 表）在 0x10
// 解析 @UTF 表需要遵循 UTF 表格式（Big-Endian），
// 从中拿到 TOC 的偏移、大小、ContentOffset 等。
// 这里需要你根据样本填充 @UTF 解析逻辑。
// 可参考 Python 项目 PyCriCodecs 的 utf.py / cpk.py 的结构思路。

// 4. 解析 TOC（文件列表，Big-Endian）
// TOC 每行通常包含：文件名、文件偏移（相对 ContentOffset）、文件大小、提取大小。
// 遍历 TOC 行，用 buf.slice(ContentOffset + entry.offset, ...) 提取每个文件。

// 5. 保存解包出的文件
// 保持目录结构，用 fs.writeFileSync 写入磁盘。
console.log('Unpack logic needs field-level implementation based on your sample.');