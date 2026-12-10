#!/usr/bin/env bash
# 急救设备巡检系统 · 服务器体检（只读：只看、不改任何东西，不重启、不动别人的服务）
#
# 用法（服务器上，root）：
#   bash server-check.sh                    # 装过 20261125 之后的升级包也可以：cd /opt/medops/deploy/tencent && bash manage.sh doctor
#   bash server-check.sh xunjian.youhukang.com   # 域名不同时把域名写在后面
#
# 看什么：
#   运行：系统负载、内存、磁盘（还能撑多久）、时间、Docker、容器（重启 / 内存 / 被杀）、网页、HTTPS 证书
#   数据：数据库和最近一份备份能不能用（完整性检查）、每日备份、签字 / 设备数据体检、资产盘点
#   异常：后端报错（今天 / 7 天，按内容归类）、5xx、内核因内存不足杀进程
#   安全：SSH 防护还在不在、猜密码的次数和来源、谁成功登录过（陌生 IP 标出来）、UID 0 账号、密钥、
#         可疑进程（挖矿等）、可疑定时任务、网页扫描、巡检系统账号被猜密码 / 登录凭证被冒用
#   最后给总结（✓ 正常 / ! 留意 / ✗ 要处理）和「能不能放心放假」的结论。
# 结果同时存一份到 /root/medops-server-check-<时间>.txt，方便整个发给技术支持。
# 环境变量（一般不用设）：KNOWN_IPS="自己的 IP 空格分隔"（成功登录时不标陌生）、SECURE_LOG_GLOB（SSH 日志位置）
set -u
APP_DIR="${MEDOPS_APP_DIR:-/opt/medops}"
DEPLOY="${APP_DIR}/deploy/tencent"
DOMAIN="${1:-xunjian.youhukang.com}"
KNOWN_IPS="${KNOWN_IPS:-116.234.75.147}"
SECURE_LOG_GLOB="${SECURE_LOG_GLOB:-/var/log/secure*}"
OUTDIR="${MEDOPS_OUT_DIR:-/root}"; [ -w "${OUTDIR}" ] || OUTDIR=/tmp
OUT="${OUTDIR}/medops-server-check-$(date +%Y%m%d-%H%M%S).txt"
TMPD=$(mktemp -d 2>/dev/null || echo /tmp/medops-check-$$); mkdir -p "${TMPD}"
trap 'rm -rf "${TMPD}"' EXIT

OK=(); WARN=(); BAD=()
ok()   { echo "  ✓ $*"; OK+=("$*"); }
warn() { echo "  ! $*"; WARN+=("$*"); }
bad()  { echo "  ✗ $*"; BAD+=("$*"); }
say()  { echo; echo "==== $* ===="; }
has()  { command -v "$1" >/dev/null 2>&1; }
cnt()  { local n; n=$(grep -c "$@" 2>/dev/null); echo "${n:-0}"; }   # 行数；没匹配 / 文件不在都给 0
TO=""; has timeout && TO="timeout 90"
# 巡检系统自己的 docker compose（只读命令：ps / logs / exec 查询 / stats）
# 输入一律接 /dev/null：timeout 把 docker 放在后台进程组里跑，docker compose exec 一读终端就会被系统暂停（SIGTTIN），
# 整个体检卡住，最多等到 90 秒超时（2026-12-10 线上就卡在「数据体检」那一步）
dc()   { [ -d "${DEPLOY}" ] && has docker && (cd "${DEPLOY}" && ${TO} docker compose "$@" < /dev/null); }
# 在后端容器里跑一段只读的 node（容器里 DATA_DIR=/data）
innode() { dc exec -T api node -e "$1" 2>/dev/null; }
# 把容器里输出的 「OK|… / WARN|… / BAD|… / 其他」 行转成 ✓ / ! / ✗ / 普通说明
relay() { while IFS= read -r l; do case "$l" in OK\|*) ok "${l#OK|}";; WARN\|*) warn "${l#WARN|}";; BAD\|*) bad "${l#BAD|}";; '') ;; *) echo "  ${l}";; esac; done; }
# 「最近 N 天」的日志行开头（syslog 的 Dec  9 / journal 的 Dec 09 / ISO 的 2026-12-09 都认）
day_re() {
  local n=$1 i r=""
  for i in $(seq 0 $((n - 1))); do
    r="${r}|$(LC_ALL=C date -d "-${i} day" '+%b %e')|$(LC_ALL=C date -d "-${i} day" '+%b %d')|$(date -d "-${i} day" '+%Y-%m-%d')"
  done
  echo "^(${r#|})"
}
private_ip() { case "$1" in 10.*|192.168.*|169.254.*|127.*|::1|fe80:*) return 0;; 172.*) local b; b=$(echo "$1" | cut -d. -f2); [ "${b:-0}" -ge 16 ] && [ "${b:-0}" -le 31 ];; *) return 1;; esac; }

main() {
WEB_PORT=8912; WEB_INNER_PORT=80; DATA_DIR=/opt/medops-data   # .env 里有就用 .env 的
CERT_LEFT=""; LAST_BK_AGE=""; USE=""; AVAIL_MB=""
echo "急救设备巡检系统 · 服务器体检    $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo "（只读检查，不改动任何东西）"

# ---------------------------------------------------------------- 系统
say "系统"
. /etc/os-release 2>/dev/null && echo "  系统：${PRETTY_NAME:-未知}    内核：$(uname -r)"
echo "  主机名：$(hostname)    已运行：$(uptime -p 2>/dev/null || uptime)"
CPUS=$(nproc 2>/dev/null || echo 1)
LOAD=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)
echo "  CPU：${CPUS} 核    负载（1/5/15 分钟）：${LOAD}"
L15=$(cut -d' ' -f3 /proc/loadavg 2>/dev/null || echo 0)
if awk -v l="$L15" -v c="$CPUS" 'BEGIN{exit !(l > c*2)}'; then warn "15 分钟平均负载 ${L15} 偏高（${CPUS} 核）"; else ok "负载正常（${L15} / ${CPUS} 核）"; fi
[ -f /var/run/reboot-required ] && warn "系统提示需要重启以完成更新（不急，找个没人用的时候再重启）"

