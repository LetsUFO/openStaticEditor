---
name: z3-tengoku-stage-analysis
description: 解析《第3次超级机器人大战Z 天狱篇》的关卡脚本 STGZ3OF2.SDAT 与机体主数据 RPW_DATA.CPK，判定某话的出场机体、敌我阵营、胜利条件、过关后机体是否加入，以及机体是否被「收回/离脱」；并明确 robot `+0x58`/workId 不是换乘开关、换乘权限结构尚未定位。This skill should be used when the user asks which units appear in a chapter, whether a unit joins after clearing a stage, whether a unit is recalled/removed at the end of a stage, what the victory conditions are, how stage numbers map to script entries, or asks to verify a claim about Z3 Tengoku-hen unit availability (including whether a unit can be transferred/乗換 — answer is that `+0x58` does not control it). Do not use for editing GIFT rewards, part data, or writing back CPK 覆盖类需求走 z3-tengoku-reward 与 editSTGZ3OF2_gift.js。
agent_created: true
---

# Z3 天狱篇 — 关卡解析与机体归属判定

## 用途

把两个游戏文件交叉解析，回答「这一话谁出场 / 谁过关加入」这类问题：

- `STGZ3OF2.SDAT` — 876 个 Lua 关卡脚本（加密 CPK）
- `RPW_DATA.CPK` — 机体 / 机师 / 武器主数据（明文 CPK）

本 skill 的 `scripts/` 与 `references/` 与本文件同级，位于 `<workspace>/custom/z3 Tengoku/skills/z3-tengoku-stage-analysis/`；游戏原始文件通常在同级向上两级的 `原始文件/`。

---

## 铁律（先读，违反必错）

1. **stage 编号 ≠ 话数。** `20xx` / `2015` 只是脚本资源编号，与「第 N 话」无对应关系。禁止把攻略话数直接换算成 entry ID。
2. **关卡脚本里不写机体名。** `ENEMY_TBL` / `TOUROKU` 只存数字 `rid`，机体名在 `RPW_DATA.CPK` 的 `j-string` 里。禁止用「脚本里搜不到某机体名 = 没出场」下结论。
3. **唯一权威 rid→名称映射 = `robot` 表。** 每条 `+8` 是基础名、`+0x0c` 是**正式名／形态名**（两个指针都 `+0x3C` 取 j-string）；全表 100 条两者不同（UC 的ユニコーン／デストロイモード、VF 的ファイター／バトロイドモード、装备规格、EVA 正式全称等），显示用名要取 `+0x0c`。`unitList.json` 只是它的**不完整副本**（793 / 1049 条，HP 按 u16 读导致 >65535 被截断，label 已按 `+0x0c` 正式名整理），只能当 UI 下拉选项，不能当判定依据。
4. **加入判定只认两条路径**：`EventFunc_StageClear()` 里的 `SC_GIFT_EXEC_B(GIFT_xxx)`（GIFT 表 `kind=2`），或 `TOUROKU` 表里的 `op=0` 新規登録。`op=1` 出击引用、`op=2` 条件登记 / 合流、`op=16` 队伍定义、`SC_CONDITIONAL_PLAYER_ENTRY`（尤其出现在 `SC_DEBUG_CLEAR_ENTRY()` 调试函数内时）**都不算加入**。
   **`-1,-1,-1,-1,<rid>,<pid>` 不等于 `op=0`**：那 4 个 `-1` 是记录的 flag 条件位，`op` 在它们前面。用这个宽松模式全库扫描会把 `op=2` / `op=1` 的记录误报成加入。必须把 TOUROKU 表拆成 values 数组，窗口扫描时同时校验开头的操作码。
