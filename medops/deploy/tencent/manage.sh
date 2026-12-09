#!/usr/bin/env bash
# 日常运维小工具。用法：bash manage.sh <命令>
# 不加命令或输入不认识的命令，都会打印帮助。
set -euo pipefail
cd "$(dirname "$0")"
SELF="$(pwd)/$(basename "$0")"   # 自己调用自己（清空前先备份）用
[ -f .env ] && . ./.env
WEB_PORT="${WEB_PORT:-8912}"
DATA_DIR="${DATA_DIR:-/opt/medops-data}"
# 端口占用探测：优先 ss/netstat，都没有时用 bash 内建的 /dev/tcp 试连
port_used() {
  if command -v ss >/dev/null 2>&1; then
    ss -lnt 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$" && return 0
  elif command -v netstat >/dev/null 2>&1; then
    netstat -lnt 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$" && return 0
  fi
  (exec 3<>/dev/tcp/127.0.0.1/"$1") 2>/dev/null && { exec 3<&- 3>&-; return 0; }
  return 1
}

# 启用 HTTPS 后自检要走 https，否则会全部报 000 让人以为服务挂了
if [ "${WEB_INNER_PORT:-80}" = 443 ]; then SCHEME=https; CURL="curl -sk"; else SCHEME=http; CURL="curl -s"; fi
BASE="${SCHEME}://127.0.0.1:${WEB_PORT}"

say() { echo; echo "==== $* ===="; }

