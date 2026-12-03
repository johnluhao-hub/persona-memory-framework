# 离线回归测试

在纯净工作副本根使用 Node.js 24 或更高版本。测试使用临时库与合成响应。

```powershell
node --import ./_状态/tests/offline-model-guard.mjs --test "_状态/tests/*.test.mjs"
node --test 框架基线/pure-baseline.test.mjs
```

第一条覆盖框架回归，第二条检查打包白名单、隐私、完整性及失败条件。依次执行以免同时运行两套完整回归。包内 VALIDATION.json 记录此发行件的实际测试数量和通过数。

fuzzy-anchors.test.mjs 覆盖三档独审、证据引用和已审表达纠错，qq-channel.test.mjs 覆盖群库隔离与来源，queue-recovery.test.mjs 覆盖有界恢复。部署和自然对话证据按目标机实际情况另外记录。
