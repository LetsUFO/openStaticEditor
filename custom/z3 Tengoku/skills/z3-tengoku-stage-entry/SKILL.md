---
name: z3-tengoku-stage-entry
description: 给《第3次超级机器人大战Z 天狱篇》关卡的「我方必出击配置」追加机体+机师，放第一个我方机体旁边1格，并装备零件、设置过关保留。按大致章节名反查 stage 编号与 preset 条目、解析 SCRAMBLE 出击坐标、在 TOUROKU_000/001 追加机体登记。Use when the user asks to add/append a unit and pilot to a stage's forced player deployment, deploy a unit at a specific map coordinate next to the first allied unit, equip parts on a deployed unit, or make an added unit persist after stage clear in Z3 Tengoku-hen. Do not use for GIFT clear rewards (z3-tengoku-reward), RPW_DATA unit cloning (z3-tengoku-unit-clone), or read-only stage analysis (z3-tengoku-stage-analysis).
agent_created: true
---

# Z3 天狱篇 — 关卡我方必出击配置追加机体/机师

给某一话的**我方必出击配置**追加一台机体+机师，落点 = **第一个我方机体旁边 1 格**，带 4 个强化零件，并写进过关保留表。

脚本与参考在同级 `scripts/`、`references/`，位于 `<workspace>/custom/z3 Tengoku/skills/z3-tengoku-stage-entry/`；底层写盘引擎复用 `../../editSTGZ3OF2_gift.js`（`loadPlainCpk` / `repackCpkWith`），不另起炉灶。

---

## 铁律（先读，违反必错）

1. **案例只在序章1/2**：用户提供的 SDAT 与「序章1备份」逐 entry diff，仅 entry 1、7 不同，其余 874 条一致。全部字段证据来自这两条 preset 脚本，别拿别处数据硬套。
2. **「过关保留」= `TOUROKU_001` 的 op=0 登记**。关卡脚本 `EventFunc_StageClear()` 的 `SC_PLAYER_ENTRY(TOUROKU_001)` 把该表机体写入机库。不写 `TOUROKU_001` = 追加机体过关不保留。
3. **「本关必出击」= 三处齐全**：`SCRAMBLE_NNN` 一条队伍记录（带坐标）+ `TOUROKU_000` 一个 op=16 队伍头（绑 rid/pid）+ `TOUROKU_000` 一个 op=0 机体登记。缺一不可。
4. **SCRAMBLE 表头第 0 值 = 队伍数**，追加记录后必须 +1（序章1 实测 11 = 实解 11 条）。漏改则游戏只读前 N 条，新机体不出场。
5. **零件只写 op=0 登记 idx 12..15**：idx 1..4 的 flag 条件位官方全 `-1`，把零件 ID 写进去会让机体变成「需该 flag 才出场」→ 未出战。此坑与 `editSTGZ3OF2_editPart.js` 同源。
6. **`TOUROKU` 表头前置值（序章1 `0,65,0` / 序章2 `0,49,0`）语义未定，禁止改**。65/49 与登记条数对不上，不是记录数。脚本只往表尾追加记录。
7. **全库无「旁边1格追加新队伍」现成实例**：带零件的登记全库只有序章1/2 独角兽(rid264/pid352)两处——序章1 是 op=0、序章2 是 op=2，零件 41 都写在 idx12，其余追加都是 pid=-1 奖励机体。本 skill 的追加写法是**基于序章1队伍结构的推导方案，未经实机验证**。交付前必须实机「载入→保存→再读盘」确认，不得当成已验证结论。
8. **stage 编号 ≠ 话数 ≠ entry ID**：用 entry 0 标题索引或 SDemo 文件头反查，禁止换算。
9. **跨进程/响应式参数照项目老规矩**：脚本是 Node CLI，直接吃文件路径与数字参数，不接受 Vue/Pinia Proxy。
10. **写盘是明文 CPK**：EDAT 重加密未实现，游戏能否加载待实机验证（与 reward skill 同一风险）。

---

## 工作流

### Step 0 — 准备

```bash
SDAT="/Users/Azrael/Downloads/STGZ3OF2.SDAT"   # 或游戏目录里的 STGZ3OF2.SDAT
S="custom/z3 Tengoku/skills/z3-tengoku-stage-entry/scripts"
PROBE="$S/z3_stage_entry_probe.js"
APPLY="$S/apply_stage_entry.js"
```

所有脚本 `node --max-old-space-size=4096`（全库解压峰值近 500 MB）。

### Step 1 — 按章节名定位 preset 条目

```bash
# 只有大致章节名 → 反查 stage 编号
node $PROBE --file "$SDAT" --title "ラース・バビロン"
node $PROBE --file "$SDAT" --list-titles          # 列全部 117 条标题

# stage 编号 → 4 连号条目组（preset/stage/SDemo/DlgEv）
node $PROBE --file "$SDAT" --stage 2029
# 已知 preset entry 则直接指定
node $PROBE --file "$SDAT" --entry 1
```

输出：SCRAMBLE 全部队伍坐标、第一个我方机体、**旁边1格推荐空位**、TOUROKU 队伍定义与带零件登记、过关保留调用。**此步只读，绝不写盘。**

### Step 2 — 确认第一个机体与追加坐标

探针会打印类似：
```
第一个机体（SCRAMBLE 第 0 条）：tid=65 @ (20,21)
推荐追加坐标：(21,21)  [偏移 dx=1,dy=0]
```
默认取第 0 条队伍为「第一个我方机体」，追加到其 8 邻域第一个空位（优先 x+1）。要换偏移加 `--dx / --dy`（探针暂用固定 x+1，写入脚本支持 `--dx/--dy`）。