# ---------------------------------------------------------------- 时间
say "时间"
echo "  服务器时间：$(date '+%Y-%m-%d %H:%M:%S')    时区：$(timedatectl show -p Timezone --value 2>/dev/null || date +%Z)"
SYNC=$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo "")
if [ "$SYNC" = yes ]; then ok "时间已和网络时间同步"
elif [ "$SYNC" = no ]; then warn "时间没有和网络时间同步（签字日期以服务器时间为准，差太多会签错日子）"
else echo "  （无法读取时间同步状态）"; fi

# ---------------------------------------------------------------- 内存
say "内存"
free -h 2>/dev/null | sed 's/^/  /'
AVAIL_MB=$(free -m 2>/dev/null | awk '/^Mem:/{print $7}')
if [ -n "${AVAIL_MB}" ]; then
  if [ "${AVAIL_MB}" -lt 150 ]; then bad "可用内存只剩 ${AVAIL_MB} MB"
  elif [ "${AVAIL_MB}" -lt 400 ]; then warn "可用内存 ${AVAIL_MB} MB，偏少"
  else ok "可用内存 ${AVAIL_MB} MB"; fi
fi
echo "  占内存最多的进程："
ps -eo pid,%mem,%cpu,etime,comm --sort=-%mem 2>/dev/null | head -8 | sed 's/^/    /'
OOMK=""
if has journalctl; then OOMK=$(journalctl -k --since "7 days ago" --no-pager 2>/dev/null | grep -aiE 'out of memory|oom-kill|killed process' | tail -5)
elif has dmesg; then OOMK=$(dmesg 2>/dev/null | grep -aiE 'out of memory|oom-kill|killed process' | tail -5); fi
if [ -n "${OOMK}" ]; then warn "最近 7 天内核因为内存不足杀过进程（下面是最后几条）"; printf '%s\n' "${OOMK}" | cut -c1-200 | sed 's/^/    /'
else ok "最近 7 天没有因为内存不足被杀的进程"; fi

# ---------------------------------------------------------------- 巡检系统配置（先读 .env，后面磁盘要用数据目录）
say "巡检系统"
if [ ! -d "${DEPLOY}" ]; then
  bad "找不到 ${DEPLOY}（巡检系统不在默认位置？）"
else
  cd "${DEPLOY}"
  # 只读出这几项，不打印 .env 里的密钥
  if [ -f .env ]; then
    for k in WEB_PORT WEB_INNER_PORT DATA_DIR; do
      v=$(grep -E "^${k}=" .env | tail -1 | cut -d= -f2- | tr -d '"'"'"'\r')
      [ -n "$v" ] && printf -v "$k" '%s' "$v"
    done
    grep -qE '^JWT_SECRET=.{16,}' .env && ok "登录密钥已配置（内容不显示）" || bad ".env 里没有登录密钥 JWT_SECRET，或太短"
  else
    bad "${DEPLOY}/.env 不存在"
  fi
  if [ -f "${APP_DIR}/RELEASE" ]; then
    echo "  当前版本：$(tr '\n' ' ' < "${APP_DIR}/RELEASE")"
  else
    echo "  当前版本：（没有 RELEASE 文件，可能是手工部署的）"
  fi
  echo "  代码目录：${APP_DIR}    数据目录：${DATA_DIR}    对外端口：${WEB_PORT}（容器内 ${WEB_INNER_PORT}）"
fi

# ---------------------------------------------------------------- 磁盘
say "磁盘"
df -h / /opt "${DATA_DIR}" 2>/dev/null | awk 'NR==1 || !seen[$1]++' | sed 's/^/  /'
USE=$(df -P "${DATA_DIR}" 2>/dev/null | awk 'NR==2{gsub("%","",$5); print $5}')
[ -n "${USE}" ] || USE=$(df -P / 2>/dev/null | awk 'NR==2{gsub("%","",$5); print $5}')
FREE_B=$(df -PB1 "${DATA_DIR}" 2>/dev/null | awk 'NR==2{print $4}')
[ -n "${FREE_B}" ] || FREE_B=$(df -PB1 / 2>/dev/null | awk 'NR==2{print $4}')
if [ -n "${USE}" ]; then
  if [ "${USE}" -ge 95 ]; then bad "数据所在磁盘已用 ${USE}%（满了会写不进数据、签不了字）"
  elif [ "${USE}" -ge 85 ]; then warn "数据所在磁盘已用 ${USE}%"
  else ok "数据所在磁盘已用 ${USE}%，还剩 $(( ${FREE_B:-0} / 1073741824 )) GB"; fi
fi
IUSE=$(df -Pi / 2>/dev/null | awk 'NR==2{gsub("%","",$5); print $5}')
[ -n "${IUSE}" ] && [ "${IUSE}" != "-" ] && [ "${IUSE}" -ge 90 ] && warn "系统盘文件数（inode）已用 ${IUSE}%"
echo "  占空间的几处（只提示，不清理）："
[ -d "${DATA_DIR}" ] && echo "    巡检系统数据目录：$(du -sh "${DATA_DIR}" 2>/dev/null | cut -f1)"
N_RB=$(ls -1 "${OUTDIR}"/medops-backup-*.tar.gz "${OUTDIR}"/medops-before-*.tar.gz 2>/dev/null | wc -l)
[ "${N_RB}" -gt 0 ] && echo "    ${OUTDIR} 下升级 / 操作前留的备份：${N_RB} 份，$(du -ch "${OUTDIR}"/medops-backup-*.tar.gz "${OUTDIR}"/medops-before-*.tar.gz 2>/dev/null | tail -1 | cut -f1)（不会自动删，拉回院内后可以删旧的）"
[ "${N_RB}" -gt 20 ] && warn "${OUTDIR} 下的备份包有 ${N_RB} 份，占空间"
has journalctl && echo "    系统日志（journal）：$(journalctl --disk-usage 2>/dev/null | grep -oE '[0-9.]+[KMGT]' | head -1)"
echo "    /var/log：$(du -sh /var/log 2>/dev/null | cut -f1)"

