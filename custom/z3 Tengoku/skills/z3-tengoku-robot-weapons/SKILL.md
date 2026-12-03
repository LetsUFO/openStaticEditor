---
name: z3-tengoku-robot-weapons
description: 查询 RPW_DATA.CPK 中某机体（robot ID）对应的全部武器完整属性：名称、種別、攻击力、命中、CT、射程、残弹、消费EN、必要气力、地形适应，以及地图炮（MAP）范围类型/大小、武器特效组、移动可用性判断。Use when the user asks 武器属性/武器列表/攻击力/地图炮/MAP/移动可用/P属性/残弹/地形适应 for 第3次超级机器人大战Z 天狱篇. 不要用于按名称/ID找机体——那是 z3-tengoku-robot-find。
---

# Z3 Tengoku — 机体对应武器完整属性

本 skill 说明如何从 `RPW_DATA.CPK` 里查出**一台机体的全部武器**，并逐把读出完整战斗属性（含地图炮 MAP 范围参数与移动可用性判断）。仅依赖 Node 内置模块（`fs` + `child_process` 调系统 `iconv`）。

---

## 1. 查询链路（机体 → 武器）

```
robot[id] 记录 +16 (u32LE 武装ID)
        │
        ▼  在 wpn-1r 表里找首字段 == 武装ID 的那条
wpn-1r 记录 = ( 武装ID u32LE, 武器数量 count u32LE, 起始号 start u32LE )
        │
        ▼  start 是 1-based，第 1 把武器在 weapon[start-1]
weapon[start-1], weapon[start], ..., weapon[start-1+count-1]   ← 该机体全部武器
```

要点：
- `wpn-1r` 每条 **12 字节**，按 robot ID 顺序排列（第 `id` 条通常就对应 `robot[id]`，但稳妥起见仍按武装ID匹配）。
- `start` 是 **1-based**，所以数组下标要 `-1`。
- **每个 robot 记录有独立的武装ID 和武器段（1:1，实测 1049 条武装ID 无重复）**。同名机体（如 νガンダム 有 7 条 149–155）是**不同形态/关卡版本**，每条各有独立武装ID 和武器配置，**不存在共享武器段**。

---

## 2. chunk 定位

公式：`data.indexOf(chunkName) + 16`（**不带尾零 `\0`**，带 `\0` 对部分 chunk 返回 -1）。记录全小端。

| chunk | 数据起点 | 记录步长 | 记录数 | 用途 |
|---|---|---|---|---|
| `j-string` | `0x3C` | — | — | 名称字符串池（SJIS） |
| `robot` | `0x38E00` | 96 B | 1049 | 取 +16 武装ID |
| `weapon` | `0x51798` | **52 B** | 2812 | 武器属性表 |
| `wpn-1r` | `0x75300` | 12 B | 1049 | 机体→武器索引 |

> 起点用公式算，不硬编码；已实跑验证 `0x3C / 0x38E00 / 0x51798 / 0x75300`。

---

## 3. weapon 记录完整字段（52 字节，小端）

已用 νガンダム（robot #155，7 把武器）与攻略 rz3t0140 逐字节核对确认。

