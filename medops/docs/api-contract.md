# 急救设备巡检系统 · 接口契约 v1

> 本文档是 server / admin / h5 / ams-shim / deploy 五个组件的**唯一对齐基准**。
> 实现与本文冲突时，以本文为准；发现本文有误，先改本文再改代码。

## 0. 总原则

- 前缀 `/api`，JSON over HTTPS。鉴权：`Authorization: Bearer <accessToken>`。
- **所有 id 在 JSON 中一律为字符串**（服务端内部为 SQLite 整数自增，出入口转换），避免 H5 端 `'12' !== 12` 类错误。
- **响应形状对齐 H5 现有数据结构**（H5 视图层不改，只换 API 对象内部实现）。
- 业务日期（今天/周一/月份）**只信服务端**，按 `Asia/Shanghai` 计算。周=周一日期 `YYYY-MM-DD`；月=`YYYY-MM`。
  - 周归属算法（服务端 `period.service.js` 与 H5 同名函数保持一致）：
    - `wkOf(d)`＝d 所在周的周一；
    - `wksOfMonth(m)`＝周一落在 m 月内的**全部**周（月签就绪、周签进度分母都用全部周；
      旧版只取「已开始的周」，月初签完第一周就能把整月签掉并锁死，已废弃）；
    - `signMonthOf(d)`＝`moOf(wkOf(d))`：一天的记录归哪个月的月签管，看它所在的周归哪个月
      （例：2026-08-01 属于 07-27 那一周 → 归 7 月；2026-09-02 属于 08-31 那一周 → 归 8 月）；
    - `monthSpan(m)`＝月签覆盖范围：第一周周一 ～ 最后一周周日（首尾可能跨到上月末、下月初）。
  - **签字规则**：可以补签过去的日期，不能提前签；签字即锁定；作废必须自上而下（先月签、再周签、再日签）。
- 错误统一 `{error:{code,message,retryAfter?}}`，HTTP 状态码语义化。code 枚举：
  `BAD_INPUT` `UNAUTHORIZED` `KICKED`(账号被禁用) `FROZEN`(登录冻结,423) `PROBE_COOLDOWN`(设备枚举冷却,429)
  `FORBIDDEN` `MUST_CHANGE_PASSWORD`(密码被重置后未改,403) `NOT_FOUND` `LOCKED`(已签锁定) `NOT_READY`(前一级未签齐)
  `EARLY`(周期未开始/未结束) `CONFLICT` `RATE_LIMITED`。
- 登录成功同时下发 httpOnly Cookie `sid`（SameSite=Lax, path=/api），**仅用于 `<img>`/下载类 GET**
  （`/api/files/*`、`/api/export/*`、`/api/ams/files/*` 同时接受 Bearer 或 Cookie；其余端点只认 Bearer）。
  sid 的 JWT 带 `typ:'sid'` 与签发设备号：拿 sid 当 Bearer 一律 401；签发它的设备已没有有效登录
  （退出、被吊销、停用、重置密码）时 sid 随之失效。
- 待改密（`mustChange`，管理员重置密码后）：除 `/auth/me`、`/auth/change-password`、`/auth/logout`、`/time`
  外的接口一律 403 `MUST_CHANGE_PASSWORD`。
- 服务端只信一层反向代理（`TRUST_PROXY`，默认 1）：`req.ip` 取代理追加的那一项 X-Forwarded-For。
- 角色：`inspector`(巡检员,可多科室，逐个分配) / `dept`(护士长,一个或多个科室，**自动包含所绑科室的全部下属科室**) / `equip`(设备科,全院) / `admin`(超管)。
- 科室树：`depts.parent_id`（迁移 010）。任何科室可以有一个上级科室，层数不限、不能成环；上级科室本身照常巡检。下属科室是完整的巡检单位（自己的设备、巡检员、日签/周签/月签，规则不变）。护士长的范围 = 绑定科室 ∪ 其全部下属（每次请求现算，新建下属立即生效）；`/api/auth/me` 的 `deptIds` 已展开，`deptId` = 第一个绑定科室。
  `equip`、`admin` 可用管理后台；数据范围过滤在**服务端**执行。

## 1. 认证

### POST /api/auth/login（匿名）
Header `X-Device-Id: <客户端UUID>`（H5/admin 首次生成后存 localStorage）。
Body `{username, password}`。
校验顺序：① 设备+IP 枚举冷却（同一「设备+IP」2 分钟窗口失败≥8 → 429 PROBE_COOLDOWN，不区分账号是否存在；
另有同一 IP 失败≥60 的宽上限，只拦脚本换设备号。医院共用出口 IP，不能单按 IP 计）
② 账号不存在 → 401 UNAUTHORIZED（文案与密码错相同："账号或密码不正确"）
③ 冻结中 → 423 FROZEN + retryAfter 秒 ④ 已禁用 → 403 KICKED("您的账户已被禁用，请联系设备科")
⑤ bcrypt 失败 → 计数+1，满 5 次冻结 5/10/15…分钟递增（轮次不封顶），返回 401（若此次触发冻结返回 423）
⑥ 成功 → 清零该账号失败计数与冻结轮次（**不清**设备+IP 的失败计数），返回：
```json
{ "accessToken":"<jwt 30min>", "refreshToken":"<random 43ch>", 
  "user":{"id","username","displayName","role","deptId","deptIds":["..."],"mustChange":false} }
```
JWT payload: `{sub, role, deptIds, dn}`。refreshToken 30 天，服务端只存 sha256。

