---
skill_name: 机战Z天狱篇_机体数据识别
version: 1.0
platform: PS3 / PSVita
game: 第3次スーパーロボット大戦Z 天獄篇
scope: 静态修改 / 00000.bin / 机体数据结构 / 字段偏移与识别
risk_level: 中高
---

# Skill：机战Z 天狱篇 机体数据识别

## 1. 数据位置与整体结构

### 1.1 目标文件

机体数据位于解包后的 `00000.bin` 中。解包流程：`RPW_DATA.CPK` → `cpk_unpack0.77` → `00000.bin`[reference:0]。

### 1.2 起始偏移与步长

**第一台机体从 `0x38E00` 开始，每台机体固定占 96 字节（`0x60`）**。第 `n` 台机体的起始偏移为：

```text
0x38E00 + (n - 1) × 0x60