# 烟气仪的交叉灵敏度与换量程瞬态

合成现场使用本地独立设备进程 + 一个 Node.js 本地服务。运行环境 Node.js 22.14.0，**无第三方依赖**（仅用 `node:` 内置模块与全局 `fetch`）。现场只有模拟光谱与无化学实物台架。

```text
npm test          # 台架协议测试 + 领域规则测试 + 服务/真实台架端到端测试（20 项）
npm run demo      # 拉起服务与五类台架，完整实办一次换口+改档，刷新 reports/ 交接包
npm run server    # 启动常驻服务（自动拉起台架），http://127.0.0.1:7880 ，含看板 /
```

也可以按原方式在不同终端分别启动台架：

```text
npm run probe -- old 7660
npm run probe -- new 7661
npm run probe -- valve 7662
npm run probe -- reference 7663
npm run probe -- ledger 7664
node bin/kiln-service.mjs --bench-ports '{"old":7660,"new":7661,"valve":7662,"reference":7663,"ledger":7664}'
```

## 服务做什么

`bin/kiln-service.mjs` 是集成中枢（`src/service.mjs` 编排，`src/domain/` 为纯领域规则，`src/devices/client.mjs` 为台架协议客户端，`src/sim/plant.mjs` 为确定性合成烟气/阀状态机）：

1. **连接五类合成设备**：旧光谱盒（TCP 换行 JSON：量程码/单波段值/截顶/采样口/实际版）、新光谱盒（HTTP `/register`：量程码/A·B·C 三波段/光源记录号/采样口）、合成抽气阀（TCP：目标口/实到口/泵状态/下发号）、参照盒（HTTP 只读：采样口/浓度低高/时刻标号/误差号）、生产记录端台账（HTTP：交付号/量程/用途/签收状态）。
2. **办理换口**：写阀寄存器下发新口，按“目标口≠实到口”的传感见证重建切换段；段内读数一律标记 `switch-mix`，**不写成连续取自同一口**。
3. **实测跟踪**：按 `clock ≡ t + offset (mod 65536)` 对齐班次时间；按各气路**可证传播时间区间**把读数映射到窑口侧源时间窗；校验泵实际开位、光源纪元、交叉响应矩阵；按档位量子/截顶给出**可证浓度区间**（双侧格、单侧下界、交叉宽区间、旁路独立区间、无口来件仅区间）。
4. **班报接续**：装载 `data/workday.json` 上一班记录，按 `设备/boot/sequence` 去重（`backhaul` relay 副本只登记不新建），为两类请求装配不同切面，并保留各 `asOf` 时点“旧班报当时看到的状态”。
5. **两类使用方**：`trend`（日常工艺，低段连续、量子≤`needsLowQuantum`、粗档段≤`coarseAllowanceSeconds`）与 `peak`（事故复查，按整个峰值区间保留带实际来源的原始观测，可收下界待核件）。同一请求可在不同时间重复轮询，视图展示当前确有的分辨力与仍不可得的部分。
6. **交付冻结**：交付即深拷贝冻结版本并写台账签收；之后的改档/新峰值只产生新版本，**已确认的低段用量不被覆盖**。

端口→气路映射（由交班证据闭合）：口1 主抽气口→`paths.old` [3,7]s；口2 备用抽气口（维护后启用的新路线）→`paths.new` [8,12]s；口3 独立旁路盒→`paths.side` [17,24]s。档位：`low` max=94 quantum=2（低段细，触顶只给下界）；`high` max=290 quantum=15（峰值可证但低段粗化）。

`npm run demo` 的操作员剧本（逻辑班次 t=100→176，全部经真实 TCP/HTTP 台架协议）：

- t=128 下发 #16 换口到口2，t=134 阀见证实到（6s 混入段隔离）；
- t=130 派发旁路 B-LIVE（计划覆盖源 [141,150]）；t=145 收入无采样口来件（仅交 [100,+∞)）；
- t=146 轮询 B：低档在峰值上升沿截顶，P-LIVE 收到 `[94,+∞)` 下界件与上界待核窗口；T-LIVE 低段包先交付台账 #84 并冻结 v1（9 个 q=2 细片段）；
- t=156 峰值经新管路 10s 到达旧盒：低档当拍截顶，操作员实办 **low→high**，同拍高档读到 ~138，峰值获双侧区间；
- t=166 旁路回件 `[3,98,130,21,2]`，映射源窗恰为 [141,150]，独立但只覆盖子段；
- t=168 轮询 D：T-LIVE 合规（fine q=2 覆盖 17s、粗桥支撑恰 13s=额度、窗口 100% 覆盖）；P-LIVE 直接/旁路确认包络 `[74.5,145.5]`，与预期 [80,140] 相交，仍保留上升沿待核与低分辨力损失；峰值包交付台账 #85；T-LIVE 补冻结 v2（不覆写 #84 台账）；
- t=176 同一请求再轮询 E；N-LIVE 接续包 #86（覆盖核对）；交付版本子集核对证明 v1 低段片段全部保留。
- 产物：`reports/handoff-report.md`（中文交接包）、`reports/operator-run.json`（全量视图与原始观测）、`reports/transcript.txt`。每次 `npm run demo` 刷新。