### POST /api/auth/refresh（匿名）
Body `{refreshToken}` + Header X-Device-Id。轮换：旧 token 吊销、发新对（响应同 login），新 token **沿用原设备号**。
先判账号状态：已停用 → 401 KICKED。已吊销 token 被重放 → 吊销该用户该设备全部 token，401。
请求头设备号与签发设备不一致 → 按盗用处理，吊销该组并 401。**H5"一键登录"即存 refreshToken**（不再存密码）。

### POST /api/auth/logout（匿名即可）— 吊销 body 里的 refreshToken + 清 cookie（access 过期后也能退出）。
H5：勾了「记住此账号」的退出时不吊销（留给一键登录）；移除记住的账号时再吊销。
### GET /api/auth/login-state?username=（匿名，限流 30/min/「设备+IP」）
→ `{frozen:bool, retryAfter?:sec, disabled:bool}`。仅当该 X-Device-Id 曾成功登录过该账号才返回真实
`disabled`；否则 disabled 恒为 false（防枚举）。frozen 可如实返回。
### GET /api/auth/me（登录）→ user 对象（同 login.user）。禁用账号返回 401 KICKED。
### POST /api/auth/change-password（登录，待改密也可调）Body `{oldPassword,newPassword 6–64 位，不能与原密码相同}`。
成功后清 mustChange；该用户**其它设备**的 refreshToken 全部吊销，当前设备保持登录。
### GET /api/time（登录）→ `{now:"YYYY-MM-DD HH:mm", date:"YYYY-MM-DD", week:"YYYY-MM-DD", month:"YYYY-MM"}`
H5 启动后所有 today()/wkOf(today())/moOf(today()) 用它（S.date/S.week/S.month 初始化 + 每次进入首页刷新）。

## 2. 巡检业务（H5 主用；管理后台读共用）

数据形状（与 H5 localStorage 结构一致，仅 sign.dataUrl → sign.url）：
```
dept   {id,name,parentId,code,sort,status:'on'|'off',startDate,work:{mode,modes:[{from,mode}],marks:{日期:{kind,note,by}}}}   # work：巡检日规则（见下面「巡检日与休息日」）； parentId：上级科室 id，'' = 顶层；startDate：应巡起算日 = max(科室起算日, 巡检起算日[系统设置 inspect_start，可空])；科室起算日 = 最早记录早于建科室日时取最早记录，否则取建科室后的第一个周一（当天是周一就是当天）
device {id,deptId,catName,code,name,model,location,status:'in_use'|...,serial}   # code：必填，「/」= 没有编码（可多台），其他值全院唯一（区分大小写，库里 ux_devices_code 部分唯一索引）；serial：出厂序列号，选填，≤60 字，「/」或空 = 没有/未录（可重复），其他值全院唯一（不区分大小写，程序判重）；两者「无/-/、/／/暂无/不适用/N/A」一律归一为「/」。列表排序：有编码的在前按编码，「/」的在后按名称
        # 有效期三字段 expiryDate/expiryNote/remindDays 只由 /api/admin/devices 返回，
        # H5 侧的 GET /api/devices 不含（H5 的有效期数据走 /api/stats/expiry）
member {id,deptId,name,title,status:'on'}
record {id,deptId,date,checks:{[deviceId]:'ok'|'ng'},notes:{[deviceId]:string},
        sign:null|{name,title,url,opinion,at,userId},inspectorId,inspectorName,createdAt,updatedAt}
        # 名字一律显示当前名（按账号 / 签字人名单 ID 关联），关联对象删除后显示签字当时的快照
weeksign  {id,deptId,week,sign:{name,title,url,opinion,at},stat:{checked,ng,days},at}
monthsign {id,deptId,month,sign:{...同上},stat:{checked,ng,weeks},at}
```
`sign.url` 形如 `/api/files/<fileId>`（H5 的 `<img src>` 直接可用，靠 Cookie 鉴权）。

