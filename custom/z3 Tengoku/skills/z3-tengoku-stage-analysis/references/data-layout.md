# Z3 天狱篇 — 二进制布局与字段语义

所有偏移均为**已实机/实测验证**的定值（2026-12-08 复核）。除非另有说明，多字节整数为**小端 LE**；CPK 的 `@UTF` 表是**大端 BE**，是唯一例外。

文本编码统一为 **cp932 / Windows-31J**，不是 `shift_jis`。反例：`robot` ID 958 的名称字节含 `0x87`，Python `shift_jis` 会抛 `illegal multibyte sequence`，用 `cp932` 才能解出 `ＧＮ－ＸⅣ`。Lua 关卡脚本同理。

---

## 1. STGZ3OF2.SDAT（关卡脚本容器）

### 1.1 NPD / EDAT v4 头

| 偏移 | 字段 |
|---|---|
| `0x00` | magic `NPD\0`（若文件头是 `CPK ` 则已是明文，跳过解密） |
| `0x40` | `digest`（16 B，CBC 的 IV） |
| `0x60` | `devHash`（16 B） |
| `0x80` | `flags` (s32 BE)；`0x20` 位表示每块前置 0x20 元数据 |
| `0x84` | `blockSize` (u32 BE) |
| `0x88` | `fileSize` (u64 BE) |

常量（RPCS3 `key_vault.h`）：

```
SDAT_KEY   = 0d655ef8e674a98ab8505cfa7d012933
EDAT_KEY_1 = 4ca9c14b01c95309969bec68aa0bc081
```

逐块解密（`readSTGZ3OF2.SDAT.js` 的 `decryptEdat`）：

```
crypt_key  = SDAT_KEY XOR devHash[0..15]
metaOff(b) = 0x100 + b * (metaSecSize + blockSize)     metaSecSize = 0x20 (flags & 0x20)
dataOff(b) = metaOff(b) + 0x20
bKey       = devHash[0..11] + BE_s32(b)
keyFinal   = AES-128-ECB-Dec(EDAT_KEY_1, AES-128-ECB-Enc(crypt_key, bKey))
block[b]   = AES-128-CBC-Dec(keyFinal, IV=digest, enc[dataOff : dataOff+align16(plainLen)])
```

**回写现状**：只支持明文 CPK 覆盖，EDAT 重加密未实现，游戏能否加载明文 CPK 仍需实机验证。

### 1.2 CPK / @UTF 表

`@UTF` 表头（相对表起点，大端）：

| +0 | +4 | +8 | +12 | +16 | +20 | +24 | +26 | +28 |
|---|---|---|---|---|---|---|---|---|
| `@UTF` | tableSize | rowsOff | strOff | dataOff | nameOff | ncols u16 | stride u16 | nrows u32 |

- 三个 base 都要 `+8`：`strBase = 8+strOff`、`dataBase = 8+dataOff`、`rowsBase = 8+rowsOff`
- 列描述从 `+32` 起，每列 5 字节：`flag u8` + `nameOffset u32 BE`
- `flag & 0x0f` 为类型：`0/1`=1B，`2/3`=2B，`4/5`=4B，`6/7`=8B，`8`=float4，`9`=double8，`10`=string(4B 偏移)，`11`=data(8B：偏移+长度)
- `flag & 0x40` 表示该列**不存储**（常量列），解析行数据时跳过
- 条目表按 `stride==6`（L）与其余（H）分别收集后按 `ID` 排序
- `contentStart` = 头行里满足 `>= lastTableEnd && < 文件大小` 的最小整数值；`align = headerRow.Align || 16`

逐条目定位：

```
cursor = align(cursor, align)                    // 从 contentStart 起
comp   = plain[cursor : cursor + FileSize]
raw    = comp[0:8] == 'CRILAYLA' ? crilayla(comp) : comp
assert raw.length == ExtractSize                 // 876/876 已验证通过
cursor += FileSize
```

本作共 **876** 条目，其中 **873** 是 Lua 关卡脚本（Shift-JIS/cp932 文本）。

### 1.3 CRILAYLA

与 `readRpwData.js` / `readSTGZ3OF2.SDAT.js` 中同名函数一致：16 B 头、`usize` @+8 LE、`hoff` @+12 LE；末尾 0x100 B 是预置字典，bit 流从尾向前、字节内高位优先；`1` = 匹配（13 bit 距离 + 3，长度按 `[2,3,5,8]` 变长扩展），`0` = 8 bit 字面量；输出从 `0x100+usize-1` 倒序写入。