5. **实测优先。** 结论与实机/用户实测冲突时，先怀疑推断链路（定位 → 映射 → 判定规则），不要坚持原结论或替实机找解释。
6. **我方判据 = `(+0x59 === 0) && !(+0x04 & 0x04)`，不是 `flag & 0x10`。** `0x10` 位只是该判据的子集：全表 125 条 `flag=0x00` 但 `+0x59=0` 的机体（含 844 / 847 アスクレプス 我方版）同样能入库；`+0x59=1` 才是敌方配置（845 / 846 / 916 等）。例外 579 Ｍ６ブッシュネル、784 エイクロス 虽 `flag=0x04` 但 `+0x59=0`，须显式排除。满足新判据的机体能保存改造 / PP，其余只在编成界面出现、每关重置 1 级（Azrael 2026-11-30 实机验证）。
7. **「收回 / 离脱机体」= `SC_TAG_ESCAPE_B(ScUnit_PILOT, <ScPid_XXX>)` 两参数形式**（无 `ScEscape_BOMB` 演出参数）。带 `ScEscape_BOMB` 的是击坠退场演出，批量 `SC_TAGLIST_ESCAPE_B` / `SC_TAG_ESCAPE_B` 清场是战场撤离，均不是「按机师收回」。**收回按 pid 作用于该机师名下的机体，连同未出战 / 后备的同 ID 机体一并收走**——不是只撤走当前场上那一台（Azrael 2026-12-16 实机确认）。这些调用都在剧情 `event_00x` 内，不在 `EventFunc_StageClear` 内。
8. **`+0x58` / workId 不是换乘开关，别拿它判「能否换乘 / 换乘组」**（Azrael 2026-12-16 实测）。一个机体可同时给多个作品机师换乘，真实换乘权限由**尚未定位的独立结构**决定，不是 robot 记录里这个单字节。config 的「换乘组」下拉、value 55「全作品共通乗換プール」是无逆向支撑的推测值：写入链路是通的（55 确实写进 `+0x58`），但改它不会开放换乘。`transferGroup / transferable` 只是诊断用的组内兄弟机密度，不是游戏换乘池。详见 `references/data-layout.md` §2.4 换乘专项。

---

## 工作流

### Step 0 — 准备输入

定位两个文件（通常在 `custom/z3 Tengoku/原始文件/` 或用户游戏目录）：

```
STGZ3OF2.SDAT   RPW_DATA.CPK
```

优先直接运行 `scripts/z3_stage_probe.js`（Step 1–5 已串好）。在 workspace 根目录执行：

```bash
PROBE="custom/z3 Tengoku/skills/z3-tengoku-stage-analysis/scripts/z3_stage_probe.js"
DIR="custom/z3 Tengoku/原始文件"

node --max-old-space-size=4096 $PROBE --dir "$DIR" --title "ラース・バビロン"       # 标题 → stage 编号
node --max-old-space-size=4096 $PROBE --dir "$DIR" --stage 2029 --unit シュロウガ   # 出战 + 加入判定
node --max-old-space-size=4096 $PROBE --dir "$DIR" --unit シュロウガ                # 全库登记 / 出场
node --max-old-space-size=4096 $PROBE --dir "$DIR" --find "尸逝天"                   # 全文反查
```

自动定位失败时用 `--entry <presetId>` 手动指定条目组起点。仅当需要复核细节或脚本不适用时，才手工按下列步骤展开。

### Step 1 — 按剧情特征定位话（不要猜编号）

**最优路径**：先用 entry 0 的标题索引把「话名」换成 stage 编号，再用编号取条目组。

用**内容反查**，任选其一，命中后人工比对：

| 判据 | 位置 |
|---|---|
| **关卡标题索引：`<4 位编号>` + 章节标题** | **entry 0（117 条，最直接、最权威）** |
| `OPERATE_TBL` 的 `str_tbl` 胜利/失败条件日文 | 预设脚本（preset） |
| `Csz3_<stage>_SDemo` / `Csz3_<stage>_DlgEv` 文件头 | SDemo / 对话脚本 |
| 剧情关键词（角色名、地名、SR 点条件数值） | 全库扫描 |
| `SC_PROCESS_SET_NEXT_STAGE("xxxx")` | 上一话 StageClear，用于串联分支 |

每个话数通常对应 4 个相邻条目：`preset` / `stage` / `SDemo` / `DlgEv`。分支路线会有两套同编号资源（例：2015 与 2019 都是「第15话」的分支），**两条都要查**。

### Step 2 — 解出全部关卡脚本

```
STGZ3OF2.SDAT
  → [若 NPD 头] decryptEdat(parseNpdHeader(raw))   AES-128-CBC / 每块密钥
  → plain CPK
  → parseCpk()                                     @UTF 表，取 entries / contentStart
  → 逐条目 CRILAYLA 解压                          876 条，校验 decoded.length == ExtractSize
  → cp932（Shift-JIS）Lua 文本
```

解密与 CPK 实现可直接复用 `<workspace>/custom/z3 Tengoku/readSTGZ3OF2.SDAT.js` 的 `decryptEdat` / `parseCpk` / `decompressCrilayla` / `readCpkEntry`。注意该脚本的 `loadFile()` **硬编码只读序章1 / 序章2 / 第一话**（entry 1/2/7/19/20），没有按话查询入口，不要拿它的返回结果当全库结论。

### Step 3 — 从 RPW_DATA 重建 rid→名称