| 端点 | 角色/范围 | 说明 |
|---|---|---|
| GET /api/depts | 登录；按角色过滤 | inspector→deptIds，dept→本科室，equip/admin→全部（含 status，前端自行忽略 off） |
| GET /api/depts/:id | 登录+范围 | 单科室 |
| GET /api/work-calendar | 登录 | 全院工作日历 `[{date,kind:'rest'\|'work',name}]`（法定节假日 / 调休上班），手机端判定休息日用 |
| GET /api/devices?deptId= | 登录+范围 | 该科室设备（品类/台数由前端从列表计算） |
| GET /api/members?deptId= | 登录+范围 | 签字人名单 |
| GET /api/records?deptId=&from=&to=&limit=&active= | 登录+范围 | deptId 可省（inspector=其全部科室）；含 sign 但不含图片体。`limit=N`（≤1000）只取最近 N 条、按日期从新到旧返回；`active=1` 只要启用中的科室（手机端「记录」页用） |
| GET /api/records/:deptId/:date | 登录+范围 | 无记录返回 404。附 `deviceInfo:{[deviceId]:{id,deptId,code,name,catName,status}}`：这天勾过的设备的当前信息（含已调到别的科室的），科室后台据此显示明细 |
| PUT /api/records/:deptId/:date | inspector+范围 | Body `{checks,notes}` 整体覆盖。拒绝：date>今天(EARLY)、该日已签(LOCKED)、该日所在周已周签(LOCKED)、`signMonthOf(date)` 已月签(LOCKED)、科室已停用(BAD_INPUT)。checks 键须为规范正整数、≤2000 个；只能勾本科室**在用**设备，或这条记录里本来就勾过的设备（当天被调拨/停用的，早上做过的保留） |
| POST /api/records/:deptId/:date/sign | inspector+范围 | Body `{dataUrl,opinion}`。签字人 = 登录的巡检员本人（不信前端传的姓名）。校验同上+PNG magic bytes+解码≤1MB。落盘后返回完整 record |
| GET /api/weeksigns?deptId=&from=&to= | 登录+范围 | from/to 匹配 week 字段；from 不是周一时对齐到所在周周一 |
| POST /api/weeksigns/:deptId/:week/sign | dept+范围 | Body `{memberId,dataUrl,opinion}`，签字人必须是本科室签字人名单里的在用成员。校验：week 是周一(BAD_INPUT)；周一 > 今天(EARLY)；该周的**巡检日全部已日签**才能签（每天巡检的科室 = 周一到周日 7 天；休息日不要求）——有已到却没日签的巡检日 → NOT_READY（指明日期），还有没到的巡检日 → EARLY（所以最早在最后一个巡检日签完当天；周末休息的科室 = 周五）；整周都是休息日 → NOT_READY「不用周签」；(dept,week) 未签过(LOCKED)。stat 服务端重算 |
| POST /api/monthsigns/:deptId/:month/sign | equip/admin | 签字人 = 登录账号。校验：月份 01–12；`requiredWeeks(month, startDate, due)` 的周都已周签（= 归属该月、周日不早于科室 startDate、且至少有一个巡检日的周；整个月都在 startDate 以前时 = 全部周，补签以前的月份不放宽）——有该签未签的周 → NOT_READY，最后一周还没结束 → EARLY；月未签过(LOCKED)。stat 按 `monthSpan(month)` 统计（= 各周之和） |
| GET /api/monthsigns?deptId=&year= | 登录+范围 | |
| GET /api/files/:id | 登录(Bearer或Cookie)+范围 | 流式 PNG，ETag=sha256，Cache-Control: private,max-age=86400 |

**就绪判定**（`period.service.js` 的 weekState/monthState，H5 同名函数同一规则）：
周签 = 该周的巡检日都有已签 record；月签 = 归属该月、有巡检日的全部周都有周签。

**巡检日与休息日**（迁移 011；判定代码 `server/src/services/workday-core.js`，H5 里有逐字相同的一份，test/workday.test.js 检查）：
某科室某天要不要日签，按顺序第一条命中的说了算：
1. 科室起算日 startDate 以前 → 不要求（原规则）；
2. 这一天单独安排了「休息」/「上班」（dept_day_marks，护士长或设备科标）→ 按安排；
3. 科室巡检日规则（dept_schedules，按生效日期，没有 = 每天）：**每天** → 天天要求（节假日也要）；**工作日** → 跟全院工作日历（work_calendar）：放假的日子不要求、调休上班的日子要求，其余周一到周五要求、周六周日不要求。

休息日：不要求日签、不提醒、不算缺签、不算应巡天数；有人巡检照常能录、能日签（完成率里另计「休息日另签」，月报照常列出、表头标「休」）。
改动不能让已签的变成缺签：改巡检日规则 / 工作日历 / 单天「上班」会让某个已周签的周（或已月签的月）多出没日签的巡检日 → 409 CONFLICT（提示最早能从哪天起）；已周签 / 已月签的日子不能再单独安排（409）。
⚠ 旧版周签只看「已到的天」（周一签完当天就能签本周）、月签只看「已开始的周」，都属于提前签，已废弃。

## 3. 管理后台（equip/admin；标注 admin 的仅 admin；标注 dept 的护士长也可用、只限本科室）

**科室后台**：护士长（dept，单科室）也能登录电脑后台。devices / members 的全部接口（含 batch、import-template、import）
和导出接口对 dept 开放，范围 = `visibleDeptIds(user)`：列表只返回本科室；`?deptId=` 指向别的科室、读写别科室的设备 / 签字人、
新增到别科室、PATCH 把设备调到别科室、batch 里夹带别科室的设备 → 403 FORBIDDEN。导入时别科室的行、编码 / 序列号对上别科室设备的行逐行报错不导入。
users / depts / signs/void / oplog / audit / import/legacy / ams 仍只给 equip/admin（或 admin）。巡检员（inspector）不能登录电脑后台。