| 偏移 | 类型 | 含义 | 备注 |
|---|---|---|---|
| +0 | u32LE | 武器在所属机体列表中的序号 | 0-based |
| +4 | u32LE | 武器动画/模型 ID | 动画资源分组，非战斗属性 |
| +8..+11 | — | 全 0 | 保留 |
| +12 | u32LE | **名称指针** | j-string 内偏移 |
| +16 | u32LE | 名称指针2 | 同 +12（冗余） |
| **+20** | u16LE | **攻击力** | ⚠ 参考 3DM 文档标在 +16，整体偏 4 字节，以本表为准 |
| +22 | u16LE | 命中 | |
| +24 | u16LE | CT（必杀率） | |
| +26 | u16LE | 武器全局图鉴编号 | 全表递增 |
| +28 | u8 | 必要特殊能力 ID | 1=ニュータイプ 等 |
| +29 | u8 | 必要特殊能力等级 | |
| +30 | u8 | 标志位 | 1=需要技能（全表 43 把） |
| +31 | u8 | 武器特殊効果位掩码 sp | 值域 0x0~0x9 |
| +32 | u8 | 武器序号 | == +0 低字节（冗余，⚠ 非武器種類） |
| **+33** | u8 | **武器種別 wtype** | 0=格闘, 1=射撃, 2=特殊·合体·援护 |
| +34 | u8 | 射程1（最小） | |
| +35 | u8 | 射程2（最大） | |
| +36 | u8 | 残弹 | 0=无残弹限制 |
| +37 | u8 | 消费 EN | |
| +38 | u8 | 必要气力 | |
| +39 | u8 | 改造类型 | 2=通常改造, 3=MAP/特殊武器 |
| +40 | u8 | 地形适应·空 | 0=S,1=A,2=B,3=C,4=D |
| +41 | u8 | 地形适应·陆 | 同上 |
| +42 | u8 | 地形适应·海 | 同上 |
| +43 | u8 | 地形适应·宇 | 同上 |
| **+44** | u8 | **MAP 范围形状类型** | 0=非MAP；1/2/4=不同形状（4 最常见，见 §4） |
| +45 | u8 | MAP 范围大小参数1 | |
| +46 | u8 | MAP 附加参数 | |
| +47 | u8 | 0 或 1（少数为1） | |
| +48 | u8 | MAP 范围大小参数2 | 通常 == +45 |
| **+49** | u8 | **武器特效组 ID** | 攻击演出/特效分组。多数机体（约 945/1049）的实武器此值相同，但有例外：`ダミー` 占位空槽（攻撃 0）恒为 56，部分机体首把武器取值不同。**与 MAP 无关**（MAP 看 +44）。 |
| +50..+51 | — | 全 0 | 保留 |

---

## 4. 移动可用 / MAP / P 属性判断（重点）

用户最关心的「这把武器移动后能不能打 / 是不是地图炮」判断规则：

| 判断 | 依据 | 结论 |
|---|---|---|
| **是不是 MAP（地图炮）** | **`+44 ≠ 0`** | 全量统计 2812 把中有 **185 把 +44≠0**，全部是 MAP/全体兵器（メガ粒子砲一斉射、大型ミサイル、月光蝶、ブラックホール、VXクラスター等）。比 +39 改造类型更可靠。 |
| **移动后能否攻击** | MAP → 不可；非MAP → 可 | MAP 武器（+44≠0）**移动后不可攻击**（机战传统规则）；普通武器（+44=0）默认**移动后可攻击**。 |
| **P 属性（移动可用标记）** | **52 字节内无固定位** | P 是**气力触发的派生属性**，由运行时逻辑判定（如 νガンダム オールレンジ・アタック基础属性 –，気力130 触发 P）。静态表里没有 P/ALL/Assi 的固定标志位。 |
| **ALL / Assi 属性** | 未定位 | 已排查 `ridwpidx`/`ridividx`/`pidividx`/`pidnmidx` 等关联表，均非属性位；可能在 weapon 之外的运行时关联表。 |

**数据级移动可用规则**（可直接程序化）：
```
可移动攻击 = (weapon[44] === 0)
```

**MAP 范围形状（+44）值域分布**（已统计）：`1` 出现 57 次、`2` 出现 24 次、`4` 出现 104 次。具体形状（十字/菱形/自由等）→数字的映射未最终确认，仅知 `4` 最常见。如需精确形状，对照攻略标注。

> 参考：`3DM 修改资料.md` 的 weapon 字段表**整体偏了 4 字节**（它把攻击力标在 +16，实际在 +20），并误把 +32 当作「武器種類（MAP/ALL/ASSI）」——实际 +32 是与 +0 重复的序号，真正的 MAP 标志在 **+44**。以本 skill 为准。

