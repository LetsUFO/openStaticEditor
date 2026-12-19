---
name: z3-tengoku-unit-clone
description: 克隆《第3次超级机器人大战Z 天狱篇》RPW_DATA.CPK 里的敌方机体到我方空槽（72 个预留容器），做成可入库、可改造的我方机体。支持按 ID（rid）定位源敌机与目标空槽：`--find <id>` 查一台机体、`--list` 列全部空槽、`--src+--dst` 克隆。零扩容，等长改写 robot 96B + wpn-1r 12B，回改 +0x04=0x10 / +0x59=0 / +0x5c=1，复用现成名称指针与武器段，再补 unitList.json 一行。Use when the user asks to clone/copy an enemy unit into the player faction, add a unit by duplicating an existing one, turn an enemy mecha into a usable allied unit, or look up which unit a robot ID is (find by ID) in Z3 Tengoku-hen. Do not use for editing existing unit stats (editRPW_DATA_unit.js), stage rewards (z3-tengoku-reward), or judging whether a unit joins a stage (z3-tengoku-stage-analysis).
agent_created: true
---

# Z3 天狱篇 — 敌机克隆为我方机体

把一台**敌方机体**复制到 72 个预留我方空槽之一，得到保留原机体参数/武器的可入库我方机。**全程等长，不扩容，不新增 ID。**

脚本与参考在同级：`scripts/`、`references/`，位于 `<workspace>/custom/z3 Tengoku/skills/z3-tengoku-unit-clone/`；源文件通常在向上两级的 `原始文件/RPW_DATA.CPK`，写入引擎在 `../../editRPW_DATA.js`，空槽清单在 `../../unusedUnitList.json`。

---

## 铁律（违反必错）

1. **不扩容。** `editRPW_DATA.js` 第 457–459 行硬性校验 `decoded.length` 不变，扩缩容直接抛错中止写盘。别往 robot 表插第 1050 条——后面所有 chunk 后移，名称指针（j-string 绝对偏移）全表错位，wpn-1r / r-debug 按 ID 索引的表也得同步加行。
2. **克隆 = 拷两段 + 改 4 处。** robot 记录 96B 整条从源敌机拷到目标空槽；wpn-1r 记录 12B 整条拷武器数/起始序号；然后回改 `+0x3A=目标 ID`（自引用 ID）、`+0x04=0x10`、`+0x59=0`、`+0x5c=1`。其余字节原样跟着源机走，这才是"克隆"。**`+0x3A` 是 u16 自引用 ID，全表 1049 条都等于自己的记录下标；漏改会让记录声称自己是源机（如 rid7 里写着 857），把克隆体当奖励机体发放时游戏直接死机（2026-12-18 实测）。**
3. **`+0x5c` 必须改回 1。** 敌机 `+0x5c` 是强度档位（实测敌机 3 = 30，全表敌方取 4/6/8/…/30/90 序列），我方 527/538 恒 = 1。漏改会让副本留着敌方强度档。**这是克隆独有的一步，改普通机体参数时不用碰。**
4. **只有 robot 96B 连续。** 一台机体完整定义散在 7 个 chunk（robot / wpn-1r / weapon / j-string / r-debug / ridwpidx / ridividx），跨 32 万字节。别以为"拷一块连续数据"就够了——但真正需要写的只有 robot + wpn-1r，其余共享或语义未明。
5. **武器是共享的。** wpn-1r 的 `+8` 指向 weapon 表一段连续记录，拷指针 = 源敌机和我方副本共用同一批武器。改副本武器会连敌机一起改。weapon 表 2812 条全占满、无空白段，独立武器做不到。属性随便改，武器别单独动。
6. **名称指针直接复用源敌机现成偏移。** 源机 `+8`（基础名）/ `+0x0c`（形态名）是 j-string 绝对偏移，整块拷过去就显示敌机原名，**零新增字符串**。想改名只能等长覆盖一个不再用的空壳名（如 `？？？`），本 skill 脚本默认不改名。
7. **空槽不在 UI 列表里。** `unusedUnitList.json` 是 72 个容器的 `{label:"？？？-<id>",value:id}`；`unitList.json` 只有 793 条，不含这些 ID。克隆后要在 `unitList.json` 补一行 `{label:"<敌机名> - <目标id>",value:<目标id>,hp:<u32 HP>,isBoss:false}` 才能在界面选到。这是渲染层静态文件，不碰 CPK、不扩容。
8. **按 ID 索引的附属表要跟着源机走。** `r-debug[id]` 8 字节 = `(robot[id].+0x10 形态指针镜像, 调试名指针)`，原版 1049 条全部相等，克隆必须同步 `+0`（`+4` 调试名保留，槽位仍可辨）；`ridwpidx` / `ridividx` 是两条同源的 ID 映射表（8B × 1049，互不重复），属于「除目标 ID 外的机体数据」，克隆时整条从源机拷过来。三张表只要漏一张，副本与源机的身份数据就不一致。
9. **`+0x58` / workId 不是换乘开关。** 写 55「全作品共通」会落盘但不开放换乘，真实换乘权限结构未定位（见 stage-analysis skill 铁律 8）。克隆时 `+0x58` 跟源机整块拷即可，别自作主张调它。
10. **先按 ID 定位，再克隆。** 用户给的是 rid 数字，不是机体名。用 `--find <rid>` 查出正式名 / 调试名 / 敌我判据确认后再写 `--src/--dst`。空槽正式名全是 `？？？`，只能靠 r-debug 调试名区分（记录起点 = 数据区 + 4 + rid×8，指针 +0x3C）；`--list` 列出全部 72 空槽的调试名。脚本克隆前强制校验源 `+0x59===1`、目标在空槽清单且仍是 `？？？`，填错直接拒绝。