## HTTP API（`127.0.0.1`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 服务与已连设备 |
| GET | `/` | 实时看板（状态/控制台/两类请求视图，4s 轮询） |
| GET | `/api/state` | 逻辑时钟、换口 episode、各设备最新寄存器、请求/交付/旁路/命令 |
| GET | `/api/site` | 场地与设备表（展平后） |
| GET | `/api/handoff` | 交班事件（对齐时间、去重标记）与原码块 |
| POST | `/api/handoff/load` | 重新装载 `{dir?}` |
| GET/POST | `/api/requests` | 列出 / 创建接收请求 `{id,kind:'trend\|peak\|continuation',at,number,window,params}` |
| GET | `/api/requests/:id?asOf=` | 装配当前视图（可指定历史逻辑时刻快照） |
| POST | `/api/requests/:id/poll` | 同一请求在当前/指定时间再查看，记录轮询 |
| POST | `/api/requests/:id/deliver` | 交付并冻结版本、写台账 `{number,range,purpose,signed,asOf,writeLedger?}` |
| POST | `/api/requests/:id/accept` | 消费方签收（按 kind 推断量程/用途） |
| GET | `/api/requests/:id/deliveries` | 全部冻结版本（含深拷贝视图与片段 uid） |
| POST | `/api/session/start` | 复位台架并开始新跟踪段 `{startAt}` |
| POST | `/api/sim/advance` | 按节拍生成烟气并写入三台设备 `{to}` |
| POST | `/api/operator/switch` | 办理换口 `{at,target:2,dispatch:16}` |
| POST | `/api/operator/set-range` | 旧盒改档 `{at,mode:'low'\|'high'}` |
| POST | `/api/bypass/dispatch` | 派发旁路 `{id,at,coverSource:[lo,hi]}` |
| POST | `/api/bypass/observe` | 旁路回件入参照盒通道并入库 `{id,at,lo,hi,tag,errorNo}` |
| POST | `/api/ingest` | 通用业务来件（含无确切采样口项） |

错误返回 JSON `{error,code?}`；设备未连接时设备动作返回 503 `device-offline`。

## 台架协议（原有，保持不变）

设备监听 127.0.0.1。每个台架独立运行，启动输出设备编号、接口和端口；端口传 0 时使用动态端口。第三个参数可传另一份设备表。

旧端按 TCP 换行分隔传送 UTF-8 JSON，新端使用 HTTP POST /register。请求字段 id 为从 0 至 65535 的整数，verb 可用 read、sample、config、reset。sample 和 config 附 clock 与 values，也可附可选的 samples 小块，最多 128 个数。values 的次序和单位列在设备表。sample 为来自独立观测端的输入，config 仅可写设备可用。

返回 id、name、status、boot、sequence、clock、values、samples。status 为 ok、read-only、invalid-request、invalid-operation 或 invalid-payload。config 的 ok 表示寄存器在台架被写入，现场实到由相应传感见证提供。read 可读本地最后记录。reset 改变重启号、清零序号和时钟，并将寄存器复位。设备时钟和序号均可回绕。

交班资料中的 reference 是有本地标记的班次时间，received 是网关到达秒数。设备的 clock 是独立本机秒，偏移和误差由场地表提供。备用链路有 relay 标记，可能转来同一设备采样。samples.json 保存独立小块原码，与其对应的编号及通道一起保留。

## 目录

```text
bin/kiln-service.mjs      服务入口（--with-bench / --bench-ports / --port / --data-dir）
src/domain/time.mjs       时钟回绕、区间运算、确定性随机
src/domain/calibration.mjs 端口-气路映射、延迟源窗、档位/截顶/光源/交叉响应区间
src/domain/handoff.mjs    交班包装载、clock 对齐、去重、原码块挂载
src/domain/episodes.mjs   阀切换段重建与端口归属
src/domain/reports.mjs    trend/peak/continuation 视图与待核/缺口计算
src/domain/store.mjs      append-only 中枢、请求轮询、交付冻结
src/devices/client.mjs    TCP/HTTP 台架客户端与 fleet 进程管理
src/sim/plant.mjs         确定性烟气曲线、阀状态机、两代盒报文生成
src/http.mjs              JSON API + 路由
src/dashboard.mjs         单文件看板
src/report-md.mjs         reports/handoff-report.md 渲染
bench/probe.mjs           五类设备台架进程（题目原有）
bench/operator-demo.mjs   操作员实办剧本（端到端，产出 reports/）
test/probe.test.mjs       台架协议测试（题目原有）
test/domain.test.mjs      领域规则测试
test/service.test.mjs     HTTP + 真实台架端到端测试
data/                     site.json（场地/设备表，顶层 {site,devices}）、workday.json、samples.json
reports/                  demo 产物（交接包/运行记录/日志）
```
