# 项目长期约定（Claude 每次会话开始时会读这个文件）

用户是上海市浦东新区周浦医院设备科的杨潇，非技术人员，用中文沟通。

## 急救设备巡检系统（medops）线上环境

- 服务器：腾讯云，公网 IP **49.234.179.153**，root 登录（SSH 22 端口）
- 代码目录：`/opt/medops`（内容 = 仓库里的 `medops/` 目录）
- 数据目录：`/opt/medops-data`（SQLite 数据库、签名图、每日 02:30 自动备份），升级不动它
- 运维入口：`/opt/medops/deploy/tencent/manage.sh`（状态 / 日志 / 备份 / 恢复 / 升级 / 体检 / 重置管理员 / 改端口 / reset-data 清空数据只留 admin /
  ams-restore 资产盘点数据还原：服务器每份资产数据留 20 版，列出改动、撤销误覆盖，第 9 版起有 /
  ams-tidy 资产数据整理：一号多台拆开、编号前缀和设备形态不符重新编号，先列计划、yes 才改、改前备份、出换标签清单）
  给用户的命令尽量用英文子命令（reset-data、check 等）：中文在部分电脑的终端里会乱码
- 对外地址：`https://xunjian.youhukang.com`（443 端口；`/xunjian/` 手机端、`/admin/` 管理后台、`/pandian/` 资产盘点）
- 同一台机器还跑着别人的服务（8910/8911、flowdesk 等）：只动 medops 项目自己的容器，不要做影响全机的操作
- 线上当前版本：**20261210-1837（提交 9b2e564）**，2026-12-10 22:50 用户升级成功（健康检查、数据体检全部正常；迁移 011 已在线上执行）。
  升级前数据备份 /root/medops-backup-20261210-225012.tar.gz，回退命令 bash /root/medops-rollback-20261210-225012.sh。
  做下一个升级包时以 20261210-1837 为模拟起点（先装 1125 包 → 1242 包 → 1837 包，见会话 scen1210.sh）。
  ⚠ 线上的 manage.sh doctor（server-check.sh）在终端里会卡在「数据体检」：timeout 把 docker compose exec 放到后台进程组，
  一读终端就被暂停（SIGTTIN）。已修（dc() 输入接 /dev/null），下个升级包带上；在那之前让用户用
  `cd /opt/medops/deploy/tencent && bash manage.sh doctor < /dev/null`。
- 上一版：20261209-1242（提交 0b805db），2026-12-10 用户确认升级完成（含迁移 010 depts.parent_id、资产编号防呆 / manage.sh ams-tidy、
  科室树等，内容见下面「2026-12-09 已发升级包」一段）。
  **20261210-1837 的内容**：巡检日与休息日（迁移 011：
  dept_schedules / dept_day_marks / work_calendar，只加表）。科室巡检日「每天 / 工作日」按生效日期；工作日跟全院工作日历（节假日休、调休上班）；
  护士长 / 设备科可逐天标「休息 / 上班」（周末不固定的科室）；休息日不要求日签、能录能签不强制；周签只要巡检日、整周休息不用周签；
  不能把已签的周改成缺签（409）。判定代码 server/src/services/workday-core.js，h5 里有逐字相同的一份（测试检查）。
  后台新页「休息日安排」（科室月历 + 全院工作日历，带一键填入 2027 年放假安排、核对后保存）、科室管理「巡检日」一列。
  用户上线要做：周末不上班的科室改「工作日」、生效日 2026-12-07；工作日历填 2027；不固定的护士长逐天标；11-23、11-30 两周仍按 7 天。
  模拟：起点 20261209-1242 跑 33 项（含迁移 011 后崩溃回退）全过。
  手机端「安排休息 / 上班」只在护士长的周确认页（设备科手机端走月确认，没有周视图入口）；设备科在电脑后台「休息日安排」里安排。
  2026-12-10 放假前给了增强版体检 medops-server-check.sh（= deploy/tencent/server-check.sh，下个升级包起就是 manage.sh doctor）：
  加了 SSH 防护状态 / 成功登录 IP / 可疑进程和定时任务 / 网页扫描 / 巡检系统账号安全 / 数据库与备份完整性 / 7 天报错 / 磁盘估算 / 放假结论，等用户贴结果。
