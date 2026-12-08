---
name: z3-tengoku-robot-find
description: 在 RPW_DATA.CPK 中精准定位机体（robot）记录。支持按 robot ID 精准查找、按机体名称模糊搜索，输出阵营、机体代码、机体大类、登場作品（换乘分组）、HP/移动/武装ID 等地址格式。Use when the user asks 找机体/查机体/robot ID/机体名搜索/换乘/阵营/机体代码 for 第3次超级机器人大战Z 天狱篇. 不要用于查询武器完整属性——那是 z3-tengoku-robot-weapons。
---

# Z3 Tengoku — 精准找机体

本 skill 说明如何从 `RPW_DATA.CPK` 的 `robot` 表里按 **ID 精准**或**名称模糊**定位一台机体，并读出阵营、机体代码、机体大类、登場作品（换乘分组）等字段。所有脚本仅依赖 Node 内置模块（`fs` + `child_process` 调系统 `iconv` 做 SJIS→UTF8），无第三方依赖。

---

## 1. 目标文件与解压

- 目标文件：`../原始文件/RPW_DATA.CPK`（相对本 skill 目录，即 `custom/z3 Tengoku/原始文件/RPW_DATA.CPK`）。
- 该 CPK 是**明文 CPK**（无 EDAT 加密），内含单个 CRILAYLA 压缩条目，解压后是 `<mt>` 容器，明文 **569,380 字节**。
- 解压函数复用 [`../readRpwData.js`](file:///Users/Azrael/Documents/work/project/openStaticEditor/custom/z3%20Tengoku/readRpwData.js) 里的 `decompressCrilayla(file)`（算法：16 字节头后是反向 bit 流，1bit=匹配/0bit=字面量）。脚本模板中已内联一份，可直接跑。

---

## 2. chunk 定位公式（重要）

```
chunk 数据起点 = data.indexOf(chunkName) + 16
```

- **不要带尾零 `\0`**：`indexOf('robot\0')` 对部分 chunk 会返回 -1（已踩坑），一律用 `indexOf('robot') + 16`。
- 字节序：CPK 头部/UTF 表是大端；**解压后 00000.bin 的记录全是小端**（`readUInt32LE` / `readUInt16LE`）。

本 skill 用到的 chunk 起点（已实跑验证）：

| chunk | 数据起点 | 记录步长 | 记录数 | 用途 |
|---|---|---|---|---|
| `j-string` | `0x3C` | — | — | 全部 SJIS 字符串池，名称指针指向这里 |
| `robot` | `0x38E00` | 96 B | 1049 | 机体参数表 |

> 起点是 `data.indexOf(name) + 16` 的结果，不是硬编码；脚本里用公式算，避免不同版本 CPK 偏移变化。

---

## 3. robot 记录关键字段（地址格式）

每条 96 字节，小端。下表是本 skill 关心的字段：

| 偏移 | 类型 | 含义 | 说明 |
|---|---|---|---|
| +0 | u32LE | 机体类型标识 / 分组 | 分组用，值较大不必逐字解读 |
| **+4** | u8 | **阵营位掩码** | `04`=敵 / `08`=第三方 / `10`=我（味方）；可叠加，如 `0x18`=我+戦艦 |
| **+8** | u32LE | **名称指针** | j-string 内偏移，解码即机体显示名 |
| **+16** | u32LE | **武装ID** | = `wpn-1r` 表首字段；查武器时用它定位（见 z3-tengoku-robot-weapons） |
| +28 | u16LE | 最大 HP | |
| +32 | u16LE | 移动力（原始值） | |
| +34 | u16LE | 运动性 | |
| +36 | u16LE | 照准值 | |
| **+50** | u16LE | **机体代码** | |
| +58 | u16LE | 机体 ID | 恒等于记录序号（0-based） |
| **+70** | u8 | **机体体型/分类** | `0`=小型/AT(ボトムズ等), `1`=小型·飞行/非人型, `2`=标准人型(占 940 台), `3`=大型/战舰/合体(マクロスクォーター・超銀河ダイグレン・グレンラガン等) |
| **+80** | u8 | **换乘组编号** | `0`=不可换；`3`=UC/Z系、`5`=W系、`9`=真盖塔系、`10`=マクロスF系、`13`=フルメタ系、`14`=OO系。同值可互换（见 §5）。⚠ 是"每条记录"属性，同一机体不同版本可不同 |
| **+88** | u8 | **登場作品 ID** | 换乘主分组。**偏移 `+88`（0x58）处存 1 字节作品 ID 值**；同作品 = 该处作品 ID 值相同。61 个作品值，分组清晰（Z=7、逆襲のシャア=8、W=9、OO=13、エヴァ=50…）。⚠ 作品 ID=55 是特殊「図鑑/複製」组（104 个跨作品机体名），非真实作品 |
| **+89** | u8 | **敌我标志** | 我方(`+4 & 0x10`)=`0`，敌方/第三方=`1`。实测我方 413 台全部 `+89=0`。**与换乘无关**；`+88~+89` 不是"作品+换乘组"的 u16（u16 值只是敌我标志拼接的巧合） |
| +91 | u8 | （武装ID低字节镜像） | **不是作品字段**：1049/1049 条与 +16(武装ID) 低字节完全相同，无独立含义 |
| +92 | u8 | 敵方配置/出撃分组 | 默认 `1`（208 个杂糅机体名）；其余值为敵方/关卡出撃编组。**与换乘无关** |

> 记录序号就是机体 ID：`robot[id] = data.subarray(ROBOT + id*96, ROBOT + (id+1)*96)`。1049 条全部满足 `id == +58`，无空名条目。

---

## 4. 两种查找方式

### 4.1 按 ID 精准查找

直接定位记录，再解码名称：

```js
const rec = data.subarray(ROBOT + id * 96, ROBOT + (id + 1) * 96);
const name = decodeName(rec.readUInt32LE(8));  // +8 名称指针
```

### 4.2 按名称模糊搜索

两种方案：

- **方案 A（快速，793 条·我方为主）**：直接读 [`../unitList.json`](file:///Users/Azrael/Documents/work/project/openStaticEditor/custom/z3%20Tengoku/unitList.json)，每条 `{label, value, hp, isBoss}`，`label.includes(keyword)` 匹配，`value` 即 robot ID。**但 unitList.json 不含阵营**（阵营必须从 robot record +4 读），且只覆盖 793 条（敌方/部分机体不在内）。
- **方案 B（全量 1049 条·含敌方）**：遍历 robot 表，每条取 +8 名称指针解码后 `includes` 匹配。准确但需要逐条 iconv 解码（约 1049 次子进程调用，可接受）。

名称解码统一用系统 `iconv`（Node 无内置 SJIS 解码器）：

```js
function decodeName(ptr) {
  const start = JSTR + ptr;
  let end = data.indexOf(0, start);      // j-string 字符串以 0x00 结尾
  if (end < 0) end = start + 64;
  const buf = data.subarray(start, end);
  return execFileSync('iconv', ['-c', '-f', 'SHIFT_JIS', '-t', 'UTF-8'], { input: buf }).toString('utf8');
}
```

---

## 5. 换乘组（= 偏移 +80 处的组编号）

> **记号约定**：`+80` 指 robot 记录偏移 `0x50` 的那 1 个字节（**地址**）；`+80=N` 表示"该偏移处的换乘组编号值 = N"，**不是"值 80"**。

**✅ 换乘地址已定位**：`robotStart(0x38E00) + id×96 + 80`，1 字节，值 = 换乘组编号。同组值可互相换乘，`0` = 不可换。

| +80 值 | 换乘组 | 代表机体 |
|---|---|---|
| **0** | 不可换（无换乘组） | ユニコーン、ストライクフリーダム、？？？ |
| 3 | UC / Z 高达系 | νガンダム、サザビー、バンシィ(我方版)、Ｚガンダム |
| 5 | W 高达系 | ウイングガンダムゼロ、デスサイズヘル |
| 9 | 真盖塔系 | 真ゲッター１/２/３ |
| 10 | マクロスF 系 | VF-25F メサイア、YF-29 |
| 13 | フルメタル・パニック 系 | ARX-7 アーバレスト、レーバテイン |
| 14 | OO 高达系 | ダブルオーライザー、クアンタ |

**关键：`+80` 是"每条记录"的属性，同一机体的不同版本/形态可以不同！**
- バンシィ：敌方版 #278-283 `+80=0`（不可换），**我方版 #284-287 `+80=3`（UC 组，可换）**
- 真ゲッター：初始版 #473-475 `+80=0`，正式版 #476-481 `+80=9`
- ユニコーン：#264-277 全部 `+80=0`

**实测对照（全部吻合）**：

| 机体 | +80 | 组 | 实测 |
|---|---|---|---|
| ユニコーン | 0 | 不可 | 不出现 ✓ |
| ストライクフリーダム | 0 | 不可 | 不出现 ✓ |
| νガンダム / サザビー | 3 | UC | 复数机师，可换 ✓ |
| バンシィ(我方版) | 3 | UC | 可换 ✓ |
| ウイングガンダムゼロ | 5 | W | 同系可换 ✓ |
| ダブルオーライザー | 14 | OO | 出现在列表但置灰 ✓ |

**"置灰"解释**：`+80≠0` 的机体都进换乘列表候选；能否真正选中还看当前驾驶员的所属组是否匹配（驾驶员侧，不在 robot 表）。OO `+80=14` 进列表，但当前驾驶员不在 OO 组 → 置灰。

**改法**：把 `+80` 改成目标组号即可并入该组。例如让 ユニコーン 可换：`+80` 从 0 改成 3（并进 UC 组）。

**已推翻的旧表述**：
- ❌ 「换乘组 = +88 作品 ID 组内机体名数」——`+88` 只是作品，真正的组号是 `+80`；两者不等价（如 バンシィ 我方 +88=17 但 +80=3）。
- ❌ 「+91 是登場作品」——+91 是武装ID低字节镜像（1049/1049 与 +16 相同）。
- ❌ 「+19 是换乘组」——+19 是武装ID高字节（资源分段）。
- ❌ 「+92 是换乘组」——+92 是敵方出撃编组。

---

## 6. 可运行脚本模板

保存为任意路径（如 `/tmp/z3_find_robot.js`），`node z3_find_robot.js --id=155` 或 `node z3_find_robot.js --name=ガンダム`：

```js
'use strict';
// Z3 Tengoku 精准找机体：--id=N 精准 / --name=关键词 模糊（全量1049条）
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const CPK = process.env.RPW_CPK || '/Users/Azrael/Documents/work/project/openStaticEditor/custom/z3 Tengoku/原始文件/RPW_DATA.CPK';
const ROBOT_STEP = 96, ROBOT_COUNT = 1049;

/* ---- CRILAYLA 解压（从 readRpwData.js 内联） ---- */
function decompressCrilayla(file) {
  const magic = file.indexOf('CRILAYLA');
  if (magic < 0) throw new Error('找不到 CRILAYLA 压缩块');
  const block = file.subarray(magic);
  const usize = block.readUInt32LE(8), hoff = block.readUInt32LE(12);
  const out = Buffer.alloc(usize + 0x100);
  block.copy(out, 0, hoff + 0x10, hoff + 0x10 + 0x100);
  let pos = block.length - 0x100 - 1, pool = 0, left = 0;
  const bits = (k) => {
    let v = 0, got = 0;
    while (got < k) {
      if (left === 0) { pool = pos >= 0 ? block[pos] : 0; left = 8; pos--; }
      const take = Math.min(left, k - got);
      v = (v << take) | ((pool >>> (left - take)) & ((1 << take) - 1));
      left -= take; got += take;
    }
    return v;
  };
  const end = 0x100 + usize - 1; let done = 0;
  while (done < usize) {
    if (bits(1)) {
      let ref = end - done + bits(13) + 3, len = 3, full = true;
      for (const w of [2, 3, 5, 8]) { const t = bits(w); len += t; if (t !== (1 << w) - 1) { full = false; break; } }
      if (full) { for (;;) { const t = bits(8); len += t; if (t !== 255) break; } }
      for (let i = 0; i < len && done < usize; i++) { out[end - done] = out[ref]; ref--; done++; }
    } else { out[end - done] = bits(8); done++; }
  }
  return out;
}

/* ---- SJIS 解码 ---- */
let JSTR = 0;
function decodeName(ptr) {
  const start = JSTR + ptr;
  let end = data.indexOf(0, start);
  if (end < 0 || end - start > 128) end = start + 64;
  return execFileSync('iconv', ['-c', '-f', 'SHIFT_JIS', '-t', 'UTF-8'], { input: data.subarray(start, end) }).toString('utf8');
}

/* ---- 阵营解码 ---- */
function factionName(b) {
  const parts = [];
  if (b & 0x10) parts.push('我方');
  if (b & 0x08) parts.push('第三方');
  if (b & 0x04) parts.push('敌方');
  return parts.join('+') || `未知(0x${b.toString(16)})`;
}
const CATEGORY = ['小型/AT', '小型·飞行/非人型', '标准人型', '大型/战舰/合体'];

function dumpRobot(id) {
  const r = data.subarray(ROBOT + id * ROBOT_STEP, ROBOT + (id + 1) * ROBOT_STEP);
  return {
    id,
    name: decodeName(r.readUInt32LE(8)),
    faction: factionName(r[4]),
    factionRaw: '0x' + r[4].toString(16),
    code: r.readUInt16LE(50),
    category: CATEGORY[r[70]] ?? String(r[70]),
    work: r[88],  // 登場作品ID（换乘分组）；不要用 +91，那是武装ID低字节镜像
    hp: r.readUInt16LE(28),
    move: r.readUInt16LE(32),
    armedId: r.readUInt32LE(16),
  };
}

/* ---- 主流程 ---- */
const data = decompressCrilayla(fs.readFileSync(CPK));
JSTR = data.indexOf('j-string') + 16;
const ROBOT = data.indexOf('robot') + 16;

const args = process.argv.slice(2).reduce((m, a) => {
  const [k, v] = a.replace(/^--/, '').split('='); m[k] = v; return m;
}, {});

if (args.id != null) {
  const id = parseInt(args.id, 10);
  if (id < 0 || id >= ROBOT_COUNT) { console.error('id 超出范围 0..1048'); process.exit(1); }
  console.log(JSON.stringify(dumpRobot(id), null, 2));
} else if (args.name != null) {
  const kw = args.name;
  const hits = [];
  for (let id = 0; id < ROBOT_COUNT; id++) {
    const r = data.subarray(ROBOT + id * ROBOT_STEP, ROBOT + (id + 1) * ROBOT_STEP);
    const name = decodeName(r.readUInt32LE(8));
    if (name.includes(kw)) hits.push(dumpRobot(id));
  }
  console.log(`命中 ${hits.length} 条：`);
  for (const h of hits) console.log(`  id=${h.id}  ${h.name}  [${h.faction}]  作品=${h.work} 大类=${h.category} HP=${h.hp}`);
} else {
  console.error('用法: --id=N  或  --name=关键词');
  process.exit(1);
}
```

环境变量 `RPW_CPK` 可覆盖 CPK 路径（指向用户机器上的游戏目录副本）。

---

## 7. 已知限制 / 未确认项

| 项 | 说明 |
|---|---|
| **换乘无专用字段** | robot record 无「换乘类型」位，用 **+88 登場作品** + **+70 机体体型** 推断（见 §5）；+91 是武装ID镜像、+92 是敵方配置组，均非换乘字段 |
| **unitList.json 不含阵营** | 快速搜索拿到 ID 后，阵营仍需回 robot 表 +4 读取 |
| **同名多 ID** | 如多台 `サーペント` 在表里是独立记录（不同 HP），名称相同只能靠 ID/HP 区分 |
| **名称解码依赖 iconv** | 需系统装有 `iconv`（macOS/Linux 自带）；Windows 需另装或用 PowerShell 解码 |
| **+32 移动力原始值** | 表里存的是原始值（如 νガンダム=170），游戏显示值可能经过换算，仅作参考 |