```
RPW_DATA.CPK（明文，无 EDAT）
  → CRILAYLA 解压 → <mt> 容器（569380 B）
  → 定位 chunk：indexOf('robot\0')，数据区 = nameAt + 16
  → robot 表 1049 × 96 B
  → 每条 +8 = 基础名、+0x0c = 正式名/形态名，绝对偏移 = ptr + 0x3C，读 Shift-JIS 到 \0
  → 每条 +4 低字节是敌我 flag、+0x59 是敌我判定 2（见铁律 6）
```

`+0x3C` 基址已验证：`856/858 → シュロウガ`、`862 → シュロウガ・シン`、`1 → ザンボット３`。
精确布局（含 `weapon` 表 +4、`wpn-1r`、`r-debug` 调试名表）见 `references/data-layout.md`。

### Step 4 — 判定「出战」

从 preset 的 `ENEMY_TBL_*` 记录里取 rid：

```lua
ENEMY_TBL_04={1,4,78,"黒衣の狩人",2,54,30,17,0,true,142,857,0,0,1033,45,45,...}
--                                                     └ rid      └ pid
--  模式：...,true,<exec>,<rid>,<a>,<b>,<pid>,...
```

用 Step 3 的表把 `857` 还原成名称，并查 flag 判断阵营。再核对关卡脚本里的 `SC_ENEMY_SCRAMBLE(ENEMY_TBL_04, ...)` / `SC_PLAYER_SCRAMBLE` / `SC_UNIT_PARAM_CTRL(ScPid_ASA, ...)` 确认该部队确实被投放。

### Step 5 — 判定「过关加入」

按铁律 4 逐条检查，输出证据而非印象：

- `EventFunc_StageClear()` 全文（含 `SC_GIFT_EXEC_B` 计数）
- 对应 GIFT 表定义里是否存在 `kind=2` 且 `f4` 命中目标 rid
- 预设 `TOUROKU_*` 里 `-1,-1,-1,-1,<rid>,<pid>` 的 `op=0` 记录
- 全库扫描目标 rid 在哪些 preset 里以 `op=0` 出现（用于回答「那到底哪一话加入」）

### Step 5b — 判定「机体收回 / 离脱」

问「哪些章节结束把机体收回了」时，扫两参数 `SC_TAG_ESCAPE_B`：

```lua
SC_TAG_ESCAPE_B(ScUnit_PILOT,ScPid_ASA);   -- 两参数 = 按机师收回机体
SC_TAG_ESCAPE_B(ScUnit_PILOT,ScPid_ASA,ScEscape_BOMB); -- 带演出 = 击坠退场，不算收回
```

- **文本正则**：`/SC_TAG_ESCAPE_B\s*\(\s*(ScUnit_\w+)\s*,\s*(ScPid_\w+)\s*\)/g`（恰好两参数，无第三参数）。
- **16 进制字节扫描**（在 CRILAYLA 解压后的原始 Buffer 上）：needle = `SC_TAG_ESCAPE_B` 的 ASCII `53 43 5F 54 41 47 5F 45 53 43 41 50 45 5F 42`，`Buffer.indexOf` 循环。实测字节扫描与文本正则结果一致（全库 334 处 `SC_TAG_ESCAPE_B`，其中两参数纯收回 169 处 / 74 个 stage）。
- 所在函数全在剧情 `event_00x`，**无一在 `EventFunc_StageClear`**；「章节结束收回」是关底剧情离脱，不是结算函数触发。
- **作用范围铁律**：收回按 pid 命中该机师名下机体，**连未出战 / 后备的同 ID 机体一起收走**，不是只撤走场上那一台。别把它理解成单体战场离脱。
- entry → stage 映射：用 SDemo / DlgEv 的 `Csz3_<stage>_` 文件头反推 4 连号条目组（preset/stage/sdemo/dlgev）；stage 标题查 entry 0 的编号↔标题索引。

### Step 6 — 输出

结论先行，附三块证据：定位依据（胜利条件 / SDemo 头）、出战 rid 与名称映射、加入路径检查结果。**明确区分「出场」与「加入」**——Guest / 敌方增援出场不等于入库；收回则单独说明 pid 与作用范围（含未出战同 ID 机体）。

---

## 判定规则速查