---

## 空槽容器（已验证）

| 项 | 值 |
|---|---|
| 数量 | **72 个**，成对分布（每个作品 2 个：予備（Ｐ１）/予備（Ｐ２）） |
| 清单 | `../../unusedUnitList.json`（72 条 `{label:"？？？-<id>",value:<id>}`，label 无空格） |
| 判据（三者同时） | ① 我方可入库 `(+0x59===0) && !(+0x04 & 0x04)` ② 名称 `？？？` ③ `unitList.json` 未列出 |
| 统一模板值 | `flag=0x10`、`+0x59=0`、`+0x5c=1`、HP 7900 / 装甲 1750 / EN 220 / 运动 90 / 移动 6 / 体积 3 / 芯片 2 / 作品号 33 / 地形 1,1,2,1 |
| 自带武器 | 每个空槽 1 个 `attack=0` 的备用武器位（wpn-1r 起始序号各异，如 rid7=20、rid8=21、rid13=35） |
| 调试名 | `×××・予備（Ｐ１/Ｐ２）`，例 rid7=`ザンボット・予備（Ｐ１）`、rid13=`ダイターン・予備（Ｐ１）` |
| 为什么能覆盖 | 整块 96B 与正常我方机同构（空槽7 vs 我方1 仅 16 字节不同，且都是可变字段/未破译小数值），外围指针 0 越界 |

**没纳入**那 56 个「我方配置但未列出的具名槽」（Ｚガンダム / 鉄人28号变体等）——那些是真实游戏数据，替换会丢东西。

---

## 工作流

### Step 0 — 准备输入

```bash
CPK="custom/z3 Tengoku/原始文件/RPW_DATA.CPK"
```

先确认源敌机和空槽：

```bash
SCRIPT="custom/z3 Tengoku/skills/z3-tengoku-unit-clone/scripts/z3_unit_clone.js"
```

### Step 1 — 按 ID 定位源敌机和目标空槽

脚本内置查询，**按 rid 就能找到机体**，不用记 ID 对应哪台机：