# ---------------------------------------------------------------- Docker
say "Docker"
if ! has docker; then
  bad "没有安装 docker"
else
  echo "  Docker：$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo 读不到（服务没启动？）)    Compose：$(docker compose version --short 2>/dev/null || echo 没有)"
  if systemctl is-active --quiet docker 2>/dev/null; then ok "Docker 服务在运行"; else warn "systemctl 显示 Docker 服务不在运行（或无法查询）"; fi
  systemctl is-enabled --quiet docker 2>/dev/null && ok "Docker 已设为开机自启" || warn "Docker 没有设为开机自启（服务器重启后巡检系统不会自己起来）"
  if [ -d "${DEPLOY}" ]; then
    echo "  巡检系统的容器："
    dc ps 2>/dev/null | sed 's/^/    /'
    IDS=$(dc ps -q 2>/dev/null)
    for c in ${IDS}; do
      NAME=$(docker inspect -f '{{.Name}}' "$c" 2>/dev/null | tr -d /)
      STATE=$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null)
      RC=$(docker inspect -f '{{.RestartCount}}' "$c" 2>/dev/null)
      POL=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$c" 2>/dev/null)
      STARTED=$(docker inspect -f '{{.State.StartedAt}}' "$c" 2>/dev/null | cut -c1-19 | tr T ' ')
      OOM=$(docker inspect -f '{{.State.OOMKilled}}' "$c" 2>/dev/null)
      echo "    ${NAME}：${STATE}，启动于 ${STARTED} (UTC)，自动重启 ${RC} 次，重启策略 ${POL}"
      [ "${STATE}" = running ] && ok "容器 ${NAME} 在运行" || bad "容器 ${NAME} 状态 ${STATE}"
      [ "${RC:-0}" -gt 0 ] 2>/dev/null && warn "容器 ${NAME} 自己重启过 ${RC} 次（程序崩溃过，看下面的报错）"
      [ "${OOM}" = true ] && bad "容器 ${NAME} 曾因内存不足被杀"
      case "${POL}" in always|unless-stopped) ;; *) warn "容器 ${NAME} 的重启策略是「${POL}」，服务器重启后可能不会自动起来" ;; esac
    done
    [ -z "${IDS}" ] && bad "巡检系统的容器一个都没在运行"
    if [ -n "${IDS}" ]; then
      echo "  巡检系统容器的内存（占上限的百分比）："
      docker stats --no-stream --format '{{.Name}}|{{.MemUsage}}|{{.MemPerc}}|{{.CPUPerc}}' ${IDS} 2>/dev/null > "${TMPD}/stats"
      while IFS='|' read -r n u p cpu; do
        [ -n "$n" ] || continue
        echo "    ${n}：${u}（${p}），CPU ${cpu}"
        pp=$(echo "${p}" | tr -dc '0-9.' | cut -d. -f1)
        [ -n "${pp}" ] && [ "${pp}" -ge 80 ] && warn "容器 ${n} 内存用到上限的 ${p}，再涨会被杀"
      done < "${TMPD}/stats"
      [ -s "${TMPD}/stats" ] || echo "    （读不到）"
    fi
  fi
  echo "  本机全部容器（含别人的服务，只看不动）："
  docker ps --format '    {{.Names}}  {{.Status}}  {{.Ports}}' 2>/dev/null | head -20
  echo "  Docker 占用磁盘（RECLAIMABLE = 可回收；本机还有别人的服务，不要随手清理）："
  docker system df 2>/dev/null | sed 's/^/    /'
fi

# ---------------------------------------------------------------- 网页
say "网页（本机自检）"
if [ "${WEB_INNER_PORT:-80}" = 443 ]; then BASE="https://127.0.0.1:${WEB_PORT}"; CURL="curl -sk"; else BASE="http://127.0.0.1:${WEB_PORT}"; CURL="curl -s"; fi
for u in /api/health /xunjian/ /admin/ /pandian/ /; do
  t0=$(date +%s%N)
  code=$(${CURL} -o /dev/null -w '%{http_code}' --max-time 10 "${BASE}${u}" 2>/dev/null); code=${code:-000}
  ms=$(( ($(date +%s%N) - t0) / 1000000 ))
  if [ "$code" = 200 ]; then ok "${u} 正常（${ms} 毫秒）"; else bad "${u} 返回 ${code}"; fi
