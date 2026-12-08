---
skill_name: 机战Z天狱篇_静态换乘修改
version: 1.0
platform: PS3 / PSVita
game: 第3次スーパーロボット大戦Z 天獄篇
scope: 静态修改 / 机体换乘 / 机体与机师ID写入
risk_level: 高
---

# Skill：机战Z 天狱篇 静态换乘修改

## 1. 适用范围与前提

- 平台：PS3（BLJS10299）/ PSVita。
- 修改类型：静态修改，即编辑游戏数据文件，不是实时内存金手指。
- 核心文件：`USRDIR/COMMONDATA/MTDATA/RPW_DATA.CPK`。
- 机体、机师、换乘关系等数据封装在该 CPK 内。解包后得到 `00000.bin`（或 `00000.xml`），这是需要编辑的文件。
- PS3 注意：修改 CPK 后，建议通过更新 PKG 的方式加载，而不是直接替换原文件；若替换 `GAMES` 或 `game` 目录，需先删除主机内安装数据再重新安装才会生效。更高效的方式是用 TrueAncestor PKG Creator 将修改后的 `RPW_DATA.CPK` 封入补丁 PKG 安装。

## 2. 工具清单

| 工具 | 用途 |
|---|---|
| cpk_unpack0.77 或 CriPakGUI | 解包 `RPW_DATA.CPK`，得到 `00000.bin` |
| CRI Packed File Maker | 将修改后的目录重新打包为 `RPW_DATA.CPK` |
| TrueAncestor PKG Creator | PS3 端封装修改补丁 PKG，免重装数据 |
| 静态修改器（如有） | 直接载入 `00000.bin` 编辑机师/机体数据，降低手动计算偏移的风险 |

## 3. 换乘代码结构与写法

静态修改中，换乘（乗り換え）以“处理指令块”的形式写入 `00000.bin`。每条指令块以“处理ID”开头，后跟一系列参数。

模板：

```text
〖乗り換え〗
処理ID[1]
Ｚガンダム（０）（カミーユ）
3,        -- 乗り換え NORIKAE
-1, -1,   -- フラグ条件 : なし
-1, -1,   -- フラグ操作 : なし
107,      -- Ｚガンダム（０） ZGN_0
154,      -- カミーユ CAMIYU
false,    -- false : メインパイロットのデータ
false,    -- false : サブパイロットの終端でない