> **CRILAYLA 输出的前 0x100 字节是原数据的未压缩前缀，属于正文的一部分，不要裁掉。** 实测 entry 198 的 `out[0..0x100]` 就是 `\r\nTOUROKU_000={0,15,0,0,951,...`，`out[0x100..]` 是它的延续；`RPW_DATA` 解压后 `out[0..4]` 就是 `<mt>`。
> `usize` 只是「需要解码的字节数」，`ExtractSize = usize + 0x100`。所以直接校验 `raw.length === extractSize`（876/876 已验证通过）。误裁 `subarray(0x100)` 会丢掉 Lua 脚本开头的表定义，导致后续解析全错。

---

## 2. RPW_DATA.CPK（机体主数据）

明文 CPK，单条目，CRILAYLA 解压后得到 `<mt>` 容器 **569380 B**。

### 2.1 `<mt>` 容器头

```
0x00  <mt>prod#1\0\0data#1\0\0 1.00 <u32> <u32> <chunk-head>
0x2C  j-string            ← 第一个 chunk 名，固定 8 字节
0x34  u32 总长 = 0x1F660 (128608)
0x38  u32 数据长 = 0x1F626 (128550)
0x3C  j-string 数据区起点  ★
```

**chunk 名固定 8 字节**，不足补 `\0`，恰好 8 字符时**没有 `\0`**。所以定位必须用 `data.indexOf('j-string')`，写成 `indexOf('j-string\0')` 会返回 -1。每个 chunk 前有 `<chunk-head>` / `<endofchunk>` 各 12 字节标记。

chunk 头相对 `nameAt`（名称首字节）：

| 偏移 | 内容 |
|---|---|
| `+0..+7` | 名称（8 B，补 `\0`） |
| `+8` | u32 总长 |
| `+12` | u32 数据长（部分 chunk 比总长少一条记录 / 头部） |
| `+16` | **数据区起点** |

`readRpwData.js` 的 `locatePartTable` / `locateRobotTable` 读 `nameAt+12` 当长度、返回 `nameAt+16` 当起点——下界检查够用，但**重建全表要按「记录数 × 记录大小」，不要拿这个长度字段算记录数**。

### 2.2 名称指针基址 +0x3C 的由来

`robot` / `weapon` / `r-debug` 里的名称指针都是 **相对 `j-string` 数据区起点的偏移**，而 `j-string` 数据区起点恰好是 `0x3C`。所以：

```
绝对偏移 = ptr + 0x3C
字符串   = cp932 解码到 \0
```

已验证：`1 → ザンボット３`、`856/857/858 → シュロウガ`、`862 → シュロウガ・シン`、`958 → ＧＮ－ＸⅣ`。

### 2.3 chunk 一览

| chunk | nameAt | 数据区 | 结构 |
|---|---|---|---|
| `j-string` | 0x2C | 0x3C | 128550 B，全部 cp932 字符串，`\0` 终止 |
| `robot` | 232944 | **232960** | 1049 × 96 B |
| `pilot` | — | — | 1293 × 48 B |
| `weapon` | 333704 | 333720 | **记录起点 = 数据区 + 4 = 333724 (0x5179C)**，2812 × 52 B；漏掉 +4 会让全部数值错位 |
| `boost-p` | 503780 | 503796 | 79 × 84 B（0 号占位） |
| `r-debug` | ~560916 | 现场定位 | 4 B header + **1049 × 8 B**，按 robot ID 一一对应：`[u32 名称指针, u32 位域]`；指针同样 `+0x3C`。这是区分同名变体的「调试名」表（例：862 = `真シュロウガ（味方）`、856 = `シュロウガ（ゲスト）`）。调试名带「（味方）」「（Ｆ）」的全部是 `0x10` |
| `wpn-1r` | — | — | 1049 × 12 B，按机体 ID 索引；`+4` = 武器数、`+8` = 武器起始序号 |
| `ridividx` | — | — | 8392 B，robot → 名称偏移 + ID 映射 |

### 2.4 `robot` 记录（96 B）