| 端点 | 说明 |
|---|---|
| GET/POST /api/admin/users; PATCH /api/admin/users/:id | 建号/改 displayName/role/deptIds/status。**status→off 时吊销其全部 refreshToken**。POST body `{username,password,displayName,role,deptIds:[]}`。护士长恰好 1 个科室（PATCH 按最终角色+科室校验）。管理员账号的创建/修改/重置/解冻、授予管理员角色仅 admin 可做；不能停用自己、不能改自己的角色；至少保留 1 个启用的管理员。列表返回 `frozenUntil`/`frozenSec` |
| POST /api/admin/users/:id/reset-password | → `{password:"一次性初始密码"}`，置 mustChange，清冻结，吊销其全部 refreshToken |
| POST /api/admin/users/:id/unfreeze | 解除密码连错冻结（不改密码），冻结轮次清零 |
| PATCH /api/admin/users/:id 的 `username` | 可改登录账号：去首尾空白、不能有空格、最多 32 字；与其他账号判重**不区分大小写**（409 写明被谁占用）。新建账号同样规则。签字/巡检记录按账号 id 关联，改名不影响历史，登录状态保留（手机端「记住的账号」按旧 refreshToken 找到后换成新账号名） |
| DELETE /api/admin/users/:id | 删除账号。不能删自己；管理员账号仅 admin 可删，且至少保留 1 个启用的管理员。**还有有效签字**的不能删：日签（records.sign_at 非空且 sign_user_id = 该账号，或老数据 sign_user_id 为空、inspector_id = 该账号）、周签（week_signs.signed_by）、月签（month_signs.signed_by）→ 409，写明各几条、先作废（作废自上而下）。签字作废后可删；只勾选未签字的记录不挡：删除时 records.inspector_id 置空、inspector_name 刷新为账号当前姓名。科室关联、refreshToken、known_devices 级联删除，原登录立即失效 |
| GET /api/admin/oplog | 操作日志（equip/admin）。query：from/to（上海日期）、module、op、userId、result（ok/fail）、q（搜对象、说明、原始信息、操作人、改动、IP），page、size（10/20/50/100；0 = 全部，最多 5000 条，超出 capped=true）。返回 `{total,page,size,capped,items:[{id,createdAt,userId,username,userName,userRole,module,op,action,target,summary,detail,changes:[{f,from,to}],result,ip,ua,device}]}`，按时间倒序 |
| GET /api/admin/oplog/meta | 筛选项：`{modules,ops:[{module,op}],users:[{id,username,name}]}` |
| GET /api/admin/oplog/export.xlsx | 同样的筛选条件导出 Excel（最多 5000 条），导出本身也记一条日志 |
| GET /api/admin/users/import-template | 账号导入模板 xlsx：第 1 张「账号导入」（登录账号、姓名、角色、科室、初始密码、状态），第 2 张填写说明 + 现有科室名称 |
| POST /api/admin/users/import (multipart file) | 只新增。整张表先校验，**有任何一行不对就一个都不导入**：返回 `{created:0, errors:[{row,message}], warnings, accounts:[]}`；全部通过才在一个事务里新增，返回 `{created, errors:[], warnings, accounts:[{username,displayName,role,depts,password,generated,status}]}`（初始密码只在这里出现一次）。校验：账号规则同上，与系统已有账号、表内其他行判重（不区分大小写）；姓名必填；角色只能 巡检员/护士长/设备科（超级管理员不能导入）；科室名要和系统一致（忽略空格、全角半角括号差别），巡检员 ≥1 个、护士长恰好 1 个、设备科忽略（warning）；初始密码留空随机生成，填了至少 6 位；状态 启用/停用。导入的账号 mustChange=1。最多 500 行 |
| GET/POST/PATCH /api/admin/depts[/:id] | Body 可带 `parentId`（'' = 顶层；必须是已有科室；不能是自己或自己的下属 → 400），改动记操作日志「上级科室」。有巡检或签字记录的科室禁删（改 status:off）；**有下属科室的禁删**；只绑了这一个科室的护士长账号属于它时也禁删（先处理账号）。停用科室：不能再录入巡检/日签；历史统计、导出照常；在用的过期设备照常提醒 |
| GET /api/admin/depts/import-template (equip/admin) | 科室导入模板 xlsx：第 1 张表只有表头「科室名称 / 编码 / 排序 / 状态」，示例与说明在第 2 张表 |
| POST /api/admin/depts/import (equip/admin) | multipart 上传 xlsx（只读第 1 张表）。按科室名称新增或更新；编码、排序、状态留空 = 已有科室不改动（编码填「无」清空）；新科室默认编码空、排序 0、启用。状态只认 启用 / 停用；排序须为整数；文件内重名、缺名称逐行报错。返回 `{created,updated,errors:[{row,message}]}`，记审计 depts_import |
| POST /api/admin/depts/batch (equip/admin) | Body `{ids:[...],action:'status'\|'delete',status?:'on'\|'off'}`，ids ≤2000。delete 与单个删除同一规则：有巡检/签字记录、有护士长账号、本科室设备被巡检过的不删，放进 `blocked:[{id,name,reason}]`；能删的连同签字人名单、设备、账号科室关联一起删除。返回 `{updated,deleted,blocked,missing}`，单个事务；记审计 dept_batch_status / dept_batch_delete |
| PUT /api/admin/depts/:id/schedule (equip/admin) | Body `{mode:'daily'\|'workday', from:'YYYY-MM-DD'}`：从 from 起改巡检日规则（删掉 from 及以后的旧规则再插入）。会让已签的周 / 月缺签 → 409。返回 `{modes,mode}`；记操作日志 dept_schedule。GET /api/admin/depts 每个科室带 `workMode`（今天的规则）、`workNext`（以后才生效的改动或 null） |
| GET /api/admin/workdays?deptId=&month= (dept 限本科室) | 月历：`{deptId,deptName,month,start,mode,modes,days:[{date,weekday,due,why,label,note,by,mark,cal,mode,beforeStart,signed,locked}],canSchedule}`；why ∈ markWork/markRest/daily/calWork/calRest/weekend/workday；locked = 所在周已周签或所属月已月签 |
| PUT /api/admin/day-marks (dept 限本科室) | Body `{deptId,date,kind:'rest'\|'work'\|'',note}`，'' = 恢复默认。已锁定的日子 409；改成「上班」会让已签的周缺签 → 409。巡检员不能用。记操作日志 day_mark |
| GET /api/admin/work-calendar (dept/equip/admin)、PUT (equip/admin) | PUT Body `{from,to,kind:'rest'\|'work'\|'',name}`：一段日期（≤62 天）设为放假 / 调休上班，kind '' = 删除这段；name 必填（删除除外）。只影响巡检日是「工作日」的科室；会让已签的周缺签 → 409。返回 `{...,list}`；记操作日志 work_calendar |
| GET /api/admin/settings (dept/equip/admin) | `{inspectStart:'YYYY-MM-DD'|null}`：巡检起算日 |
| PUT /api/admin/settings/inspect-start (equip/admin) | Body `{date:'YYYY-MM-DD'|''}`。空串 = 清除。须为真实日期、**周一**、不晚于本周周一，否则 400 BAD_INPUT。设了之后：这天以前的日子、周、月不提醒（stats/unsigned、手机端提醒）、不算缺签（completion 应巡天数 / 已日签天数 / 周签进度、month-states）；起算日所在月的月签只要求 requiredWeeks，月签统计、月报（monthly.xlsx 的日期列、异常、周签）也从起算日算；整月都在起算日以前的月份照实（按科室自己的起算日）。以前已签的不受影响。记操作日志（系统 / 修改巡检起算日，改前改后）。存于 settings 表（迁移 009） |
| GET/POST/PATCH/DELETE /api/admin/devices[/:id] (dept 限本科室) | 台账维护。code / serial 判重见 device 定义，重复 → 409 CONFLICT，message 写明被哪个科室的哪台设备占用；PATCH 只在 code / serial 有变化时判重（判重之前录入的重号不挡别的编辑，体检会列出）。有效期入参 `{expiryDate,expiryNote,remindDays}`：日期须为真实存在的 `YYYY-MM-DD`（空串=不适用）且年份 ∈ [1970, 今年+30]（挡两位年份误输入与 2026→2062 手滑），remindDays 为 0～365 的整数，非法→400 BAD_INPUT。DELETE depts 时若本科室设备被任何巡检记录引用→409（设备可跨科室调拨，不能只看本科室有无 records）。status 只能是 in_use/repair/retired/scrapped，其它值 400（报错里带上原值）。DELETE devices：被巡检记录引用→409 CONFLICT，message 写明记录天数、最近日期，并提示改为停用/报废（作废签字不删巡检记录）；删除成功记审计 device_delete |
| GET /api/admin/devices/import-template | 下载 xlsx 模板（列：科室名称/设备品类/设备编码/设备名称/型号/位置/状态/有效期/提醒提前天数/序列号；序列号列为文本格式）。导入时按表头找「序列号」列：没有这一列或留空 = 不改动，填「清空」清空（填「无」等 = 「/」），单元格是 ≥16 位的数字（Excel 已截断）或超过 60 字 → 该行报错 |
| POST /api/admin/devices/import | multipart xlsx≤5MB，**按 code upsert**，科室名不存在→该行报错不自动建。code 为「/」的行：有真实序列号先按序列号对应已有设备，否则按（科室, 品类, 名称, 型号, 位置）对应 code='/' 的已有设备（多重集一对一，按 id 顺序），都对不上才新增；有 code 的行若序列号属于某台 code='/' 的设备 → 更新那台并补上编码。文件内编码重复、序列号重复（不分大小写）、同一台设备被两行对应 → 后一行报错；序列号被别的设备占用 → 该行报错。每行一个保存点。→ `{created,updated,errors:[{row,message}]}`。有效期两列的写入语义：**列不存在或该格留空 = 本次不改动**（老 7 列模板重导入不会清空已录到期日），填「无/-/清空」= 清空，填日期 = 覆盖。日期必须年月日填全（不做 `new Date()` 宽松兜底），状态须命中白名单否则整行报错 |
| GET/POST/PATCH/DELETE /api/admin/members[/:id] (dept 限本科室) | 签字人名单。同科室重名 → 409；不能改科室（400）；改名后历史周签显示新名 |
| POST /api/admin/signs/void (admin) | Body `{type:'day'|'week'|'month',deptId,key,reason}`。作废签字（记录退回未签态）。**必须自上而下**：周签在时不能作废其中的日签，月签在时不能作废其中的周签（409 LOCKED）。reason 去空白后不能为空。审计记下原签字人、时间、签名图、统计 |
| POST /api/admin/import/legacy[?dryRun=1] (admin) | Body = H5 导出的 `{depts,devices,members,users,records,weeksigns,monthsigns}` JSON，事务导入（users 密码重置为随机+mustChange）。返回 `{imported:{各类新增条数},passwords:{账号:初始密码},errors:[{where,message}] 跳过的,warnings:[{where,message}] 导入了但要留意的,dryRun}`。每条一个保存点：缺必填项（科室名/签字人姓名/账号名；设备编码和名称都没有）或单条出错只跳过该条，不整单失败。设备没写编码按「/」导入（汇总一条 warning），「/」设备与 Excel 导入同样按序列号、再按（科室, 品类, 名称, 型号, 位置）对应已有设备，重复导入不重复新增；序列号被别的设备占用 → 该项不导入 + warning。不导入：今天以后的记录、周日在今天之后的周签、最后一周周日在今天之后的月签（会锁住本周/本月）。已结束周期里不符合签字规则的周签/月签照原样导入并逐条 warning。设备状态按同义词换算（active→in_use、inactive/停用→retired、报废→scrapped，表同迁移 005），认不出的新设备按 in_use + warning、已有设备保持原状态；空品类记「未分类」；已有设备只更新 JSON 里给了值的字段。巡检人/日签人关联账号（旧 id 映射，或显示名全库唯一匹配），周签人关联本科室签字人名单，月签人按显示名关联设备科/管理员账号；周签/月签没带 stat 时按库里记录现算。dryRun=1 完整执行后整体回滚，不写数据和签名图文件、不生成密码、不记审计 |
| POST /api/admin/devices/batch (equip/admin；dept 限本科室) | Body `{ids:[...],action:'status'\|'delete'\|'transfer',status?,deptId?}`，ids ≤2000。transfer：批量调拨到 deptId（目标也须在操作人范围内，否则 403），每台记一条 device_transfer 日志，返回 `updated`。status：全部改为该状态（只认四个值）；delete：没有巡检记录的删除，有记录的不删、放进 `blocked:[{id,code,name,days,last}]`。返回 `{updated,deleted,blocked,missing}`，单个事务；记审计 device_batch_status / device_batch_delete |
| GET /api/admin/audit?from=&to= | 审计日志 |