done
if [ "${WEB_INNER_PORT:-80}" = 443 ]; then
  # 用正式域名、走本机、真的校验证书：浏览器看到的就是这个结果
  V=$(curl -s -o /dev/null -w '%{http_code} %{ssl_verify_result}' --max-time 10 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/api/health" 2>/dev/null)
  if [ "${V%% *}" = 200 ]; then ok "https://${DOMAIN} 证书校验通过（和浏览器看到的一样）"
  else bad "https://${DOMAIN} 证书校验没通过（${V:-连不上}），浏览器可能报不安全"; fi
  PUB=$(getent hosts "${DOMAIN}" 2>/dev/null | awk '{print $1}' | head -1)
  MYIP=$(curl -s --max-time 5 https://api.ipify.org 2>/dev/null)
  echo "  域名 ${DOMAIN} 解析到：${PUB:-（解析失败）}    本机公网 IP：${MYIP:-（查不到）}"
  [ -n "${PUB}" ] && [ -n "${MYIP}" ] && { [ "${PUB}" = "${MYIP}" ] && ok "域名解析指向本机" || warn "域名解析（${PUB}）不是本机公网 IP（${MYIP}）"; }
fi

# ---------------------------------------------------------------- 证书
if [ -f "${DEPLOY}/certs/server.crt" ]; then
  say "HTTPS 证书"
  C="${DEPLOY}/certs/server.crt"
  echo "  域名：$(openssl x509 -noout -ext subjectAltName -in "$C" 2>/dev/null | tail -1 | sed 's/^ *//')"
  echo "  签发：$(openssl x509 -noout -issuer -in "$C" 2>/dev/null | sed 's/^issuer=//')"
  END=$(openssl x509 -enddate -noout -in "$C" 2>/dev/null | cut -d= -f2)
  ENDS=$(date -d "${END}" +%s 2>/dev/null || echo 0)
  if [ "${ENDS}" -gt 0 ]; then
    CERT_LEFT=$(( (ENDS - $(date +%s)) / 86400 ))
    echo "  到期：$(date -d "${END}" '+%Y-%m-%d')（还剩 ${CERT_LEFT} 天）"
    if [ "${CERT_LEFT}" -lt 0 ]; then bad "证书已过期"
    elif [ "${CERT_LEFT}" -le 30 ]; then warn "证书 ${CERT_LEFT} 天后到期，请准备新证书（上传到 /root/ 后 bash manage.sh cert）"
    else ok "证书还有 ${CERT_LEFT} 天到期"; fi
  fi
  N=$(grep -c 'BEGIN CERTIFICATE' "$C" 2>/dev/null)
  [ "${N:-0}" -ge 2 ] && ok "证书带了中间证书（${N} 张）" || warn "证书文件只有 ${N} 张，缺中间证书时部分手机会报不安全"
fi

# ---------------------------------------------------------------- 数据与备份
say "数据与备份"
if [ -d "${DATA_DIR}" ]; then
  D="${DATA_DIR}"
  echo "  数据目录合计：$(du -sh "$D" 2>/dev/null | cut -f1)"
  for f in app.db app.db-wal; do [ -f "$D/$f" ] && echo "    $f：$(du -h "$D/$f" | cut -f1)"; done
  for d in files backups ams ams-tidy; do [ -d "$D/$d" ] && echo "    $d/：$(du -sh "$D/$d" 2>/dev/null | cut -f1)，$(find "$D/$d" -type f 2>/dev/null | wc -l) 个文件"; done
  LAST=$(ls -1t "$D"/backups/app-*.db 2>/dev/null | head -1)
  if [ -n "${LAST}" ]; then
    LAST_BK_AGE=$(( ($(date +%s) - $(stat -c %Y "${LAST}")) / 3600 ))
    echo "  最近一份自动备份：$(basename "${LAST}")（$(du -h "${LAST}" | cut -f1)，${LAST_BK_AGE} 小时前）"
    echo "  自动备份份数：$(ls -1 "$D"/backups/app-*.db 2>/dev/null | wc -l)（保留 30 天）"
    if [ "${LAST_BK_AGE}" -le 30 ]; then ok "每日自动备份正常（最近一份 ${LAST_BK_AGE} 小时前）"
    elif [ "${LAST_BK_AGE}" -le 54 ]; then warn "最近一份自动备份是 ${LAST_BK_AGE} 小时前（每天 02:30 一份）"
    else bad "已经 ${LAST_BK_AGE} 小时没有自动备份了"; fi
  else
    warn "数据目录里没有自动备份（每天 02:30 自动做，刚装好的不到一天属正常）"
  fi
else
  bad "数据目录 ${DATA_DIR} 不存在"
fi
# 完整性 + 巡检系统账号安全 + 资产盘点：在后端容器里只读打开数据库（不经过会写配置的初始化代码）
cat > "${TMPD}/db.js" <<'JS'
let D; try { D = require('better-sqlite3'); } catch (e) { console.log('WARN|容器里读不到数据库驱动，完整性检查跳过'); process.exit(0); }
const fs = require('fs'), path = require('path');
const dir = process.env.DATA_DIR || '/data';
const iso = d => new Date(Date.parse(d) + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
function qc(f) { try { const d = new D(f, { readonly: true, fileMustExist: true }); const r = d.pragma('quick_check', { simple: true }); d.close(); return String(r); } catch (e) { return '打不开：' + e.message; } }
const live = qc(path.join(dir, 'app.db'));
console.log(live === 'ok' ? 'OK|数据库完整性检查通过' : 'BAD|数据库完整性检查没通过（' + live.slice(0, 120) + '）：先别动数据，把这份报告发给技术支持');
const bdir = path.join(dir, 'backups');
const bk = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter(f => /^app-\d+\.db$/.test(f)).sort() : [];
if (bk.length) {
  const last = bk[bk.length - 1], r = qc(path.join(bdir, last));
  console.log(r === 'ok' ? 'OK|最近一份自动备份（' + last + '）能正常打开、完整性检查通过' : 'BAD|最近一份自动备份（' + last + '）坏了（' + r.slice(0, 120) + '），出事时没法用它恢复');
  if (bk.length >= 2) { // 磁盘增长：数据库每天大约长多少（每天一份备份，所以按 31 份算）
    const a = fs.statSync(path.join(bdir, bk[0])), b = fs.statSync(path.join(bdir, last));
    const days = Math.max(1, (b.mtimeMs - a.mtimeMs) / 864e5);
    console.log('GROWTH|' + Math.max(0, Math.round((b.size - a.size) / days)) + '|' + b.size + '|' + Math.round(days));
  } else console.log('GROWTH|0|' + fs.statSync(path.join(bdir, last)).size + '|0');
}
let d; try { d = new D(path.join(dir, 'app.db'), { readonly: true, fileMustExist: true }); } catch (e) { process.exit(0); }
const q = (s, ...a) => { try { return d.prepare(s).all(...a); } catch (e) { return null; } };
const since = new Date(Date.now() - 7 * 864e5).toISOString();
console.log('== 巡检系统账号');
const lf = q("SELECT COUNT(*) n FROM audit_log WHERE action = 'login_fail' AND created_at >= ?", since);
if (lf) {
  const n = lf[0].n;
  console.log((n > 200 ? 'WARN|' : 'OK|') + '最近 7 天巡检系统登录失败 ' + n + ' 次' + (n > 200 ? '（偏多，可能有人在猜密码；账号连错 5 次会自动冻结）' : ''));
  if (n) {
    const who = q("SELECT COALESCE(target, username, '') k, COUNT(*) n FROM audit_log WHERE action = 'login_fail' AND created_at >= ? GROUP BY k ORDER BY n DESC LIMIT 5", since) || [];
    const ips = q("SELECT ip k, COUNT(*) n FROM audit_log WHERE action = 'login_fail' AND created_at >= ? GROUP BY ip ORDER BY n DESC LIMIT 5", since) || [];
    if (who.length) console.log('试得最多的账号：' + who.map(r => (r.k || '?') + ' ' + r.n + ' 次').join('；'));
    if (ips.length) console.log('来源 IP：' + ips.map(r => (r.k || '?') + ' ' + r.n + ' 次').join('；') + '（全院共用一个出口 IP，排第一的多半是医院自己）');
  }
}
const fz = q('SELECT username, frozen_until FROM users WHERE frozen_until IS NOT NULL AND frozen_until > ?', new Date().toISOString()) || [];
if (fz.length) console.log('WARN|现在被冻结的账号：' + fz.map(r => r.username + '（到 ' + iso(r.frozen_until) + '）').join('、') + '：到时间自动解冻，忘了密码的用后台重置');
const rp = q("SELECT action, COUNT(*) n, MAX(created_at) t FROM audit_log WHERE action IN ('refresh_replay', 'refresh_device_mismatch') AND created_at >= ? GROUP BY action", since) || [];
if (rp.length) console.log('WARN|最近 7 天出现登录凭证被冒用 / 换设备使用：' + rp.map(r => (r.action === 'refresh_replay' ? '重放 ' : '换设备 ') + r.n + ' 次（最后 ' + iso(r.t) + '）').join('；') + '，系统已自动拦下并让对应账号重新登录；多次出现请改相关账号密码');
else if (lf) console.log('OK|没有登录凭证被冒用的记录');
const ll = q("SELECT MAX(created_at) t FROM audit_log WHERE action = 'login'");
if (ll && ll[0] && ll[0].t) console.log('最近一次有人登录巡检系统：' + iso(ll[0].t));
const am = q("SELECT MAX(updated_at) t, COUNT(*) n FROM ams_kv WHERE device_id NOT LIKE 'ams-%'");
if (am && am[0] && am[0].t) console.log('AMS|资产盘点最近一次有电脑同步数据：' + iso(am[0].t));
d.close();
JS
DBOUT=$(dc exec -T api node -e "$(cat "${TMPD}/db.js")" 2>/dev/null || true)
if [ -z "${DBOUT}" ]; then
  warn "没能在后端容器里做数据库检查（容器没起来？）"
else
  relay < <(printf '%s\n' "${DBOUT}" | awk '/^== /{exit} 1' | grep -v '^GROWTH|')   # 不能用管道：管道里的 ok/bad 计数带不回来
fi
# 数据体检（签字 / 设备状态 / 序列号；就是 manage.sh check）
CS=$(dc exec -T api node src/scripts/check-signs.js 2>/dev/null)
if [ -n "${CS}" ]; then
  if printf '%s' "${CS}" | grep -q '^✓ 所有周签、月签都符合规则'; then ok "数据体检：签字、设备状态、序列号都正常"
  else warn "数据体检发现要处理的数据（详细：bash manage.sh check）：$(printf '%s\n' "${CS}" | grep -E '^(签字共|设备状态共|✗ 序列号重复)' | sed 's/。处理办法.*//; s/处理办法.*//' | tr '\n' ' ')"; fi
fi
# 磁盘还能撑多久（按巡检系统自己的增长算：数据库每天长多少 × 31 份（库本身 + 30 天备份））
G=$(printf '%s\n' "${DBOUT}" | grep '^GROWTH|' | head -1)
if [ -n "${G}" ] && [ -n "${FREE_B:-}" ]; then
  PER=$(echo "${G}" | cut -d'|' -f2); DBSZ=$(echo "${G}" | cut -d'|' -f3); SPAN=$(echo "${G}" | cut -d'|' -f4)
  echo "  数据库 $(( DBSZ / 1048576 )) MB；按最近 ${SPAN} 天，每天大约增长 $(( PER / 1024 )) KB"
  DAYPER=$(( PER * 31 + 1 ))
  LEFTD=$(( FREE_B / DAYPER ))
  if [ "${LEFTD}" -gt 3650 ]; then ok "磁盘空间：按现在的增长速度，巡检系统 10 年以上都用不满"
  elif [ "${LEFTD}" -gt 90 ]; then ok "磁盘空间：按现在的增长速度大约还能用 ${LEFTD} 天"
  else warn "磁盘空间：按现在的增长速度只够大约 ${LEFTD} 天，要清理或扩容"; fi
  echo "  （只按巡检系统自己估算；同机别的服务也在用这块盘，以上面的磁盘占用率为准）"
fi
# 资产盘点
AT=$(dc exec -T api node src/scripts/ams-tidy.js --count 2>/dev/null | tr -d '\r\n ')
AMSL=$(printf '%s\n' "${DBOUT}" | grep '^AMS|' | cut -d'|' -f2-)
if [ -n "${AMSL}${AT}" ]; then
  say "资产盘点"
  [ -n "${AMSL}" ] && echo "  ${AMSL}"
  case "${AT}" in
    0) ok "资产编号：没有要自动整理的（一号多台、前缀不符都处理过了）" ;;
    ''|*[!0-9]*) ;;
    *) warn "资产盘点还有 ${AT} 条编号可以整理（不影响运行；有空执行 bash manage.sh ams-tidy 看看）" ;;
  esac