| 偏移 | 字段 |
|---|---|
| `+0` | u32 机体类型标识（3=ザンボット３、1=バンドック、2=サーペント…） |
| `+4` | **u8 敌我标志（位域）**：`0x10` 我方识别 / `0x04` 敌方 / `0x08` 第三方 / `0x02` 主角机；常见组合 `0x11` / `0x12` / `0x18` / `0x0c` |
| `+8` | u32 **基础名**指针（+0x3C → j-string），如 `バンシィ・ノルン` |
| `+0x0c` | u32 **正式名／形态名**指针（+0x3C → j-string），如 `バンシィ・ノルン（ユニコーンモード）`。`unitList.json` 的 label 应取此字段而非 `+8`：全表 **100 条** `+0x0c ≠ +8`（24 条 UC 形态 + 装备规格 / 正式全称 / VF モード等），无形态时通常 = `+8` |
| `+0x1c` | u16 HP（`unitList.json` 按 u16 读导致 >65535 截断，重建要按 u32 读 +28） |
| `+0x20` / `+0x22` | EN 当前 / 最大 |
| `+0x2a` | 装甲 |
| `+0x32` | 机体代码（独角兽 = 97） |
| `+0x44` | 移动力（u8，值域 5-8） |
| `+0x45` | 体积（u8） |
| `+0x47` | **强化芯片数**（u8，值域 1-3：1:8 / 2:968 / 3:73，多数 **2 格**）。别读 `+0x49`——那是地形第 2 字节，旧实现偏 2 字节导致几乎全显示 1 |
| `+0x48` .. `+0x4b` | **地形适应 4 字节**（u8×4，值域 0-4；0=不可 / 1=C / 2=B / 3=A / 4=S）。别读 `+0x45..0x48`，会混进体积和芯片数、出现越界值 5 |
| `+0x4c` | 护盾 |
| `+0x58` | 作品 ID |
| `+0x59` | **敌我判定 2（u8，0=我方可入库配置 / 1=敌方配置，全表 540:509）** |

**我方判据 = `(+0x59 === 0) && !(+0x04 & 0x04)`，不是 `flag & 0x10`。**

`+0x04 & 0x10` 只是新判据的**子集**：全表有 125 条 `flag=0x00` 但 `+0x59=0` 的机体（含 844 / 847 アスクレプス 我方版）同样是我方配置；`+0x59=1` 才是敌方配置（845 / 846 / 916 等）。例外的 579 Ｍ６ブッシュネル、784 エイクロス 虽 `flag=0x04` 但 `+0x59=0`，必须显式排除。`r-debug` 调试名带「（味方）」「（Ｆ）」的条目全部满足新判据，可当辅助判据，但反过来不成立（我方机不一定带这种后缀）。

> **实机结论（Azrael 2026-11-30）**：用同一套奖励注入代码，满足新判据的机体能真正入库并可改造；不满足的只在编成界面出现，无法保存改造 / PP，每关重置 1 级。配奖励机体必须按新判据选 ID，别只看 `0x10`。

`シュロウガ` 系共 9 条：`855/856/857/858/915 = シュロウガ`、`859/860/861/862 = シュロウガ・シン`。856（`0x10`，`+0x59=0`）和 862（`0x10`，`+0x59=0`）是我方版；844 / 847 アスクレプス 则是 `flag=0x00` 但 `+0x59=0` 的我方版——这类机体用旧判据会漏。

### 2.5 `unitList.json` 的定位

只是 `robot` 表的**不完整副本**：793 / 1049 条，HP 按 u16 读（ID 818 / 901 的 66000 被截成 464）。label 格式 `正式名 - <robot ID>`，其中正式名取自 `robot +0x0c`（形态／装备规格／正式全称），2026-12-09 已把 93 条 `+0x0c ≠ +8` 的条目补全。**只能当 UI 下拉选项**，不能当 rid→名称的权威映射，更不能用来判断某机体是否存在或属于哪一阵营。

---

## 3. Lua 关卡脚本字段语义

### 3.1 定位话数

**`entry 0` 是关卡资源索引表**：结构化数组，117 条 `4 位 stage 编号` + `\0` 填充 + `章节标题`，同时含脚本资源路径（如 `/commondata/kurodata/script/stage2001preset.lua`）与 `SC_PROCESS_SET_NEXT_STAGE` 的编号字符串。用正则在 entry 0 的 cp932 文本上跑 `(\d{4})\x00{2,12}([^\x00]{2,60})` 即可得到「话名 ↔ stage 编号」全表，这是定位话数最直接的方式。