## 4. 统计与导出（equip/admin；dept 只限本科室：stats 与 export 都可用，指定别的科室 → 403）

| 端点 | 说明 |
|---|---|
| GET /api/stats/unsigned | → `{days:[{deptId,date}...最近7天未日签，不早于科室起算日，无在用设备的科室不算], weeks:[{deptId,week}上周及更早未周签，最多 12 周], months:[{deptId,month}最后一周已结束、覆盖范围内有记录、未月签的月，最多 12 个月]}`。只含启用中的科室 |
| GET /api/stats/completion?month=&deptId= | 按科室（每行带 parentId，后台按科室树排序并给有下属的科室加「合计」行）：应巡天数（从科室起算日算，只算巡检日）/已日签天数（只算巡检日；休息日签了的另给 restSigned）/workMode/巡检台次/异常台次/周签进度（分母=requiredWeeks：起算日及以后的周）/月签状态/deptStatus。全院范围含「该月有记录」的停用科室 |
| GET /api/stats/ng?from=&to=&deptId=&sign= | 异常明细：[{date,deptId,deptName,deviceCode,deviceName,catName,deviceStatus,note,inspectorName,signed,signVoided}]。列出巡检员记下的全部 ng 结果（作废日签不删结果）；signed=当天是否已日签，signVoided=未签且这天的日签被作废过（据审计 sign_void）；deviceStatus=设备现在的状态。sign 可选 signed/unsigned 只看已日签/未日签，其它值 400；日期须为 YYYY-MM-DD |
| GET /api/stats/signatures?month= | 各科室签字人 × 日/周/月签次数 |
| GET /api/stats/expiry?all=&deptId= | 有效期清单：`[{deviceId,deptId,deptName,code,name,catName,location,expiryDate,expiryNote,level,days,remindDays}]`。level ∈ expired/soon/ok；默认只回 expired+soon，`all=1` 回全部已设有效期的。按紧急度→剩余天数→科室→编码排序。全角色可访问（巡检员也要看到本科室），范围由 visibleDeptIds 收窄 |
| GET /api/stats/expiry/summary | → `{expired,soon,total}`，首页角标用 |
| GET /api/stats/month-states?months=YYYY-MM,… | 各科室月度状态一次取齐（≤12 个月，全角色，范围由 visibleDeptIds 收窄；全院范围只含启用中的科室）。每项 `{deptId,month,weeks（=requiredWeeks，月签要求的周）,allWeeks（该月全部周）,start（科室 startDate）,span（=weeks[0]～该月最后一周周日；台次/异常/日签/应巡天数都只算这个范围，起算日以前当作未启用）,signedWeeks,miss,missDue,openWeeks,checked,ng,dsign（巡检日已日签）,rsign（休息日有人签的天数）,dueDays（到今天为止的巡检日天数）,span:{from,to},ms,started,ended,ready,locked}`，口径与 H5 `monthState` 逐项一致（台次按月签覆盖范围 monthSpan；`ended`=覆盖范围最后一天已过；`ms`=月签 JSON 或 null）。手机端设备科首页 / 提醒用，替代逐科室查询 |
| GET /api/export/monthly-tree.xlsx?deptId=&month= | 合并月报：deptId 及其全部下属（护士长只含自己范围）一个 Excel：第 1 张「汇总」（各科室 + 合计的应巡天数、已日签、台次、异常、周签、月签，下属缩进），后面每个科室各自的「科室名·巡检记录 / 异常清单 / 签字」。根科室不在范围 → 403 |
| GET /api/export/monthly.xlsx?deptId=&month= | exceljs 生成：设备×日期矩阵(✓/✗/空) + 异常清单 + 三级签名图(嵌图)。矩阵设备行 = 该月在本科室实际巡检过的设备（调走的注明现属科室）∪ 本科室当前在用、该月前已建档、且该月没在别的科室被巡检的设备。文件名 `巡检月报_科室_月份.xlsx`（filename*） |
| GET /api/export/ng.xlsx?from=&to=&deptId=&sign= | 异常清单表，deptId、sign 可选（同 /api/stats/ng）；末两列「当日签字」「设备现状」 |

