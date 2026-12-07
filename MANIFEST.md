# 空状态原型基线 (Pure Baseline)

> 这是**空状态原型基线**：仅有中性身份、空记忆/关系/审阅/检查点、白名单工具与测试。
> 不包含任何用户运行数据、会话记录、个人记忆、关系状态、任务文件或活跃记忆库内容。

## 元信息

- version: v0.11.36-20261207-日常记忆定稿模板
- git HEAD: dcd313ed87bc6601507bef3858033ff00d83e320
- 载荷文件数（不含本文件与 FILES.sha256）: 180
- 载荷字节数（同范围）: 2804521

## 校验说明

- 全部 `.mjs` 已通过 `node --check`。
- `_状态/tests/regression.test.mjs` 已在合成临时库上通过（`VALIDATION-regression.log`）。
- 白名单机制保证：打包器从未读取、复制任何用户运行状态数据。
- **未验证**：真实宿主长期运行、实际行为改善与跨平台效果；合成接口及恢复测试见`VALIDATION.json`。

## 参见

- `README.md` — 项目接口说明
- `NOTES.md` — 使用与边界说明
- `SOURCE.json` — 白名单文件路径/SHA256/HEAD 与版本
- `VALIDATION.json` — 校验结果与范围声明
- `FILES.sha256` — 全文件哈希清单 (不含清单自身)