| 问题 | 判据 | 陷阱 |
|---|---|---|
| 这机体出场了吗 | `ENEMY_TBL` / `TOUROKU` 里的 rid + `SCRAMBLE` 投放 | 脚本无机体名字符串 |
| 敌方还是我方 | robot `+0x59===0 && !(+0x04 & 0x04)`；`+0x04` 位域：`0x10` 我方识别 / `0x04` 敌方 / `0x08` 第三方 / `0x02` 主角机 | `flag & 0x10` 漏掉 125 条 `0x00` 我方机；579/784 是例外 |
| 过关加入了吗 | StageClear `SC_GIFT_EXEC_B` 或 `TOUROKU op=0` | `SC_PLAYER_ENTRY(TOUROKU_001)` 常是战后编成回写，不是奖励 |
| `-1,-1,-1,-1,<rid>,<pid>` 算加入吗 | 回看该记录开头的 `op` | 只是 flag 条件位全 -1；`op=2`（602）/`op=1`（680）都不算 |
| 加入后能用吗 | robot `+0x59===0 && !(+0x04 & 0x04)` | 只看 `0x10` 会漏 844/847 这类我方版；不满足的只在编成出现，每关重置 1 级 |
| 是哪一话 | entry 0 标题索引（最直接）+ `OPERATE_TBL` 文本 + `Csz3_*` 文件头 | 20xx 是资源编号，不是话数 |
| 机体被收回了吗 | 两参数 `SC_TAG_ESCAPE_B(ScUnit_PILOT,<ScPid>)`（无 `ScEscape_BOMB`）| 带 `ScEscape_BOMB` 是击坠退场、批量 ESCAPE 是战场清场，都不算；收回连未出战同 ID 机体一起收走 |
| 能否换乘 / 换乘组 | **未定位**——不是 robot `+0x58`(workId) | 改 `+0x58`（含 value 55「全作品共通」）写盘会成功但不开放换乘；`transferable` 只是诊断值不是游戏换乘池 |

---

## 资源

| 文件 | 内容 |
|---|---|
| `scripts/z3_stage_probe.js` | 一体化 CLI：解密 → 全条目解压 → robot 名称表 → 按 stage / 关键词定位 → 出战与加入判定 |
| `references/data-layout.md` | 二进制布局、chunk 表、UTF 表、Lua 表字段语义、已验证偏移；**§2.6 是 weapon 记录 52 B 的完整字段表**（属性位域 / 格射 / 射程 / 移动可用判据 / 地图炮大类），B 属性仍未定 |
| `references/case-study.md` | 本次「決戦、ラース・バビロン！」完整复盘：两次错误、修正链路、最终结论 |
| `custom/z3 Tengoku/readSTGZ3OF2.SDAT.js` | 解密 / CPK / CRILAYLA / GIFT 解析参考实现 |
| `custom/z3 Tengoku/readRpwData.js` | RPW_DATA 解压与 robot / boost-p / weapon 表定位；`name` 取自 `unitList.json` 的 label（已按 `robot +0x0c` 正式名整理），并输出 `isOur`（判据见铁律 6）、`chipSlots`(+0x47)、`terrain`(+0x48..0x4b)、`enemyFlag`(+0x59)、`flag`(+0x04)；武器侧输出 `weaponData[id]`，含 `moveOk`（`+0x00` bit5=可移动后使用，射撃武器 `+0x1d=1` 另受 bit3 否决，MAP/特殊MAP 只看 bit5，`+0x2b` 不参与，见 data-layout §2.6；2026-12-20 フィン・ファンネル 不可 / 一斉射撃 可 实机确认）与 `mapIdentify`（MAP 敌我识别，`+0x00` bit7=0 为区分敌我；2026-12-15 同机实机确认） |
| `custom/z3 Tengoku/skills/z3-tengoku-reward/SKILL.md` | 姊妹 skill：GIFT 奖励读写与 CPK 回封 |

运行解析脚本需要 `node --max-old-space-size=4096`（CPK 解压峰值接近 500 MB）。

---

## 交付前自检

- [ ] 是否用内容反查定位话，而不是把话数当编号？
- [ ] 是否已从 `robot` 表重建名称，而不是查 `unitList.json` 或搜字符串？
- [ ] 两条分支路线是否都查了？
- [ ] 「出场」与「加入」是否分开陈述？
- [ ] 加入判定是否只认 `SC_GIFT_EXEC_B` / `op=0`，排除了 `op=1`、`op=16`、调试函数里的条件登记？
- [ ] 结论与实机冲突时，是否重跑链路而非替原结论辩护？
- [ ] 判定「收回机体」时是否只认两参数 `SC_TAG_ESCAPE_B`、排除了 `ScEscape_BOMB` 击坠与批量清场，并说明收回作用于该 pid 全部同 ID 机体（含未出战）？
- [ ] 是否没有把 robot `+0x58`/workId（或 value 55「全作品共通」）当成换乘开关？换乘权限结构未定位，别拿它下「能否换乘」结论。