## 5. 资产系统云同步网关（equip/admin 账号）

| 端点 | 说明 |
|---|---|
| GET /api/ams/snapshot | → `{seq, keys:{"ams:assets":{value:"<原样JSON串>",version:3}, ...}}` |
| POST /api/ams/push | Body `{deviceId, changes:[{key,value:string|null,baseVersion:int}]}`（null=removeItem）。事务逐 key：baseVersion 匹配→写入 version+1 →`{key,ok:true,newVersion}`；不匹配→`{key,ok:false,conflict:{value,version}}` 不写入。每次写入旧值进 history（每 key 留 20 版） |
| GET /api/ams/changes?since=seq | → `{seq, keys:{...变更}, files:[{id,sha256,size,deleted,seq}]}` |
| GET /api/ams/files/manifest | 全量文件清单 |
| GET/PUT/DELETE /api/ams/files/:id | 二进制体 + Header `X-Ams-Meta`(JSON,去掉 dataUrl 的记录) ；PUT ≤20MB 幂等；DELETE 置墓碑 |
| PUT /api/ams/presence | Body `{deviceId}` → `{others:[{deviceId,lastSeen}]}`（内存表，5min 过期） |

同步 key 白名单（shim 只拦这些前缀，**排除** `ams:session` `ams:ui:*` `ams:_ts` `ams:_lastBackup` `ams:migrated:*`）：
sites/areas/assets/movements/inventories/users/roles/approvals/cats/catCodes/otherCats/otherCatCodes/
otherAssets/depreCfg/locations/tags/changelog。