```bash
# 按 ID 查一台机体：正式名 / 调试名 / 敌我判据 / HP / 武器 / 是否空槽
node --max-old-space-size=4096 $SCRIPT --file "$CPK" --find 3       # 敌机 → [敌方配置（可克隆源）]
node --max-old-space-size=4096 $SCRIPT --file "$CPK" --find 7       # 空槽 → [我方空槽（可克隆目标）]，调试名「ザンボット・予備（Ｐ１）」

# 列出全部 72 个可克隆空槽（ID / 正式名 / 调试名 / 武器数）
# 空槽正式名全是 ？？？，靠 r-debug 调试名区分是哪个作品的预留机
node --max-old-space-size=4096 $SCRIPT --file "$CPK" --list
```

`--find` 输出的调试名来自 `r-debug` chunk（记录起点 = 数据区 + 4 + rid×8），这正是区分 `？？？` 空槽的关键：rid7=`ザンボット・予備（Ｐ１）`、rid8=`ザンボット・予備（Ｐ２）`、rid13=`ダイターン・予備（Ｐ１）`。敌源按 `+0x59===1` 筛，空槽按「我方可入库 + 正式名 `？？？` + 在 72 清单内」筛。

### Step 2 — 克隆（默认 dry-run 打印两台机信息 + diff，不写盘）

```bash
# 预览：脚本会先展示「按 ID 找到的两台机」，再列克隆 diff
node --max-old-space-size=4096 $SCRIPT --file "$CPK" --src 3 --dst 7

# 确认无误后落盘
node --max-old-space-size=4096 $SCRIPT --file "$CPK" --src 3 --dst 7 --apply
```

脚本在写盘前强制校验：源必须 `+0x59===1`（敌机），目标必须在 72 空槽清单内且仍是 `？？？`。填错 ID 直接报错拒绝，不会覆盖有效机体。

脚本做的事（全部在 `mutate(decoded, {findChunk})` 里等长完成，底层解压/压缩/回填/写盘交给 `editRPW_DATA.js`）：

```
robot[dst] ← robot[src] 96B 原样拷贝
robot[dst][+0x3A] = dst       # u16 自引用 ID，必须等于目标空槽 ID
robot[dst][+0x04] = 0x10      # 我方识别位，清敌方 0x04
robot[dst][+0x59] = 0         # 我方可入库判据
robot[dst][+0x5c] = 1         # 强度档位回我方
wpn-1r[dst] ← wpn-1r[src] 12B # 武器数 + 起始序号
r-debug[dst][+0] = robot[dst][+0x10]  # 形态指针镜像（原版全表相等）；+4 调试名保留
ridwpidx[dst] ← ridwpidx[src] 8B      # 同源 ID 映射表整条拷
ridividx[dst] ← ridividx[src] 8B      # 同上
```

### Step 3 — 补 unitList.json

`unitList.json` 按 label 排序不必强制，但格式要对齐。用 `readRpwData.js` 读出的 HP（**u32**，别用旧文件的 u16 截断值）填：

```json
{ "label": "<敌机正式名> - <dst>", "value": <dst>, "hp": <u32 HP>, "isBoss": false }
```

label 的正式名取 robot `+0x0c`（形态/正式全称），与 unitList 现有风格一致，别照抄 `unusedUnitList.json` 的 `？？？-id`（那个无空格，只是容器清单）。

### Step 4 — 验证

脚本落盘后自验：

```bash
node --max-old-space-size=4096 $SCRIPT --file "$CPK" --src 3 --dst 7   # 再跑一次 dry-run：目标应已是克隆体
```

- 写入引擎在写盘前做 CRILAYLA 往返自检，失败即中止、原文件不动。
- 用 `readRpwData.js` 重新加载，确认目标槽名字 = 源敌机名、`isOur=true`、`+0x5c=1`、武器列表 = 源敌机。
- 实机验证按「载入 → 保存 → 再读盘」流程：克隆机体应能入库、可改造、每关不重置。

---

## 字段速查（克隆相关）