case "${1:-帮助}" in

  状态|status)
    say "容器状态"; docker compose ps
    say "磁盘占用"; df -h / | tail -1
    echo "数据目录：$(du -sh "${DATA_DIR}" 2>/dev/null | cut -f1)  (${DATA_DIR})"
    if [ "${WEB_INNER_PORT:-80}" = 443 ] && [ -f certs/server.crt ]; then
      say "HTTPS 证书"
      END=$(openssl x509 -enddate -noout -in certs/server.crt 2>/dev/null | cut -d= -f2)
      if [ -n "${END}" ]; then
        ENDS=$(date -d "${END}" +%s 2>/dev/null || echo 0)
        NOWS=$(date +%s)
        if [ "${ENDS}" -gt 0 ]; then
          LEFT=$(( (ENDS - NOWS) / 86400 ))
          echo "  到期：$(date -d "${END}" '+%Y-%m-%d' 2>/dev/null)  剩余 ${LEFT} 天"
          [ "${LEFT}" -lt 0 ]  && echo "  ✗ 证书已过期！浏览器会报不安全。把新证书（.pem/.crt + .key）上传到 /root/ 后执行：bash manage.sh cert"
          [ "${LEFT}" -ge 0 ] && [ "${LEFT}" -le 15 ] && echo "  ! 快到期了，请尽快换新证书：上传到 /root/ 后执行 bash manage.sh cert"
        else
          echo "  到期：${END}"
        fi
      fi
    fi

    say "本机自检"
    echo "  （检查地址：${BASE}）"
    for u in /api/health / /xunjian/ /admin/ /pandian/; do
      code=$(${CURL} -o /dev/null -w '%{http_code}' --max-time 8 "${BASE}${u}" || echo 000)
      printf '  %-14s %s %s\n' "$u" "$code" "$([ "$code" = 200 ] && echo ✓ || echo ✗)"
    done
    ;;

  日志|logs)
    docker compose logs --tail="${2:-100}" -f
    ;;

  重启|restart)
    say "重启服务"; docker compose restart; sleep 3; docker compose ps
    ;;

  停止|stop)
    say "停止服务（数据不会丢，随时可以再启动）"; docker compose down
    ;;

  启动|start)
    say "启动服务"; docker compose up -d; sleep 3; docker compose ps
    ;;

  备份|backup)
    say "立即做一份完整备份"
    OUT="${2:-/root/medops-backup-$(date +%Y%m%d-%H%M%S).tar.gz}"
    STAGE=$(mktemp -d)
    trap 'rm -rf "$STAGE"' EXIT
    mkdir -p "${STAGE}/medops-data"

    # 直接 tar 正在被写的 app.db 可能抓到一个"写到一半"的快照（WAL 模式下尤其）。
    # 所以先让容器内跑一次 VACUUM INTO 生成**一致**的副本，再把这份副本当作 app.db 打包。
    if docker compose exec -T api node src/scripts/backup.js >/dev/null 2>&1; then
      SNAP=$(ls -1t "${DATA_DIR}"/backups/app-*.db 2>/dev/null | head -1)
      if [ -n "${SNAP}" ]; then
        cp "${SNAP}" "${STAGE}/medops-data/app.db"
        echo "  使用一致性快照：$(basename "${SNAP}")"
      fi
    fi
    if [ ! -f "${STAGE}/medops-data/app.db" ]; then
      echo "  ! 容器没在跑，改为直接复制数据库文件（若此刻正好有人在签字，可能丢最后几秒的数据）"
      cp "${DATA_DIR}/app.db" "${STAGE}/medops-data/app.db" 2>/dev/null || true
    fi
    # 签名图、附件、历史备份一并带走
    for d in files backups; do
      [ -d "${DATA_DIR}/${d}" ] && cp -a "${DATA_DIR}/${d}" "${STAGE}/medops-data/"
    done

    tar czf "${OUT}" -C "${STAGE}" medops-data
    echo "备份文件：${OUT}  ($(du -h "${OUT}" | cut -f1))"
    echo
    echo "⚠ 备份和数据在同一台机器上，机器坏了两边一起没。"
    echo "  请在自己电脑上执行下面这条，把它拉回院内保存："
    echo "  scp root@$(curl -s --max-time 5 https://api.ipify.org 2>/dev/null || echo 服务器IP):${OUT} ~/Downloads/"
    ;;

  恢复|restore)
    F="${2:-}"
    [ -n "${F}" ] && [ -f "${F}" ] || { echo "用法：bash manage.sh 恢复 /root/medops-backup-xxx.tar.gz"; exit 1; }
    say "恢复数据（会覆盖当前数据，请确认）"
    read -r -p "确认用 ${F} 覆盖 ${DATA_DIR} ？输入 yes 继续：" c
    [ "${c}" = yes ] || { echo "已取消"; exit 0; }
    docker compose down
    TMP=$(mktemp -d)
    tar xzf "${F}" -C "${TMP}" || { echo "备份文件解不开，可能传输过程中损坏"; rm -rf "${TMP}"; exit 1; }
    SRC="${TMP}/medops-data"
    [ -d "${SRC}" ] || SRC=$(find "${TMP}" -maxdepth 1 -mindepth 1 -type d | head -1)
    [ -f "${SRC}/app.db" ] || { echo "备份里没有 app.db，不像是本系统的备份"; rm -rf "${TMP}"; exit 1; }
    mv "${DATA_DIR}" "${DATA_DIR}.old.$(date +%s)"
    mv "${SRC}" "${DATA_DIR}"
    rm -rf "${TMP}"
    docker compose up -d
    sleep 5
    echo
    docker compose ps
    echo "恢复完成。旧数据保留在 ${DATA_DIR}.old.*，确认系统正常后可自行删除。"
    ;;

  升级|update)
    say "升级：用新的源码包覆盖代码后执行本命令"
    docker compose up -d --build
    sleep 5; docker compose ps
    echo "数据库结构会在后端启动时自动升级，老数据不受影响。"
    ;;

  体检|check)
    say "数据体检：签字 + 设备状态（只读，不改任何数据）"
    docker compose exec -T api node src/scripts/check-signs.js
    ;;

  清空数据|reset-data)
    say "清空巡检数据，只保留原始管理员账号 admin"
    # 1) 列出会清空什么（只读）；admin 账号不存在或不能用时这里就停下，什么都不改
    docker compose exec -T api node src/scripts/reset-data.js || exit 1
    echo
    echo "  ⚠ 清空前会自动做一份完整备份；万一清错了，可以用备份找回。"
    # 用英文 yes 确认：中文在部分电脑的终端里会变成乱码，输对了也对不上
    read -r -p "  确认清空请输入 yes 后回车（输入别的都会取消）：" c || c=""
    [ "${c}" = yes ] || { echo "  已取消，没有改动任何数据。"; exit 0; }
    # 2) 先备份（备份失败就不清空）
    OUT="${MEDOPS_OUT_DIR:-/root}/medops-before-reset-$(date +%Y%m%d-%H%M%S).tar.gz"
    echo "  正在备份…"
    if ! bash "${SELF}" backup "${OUT}" > /dev/null 2>&1 || [ ! -s "${OUT}" ]; then
      echo "  ✗ 备份没有成功，为安全起见没有清空任何数据。"; exit 1
    fi
    echo "  ✓ 已备份：${OUT}"
    # 3) 清空
    docker compose exec -T api node src/scripts/reset-data.js --yes || { echo "  ✗ 清空没有完成，数据库保持原样（备份在 ${OUT}）"; exit 1; }
    echo
    echo "  接下来：用 admin 登录管理后台，重新建科室、导入设备、开账号。"
    echo "  手机上原来登录的账号都已失效，开好新账号后重新登录即可。"
    echo "  想找回清空前的数据：bash ${SELF} restore ${OUT}"
    ;;

  资产还原|ams-restore)
    say "资产盘点数据还原（只动资产盘点系统的数据，巡检数据不动）"
    # 1) 列出最近的改动（只读），标出最像误操作的那次
    docker compose exec -T api node src/scripts/ams-restore.js || exit 1
    SUG=$(docker compose exec -T api node src/scripts/ams-restore.js --suggest 2>/dev/null | tr -d '\r\n ' || true)
    echo
    if [ -n "${SUG}" ]; then
      read -r -p "  要撤销哪一次？输入编号后回车（直接回车 = 第 ${SUG} 次，就是标着「最像误操作」的那次）：" N || N=""
      N="${N:-$SUG}"
    else
      read -r -p "  要撤销哪一次？输入编号后回车（直接回车 = 取消）：" N || N=""
    fi
    N=$(echo "${N}" | tr -d ' []')
    [ -n "${N}" ] || { echo "  已取消，没有改动任何数据。"; exit 0; }
    # 2) 这次之后还有改动：问要不要保留
    # 编号不对时这里返回非零：set -e 下不能让脚本直接退出（会什么提示都没有），交给下面显示原因
    LATER=$(docker compose exec -T api node src/scripts/ams-restore.js --count-later "${N}" 2>/dev/null | tr -d '\r\n ' || true)
    case "${LATER}" in
      ''|*[!0-9]*) docker compose exec -T api node src/scripts/ams-restore.js --show "${N}"; exit 1 ;; # 编号不对：显示原因
    esac
    KEEP=""
    if [ "${LATER}" -gt 0 ]; then
      echo
      echo "  这次之后还有 ${LATER} 次改动。还原时："
      echo "    1 = 保留这些改动（推荐）：覆盖前的数据找回来，覆盖之后新加、新改的照样留着"
      echo "    2 = 不保留：完全退回到那次之前的样子"
      read -r -p "  输入 1 或 2 后回车（直接回车 = 1）：" M || M=""
      case "${M:-1}" in
        1) KEEP="--keep-later" ;;
        2) KEEP="" ;;
        *) echo "  已取消，没有改动任何数据。"; exit 0 ;;
      esac
    fi
    echo
    # 3) 还原前后各有多少条（只读）
    docker compose exec -T api node src/scripts/ams-restore.js --show "${N}" ${KEEP} || exit 1
    echo
    read -r -p "  确认还原请输入 yes 后回车（输入别的都会取消）：" c || c=""
    [ "${c}" = yes ] || { echo "  已取消，没有改动任何数据。"; exit 0; }
    # 4) 先备份（备份失败就不还原）
    OUT="${MEDOPS_OUT_DIR:-/root}/medops-before-ams-restore-$(date +%Y%m%d-%H%M%S).tar.gz"
    echo "  正在备份…"
    if ! bash "${SELF}" backup "${OUT}" > /dev/null 2>&1 || [ ! -s "${OUT}" ]; then
      echo "  ✗ 备份没有成功，为安全起见没有还原。"; exit 1
    fi
    echo "  ✓ 已备份：${OUT}"
    # 5) 还原
    docker compose exec -T api node src/scripts/ams-restore.js --to "${N}" --yes ${KEEP} || { echo "  ✗ 还原没有完成，数据保持原样（备份在 ${OUT}）"; exit 1; }
    echo
    echo "  想撤销这次还原：再执行一次 bash ${SELF} ams-restore，选最上面那条「服务器上的还原操作」。"
    ;;

  资产整理|ams-tidy)
    # 资产盘点数据整理：一个编号对应多台 → 拆开；资产编号前缀和设备形态不符 → 重新编号。
    #   bash manage.sh ams-tidy                 检查（只读）→ 输入 yes → 先备份 → 全部修正 → 换标签清单
    #   bash manage.sh ams-tidy recode 编号…    只给这几条重新编号（「需要人工确认」的也照改）
    #   bash manage.sh ams-tidy split 编号…     只拆这几条
    #   bash manage.sh ams-tidy keep 编号…      这几条保持原样，以后不再提示
    shift
    SUB="${1:-}"
    case "${SUB}" in
      ''|check) MODE=fix ;;
      recode|split|keep)
        MODE="${SUB}"; shift
        [ $# -gt 0 ] || { echo "  用法：bash ${SELF} ams-tidy ${SUB} 编号 [编号…]"; exit 1; } ;;
      *) echo "  不认识的参数：${SUB}。用法：bash ${SELF} ams-tidy [recode|split|keep 编号…]"; exit 1 ;;
    esac
    say "资产盘点数据整理（只动资产盘点系统的数据，巡检数据不动）"
    if [ "${MODE}" = fix ]; then
      docker compose exec -T api node src/scripts/ams-tidy.js || exit 1
      N=$(docker compose exec -T api node src/scripts/ams-tidy.js --count 2>/dev/null | tr -d '\r\n ' || true)
      case "${N}" in ''|*[!0-9]*) echo "  ✗ 没能算出修正条数，没有改动任何数据"; exit 1 ;; esac
      echo
      if [ "${N}" -eq 0 ]; then echo "  没有能自动修正的数据（标着 ✗ / ⚠ 的请按提示在资产盘点页面里处理）。"; exit 0; fi
      echo "  有个别不想拆 / 不想改的：先输入 n 退出，执行 bash ${SELF} ams-tidy keep 编号 标记保留，再重新执行这条。"
      read -r -p "  按上面的计划修正这 ${N} 条，请输入 yes 后回车（输入别的都会取消）：" c || c=""
      ARGS=(--fix --yes)
    else
      FLAG="--${MODE}"
      case "${MODE}" in
        recode) echo "  将给这几条重新编号（旧编号记入历史资产编号）：$*" ;;
        split)  echo "  将把这几条拆成每台一条（第 1 台保留原编号）：$*" ;;
        keep)   echo "  这几条保持原样，以后不再提示：$*" ;;
      esac
      read -r -p "  确认请输入 yes 后回车（输入别的都会取消）：" c || c=""
      ARGS=("${FLAG}" "$@" --yes)
    fi
    [ "${c}" = yes ] || { echo "  已取消，没有改动任何数据。"; exit 0; }
    OUT="${MEDOPS_OUT_DIR:-/root}/medops-before-ams-tidy-$(date +%Y%m%d-%H%M%S).tar.gz"
    echo "  正在备份…"
    if ! bash "${SELF}" backup "${OUT}" > /dev/null 2>&1 || [ ! -s "${OUT}" ]; then
      echo "  ✗ 备份没有成功，为安全起见没有修改任何数据。"; exit 1
    fi
    echo "  ✓ 已备份：${OUT}"
    LOG=$(mktemp)
    if ! docker compose exec -T api node src/scripts/ams-tidy.js "${ARGS[@]}" > "${LOG}" 2>&1; then
      grep -v '^CSV:' "${LOG}" || true; rm -f "${LOG}"
      echo "  ✗ 没有完成，数据保持原样（备份在 ${OUT}）"; exit 1
    fi
    grep -v '^CSV:' "${LOG}" || true
    CSV_IN=$(grep '^CSV:' "${LOG}" | tail -1 | cut -d: -f2- | tr -d '\r' || true)
    rm -f "${LOG}"
    echo
    if [ -n "${CSV_IN}" ]; then
      case "${CSV_IN}" in /data/*) CSV_HOST="${DATA_DIR}/${CSV_IN#/data/}" ;; *) CSV_HOST="${CSV_IN}" ;; esac  # 容器里的 /data = 宿主的数据目录
      CSV_OUT="${MEDOPS_OUT_DIR:-/root}/medops-ams-labels-$(date +%Y%m%d-%H%M%S).csv"
      if cp "${CSV_HOST}" "${CSV_OUT}" 2>/dev/null; then
        IP=$(curl -s --max-time 5 https://api.ipify.org 2>/dev/null || echo 服务器IP)
        echo "  换标签清单（Excel 可直接打开）：${CSV_OUT}"
        echo "  下载到自己电脑："
        echo "    Mac（终端）：scp root@${IP}:${CSV_OUT} ~/Downloads/"
        echo "    Windows（PowerShell）：scp root@${IP}:${CSV_OUT} \"\$HOME\\Downloads\\\""
      fi
    fi
    echo "  各电脑上打开着的资产盘点页面 30 秒内会自动刷新成修正后的数据。"
    echo "  想撤销这次整理：bash ${SELF} ams-restore，选「服务器上的数据整理」那一次。"
    ;;

  重置管理员|reset-admin)
    say "重置/新建管理员账号"
    read -r -p "  账号名: " AU
    read -r -s -p "  新密码（至少 6 位）: " AP; echo
    docker compose run --rm -T api node src/scripts/create-admin.js "${AU}" "${AP}"
    echo "完成。该账号已可用新密码登录。"
    ;;

  改端口|port)
    NEW="${2:-}"
    [ -n "${NEW}" ] || { echo "用法：bash manage.sh 改端口 443"; exit 1; }
    case "${NEW}" in ''|*[!0-9]*) echo "端口必须是数字"; exit 1;; esac
    [ "${NEW}" -ge 1 ] && [ "${NEW}" -le 65535 ] || { echo "端口范围应在 1～65535"; exit 1; }

    # 换端口前必须先查占用。不查的话 docker 会抛一句很难懂的 bind 错误，
    # 而且此时旧容器已经停了 —— 等于把好好的站点弄挂了还不知道为什么。
    if [ "${NEW}" != "${WEB_PORT}" ] && port_used "${NEW}"; then
      echo
      echo "  当前占用 ${NEW} 端口的进程："
      { (ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null || true) | grep -E "[:.]${NEW}\b" | sed 's/^/    /'; } || true
      echo
      echo "!! 端口 ${NEW} 已被别的程序占用，本次未做任何改动（站点仍在 ${WEB_PORT} 上正常运行）。" >&2
      echo "   换一个空闲端口，或先停掉占用它的服务。" >&2
      exit 1
    fi

    say "把对外端口从 ${WEB_PORT} 改为 ${NEW}"
    sed -i "s/^WEB_PORT=.*/WEB_PORT=${NEW}/" .env
    docker compose up -d
    sleep 3
    docker compose ps --format '{{.Name}}\t{{.Ports}}'
    echo
    echo "已改为 ${NEW}。还要做两件事："
    echo "  1. 腾讯云安全组放行 ${NEW}（不放行的话外面打不开）"
    echo "  2. 二维码里写死了地址，换端口后要重新生成打印"
    ;;

  证书|cert)
    # 更换 HTTPS 证书：检查（配对、域名、有效期、证书链、私钥密码）→ 备份 → 覆盖 → nginx 平滑重载 → 确认已生效
    shift
    exec bash ./update-cert.sh "$@"
    ;;

  ssh-guard)
    # SSH 防暴力破解：看现状 / protect 自动封禁 / key-only 只许密钥 / password-on / unban / undo
    shift
    exec bash ./ssh-guard.sh "$@"
    ;;

  服务器体检|doctor)
    # 服务器整体情况（只读）：负载、内存、磁盘、时间、Docker、容器、网页、证书、备份、最近报错、端口
    shift
    exec bash ./server-check.sh "$@"
    ;;

  *)
    cat <<'EOF'