shim 登录对账（2026-11）：`amssync.synced`（不同步）记每个 key 上次与云端一致时的 `{v: 版本, h: 内容指纹}`。
本机值 == 云端 → 一致；本机指纹 == 记录（本机没改过）→ 用云端；云端版本 == 记录且本机改过 → 推本机；
其余（两边都变、或没有记录）→ 弹窗，显示两边条数，「用本机数据覆盖云端」需二次确认。
shim 另把资产 `receiveDate/purchaseDate/lastMaintain/warrantyEnd/disposeDate`、流转 `date` 统一成 `YYYY-MM-DD`
（包装 `XLSX.utils.sheet_to_csv`；App 写入、拉取云端、启动时各归一一次，改动推回云端）。
服务器还原：`node src/scripts/ams-restore.js [--show N | --to N --yes | --suggest]`（manage.sh ams-restore），
按 ams_kv_history 把各 key 退回到第 N 次改动（同一设备、同一账号、相邻 ≤3 秒的写入为一次）开始前的版本，走 push 同一写入路径。

资产编号规则与数据整理（2026-12）：
- 电脑资产编号 `YH-<设备形态简码>-五位数`，部门资产编号 `<部门简码>-五位数`，其他资产 `<区域简码>-<分类简码>-五位数`；
  取号 = 前缀下最大号 + 1（同 App 的 cd()），另外把所有「历史资产编号」（其他资产：备注里的「原编号：」）算进去，**编号永不复用**；
  报废、改号留下的空号是正常的。一物一码：一个编号只对应一台。
- 核心计算 `server/src/services/ams-tidy-core.js`（ES5，无依赖），服务器命令与浏览器 shim **共用一份**
  （`ams/tools/inject-shim.js` 构建时替换 shim.js 里的 `/* @@TIDY-CORE@@ */`）。