- 上一版：20261125-1223（提交 7e4ff17），2026-11-25 12:32 用户已升级成功（健康检查、体检全部正常；迁移 009 settings 表已在线上执行）：
  含巡检起算日（后台首页「未签提醒」下设置；用户要设 2026-11-23，以前的周不显示、不提醒、不计数，月报也从这天起——
  设好没有待用户确认）、manage.sh doctor / server-check.sh 服务器体检、后台构建降到 Chrome 64、手机端遮罩不用 inset；
  以及之前的科室后台、安卓签字页面锁定（待荣耀真机确认）、删除账号就地作废签字、manage.sh cert、操作日志（迁移 008）等。
  升级前数据备份 /root/medops-backup-20261125-123125.tar.gz，回退命令 bash /root/medops-rollback-20261125-123125.sh。
  2026-11-25 服务器体检：2 核 / 7.4G / 300G 盘用 22%，Docker 29.7.2，容器 7 天无重启，证书剩 171 天，备份正常；
  唯一问题：SSH 被暴力猜密码（/var/log/secure 里 10 万多次失败）。用户用 Mac（IP 116.234.75.147）+ FinalShell 以 root 密码登录。
  2026-11-25 12:54 用户执行了 medops-ssh-guard.sh protect（= deploy/tencent/ssh-guard.sh，下个升级包起 manage.sh ssh-guard）：
  sshd 加了 /etc/ssh/sshd_config.d/01-medops-guard.conf（MaxAuthTries 4、LoginGraceTime 30、MaxStartups 10:30:60）；
  线上 OpenSSH 低于 9.8（没有内置封禁）、软件源里没有 fail2ban → 用了防火墙限速兜底（iptables INPUT 两条 recent 规则 +
  白名单 116.234.75.147，systemd 单元 medops-ssh-ratelimit 开机恢复）。下一步待做：用户 Mac 生成密钥 → key-only 关密码登录
  （要先确认这台机器上别的系统的维护人员是否也用密码登录）。用户的 Mac 用户名 yx，给命令时 Mac 写法放前面。
  **2026-12-09 发的升级包 20261209-1242（提交 0b805db，带 ams/dist），2026-12-10 用户确认已升级**。它包含之前发的
  20261209-1033（提交 6e3e8d1，用户还没确认装没装）的全部内容，外加资产编号防呆 / manage.sh ams-tidy：
  录入先选设备形态、前缀不符红字 + 重新生成（改已有资产限超级管理员 / 资产管理员）、改号自动记历史、搜旧编号提示新编号、
  去掉固定资产编号旁的「生成」；用户线上有一批台式机挂着 YH-BJB、有数量 2 的记录，升级后要执行 bash manage.sh ams-tidy
  （先看计划再 yes，出换标签清单）；固定资产编号里那 5 条假的 YH-BJB-0000x 用户自己手动删。
  模拟：起点 20261125-1223 跑 33 项、起点 20261209-1033 跑 34 项、科室树那套 40 项回归，全过。
  1033 那一版的内容（迁移 010 depts.parent_id）：
  科室树（任何科室可选上级科室、层数不限；上级照常巡检；护士长绑上级自动管全部下属，巡检员不继承）、护士长可多科室（手机首页切换科室）、
  统计 / 首页完成率「XX 合计（含下属）」、合并月报 monthly-tree.xlsx、设备批量调拨、新建科室从建好后的第一个周一起算；附带 ssh-guard.sh。
  用户的场景：麻醉科本部也有设备，下面拆「麻醉科（门诊）」「麻醉科（急救）」两个下属，各配巡检员；护士长绑麻醉科。
  模拟从 20261125-1223 起点跑完 40 项（含迁移 010 后崩溃回退）。
- HTTPS 证书：2026-11-13 线上证书过期（ERR_CERT_DATE_INVALID），用户另买了证书，当天用独立脚本 medops-cert-update.sh
  （= deploy/tencent/update-cert.sh）换好并确认生效：泛域名 *.youhukang.com + youhukang.com，
  Xcc Trust DV TLS G3 R31 CA 签发、带完整链，**有效期至 2027-05-15**（到期前约两周提醒用户换）；旧证书备份在 /root/medops-cert-backup-20261113-130010；
  以后换证书：证书传到 /root/ 后 `cd /opt/medops/deploy/tencent && bash manage.sh cert`（20261117-2206 起线上已有这个子命令）。
  证书文件在服务器 /opt/medops/deploy/tencent/certs/server.crt、server.key（nginx 容器挂载 certs 目录本身）。
  做下一个升级包时以这个提交为模拟起点；用户每确认一次升级成功就更新这一行