fi

# ---------------------------------------------------------------- 报错（今天 / 7 天）
if [ -d "${DEPLOY}" ] && has docker; then
  say "后端报错"
  dc logs --no-color --since 168h api 2>/dev/null > "${TMPD}/api.log"
  grep -aE '"level":(50|60)|Error|ERROR|✗|未捕获|uncaught' "${TMPD}/api.log" | grep -av '"level":30' > "${TMPD}/err7" 2>/dev/null
  N7=$(cnt . "${TMPD}/err7")
  dc logs --no-color --since 24h api 2>/dev/null | grep -aE '"level":(50|60)|Error|ERROR|✗|未捕获|uncaught' | grep -av '"level":30' > "${TMPD}/err1"
  N1=$(cnt . "${TMPD}/err1")
  echo "  最近 24 小时 ${N1} 行，最近 7 天 ${N7} 行"
  if [ "${N7}" -eq 0 ]; then ok "后端最近 7 天没有报错"
  else
    [ "${N1}" -gt 50 ] && warn "后端最近 24 小时报错 ${N1} 行，偏多" || ok "后端最近 24 小时报错 ${N1} 行"
    echo "  7 天里最多的几种（次数 内容）："
    sed -E 's/^[^|]*\| //' "${TMPD}/err7" | sed -nE 's/.*"msg":"([^"]{0,120}).*/\1/p; t; s/^(.{0,120}).*/\1/p' | sort | uniq -c | sort -rn | head -5 | sed 's/^/    /'
  fi
  say "网页访问（nginx，最近 7 天）"
  dc logs --no-color --since 168h web 2>/dev/null | sed -E 's/^[^|]*\| //' > "${TMPD}/web.log"
  grep -aE '" [0-9]{3} ' "${TMPD}/web.log" > "${TMPD}/req" 2>/dev/null
  TOTAL=$(cnt . "${TMPD}/req")
  E5=$(cnt -aE '" 5[0-9]{2} ' "${TMPD}/req")
  E429=$(cnt -aE '" 429 ' "${TMPD}/req")
  E4=$(cnt -aE '" 4[0-9]{2} ' "${TMPD}/req")
  echo "  请求 ${TOTAL} 次：服务器错误（5xx）${E5} 次，4xx ${E4} 次（其中请求过于频繁 429：${E429} 次）"
  [ "${E5}" -gt 50 ] && warn "最近 7 天有 ${E5} 次 5xx 错误" || ok "5xx 错误 ${E5} 次（7 天）"
  [ "${E5}" -gt 0 ] && grep -aE '" 5[0-9]{2} ' "${TMPD}/req" | tail -3 | cut -c1-220 | sed 's/^/    /'
  # 扫描：网上的机器人到处试 WordPress、.env、phpMyAdmin、.git 这些常见漏洞路径。我们没有这些东西，全都 404 才对
  SCANRE='"[A-Z]+ [^"]*(wp-login|wp-admin|wp-content|wp-includes|xmlrpc|\.env|phpmyadmin|/pma|\.php|\.asp|\.jsp|\.git/|\.svn|cgi-bin|/actuator|/boaform|/hnap1|\.\./|%2e%2e|union[^"]*select|/vendor/|/solr|/manager/html|/console|/shell|/setup\.cgi|/druid|/nacos|/jenkins)'
  grep -aiE "${SCANRE}" "${TMPD}/req" > "${TMPD}/scan" 2>/dev/null
  NS=$(cnt . "${TMPD}/scan")
  # /admin/ 下找不到的路径会回到后台首页（返回 200 但只是首页），不算扫中；/api/ 后端自己判断
  HIT=$(grep -aE '" 200 ' "${TMPD}/scan" | grep -avE '"[A-Z]+ /admin/' )
  NIP=$(awk '{print $1}' "${TMPD}/scan" 2>/dev/null | sort -u | grep -c .)
  if [ "${NS}" -gt 0 ]; then
    if [ -n "${HIT}" ]; then
      warn "网上有机器人在扫漏洞：7 天 ${NS} 次、来自 ${NIP} 个 IP；其中有返回 200 的（下面几条），请把报告发给技术支持看看"
      printf '%s\n' "${HIT}" | tail -5 | cut -c1-200 | sed 's/^/    /'
    else
      ok "网上有机器人在扫漏洞：7 天 ${NS} 次、来自 ${NIP} 个 IP，全部扑空（没有这些东西，返回 404 / 被拦）"
    fi
    echo "    扫得最多的路径：$(sed -nE 's/^[^"]*"[A-Z]+ ([^ ?"]{1,60}).*/\1/p' "${TMPD}/scan" | sort | uniq -c | sort -rn | head -5 | awk '{printf "%s（%s 次） ", $2, $1}')"
  else
    ok "最近 7 天没有发现扫漏洞的请求"
  fi
  echo "  请求最多的 IP（全院共用一个出口 IP，排第一的多半是医院自己）："
  awk '{print $1}' "${TMPD}/req" 2>/dev/null | sort | uniq -c | sort -rn | head -5 | awk '{printf "    %-18s %s 次\n", $2, $1}'