急救设备巡检系统 · 运维命令

  bash manage.sh 状态            看容器是否正常、磁盘还剩多少、各页面能不能打开
  bash manage.sh 日志 [行数]      实时看后端日志（Ctrl+C 退出）
  bash manage.sh 重启            重启服务
  bash manage.sh 停止 / 启动      停机 / 开机（数据不会丢）
  bash manage.sh 备份 [文件路径]  立即备份，并打印把它拉回本地的命令
  bash manage.sh 恢复 <备份文件>  用备份覆盖当前数据
  bash manage.sh 升级            上传新代码后重新构建启动
  bash manage.sh 体检            检查不符合签字规则的周签/月签（如旧版提前签的）、状态无效的设备，只读
  bash manage.sh doctor          服务器体检：负载、内存、磁盘、Docker、网页、证书、备份、最近报错，只读
  bash manage.sh ssh-guard       SSH 防暴力破解：不加参数看现状；protect 开自动封禁；key-only 只许密钥登录；undo 全部撤销
  bash manage.sh ams-restore     资产盘点数据还原：列出最近的改动，把误操作（如误选「使用本机数据」）撤销回去
  bash manage.sh ams-tidy        资产盘点数据整理：一个编号对应多台 → 拆开；编号前缀和设备形态不符 → 重新编号；
                                 先列出计划（只读），输入 yes 才改，改前自动备份，并给出换标签清单
  bash manage.sh 重置管理员       忘记管理员密码时用
  bash manage.sh reset-data       清空巡检数据（科室、设备、账号、记录、签字），只保留 admin 账号；会先自动备份
  bash manage.sh 改端口 <新端口>  换对外端口（会先查端口是否被占用）
  bash manage.sh cert            更换 HTTPS 证书：先把新证书（.pem/.crt + .key）上传到 /root/，再执行这条；
                                 也可以指定文件：bash manage.sh cert 证书.pem 私钥.key

系统每天凌晨 2:30 会自动备份到数据目录里，但仍建议每周用「备份」命令拉一份到院内电脑。
EOF
    ;;
esac