### Step 3 — dry-run 预览追加内容

```bash
node $APPLY --file "$SDAT" --entry 1 --rid 857 --pid 352 \
     --parts 12,41,0,0 --name "追加機"
```
打印将插入的 4 段 Lua（SCRAMBLE 记录 / TOUROKU_000 队伍头+机体登记 / TOUROKU_001 过关保留）与新坐标、新 tid，**不写盘**。核对 rid/pid/零件/坐标无误再进 Step 4。

参数：`--rid` 机体 ID、`--pid` 机师 ID、`--parts` 4 个零件 ID（逗号分隔，0=空）、`--name` 队伍名（cp932 日文注意终端编码）、`--dx/--dy` 偏移、`--bools` 4 个 bool（默认 `true,true,false,false`）。

### Step 4 — 写入（先备份！）

```bash
cp "$SDAT" "$SDAT.bak"
node $APPLY --file "$SDAT" --entry 1 --rid 857 --pid 352 \
     --parts 12,41,0,0 --name "追加機" --apply
```
写入脚本做的事（全在 `repackCpkWith(plain, mutate)` 里改 Lua 文本，底层解压/压缩/回填/写盘交给 gift 引擎）：
```
SCRAMBLE 表头队伍数 +1
SCRAMBLE 表尾 += 1 条 21 值队伍记录（新 tid，坐标=旁边1格）
TOUROKU_000 表尾 += op=16 队伍头 + op=0 机体登记（带零件4槽+bool4）
TOUROKU_001 表尾 += op=0 机体登记（pid=-1 = 过关保留）
```

### Step 5 — 验证（必做）

```bash
# 重新解析，确认队伍数 +1、新 tid 出现在预期坐标
node $PROBE --file "$SDAT" --entry 1
```
- 写入引擎写盘前做 CRILAYLA 往返自检，失败即中止、原文件不动。
- **实机**：按「载入 → 保存 → 再读盘」流程，进游戏确认新机体在预期坐标、带零件、过关后保留。
- 若追加机体不出场/不保留，优先怀疑铁律 6（表头前置值）与铁律 4（队伍数），回看 `references/stage-entry-layout.md` §6。

---

## 字段速查

| 位置 | 字段 | 说明 |
|---|---|---|
| `SCRAMBLE_NNN[0]` | 队伍数 | 追加 +1 |
| 每条 21 值 `[2]` | tid | 队伍编号 |
| 每条 21 值 `[4][5]` | x,y | 地图坐标 |
| `TOUROKU` op=16 `[6]` | tid | 对应 SCRAMBLE 队伍 |
| op=16 `[8][9]` | rid,pid | 队伍首机 |
| op=0 `[5][6]` | rid,pid | 机体 / 机师登记 |
| op=0 `[12..15]` | 零件×4 | 0=空，1..78=零件（partList.json） |
| op=0 `[16..19]` | bool×4 | 序章1 新規登録 = `true,true,false,false` |
| `TOUROKU_001` op=0 | 过关保留 | pid=-1，StageClear 的 `SC_PLAYER_ENTRY` 写入机库 |

完整布局、序章1实测数据、未验证项见 `references/stage-entry-layout.md`。

---

## 资源

| 文件 | 内容 |
|---|---|
| `scripts/stage_entry_lib.js` | 共享库：章节定位、SCRAMBLE/TOUROKU 解析、旁边空位、最小 Lua 插入；底层复用 gift 引擎 |
| `scripts/z3_stage_entry_probe.js` | 只读探针：标题→stage、坐标、空位、登记、过关调用 |
| `scripts/apply_stage_entry.js` | 写入器：dry-run 默认，`--apply` 落盘；参数化 rid/pid/零件/偏移 |
| `references/stage-entry-layout.md` | 4 连号条目组、SCRAMBLE 21 值、TOUROKU op=0/1/2/16、过关保留机制、序章1实测、**未验证项** |
| `../../editSTGZ3OF2_gift.js` | 通用写入引擎 `loadPlainCpk` / `repackCpkWith`（唯一写盘入口） |
| 姊妹 skill `z3-tengoku-stage-analysis` | stage 编号≠话数、robot 名称表、敌我判据 |
| 姊妹 skill `z3-tengoku-reward` | GIFT 奖励机体/零件（本 skill 不重复） |
| 姊妹 skill `z3-tengoku-unit-clone` | 敌机克隆为我方机体（提供可发放的 rid） |

---

## 交付前自检

- [ ] 用 `--title` / `--stage` 反查定位，没把话数当编号？
- [ ] 探针确认了第一个机体坐标与旁边1格空位，没撞已占用坐标？
- [ ] rid/pid 用 `--find`（unit-clone skill）或 unitList.json 确认过是哪台机/哪个机师？
- [ ] 零件写在 op=0 登记 idx 12..15，没写进 flag 条件位？
- [ ] SCRAMBLE 表头队伍数 +1 了？
- [ ] `TOUROKU_001` 写了 op=0 登记（过关保留），`TOUROKU_000` 写了队伍头+机体登记+ SCRAMBLE 记录（必出击）？
- [ ] 没改 TOUROKU 表头前置值（65/49）？
- [ ] dry-run 核对过 4 段 Lua 再 `--apply`？写盘前备份了？
- [ ] 重新解析确认队伍数 +1、新 tid 在预期坐标？
- [ ] **实机「载入→保存→再读盘」验证了新机体出场/带零件/过关保留**？记住：本 skill 追加写法未经既有案例验证，别把「脚本跑通」当成「游戏生效」。