| 偏移 | 来源字段 | 克隆处理 |
|---|---|---|
| `+0x00` | u32 内部编号 | 整块拷（非唯一，全表仅 99 值、重复 950 条） |
| `+0x04` | u8 敌我位域 | **改为 0x10**（清 0x04 敌方位） |
| `+0x08` | u32 基础名指针 | 整块拷（复用源敌机 j-string 名） |
| `+0x0c` | u32 形态名指针 | 整块拷 |
| `+0x12` / `+0x18..1b` / `+0x36/38/3c` | 未破译 | 整块拷，不单独改 |
| `+0x3a` | u16 自引用 ID | **改为目标空槽 ID**（全表 1049 条都等于自身下标；漏改发放奖励时死机） |
| `+0x1c` | u32 HP | 整块拷（unitList 补行时按 u32 读） |
| `+0x20/22/26/28` | EN / 运动 / 装甲 | 整块拷 ← 克隆效果 |
| `+0x44/47/48-4b` | 移动 / 芯片格 / 地形 | 整块拷 |
| `+0x58` | 作品 ID | 整块拷（不是换乘开关） |
| `+0x59` | u8 敌我判定2 | **改为 0** |
| `+0x5a` | 未完全破译 | 整块拷（**不是**我方判据，我方 328=1/210=0） |
| `+0x5c` | 敌方强度档位 | **改为 1**（我方恒 1） |

wpn-1r 记录（12B，按 robot ID 索引，**无 padding**，`dataOffset + rid*12`）：

| 偏移 | 字段 | 克隆处理 |
|---|---|---|
| `+0x00..03` | 未知 | 整块拷 |
| `+0x04` | u32 武器数 | 整块拷 |
| `+0x08` | u32 武器起始序号 | 整块拷（共享 weapon 段） |

完整偏移与实测数据见 `references/clone-layout.md`。

---

## 资源

| 文件 | 内容 |
|---|---|
| `scripts/z3_unit_clone.js` | CLI：`--find <rid>` 按 ID 查机体 / `--list` 列 72 空槽（带 r-debug 调试名）/ `--src+--dst` 克隆（dry-run 默认、`--apply` 落盘），含合法性校验 |
| `references/clone-layout.md` | robot / wpn-1r 布局、空槽模板值、逐字节差异、验证探针记录 |
| `../../editRPW_DATA.js` | 通用写入引擎（`writeRpwData({filePath,mutate,label,verify})`），唯一写盘入口 |
| `../../unusedUnitList.json` | 72 个空槽清单（容器下拉用） |
| `../../unitList.json` | UI 机体下拉（克隆后补行，793 条） |
| `../../readRpwData.js` | 重新加载验证：`isOur` 判据、正式名、HP u32、武器列表 |
| 姊妹 skill `z3-tengoku-stage-analysis` | robot 字段权威偏移、我方/敌方判据、关卡出场判定 |
| 姊妹 skill `z3-tengoku-reward` | GIFT 奖励发放（克隆后的机体 ID 可作为 kind=2 的 f4） |

运行探针/脚本需要 `node --max-old-space-size=4096`（CPK 解压峰值接近 500 MB）。

---

## 交付前自检

- [ ] 已用 `--find` 按 ID 确认源敌机与目标空槽分别是什么机（空槽靠 r-debug 调试名区分）？
- [ ] 源是敌方（`+0x59===1`），目标是 72 空槽之一（在 `unusedUnitList.json` 里、正式名 `？？？`）？
- [ ] robot 96B 整块拷，没漏 wpn-1r 12B？
- [ ] 四个回改都做了：`+0x3A=目标ID`、`+0x04=0x10`、`+0x59=0`、`+0x5c=1`？
- [ ] 没有扩容、没有改 decoded 长度、没有写 r-debug / ridwpidx / ridividx？
- [ ] 没有单独改武器（副本与源敌机共享 weapon 段）？
- [ ] `unitList.json` 补了行，HP 用 u32 而非截断值？
- [ ] 落盘后重新加载 + 实机「载入→保存→再读盘」验证？