## 发布更新的固定做法（用户明确要求）

用户只想「电脑上一条 scp 上传 + 服务器上执行一条命令」，不要再让他逐条执行 unzip / cp / docker 等命令。

1. 改动全部提交后，在会话里生成一键升级包：
   `bash medops/deploy/release/build-release.sh <输出目录>`
   得到一个自带代码的 `medops-upgrade-<版本>.sh`，用 SendUserFile 发给用户。
   默认只带程序（后端、手机端、管理后台、manage.sh），不带 nginx 配置、docker-compose、资产盘点；
   确实要一起更新时把相对 `medops/` 的路径加在命令后面。
2. 回复里只给两步：
   - 电脑上上传（文件下载后在「下载」文件夹）：
     - Windows（PowerShell）：`scp "$HOME\Downloads\medops-upgrade-<版本>.sh" root@49.234.179.153:/root/`
     - Mac（终端）：`scp ~/Downloads/medops-upgrade-<版本>.sh root@49.234.179.153:/root/`
   - 服务器上执行一次：`bash /root/medops-upgrade-<版本>.sh`
3. 升级包自动完成：检查环境与包完整性 → 备份数据 → 备份旧代码 → 覆盖新代码 → 重建启动 →
   健康检查（不通过自动回退）→ 数据体检（签字 + 设备状态）→ 打印总结（含数据备份下载命令、一键回退命令）。
4. 发布前先在会话里跑完测试：`medops/server` 下 `npm test`、`node scripts/smoke.js`、`node scripts/regress.js`。
5. ⚠ 服务器上的代码**只能就地覆盖文件**，绝不能删除、替换或挪动 `/opt/medops` 下的目录：
   nginx 容器以「目录本身」挂载 h5、admin/dist、deploy/landing、ams/dist、certs、nginx 配置，
   目录一换，容器里看到的还是旧目录（2026-10-14 第一次一键升级 /admin/ 403 就是这么来的）。
   改完代码后用 `docker compose up -d --build --force-recreate` 让 nginx 容器也重建、重新挂载。
   修改升级脚本后，要在模拟真实挂载语义的环境里把「正常 / 坏版本自动回退 / 包不完整 / 回退脚本 /
   SSH 断线 / 重复执行」都跑一遍再发。
   模拟的起点要是**线上当前状态**：先装上一次发给用户的升级包、再造旧数据，然后测新包；
   带数据库迁移的版本还要测「新后端已迁移、随后失败回退」——回退后旧代码必须能用迁移后的数据
   （回退只回代码，不回数据）。

## 开发约定

- 开发分支：`claude/emergency-equipment-inspection-deploy-mtxetj`（除非用户另行指定）
- 业务规则以 `medops/docs/api-contract.md` 为准：可以补签过去、不能提前签；周签要 7 天日签齐；
  月签要该月（周一在本月的）全部周签齐；签字即锁定；作废自上而下。
- 管理后台改了源码要重新构建并提交 `medops/admin/dist`（服务器直接用构建产物，不在服务器上构建前端）。
- 资产盘点（`/pandian/`）是没有源码的打包应用：原件 `medops/ams/original/pandian-v1.10.7.html` 一个字节都不改，
  所有修正只写在 `medops/ams/shim/shim.js`（登录对账、云同步、导入日期统一都在这里），然后
  `cd medops/ams && node tools/inject-shim.js --src original/pandian-v1.10.7.html` 重新生成 `ams/dist` 并提交；
  发版时 build-release.sh 后面要加 `ams/dist`。浏览器测试见会话里的 ams-ui.mjs 思路（多个浏览器上下文 = 多台电脑）。
  例外：编号防呆 / 数据整理的核心计算在 `medops/server/src/services/ams-tidy-core.js`（ES5），服务器 manage.sh ams-tidy 和
  shim 共用一份，inject-shim.js 构建时替换 shim.js 里的 `/* @@TIDY-CORE@@ */`；改了它要重新注入（server/test/ams-tidy.test.js 会查）。
  资产编号规则：一物一码、编号永不复用（取号把历史资产编号也算进去），类别错了重新编号、不要报废重录。