fi

# ---------------------------------------------------------------- 安全
if [ -n "${DBOUT:-}" ]; then
  say "安全：巡检系统账号"
  relay < <(printf '%s\n' "${DBOUT}" | awk 'f; /^== 巡检系统账号/{f=1}' | grep -v '^AMS|')
fi
say "安全：SSH（远程登录服务器）"
SSHP=$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}'); SSHP=${SSHP:-22}
PWAUTH=$(sshd -T 2>/dev/null | awk '/^passwordauthentication /{print $2; exit}')
if [ -f /etc/ssh/sshd_config.d/01-medops-guard.conf ]; then ok "SSH 登录限制在生效（每次连接最多试 4 次密码、30 秒内必须登录）"
else warn "没找到 SSH 登录限制（ssh-guard protect 没做或被撤销）：bash manage.sh ssh-guard protect"; fi
if has iptables && iptables -C INPUT -p tcp --dport "${SSHP}" -m conntrack --ctstate NEW -m recent --name MEDOPS_SSH --update --seconds 60 --hitcount 6 -j DROP 2>/dev/null; then
  ok "防火墙限速在生效（同一个 IP 一分钟内连 6 次以上直接拒绝）"
  systemctl is-enabled --quiet medops-ssh-ratelimit 2>/dev/null && ok "防火墙限速已设为开机自动恢复" || warn "防火墙限速没设开机自动恢复（服务器重启后会失效）：bash manage.sh ssh-guard protect"