---

## 5. 名称解码

weapon +12 是名称指针（j-string 内偏移），SJIS 解码：

```js
function decodeName(ptr) {
  const start = JSTR + ptr;
  let end = data.indexOf(0, start);
  if (end < 0 || end - start > 128) end = start + 64;
  return execFileSync('iconv', ['-c', '-f', 'SHIFT_JIS', '-t', 'UTF-8'], { input: data.subarray(start, end) }).toString('utf8');
}
```

---

## 6. 可运行脚本模板

保存为 `/tmp/z3_robot_weapons.js`，`node z3_robot_weapons.js --robot-id=155` 输出该机体全部武器属性表；加 `--list-map` 列出全表所有 MAP 武器：

```js
'use strict';
// Z3 Tengoku 机体武器完整属性：--robot-id=N  或  --list-map
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const CPK = process.env.RPW_CPK || '/Users/Azrael/Documents/work/project/openStaticEditor/custom/z3 Tengoku/原始文件/RPW_DATA.CPK';
const ROBOT_STEP = 96, WEAPON_STEP = 52, WPN1R_STEP = 12;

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

/* ---- 常量映射 ---- */
const WTYPE = ['格闘', '射撃', '特殊/合体/援护'];
const TERRAIN = ['S', 'A', 'B', 'C', 'D'];

/* ---- 读一把武器的完整属性 ---- */
function readWeapon(idx) {
  const w = data.subarray(WEAPON + idx * WEAPON_STEP, WEAPON + (idx + 1) * WEAPON_STEP);
  const isMap = w[44] !== 0;
  return {
    idx,
    name: decodeName(w.readUInt32LE(12)),
    seqInUnit: w.readUInt32LE(0),
    wtype: WTYPE[w[33]] ?? String(w[33]),
    atk: w.readUInt16LE(20),
    hit: w.readUInt16LE(22),
    ct: w.readUInt16LE(24),
    range: `${w[34]}-${w[35]}`,
    ammo: w[36],
    en: w[37],
    will: w[38],
    terrain: [w[40], w[41], w[42], w[43]].map((v) => TERRAIN[v] ?? '?').join('/'),
    reqAbility: w[28] ? `${w[28]}Lv${w[29]}` : '-',
    sp: '0x' + w[31].toString(16),
    isMap,
    mapType: w[44],
    mapSize1: w[45],
    mapSize2: w[48],
    mapExtra: w[46],
    effectGroup: w[49],
    movableAttack: !isMap,   // 数据级规则：非MAP即可移动攻击
  };
}

/* ---- 主流程 ---- */
const data = decompressCrilayla(fs.readFileSync(CPK));
JSTR = data.indexOf('j-string') + 16;
const ROBOT = data.indexOf('robot') + 16;
const WEAPON = data.indexOf('weapon') + 16;
const WPN1R = data.indexOf('wpn-1r') + 16;

const args = process.argv.slice(2).reduce((m, a) => {
  const [k, v] = a.replace(/^--/, '').split('='); m[k] = v ?? true; return m;
}, {});

if (args['list-map']) {
  // 列出全表所有 MAP 武器（+44≠0）
  const rows = [];
  for (let i = 0; i < 2812; i++) {
    const w = data.subarray(WEAPON + i * WEAPON_STEP, WEAPON + (i + 1) * WEAPON_STEP);
    if (w[44] !== 0) {
      rows.push({ idx: i, name: decodeName(w.readUInt32LE(12)), type: w[44], size: `${w[45]}/${w[48]}`, atk: w.readUInt16LE(20) });
    }
  }
  console.log(`全表 MAP 武器共 ${rows.length} 把：`);
  for (const r of rows) console.log(`  idx=${r.idx}  ${r.name}  MAP形状=${r.type} 范围=${r.size} 攻=${r.atk}`);
} else if (args['robot-id'] != null) {
  const id = parseInt(args['robot-id'], 10);
  const r = data.subarray(ROBOT + id * ROBOT_STEP, ROBOT + (id + 1) * ROBOT_STEP);
  const armedId = r.readUInt32LE(16);
  const robotName = decodeName(r.readUInt32LE(8));

  // 查 wpn-1r：按武装ID 匹配首字段
  let count = 0, start = 0;
  for (let i = 0; i < 1049; i++) {
    const o = WPN1R + i * WPN1R_STEP;
    if (data.readUInt32LE(o) === armedId) { count = data.readUInt32LE(o + 4); start = data.readUInt32LE(o + 8); break; }
  }
  console.log(`机体 #${id} ${robotName}  武装ID=${armedId}  武器数=${count}  起始(1-based)=${start}`);
  console.log('─'.repeat(100));
  for (let k = 0; k < count; k++) {
    const wpn = readWeapon(start - 1 + k);  // start 1-based → 下标 -1
    console.log(
      `#${k} ${wpn.name}\n` +
      `    種別=${wpn.wtype} 攻=${wpn.atk} 命中=${wpn.hit} CT=${wpn.ct} 射程=${wpn.range} ` +
      `残弹=${wpn.ammo} EN=${wpn.en} 气力=${wpn.will} 地形(空陆海宇)=${wpn.terrain}\n` +
      `    必要能力=${wpn.reqAbility} sp=${wpn.sp} ` +
      `${wpn.isMap ? `【MAP 形状=${wpn.mapType} 范围=${wpn.mapSize1}/${wpn.mapSize2} 附加=${wpn.mapExtra}】移动不可攻击` : '可移动攻击'} ` +
      `特效组=${wpn.effectGroup} 全局idx=${wpn.idx}`
    );
  }
} else {
  console.error('用法: --robot-id=N  或  --list-map');
  process.exit(1);
}
```

环境变量 `RPW_CPK` 可覆盖 CPK 路径。

---

## 7. 输出示例（robot #155 νガンダム，节选）

```
机体 #155 νガンダム  武装ID=55576072  武器数=7  起始(1-based)=410
────────────────────────────────────────────────────────────────────────────
#0 フル・オールレンジ・アタック
    種別=射撃 攻=5100 命中=30 CT=40 射程=1-2 残弹=2 EN=0 气力=140 地形(空陆海宇)=B/A/C/A
    必要能力=- sp=0x0 可移动攻击 特效组=8 全局idx=409