- 服务器命令 `node src/scripts/ams-tidy.js [--count | --fix --yes | --recode 编号… --yes | --split 编号… --yes | --keep 编号… --yes]`
  （manage.sh ams-tidy）：
  - 一号多台（电脑台账，数量 > 1、未报废）→ 拆成每台一条：第 1 台保留 id / 编号 / 历史，其余新 id、新编号、新部门资产编号、
    `splitFrom` 指回原记录，SN 恰好能拆成 N 个才逐台分配，固定资产编号清空，复制原记录的入库 / 签收流水（日期不变）；
  - 编号前缀和设备形态不符 → 按当前设备形态重新编号，旧号进 `historyCode`，流转的 `assetCode` 换新号（原号留在 `assetCodeWas`）；
    型号写着编号那个类别、不像当前类别的标「需要人工确认」，只在点名 `--recode` 时才改；
  - 进行中 / 暂停的盘点：核对结果复制给拆出的几台、快照（`snap`）换成逐台和新号；已完成 / 已终止不动；
  - 记录上的 `tidyIgnore: ['split'|'prefix']` = 保持原样不再提示；缺简码、拆过又被改回数量 > 1 的不自动处理；
  - 一个 immediate 事务里读最新数据、重算、走 push 写入（device_id `ams-tidy:<时间>`），审计 `ams_tidy`；
    ams-restore 把这类改动标为「服务器上的数据整理」、不当误操作推荐，可按普通改动撤销。
- shim 端（编号防呆）：录入新资产时设备形态默认不选；编号前缀和设备形态不符时表单内提示 +「重新生成编号」
  （新资产谁都能用；已有资产限超级管理员或「编辑资产 + 全院范围」的角色）；编辑保存只改了 1 条且编号变了 →
  旧号自动追加进 `historyCode`、流转和进行中的快照盘点换新号；保存后仍不符 / 一号多台 / 用了别人历史里的号 → 右下角提示；
  App 的「生成」发出历史里的号时自动跳过；提示文字含「编号」的搜索框输入旧编号 → 提示新编号；隐藏「固定资产编号」旁的「生成」。

## 6. 服务端技术栈与目录（server 组件）

Fastify v4 + better-sqlite3(WAL) + bcryptjs + @fastify/jwt + @fastify/cookie + @fastify/rate-limit +
@fastify/multipart + @fastify/helmet + exceljs + node-cron。监听 `0.0.0.0:3000`。
环境变量：`DATA_DIR`(默认 ../data) `JWT_SECRET`(必填) `TZ=Asia/Shanghai`(代码不依赖，仅日志)。
目录：`src/index.js` `src/config.js` `src/db/{connection,migrate}.js` `src/db/migrations/*.sql`
`src/plugins/{auth,error}.js` `src/routes/*.routes.js`
`src/services/{auth,period,record,file,export,import,stats,ams}.service.js`
`src/scripts/{create-admin,backup}.js`。健康检查 `GET /api/health` → `{ok:true}`（匿名）。
限流：全局 1200/min/「设备+IP」（X-Device-Id 头；没带的按 IP）——全院共用一个出口 IP，按 IP 计的话一台设备超限全院都被挡；
另有整个 IP 的总上限 `RL_IP`（默认 6000/min，0=不限），防脚本换设备号狂刷；login / change-password 60/min/IP；
login-state 30/min/「设备+IP」；export 20/min/用户；/api/health 不限。超限 429 `RATE_LIMITED`，带 `retryAfter`（秒）。
H5 遇到 429：查询和保存勾选（PUT 整份覆盖）按 retryAfter 自动等待重发（最多 2 次，显示倒计时），签字 / 登录不自动重发。
真正防撞库的是账号冻结（连错 5 次）与「设备+IP」枚举冷却。
备份：node-cron 每日 02:30 `VACUUM INTO DATA_DIR/backups/app-YYYYMMDD.db` + tar files/，保留 30 天。

## 7. 静态路径规划（nginx / deploy 组件）

```
/            → landing 统一入口页
/xunjian/    → medops/h5（巡检 H5）
/admin/      → medops/admin/dist（巡检管理后台，SPA fallback 到 index.html）
/pandian/    → medops/ams/dist（资产系统注入版：index.html + shim.js + app.bundle.js）
/api/        → 反代 api:3000（client_max_body_size 25m; proxy_read_timeout 120s）
```
证书 Let's Encrypt webroot（certbot 容器自动续期）；80→443 跳转；HSTS max-age=15552000。
缓存：/admin/assets/* 一年 immutable；所有 .html 与 /pandian/app.bundle.js no-cache+ETag。

## 操作日志（audit_log，迁移 008 起）

谁（账号、姓名、角色快照）、什么时候、在哪（IP、设备号、浏览器 / 手机）、对什么（target）、做了什么（module + op + summary）、改了哪些（changes：改前 → 改后）、成没成（result）。
只增不改，后台没有修改、删除日志的入口（服务器 reset-data 清空数据时会清掉，并留一条清空记录）。

记录的操作：
- 账号：新增、修改（含改登录账号）、停用 / 启用、重置密码、解冻、删除、批量导入
- 科室 / 设备 / 签字人：新增、修改（改前改后）、停用 / 启用、调拨、删除、批量改状态、批量删除、Excel 导入
- 签字：日签、周签、月签（手机端）、作废（原因 + 原签字人、签字时间）
- 登录：登录成功、登录失败（账号不存在 / 密码错 / 冻结 / 停用，密码不记）、退出、修改密码、登录凭证被盗用的拦截
- 导入导出：历史数据导入、导出月报、导出异常清单、导出操作日志
- 系统：服务器上的清空数据（reset-data）、资产盘点还原（ams-restore）、数据库升级时的自动修正

不单独记：巡检员每勾一台设备（每次勾选都自动保存，一天成百上千次；勾选结果和最后保存的人、时间在巡检记录里），以及普通的查看列表。