elif has fail2ban-client && fail2ban-client status sshd >/dev/null 2>&1; then
  ok "自动封禁（fail2ban）运行中：现在封着 $(fail2ban-client status sshd 2>/dev/null | awk -F: '/Currently banned/{gsub(/[ \t]/,"",$2);print $2}') 个 IP"
else
  warn "没有自动封禁 / 防火墙限速（重启后丢了？）：bash manage.sh ssh-guard protect"
fi
[ "${PWAUTH}" = yes ] && echo "  密码登录：开着（以后可以改成只用密钥登录，更安全：bash manage.sh ssh-guard key-only）"
[ "${PWAUTH}" = no ] && ok "已关闭密码登录，只能用密钥登录"
# SSH 日志：/var/log/secure*（不读压缩的）或 journal（30 天）
FILES=(); for f in ${SECURE_LOG_GLOB}; do [ -f "$f" ] && case "$f" in *.gz|*.xz|*.bz2|*.zst) ;; *) FILES+=("$f");; esac; done
if [ ${#FILES[@]} -gt 0 ]; then cat "${FILES[@]}" 2>/dev/null | grep -a 'sshd' > "${TMPD}/ssh"
elif has journalctl; then journalctl --since "30 days ago" --no-pager -o short 2>/dev/null | grep -a 'sshd' > "${TMPD}/ssh"
else : > "${TMPD}/ssh"; fi
if [ ! -s "${TMPD}/ssh" ]; then
  echo "  （读不到 SSH 日志）"
else
  FAILRE='Failed password|Invalid user|authentication failure'
  grep -aE "$(day_re 7)" "${TMPD}/ssh" | grep -aE "${FAILRE}" > "${TMPD}/fail7"
  F7=$(cnt . "${TMPD}/fail7"); F1=$(grep -aE "$(day_re 1)" "${TMPD}/fail7" | grep -c .); F1=${F1:-0}
  echo "  猜密码（登录失败）：今天 ${F1} 次，最近 7 天 ${F7} 次"
  if [ "${F7}" -gt 0 ]; then
    echo "  来源 IP 前 5（网上的机器人，被限速 / 封禁挡住了）："
    grep -aoE 'from [0-9a-fA-F:.]+' "${TMPD}/fail7" | awk '{print $2}' | sort | uniq -c | sort -rn | head -5 | awk '{printf "    %-18s %s 次\n", $2, $1}'
  fi
  [ "${F1}" -gt 3000 ] && warn "今天猜密码 ${F1} 次，偏多（root 密码务必够复杂；可以在腾讯云安全组只放行医院的 IP 访问 22 端口）"
  # 谁成功登录过（30 天）：不是自己 IP 的标出来请确认
  grep -a 'Accepted ' "${TMPD}/ssh" | awk '{
      t = ($0 ~ /^[0-9]/) ? substr($0, 1, 19) : substr($0, 1, 15)
      if (!match($0, /Accepted [a-z-]+/)) next; m = substr($0, RSTART + 9, RLENGTH - 9)
      if (!match($0, / for [^ ]+ from [0-9a-fA-F:.]+/)) next; split(substr($0, RSTART, RLENGTH), a, " ")
      ip = a[4]; n[ip]++; last[ip] = t; u[ip] = a[2]; if (index(ms[ip], m) == 0) ms[ip] = ms[ip] " " m
    } END { for (k in n) printf "%s|%d|%s|%s|%s\n", k, n[k], last[k], u[k], ms[k] }' > "${TMPD}/acc"
  if [ -s "${TMPD}/acc" ]; then
    echo "  成功登录过的 IP（日志里有的这段时间）："
    while IFS='|' read -r ip n last user meth; do
      meth=$(echo "${meth}" | sed 's/publickey/密钥/; s/keyboard-interactive\/pam/密码/; s/password/密码/; s/^ //; s/ /、/g')
      known=""
      for k in ${KNOWN_IPS}; do [ "$k" = "$ip" ] && known=1; done
      if [ -n "${known}" ]; then echo "    ${ip}（你的电脑）  ${n} 次，最后 ${last}，账号 ${user}，${meth}"
      elif private_ip "${ip}"; then echo "    ${ip}（内网地址，多半是腾讯云网页控制台登录）  ${n} 次，最后 ${last}，账号 ${user}，${meth}"
      else warn "IP ${ip} 成功登录过服务器 ${n} 次（最后 ${last}，账号 ${user}，${meth}）：请确认是不是自己或同事（家里 / 手机热点的 IP 会变）；不认识的话马上改 root 密码并告诉技术支持"
      fi
    done < "${TMPD}/acc"
  else
    echo "  （日志里这段时间没有成功登录记录）"
  fi
fi
WHO=$(who 2>/dev/null); echo "  现在登录着的："; printf '%s\n' "${WHO:-（没有）}" | sed 's/^/    /'

say "安全：账号、进程、定时任务"
U0=$(awk -F: '$3 == 0 && $1 != "root" {print $1}' /etc/passwd 2>/dev/null | tr '\n' ' ')
[ -n "${U0}" ] && bad "除了 root 还有超级用户账号：${U0}（正常服务器不会有，可能被入侵）" || ok "超级用户只有 root"
AK=/root/.ssh/authorized_keys
if [ -f "${AK}" ]; then
  NK=$(grep -cE '^(ssh-|ecdsa-|sk-)' "${AK}" 2>/dev/null)
  AKAGE=$(( ($(date +%s) - $(stat -c %Y "${AK}")) / 86400 ))
  echo "  root 的登录密钥：${NK} 把，最后改动 $(date -d "@$(stat -c %Y "${AK}")" '+%Y-%m-%d %H:%M')（${AKAGE} 天前）"
  grep -E '^(ssh-|ecdsa-|sk-)' "${AK}" 2>/dev/null | awk '{print "    " $1 "  " ($3 ? $3 : "（没有备注）")}'
  [ "${AKAGE}" -lt 7 ] && warn "root 的登录密钥最近 ${AKAGE} 天内改过：如果不是你自己加的，要马上处理"
else
  echo "  root 还没有登录密钥（只用密码登录）"
fi
# 可疑进程：程序放在临时目录里、或名字像挖矿程序
SUS=""
for p in /proc/[0-9]*; do
  exe=$(readlink "$p/exe" 2>/dev/null) || continue
  case "${exe}" in /tmp/*|/var/tmp/*|/dev/shm/*) SUS="${SUS}    进程 ${p#/proc/}：${exe}\n";; esac
done
MINER=$(ps -eo pid=,comm=,args= 2>/dev/null | grep -aiE 'xmrig|kinsing|kdevtmpfsi|minerd|cpuminer|xmr-stak|nicehash|c3pool|supportxmr|stratum\+tcp' | grep -v grep)
if [ -n "${SUS}${MINER}" ]; then
  bad "发现可疑进程（程序在临时目录里，或像挖矿程序）：很可能被入侵，请马上联系技术支持"
  printf "%b" "${SUS}"; [ -n "${MINER}" ] && printf '%s\n' "${MINER}" | cut -c1-200 | sed 's/^/    /'
else
  ok "没有发现可疑进程（临时目录里的程序、挖矿程序）"
fi
echo "  占 CPU 最多的进程："
ps -eo pid,%cpu,%mem,etime,comm --sort=-%cpu 2>/dev/null | head -6 | sed 's/^/    /'
# 可疑定时任务：下载后直接执行、反弹连接
CR=$( { crontab -l -u root 2>/dev/null; cat /etc/crontab /etc/cron.d/* /var/spool/cron/* /var/spool/cron/crontabs/* 2>/dev/null; } | grep -av '^[[:space:]]*#')
BADCR=$(printf '%s\n' "${CR}" | grep -aiE '(curl|wget)[^|]*\|[[:space:]]*(ba)?sh|base64[[:space:]]+-d[^|]*\|[[:space:]]*(ba)?sh|/dev/tcp/|\.onion|pastebin')
if [ -n "${BADCR}" ]; then bad "定时任务里有「下载后直接执行」之类的可疑写法（很可能被入侵）："; printf '%s\n' "${BADCR}" | cut -c1-200 | sed 's/^/    /'
else ok "定时任务里没有可疑写法"; fi
NEWCR=$(find /etc/cron.d /var/spool/cron -type f -mtime -7 2>/dev/null | tr '\n' ' ')
[ -n "${NEWCR}" ] && echo "  最近 7 天改过的定时任务文件：${NEWCR}（自己 / 系统更新改的就没事）"
if has ss; then
  echo "  正在监听的端口："
  ss -ltnp 2>/dev/null | awk 'NR>1{print $4, $6}' | sed 's/users:((//; s/,pid=.*//' | sort -u | head -25 | sed 's/^/    /'
fi

# ---------------------------------------------------------------- 总结
say "总结"
echo "  ✓ 正常 ${#OK[@]} 项    ! 留意 ${#WARN[@]} 项    ✗ 要处理 ${#BAD[@]} 项"
for x in ${BAD[@]+"${BAD[@]}"}; do echo "  ✗ $x"; done
for x in ${WARN[@]+"${WARN[@]}"}; do echo "  ! $x"; done
echo
if [ ${#BAD[@]} -gt 0 ]; then
  echo "  结论：有 ${#BAD[@]} 项要处理（✗），建议放假前处理掉，或把这份报告发给技术支持。"
elif [ ${#WARN[@]} -gt 0 ]; then
  echo "  结论：系统运行正常，可以放心放假；上面 ${#WARN[@]} 项「!」是提醒，不影响使用，有空再看。"
else
  echo "  结论：全部正常，可以放心放假。"
fi
echo "  · 证书还剩：${CERT_LEFT:-?} 天    · 最近一份自动备份：${LAST_BK_AGE:-?} 小时前    · 磁盘已用：${USE:-?}%"
echo "  · 放假前建议拉一份备份回院内：cd ${DEPLOY} && bash manage.sh backup（会打印下载命令）"
echo "  · 假期里网站打不开：先 bash manage.sh status 看看，再 bash manage.sh restart（只重启巡检系统自己）"
echo
echo "  这份结果已保存到：${OUT}"
}

main 2>&1 | tee "${OUT}"