#1 バルカン砲
    種別=射撃 攻=2400 命中=25 CT=10 射程=1-2 残弹=10 EN=0 气力=0 地形=A/A/A/A
    ...
```

（νガンダム 7 把武器全部 +44=0 → 均非 MAP，均可移动攻击；+49 全部 = 8 → 该机实武器同特效组，占位/例外情况见 §3。）

---

## 8. 已知限制 / 未确认项

| 项 | 说明 |
|---|---|
| **P/ALL/Assi 固定位未定位** | weapon 52 字节内无 P/ALL/Assi 标志位；P 是气力派生属性。数据级用「+44=0 即可移动攻击」近似。如需精确 ALL/Assi 判定，需进一步排查 `skill`/`brt-sp`/`brt-tb` 等未解析 chunk 或运行时关联表。 |
| **+44 形状映射未确认** | +44 值域 1/2/4 的具体几何形状（十字/菱形/自由等）未最终确认，仅统计了频次（4 最常见）。 |
| **参考文档偏移错误** | `第3次机战Z天狱篇-修改资料_3DM_2021-12-05.md` 的 weapon 表整体偏 4 字节，且误标 +32 为武器種類——以本 skill §3 为准。 |
| **名称解码依赖 iconv** | 需系统装有 `iconv`（macOS/Linux 自带）。 |
| **+5 高字节是动画分组** | weapon 记录第 5 字节（f4 高字节）值域 {0,1,2,3,8}，曾误判为属性标志，实际是动画资源分组，与战斗属性无关。 |