对照示例：`2029 → 決戦、ラース・バビロン！`、`2015 → 北米戦線、波高し`、`2030 → 終わる世界`。**`2015` 不是攻略里的「第15话」**，编号与话序无换算关系。

| 表 / 标记 | 含义 |
|---|---|
| `entry 0` 的 `编号 + 标题` 数组 | 话名 → stage 编号，最权威 |
| `OPERATE_TBL = { str_tbl = { ... } }` | 胜利 / 失败 / SR 点条件日文文本，用于交叉验证 |
| `Csz3_<stage>_SDemo` / `Csz3_<stage>_DlgEv` | SDemo / 对话脚本文件头，标识资源组 |
| `SC_PROCESS_SET_NEXT_STAGE("xxxx")` | 上一话 StageClear 的下一关编号，用于串联分支 |
| `EventFunc_StageStart()` | 该文件是「关卡脚本」（stage），其余为 preset / SDemo / DlgEv |

一个话数通常对应 4 个相邻条目：`preset` / `stage` / `SDemo` / `DlgEv`。`20xx` 是**资源编号**，不是话数。分支路线有两套同编号资源（例 2015 与 2019 都是同一话的分支），两条都要查。

### 3.2 出战机体

`ENEMY_TBL_*` 记录（preset）：

```lua
ENEMY_TBL_04={1,4,78,"黒衣の狩人",2,54,30,17,0,true,142,857,0,0,1033,45,45,...}
--                                                     └ rid  └ pid
--  模式：..., true, <exec>, <rid>, <a>, <b>, <pid>, ...
```

`rid` 查 `robot` 表还原名称与阵营。关卡脚本里的 `SC_ENEMY_SCRAMBLE(ENEMY_TBL_04, ...)` / `SC_PLAYER_SCRAMBLE` 确认该部队确实被投放；`SC_UNIT_PARAM_CTRL(ScPid_ASA, ...)` 之类的机师 ID 可辅助识别剧情角色。

### 3.3 加入（过关奖励）

| 结构 | 判定 |
|---|---|
| `EventFunc_StageClear()` 里的 `SC_GIFT_EXEC_B(GIFT_xxx)` | **算加入**（需再查 GIFT 表 `kind=2` 且 `f4` 命中 rid） |
| `TOUROKU_*` 里 `op=0` 新規登録：`-1,-1,-1,-1,<rid>,<pid>,...` | **算加入** |
| `op=1` 出击引用、`op=16` 队伍定义、`op=2` 条件登记 / 合流 | **不算** |
| `SC_CONDITIONAL_PLAYER_ENTRY`（尤其位于 `SC_DEBUG_CLEAR_ENTRY()` 内） | **不算**，是调试 / 条件分支 |
| `SC_PLAYER_ENTRY(TOUROKU_001)` | 通常是战后编成回写，**不是奖励** |

**`-1,-1,-1,-1,<rid>,<pid>` 不是 op 判据。** TOUROKU 记录形如 `op, flag×4, rid, pid, ...`，那 4 个 `-1` 只是 flag 条件位全为 -1，`op` 在其前面。用正则只抓这 6 个字段会把 `op=2`（entry 602）/ `op=1`（entry 680）误报成「新規登録」。正确做法是把表体 `splitValues` 成数组，窗口扫描时同时要求 `values[i] ∈ {0,1,2,16}` 且 `values[i+1..i+4] === '-1'`，再取 `op = values[i]`。

`GIFT_XXX = { count, N × 8 字段 }`，第 4 字段是 `kind`：`1`=零件、`2`=机体（`f4` = robot rid）、`3`=消息、`4`=Z 芯片。所有原版 GIFT 表以 `,}` 结尾（尾部逗号），改动时保留。

### 3.4 常见误判

- 脚本里搜不到机体名 → 不代表没出场（只有 rid）
- `SC_GIFT_EXEC_B` 存在 → 不代表发机体（可能是 kind=4 金钱）
- 同名机体多个 rid → 必须看 `flag` 才知道能不能入库
- `unitList.json` 里没有的 rid → 不代表不存在（793 / 1049）
